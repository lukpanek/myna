#![recursion_limit = "256"]
//! myna-agent: personal AI agents for Myna (see docs/AGENTS.md).
//!
//! `myna-agent run` is the service; `myna-agent smoke` checks that a provider answers and handles
//! tool calls, without any Matrix plumbing.

mod accounts;
mod agent;
mod approvals;
mod config;
mod connections;
mod llm;
mod manager;
mod matrix;
mod mcp;
mod people;
mod media;
mod providers;
mod store;
mod synapse;
mod tools;
mod util;

use anyhow::{Context, bail};
use serde_json::{Value, json};
use std::path::PathBuf;

use config::{Config, ProviderKind};
use util::now_rfc3339;
use llm::claude_code::{ClaudeCode, RunRequest};
use llm::{Block, Message, Provider, Request, Stop, ToolSpec};

const USAGE: &str = "usage: myna-agent run [--config agent.toml]\n       myna-agent smoke [--config agent.toml] [--provider ID] [--model NAME] [PROMPT]\n       myna-agent mcp URL [--token TOKEN] [TOOL JSON_ARGS]";
const MAX_STEPS: usize = 10;
/// matrix-sdk logs expected 404s (missing account data) as errors; our own code reports real failures.
/// Override with RUST_LOG, e.g. `RUST_LOG=debug`.
const QUIET_LOGS: &str = "info,matrix_sdk=warn,matrix_sdk_base=warn,matrix_sdk_crypto=warn,matrix_sdk::http_client=off";

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    // Secrets from `.env` next to agent.toml (gitignored); real env vars win, so Dokploy's
    // Environment tab keeps working.
    let _ = dotenvy::dotenv();
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| QUIET_LOGS.into()))
        .init();

    let mut args = std::env::args().skip(1);
    match args.next().as_deref() {
        Some("smoke") => smoke(args.collect()).await,
        Some("run") => run(args.collect()).await,
        Some("mcp") => mcp_check(args.collect()).await,
        _ => bail!(USAGE),
    }
}

/// The service: manager, control room and all agents. Runs until killed.
async fn run(args: Vec<String>) -> anyhow::Result<()> {
    let config_path = match args.as_slice() {
        [] => PathBuf::from("agent.toml"),
        [flag, path] if flag == "--config" => PathBuf::from(path),
        _ => bail!(USAGE),
    };
    let config = Config::load(&config_path)?;
    let matrix = config.matrix.clone().context("agent.toml has no [matrix] section")?;
    let store = store::Store::open(&config.data_dir)?;
    let providers = providers::Providers::new(&config, &config.data_dir);
    let mcp = mcp::McpServer::start().await?;
    let shared = std::sync::Arc::new(agent::Shared {
        owner: matrix.owner.clone(),
        providers,
        mcp,
        tz: config.timezone.parse().expect("checked in Config::load"),
        search: config.search.clone(),
        http: reqwest::Client::builder().timeout(std::time::Duration::from_secs(20)).build()?,
        agents: Default::default(),
        approvals: approvals::Approvals::open(&config.data_dir)?,
        connections: std::sync::Arc::new(connections::Connections::open(&config.data_dir)?),
        accounts: std::sync::Arc::new(accounts::Accounts::open(
            &config.data_dir,
            config.google.clone(),
            config.microsoft.clone(),
            config.slack.clone(),
        )?),
        owner_chats: Default::default(),
        transcription: config.transcription.clone(),
        stops: Default::default(),
        summarizing: Default::default(),
        people: config.people.clone(),
        refreshing: Default::default(),
    });
    let manager = manager::Manager::new(matrix, config.data_dir.clone(), store, shared)?;
    manager.run().await
}

/// Connects to an MCP server, lists its tools and optionally calls one. Nothing is stored.
async fn mcp_check(args: Vec<String>) -> anyhow::Result<()> {
    let mut url = None;
    let mut token = None;
    let mut rest = Vec::new();
    let mut it = args.into_iter();
    while let Some(arg) = it.next() {
        match arg.as_str() {
            "--token" => token = Some(it.next().context(USAGE)?),
            _ if url.is_none() => url = Some(arg),
            _ => rest.push(arg),
        }
    }
    let url = url.context(USAGE)?;
    let dir = std::env::temp_dir().join(format!("myna-mcp-check-{}", std::process::id()));
    let connections = connections::Connections::open(&dir)?;
    let auth = match token {
        Some(token) => connections::Auth::Bearer { token },
        None => connections::Auth::None,
    };
    let result = async {
        let id = connections.add("", &url, auth, None).await?;
        let (name, tools) = connections.tools(&id).context("connection vanished")?;
        println!("→ {name}: {} tools", tools.len());
        for tool in &tools {
            println!("  {} {}{}", if tool.read_only { "R" } else { "W" }, tool.name, tool.title.as_deref().map(|t| format!(" ({t})")).unwrap_or_default());
        }
        if let [tool, args, ..] = rest.as_slice() {
            let args: Value = serde_json::from_str(args).context("JSON_ARGS is not JSON")?;
            let out = connections.call(&id, tool, &args).await.map_err(|e| anyhow::anyhow!(e))?;
            println!("\n{} {tool}:\n{}", if out.is_error { "✗" } else { "✓" }, out.text);
        }
        anyhow::Ok(())
    }
    .await;
    let _ = std::fs::remove_dir_all(&dir);
    result
}

/// Runs a tiny tool loop against one provider and prints every step.
async fn smoke(args: Vec<String>) -> anyhow::Result<()> {
    let mut config_path = PathBuf::from("agent.toml");
    let mut provider_id = None;
    let mut model = None;
    let mut prompt = None;
    let mut it = args.into_iter();
    while let Some(arg) = it.next() {
        match arg.as_str() {
            "--config" => config_path = it.next().context(USAGE)?.into(),
            "--provider" => provider_id = Some(it.next().context(USAGE)?),
            "--model" => model = Some(it.next().context(USAGE)?),
            _ if arg.starts_with("--") => bail!(USAGE),
            _ => prompt = Some(arg),
        }
    }

    let config = Config::load(&config_path)?;
    let provider_id = provider_id.unwrap_or_else(|| config.default_provider.clone());
    let provider_config = config
        .providers
        .get(&provider_id)
        .with_context(|| format!("unknown provider `{provider_id}`"))?;
    let model = model.unwrap_or_else(|| provider_config.models[0].clone());
    println!("→ {} · {model} ({})", provider_config.name, provider_config.host);
    let system = "Jsi testovací agent služby Myna. Odpovídej česky a stručně. Na čas a počítání vždy použij nástroje.";

    if provider_config.kind == ProviderKind::ClaudeCode {
        // No MCP server yet, so no tools: this only checks the CLI, the login and the model.
        let claude = ClaudeCode::new(provider_config.command.clone(), config.data_dir.join("claude-code/smoke"));
        let prompt = prompt.unwrap_or_else(|| "Kolik je 1234 + 4321? Odpověz jedním číslem.".into());
        let result = claude
            .run(&RunRequest {
                model: &model,
                system: "Jsi testovací agent služby Myna. Odpovídej česky a stručně.",
                prompt: &prompt,
                mcp_config: None,
                allowed_tools: &[],
                builtin_tools: &[],
                effort: provider_config.effort.as_deref(),
                images: &[],
                on_builtin: None,
                on_text: None,
            })
            .await?;
        println!(
            "· {} turn(s), tokens in {} (cached {}) / out {}",
            result.turns, result.usage.input_tokens, result.usage.cache_read_tokens, result.usage.output_tokens
        );
        println!("{}", result.text);
        return Ok(());
    }
    let provider = Provider::new(provider_config)?.expect("not claude-code");

    let tools = vec![
        ToolSpec {
            name: "current_time".into(),
            description: "Returns the current date and time (UTC, RFC 3339).".into(),
            input_schema: json!({ "type": "object", "properties": {}, "additionalProperties": false }),
        },
        ToolSpec {
            name: "add".into(),
            description: "Adds two numbers and returns the sum.".into(),
            input_schema: json!({
                "type": "object",
                "properties": { "a": { "type": "number" }, "b": { "type": "number" } },
                "required": ["a", "b"],
                "additionalProperties": false,
            }),
        },
    ];
    let prompt = prompt.unwrap_or_else(|| "Kolik je teď hodin a kolik je 1234 + 4321?".into());
    let mut messages = vec![Message::user(prompt)];

    for step in 1..=MAX_STEPS {
        let request = Request {
            model: &model,
            system,
            messages: &messages,
            tools: &tools,
            effort: provider_config.effort.as_deref(),
        };
        let response = provider.complete(&request).await?;
        println!(
            "· step {step}: {:?}, model {}, tokens in {} (cached {}) / out {}",
            response.stop, response.model, response.usage.input_tokens, response.usage.cache_read_tokens,
            response.usage.output_tokens
        );
        let text = response.message.text();
        if !text.is_empty() {
            println!("{text}");
        }
        let results: Vec<Block> = response
            .message
            .tool_calls()
            .map(|(id, name, input)| {
                println!("  🔧 {name}({input})");
                let (content, is_error) = match run_tool(name, input) {
                    Ok(out) => (out, false),
                    Err(err) => (err, true),
                };
                Block::ToolResult { id: id.to_owned(), content, is_error }
            })
            .collect();
        match response.stop {
            Stop::ToolUse if !results.is_empty() => {
                messages.push(response.message);
                messages.push(Message::tool_results(results));
            }
            Stop::Refusal { category } => bail!("model declined (category: {category:?})"),
            Stop::MaxTokens => bail!("answer cut off at max_tokens"),
            _ => return Ok(()),
        }
    }
    bail!("no final answer after {MAX_STEPS} steps")
}

fn run_tool(name: &str, input: &Value) -> Result<String, String> {
    match name {
        "current_time" => Ok(now_rfc3339()),
        "add" => {
            let a = input["a"].as_f64().ok_or("`a` must be a number")?;
            let b = input["b"].as_f64().ok_or("`b` must be a number")?;
            Ok((a + b).to_string())
        }
        _ => Err(format!("unknown tool `{name}`")),
    }
}
