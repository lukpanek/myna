//! Claude through the Messages API (`POST /v1/messages`, API version 2026-10-21).
//!
//! - Thinking is left at the model's default (adaptive, always on for current Opus); depth is
//!   steered with `output_config.effort`.
//! - The system prompt is sent as one cached block: soul.md + brief + memory.md change rarely.
//! - Server-side refusal fallbacks (`fallbacks: "default"`) are on for models that support them,
//!   so a classifier false positive gets answered by the fallback model instead of nothing.
//! - Assistant turns go back exactly as received (`raw`): thinking blocks are bound to the
//!   conversation that produced them.

use serde_json::{Value, json};

use super::{Block, LlmError, Message, Raw, Request, Response, Role, Stop, Usage, error_for};
use crate::config::ProviderKind;

const API_VERSION: &str = "2026-10-21";
const FALLBACK_BETA: &str = "server-side-fallback-2026-07-01";
/// Non-streaming requests stay under the HTTP timeouts at this size.
const MAX_TOKENS: u32 = 16_000;

pub struct Anthropic {
    http: reqwest::Client,
    base_url: String,
    key: String,
}

impl Anthropic {
    pub fn new(http: reqwest::Client, base_url: Option<String>, key: String) -> Self {
        let base_url = base_url.unwrap_or_else(|| "https://api.anthropic.com".into());
        Self { http, base_url: base_url.trim_end_matches('/').to_owned(), key }
    }

    pub async fn complete(&self, request: &Request<'_>) -> Result<Response, LlmError> {
        let mut body = json!({
            "model": request.model,
            "max_tokens": MAX_TOKENS,
            "system": [{ "type": "text", "text": request.system, "cache_control": { "type": "ephemeral" } }],
            "messages": request.messages.iter().map(to_wire).collect::<Vec<_>>(),
        });
        if !request.tools.is_empty() {
            body["tools"] = request
                .tools
                .iter()
                .map(|t| json!({ "name": t.name, "description": t.description, "input_schema": t.input_schema }))
                .collect();
        }
        if let Some(effort) = request.effort {
            body["output_config"] = json!({ "effort": effort });
        }
        let fallbacks = supports_fallbacks(request.model);
        if fallbacks {
            body["fallbacks"] = json!("default");
        }

        let mut http = self
            .http
            .post(format!("{}/v1/messages", self.base_url))
            .header("x-api-key", &self.key)
            .header("anthropic-version", API_VERSION)
            .json(&body);
        if fallbacks {
            http = http.header("anthropic-beta", FALLBACK_BETA);
        }
        let response = http.send().await?;
        if !response.status().is_success() {
            return Err(error_for(response).await);
        }
        let value: Value = response.json().await?;
        from_wire(value)
    }
}

/// Models with server-side refusal fallbacks (`fallbacks: "default"`). Haiku has none.
fn supports_fallbacks(model: &str) -> bool {
    ["claude-opus-5", "claude-sonnet-5-5", "claude-fable-5"].iter().any(|p| model.starts_with(p))
}

fn to_wire(message: &Message) -> Value {
    match message.role {
        Role::Assistant => {
            let content = match &message.raw {
                Some(Raw { kind: ProviderKind::Anthropic, content }) => content.clone(),
                // History from another provider or rebuilt from Matrix: plain blocks, no thinking.
                _ => Value::Array(message.blocks.iter().map(block_to_wire).collect()),
            };
            json!({ "role": "assistant", "content": content })
        }
        Role::User => {
            // Tool results first: the API wants them at the start of the user turn.
            let mut blocks: Vec<&Block> = message.blocks.iter().collect();
            blocks.sort_by_key(|b| !matches!(b, Block::ToolResult { .. }));
            json!({ "role": "user", "content": blocks.into_iter().map(block_to_wire).collect::<Vec<_>>() })
        }
    }
}

fn block_to_wire(block: &Block) -> Value {
    match block {
        Block::Text { text } => json!({ "type": "text", "text": text }),
        Block::ToolCall { id, name, input } => json!({ "type": "tool_use", "id": id, "name": name, "input": input }),
        Block::ToolResult { id, content, is_error } => {
            json!({ "type": "tool_result", "tool_use_id": id, "content": content, "is_error": is_error })
        }
        Block::Image { media_type, data } => {
            json!({ "type": "image", "source": { "type": "base64", "media_type": media_type, "data": data } })
        }
    }
}

fn from_wire(value: Value) -> Result<Response, LlmError> {
    let content = value["content"].clone();
    let items = content.as_array().ok_or_else(|| LlmError::Decode("no content".into()))?;
    let mut blocks = Vec::new();
    for item in items {
        match item["type"].as_str() {
            Some("text") => blocks.push(Block::Text { text: item["text"].as_str().unwrap_or_default().to_owned() }),
            Some("tool_use") => blocks.push(Block::ToolCall {
                id: item["id"].as_str().unwrap_or_default().to_owned(),
                name: item["name"].as_str().unwrap_or_default().to_owned(),
                input: item["input"].clone(),
            }),
            // thinking, fallback, … stay in `raw` only.
            _ => {}
        }
    }
    let stop = match value["stop_reason"].as_str() {
        Some("end_turn") | Some("stop_sequence") => Stop::EndTurn,
        Some("tool_use") => Stop::ToolUse,
        Some("max_tokens") => Stop::MaxTokens,
        Some("refusal") => Stop::Refusal {
            category: value.pointer("/stop_details/category").and_then(Value::as_str).map(str::to_owned),
        },
        other => Stop::Other(other.unwrap_or("unknown").to_owned()),
    };
    let usage = Usage {
        input_tokens: value.pointer("/usage/input_tokens").and_then(Value::as_u64).unwrap_or(0),
        output_tokens: value.pointer("/usage/output_tokens").and_then(Value::as_u64).unwrap_or(0),
        cache_read_tokens: value.pointer("/usage/cache_read_input_tokens").and_then(Value::as_u64).unwrap_or(0),
    };
    Ok(Response {
        message: Message { role: Role::Assistant, blocks, raw: Some(Raw { kind: ProviderKind::Anthropic, content }) },
        stop,
        usage,
        model: value["model"].as_str().unwrap_or_default().to_owned(),
    })
}
