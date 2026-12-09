//! A minimal MCP server (streamable HTTP, JSON responses only) on 127.0.0.1, so Claude Code can
//! call the agent's tools. Each run registers its [`ToolCtx`] under a random token; the URL with
//! that token goes into the run's `--mcp-config` and stops working when the run ends.
//!
//! Supported: `initialize`, `notifications/*`, `ping`, `tools/list`, `tools/call`.

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::{Json, Router};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};

use crate::store::random_secret;
use crate::tools::{self, ToolCtx};

/// The server name in `--mcp-config`; Claude Code names the tools `mcp__myna__<tool>`.
pub const SERVER_NAME: &str = "myna";

type Runs = Arc<Mutex<HashMap<String, Arc<ToolCtx>>>>;

pub struct McpServer {
    addr: SocketAddr,
    runs: Runs,
}

/// Keeps a run's tools reachable; dropping it closes the URL.
pub struct Registration {
    runs: Runs,
    token: String,
    pub config: Value,
    pub allowed_tools: Vec<String>,
}

impl Drop for Registration {
    fn drop(&mut self) {
        self.runs.lock().unwrap().remove(&self.token);
    }
}

impl McpServer {
    pub async fn start() -> anyhow::Result<Arc<Self>> {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await?;
        let addr = listener.local_addr()?;
        let runs: Runs = Arc::default();
        let app = Router::new().route("/mcp/{token}", post(handle).get(not_allowed)).with_state(runs.clone());
        tokio::spawn(async move {
            if let Err(error) = axum::serve(listener, app).await {
                tracing::error!(%error, "MCP server stopped");
            }
        });
        tracing::info!(%addr, "MCP server for Claude Code listening");
        Ok(Arc::new(Self { addr, runs }))
    }

    pub fn register(&self, ctx: Arc<ToolCtx>) -> Registration {
        let token = random_secret(32);
        self.runs.lock().unwrap().insert(token.clone(), ctx.clone());
        let url = format!("http://{}/mcp/{token}", self.addr);
        Registration {
            runs: self.runs.clone(),
            token,
            config: json!({ "mcpServers": { SERVER_NAME: { "type": "http", "url": url } } }),
            allowed_tools: tools::specs(&ctx).iter().map(|t| format!("mcp__{SERVER_NAME}__{}", t.name)).collect(),
        }
    }
}

async fn not_allowed() -> StatusCode {
    // No server-initiated stream.
    StatusCode::METHOD_NOT_ALLOWED
}

async fn handle(State(runs): State<Runs>, Path(token): Path<String>, Json(body): Json<Value>) -> Response {
    let Some(ctx) = runs.lock().unwrap().get(&token).cloned() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    match body {
        Value::Array(batch) => {
            let mut out = Vec::new();
            for message in batch {
                if let Some(reply) = dispatch(&ctx, message).await {
                    out.push(reply);
                }
            }
            if out.is_empty() { StatusCode::ACCEPTED.into_response() } else { Json(Value::Array(out)).into_response() }
        }
        message => match dispatch(&ctx, message).await {
            Some(reply) => Json(reply).into_response(),
            None => StatusCode::ACCEPTED.into_response(),
        },
    }
}

/// One JSON-RPC message; `None` for notifications.
async fn dispatch(ctx: &ToolCtx, message: Value) -> Option<Value> {
    let id = message.get("id").cloned()?;
    let method = message["method"].as_str().unwrap_or_default();
    let params = &message["params"];
    let result = match method {
        "initialize" => Ok(json!({
            "protocolVersion": params["protocolVersion"].as_str().unwrap_or("2025-06-18"),
            "capabilities": { "tools": {} },
            "serverInfo": { "name": "myna-agent", "version": env!("CARGO_PKG_VERSION") },
        })),
        "ping" => Ok(json!({})),
        "tools/list" => Ok(json!({
            "tools": tools::specs(ctx)
                .into_iter()
                .map(|t| json!({ "name": t.name, "description": t.description, "inputSchema": t.input_schema }))
                .collect::<Vec<_>>(),
        })),
        "tools/call" => {
            let name = params["name"].as_str().unwrap_or_default();
            let empty = json!({});
            let input = params.get("arguments").unwrap_or(&empty);
            let (text, is_error) = match tools::call(ctx, name, input).await {
                Ok(text) => (text, false),
                Err(text) => (text, true),
            };
            tracing::info!(tool = name, is_error, "tool call (Claude Code)");
            let mut content = vec![json!({ "type": "text", "text": text })];
            // Pictures a tool opened (`read_file` on an image) go back as MCP image content.
            content.extend(
                ctx.take_images()
                    .into_iter()
                    .map(|image| json!({ "type": "image", "data": image.data, "mimeType": image.media_type })),
            );
            Ok(json!({ "content": content, "isError": is_error }))
        }
        other => Err(json!({ "code": -32601, "message": format!("method not found: {other}") })),
    };
    Some(match result {
        Ok(result) => json!({ "jsonrpc": "2.0", "id": id, "result": result }),
        Err(error) => json!({ "jsonrpc": "2.0", "id": id, "error": error }),
    })
}
