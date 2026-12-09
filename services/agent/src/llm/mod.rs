//! Model providers. Two shapes:
//!
//! - [`Provider`]: one model call per [`Request`], the service runs the tool loop.
//!   - [`openai`]: OpenAI-compatible `/chat/completions` (CERIT AI-as-a-Service, anything similar).
//!   - [`anthropic`]: Claude Messages API with a Console API key (raw HTTP; no official Rust SDK).
//! - [`claude_code::ClaudeCode`]: a whole run inside the Claude Code CLI on the owner's Claude
//!   subscription; Claude Code runs the tool loop, tools come in over MCP.
//!
//! Assistant turns keep the provider's native content (`raw`) next to the parsed blocks. Claude's
//! thinking blocks are bound to the exact conversation that produced them, so within a run the
//! history must go back byte for byte: the Anthropic provider resends `raw` verbatim.

pub mod anthropic;
pub mod claude_code;
pub mod openai;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::time::Duration;

use crate::config::{ProviderConfig, ProviderKind};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    User,
    Assistant,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Block {
    Text { text: String },
    ToolCall { id: String, name: String, input: Value },
    ToolResult { id: String, content: String, is_error: bool },
    /// A picture for the model, base64 (`media_type` e.g. `image/jpeg`). User turns only.
    Image { media_type: String, data: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Message {
    pub role: Role,
    pub blocks: Vec<Block>,
    /// The provider's own content for an assistant turn, resent unchanged to the same provider.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw: Option<Raw>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Raw {
    pub kind: ProviderKind,
    pub content: Value,
}

impl Message {
    pub fn user(text: impl Into<String>) -> Self {
        Self { role: Role::User, blocks: vec![Block::Text { text: text.into() }], raw: None }
    }

    pub fn images(&self) -> impl Iterator<Item = (&str, &str)> {
        self.blocks.iter().filter_map(|b| match b {
            Block::Image { media_type, data } => Some((media_type.as_str(), data.as_str())),
            _ => None,
        })
    }

    pub fn tool_results(results: Vec<Block>) -> Self {
        Self { role: Role::User, blocks: results, raw: None }
    }

    pub fn text(&self) -> String {
        self.blocks
            .iter()
            .filter_map(|b| match b {
                Block::Text { text } => Some(text.as_str()),
                _ => None,
            })
            .collect::<Vec<_>>()
            .join("")
    }

    pub fn tool_calls(&self) -> impl Iterator<Item = (&str, &str, &Value)> {
        self.blocks.iter().filter_map(|b| match b {
            Block::ToolCall { id, name, input } => Some((id.as_str(), name.as_str(), input)),
            _ => None,
        })
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct ToolSpec {
    pub name: String,
    pub description: String,
    /// JSON Schema of the arguments.
    pub input_schema: Value,
}

#[derive(Debug, Clone)]
pub struct Request<'a> {
    pub model: &'a str,
    /// Stable part of the prompt (soul.md, workspace brief, memory.md). Volatile things such as
    /// the current time go into the messages so the prefix stays cacheable.
    pub system: &'a str,
    pub messages: &'a [Message],
    pub tools: &'a [ToolSpec],
    /// `low` … `max`; Claude only, other providers ignore it.
    pub effort: Option<&'a str>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Stop {
    EndTurn,
    ToolUse,
    MaxTokens,
    /// The model declined (Claude safety classifiers); `category` when the API says.
    Refusal { category: Option<String> },
    Other(String),
}

#[derive(Debug, Clone, Default)]
pub struct Usage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
}

#[derive(Debug, Clone)]
pub struct Response {
    pub message: Message,
    pub stop: Stop,
    pub usage: Usage,
    /// Model that actually answered (differs after a server-side fallback).
    pub model: String,
}

#[derive(Debug, thiserror::Error)]
pub enum LlmError {
    #[error("missing API key: set {0}")]
    MissingKey(String),
    #[error("provider rejected the API key ({0})")]
    Auth(u16),
    /// Usage limit or rate limit; `resets_at` (Unix seconds) when the provider says when it lifts.
    #[error("rate limited by the provider")]
    RateLimited { resets_at: Option<i64> },
    #[error("the model did not answer in time")]
    Timeout,
    #[error("provider error {status}: {message}")]
    Api { status: u16, message: String },
    #[error("network error: {0}")]
    Network(#[from] reqwest::Error),
    #[error("unexpected response: {0}")]
    Decode(String),
    #[error("Claude Code: {0}")]
    ClaudeCode(String),
}

impl LlmError {
    fn retryable(&self) -> bool {
        match self {
            LlmError::RateLimited { .. } | LlmError::Network(_) => true,
            LlmError::Api { status, .. } => *status >= 500,
            _ => false,
        }
    }
}

pub enum Provider {
    OpenAi(openai::OpenAi),
    Anthropic(anthropic::Anthropic),
}

impl Provider {
    /// A per-call provider; `None` for `claude-code`, which runs whole sessions instead.
    pub fn new(config: &ProviderConfig) -> Result<Option<Self>, LlmError> {
        if config.kind == ProviderKind::ClaudeCode {
            return Ok(None);
        }
        let env = config.api_key_env.clone().unwrap_or_default();
        let key = std::env::var(&env)
            .ok()
            .filter(|k| !k.trim().is_empty())
            .ok_or(LlmError::MissingKey(env))?;
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(600))
            .connect_timeout(Duration::from_secs(15))
            .build()?;
        Ok(Some(match config.kind {
            ProviderKind::Openai => Provider::OpenAi(openai::OpenAi::new(http, config.base_url.clone(), key)),
            ProviderKind::Anthropic => {
                Provider::Anthropic(anthropic::Anthropic::new(http, config.base_url.clone(), key))
            }
            ProviderKind::ClaudeCode => unreachable!(),
        }))
    }

    /// One model call, retried on rate limits, overload and network errors.
    pub async fn complete(&self, request: &Request<'_>) -> Result<Response, LlmError> {
        let mut attempt = 0;
        loop {
            let result = match self {
                Provider::OpenAi(p) => p.complete(request).await,
                Provider::Anthropic(p) => p.complete(request).await,
            };
            match result {
                Err(err) if err.retryable() && attempt < 2 => {
                    attempt += 1;
                    let wait = Duration::from_secs(2u64.pow(attempt) * 2);
                    tracing::warn!(%err, attempt, ?wait, "model call failed, retrying");
                    tokio::time::sleep(wait).await;
                }
                other => return other,
            }
        }
    }
}

/// Turns a non-success HTTP response into an error, keeping the provider's message.
async fn error_for(response: reqwest::Response) -> LlmError {
    let status = response.status().as_u16();
    let retry_after = response
        .headers()
        .get(reqwest::header::RETRY_AFTER)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.trim().parse::<i64>().ok());
    if status == 429 {
        return LlmError::RateLimited { resets_at: retry_after.map(|s| chrono::Utc::now().timestamp() + s) };
    }
    let body = response.text().await.unwrap_or_default();
    let message = serde_json::from_str::<Value>(&body)
        .ok()
        .and_then(|v| v.pointer("/error/message").and_then(Value::as_str).map(str::to_owned))
        .unwrap_or(body);
    match status {
        401 | 403 => LlmError::Auth(status),
        _ => LlmError::Api { status, message },
    }
}
