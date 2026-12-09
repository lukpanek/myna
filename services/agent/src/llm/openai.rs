//! OpenAI-compatible chat completions (CERIT AI-as-a-Service and similar).

use serde_json::{Value, json};

use super::{Block, LlmError, Message, Raw, Request, Response, Role, Stop, Usage, error_for};
use crate::config::ProviderKind;

pub struct OpenAi {
    http: reqwest::Client,
    base_url: String,
    key: String,
}

impl OpenAi {
    pub fn new(http: reqwest::Client, base_url: Option<String>, key: String) -> Self {
        let base_url = base_url.unwrap_or_else(|| "https://llm.ai.e-infra.cz/v1".into());
        Self { http, base_url: base_url.trim_end_matches('/').to_owned(), key }
    }

    pub async fn complete(&self, request: &Request<'_>) -> Result<Response, LlmError> {
        let mut messages = vec![json!({ "role": "system", "content": request.system })];
        for message in request.messages {
            messages.extend(to_wire(message));
        }
        let mut body = json!({ "model": request.model, "messages": messages });
        if !request.tools.is_empty() {
            body["tools"] = request
                .tools
                .iter()
                .map(|t| {
                    json!({
                        "type": "function",
                        "function": { "name": t.name, "description": t.description, "parameters": t.input_schema },
                    })
                })
                .collect();
        }

        let response = self
            .http
            .post(format!("{}/chat/completions", self.base_url))
            .bearer_auth(&self.key)
            .json(&body)
            .send()
            .await?;
        if !response.status().is_success() {
            return Err(error_for(response).await);
        }
        let value: Value = response.json().await?;
        from_wire(value)
    }
}

/// One generic message → one or more chat messages (tool results are separate `tool` messages).
fn to_wire(message: &Message) -> Vec<Value> {
    match message.role {
        Role::User => {
            let mut out = Vec::new();
            let text = message.text();
            for block in &message.blocks {
                if let Block::ToolResult { id, content, is_error } = block {
                    let content = if *is_error { format!("ERROR: {content}") } else { content.clone() };
                    out.push(json!({ "role": "tool", "tool_call_id": id, "content": content }));
                }
            }
            let images: Vec<Value> = message
                .images()
                .map(|(media_type, data)| {
                    json!({ "type": "image_url", "image_url": { "url": format!("data:{media_type};base64,{data}") } })
                })
                .collect();
            if !images.is_empty() {
                let text = if text.is_empty() { "(image)".to_owned() } else { text };
                let mut parts = vec![json!({ "type": "text", "text": text })];
                parts.extend(images);
                out.push(json!({ "role": "user", "content": parts }));
            } else if !text.is_empty() {
                out.push(json!({ "role": "user", "content": text }));
            }
            out
        }
        Role::Assistant => {
            let calls: Vec<Value> = message
                .tool_calls()
                .map(|(id, name, input)| {
                    json!({
                        "id": id,
                        "type": "function",
                        "function": { "name": name, "arguments": input.to_string() },
                    })
                })
                .collect();
            let text = message.text();
            let mut out = json!({ "role": "assistant", "content": if text.is_empty() { Value::Null } else { text.into() } });
            if !calls.is_empty() {
                out["tool_calls"] = calls.into();
            }
            vec![out]
        }
    }
}

fn from_wire(value: Value) -> Result<Response, LlmError> {
    let choice = value
        .pointer("/choices/0")
        .ok_or_else(|| LlmError::Decode("no choices".into()))?;
    let message = &choice["message"];
    let mut blocks = Vec::new();
    if let Some(text) = message["content"].as_str().filter(|t| !t.trim().is_empty()) {
        blocks.push(Block::Text { text: text.to_owned() });
    }
    for call in message["tool_calls"].as_array().into_iter().flatten() {
        let arguments = call.pointer("/function/arguments").and_then(Value::as_str).unwrap_or("{}");
        // Arguments arrive as a JSON string; a model that writes broken JSON gets it back as an error.
        let input = serde_json::from_str(arguments).unwrap_or_else(|_| json!({ "_invalid_json": arguments }));
        blocks.push(Block::ToolCall {
            id: call["id"].as_str().unwrap_or_default().to_owned(),
            name: call.pointer("/function/name").and_then(Value::as_str).unwrap_or_default().to_owned(),
            input,
        });
    }
    let stop = match choice["finish_reason"].as_str() {
        Some("stop") => Stop::EndTurn,
        Some("tool_calls") => Stop::ToolUse,
        Some("length") => Stop::MaxTokens,
        Some("content_filter") => Stop::Refusal { category: None },
        // Some servers say "stop" or nothing even when they return tool calls.
        _ if blocks.iter().any(|b| matches!(b, Block::ToolCall { .. })) => Stop::ToolUse,
        other => Stop::Other(other.unwrap_or("unknown").to_owned()),
    };
    let stop = if stop == Stop::EndTurn && blocks.iter().any(|b| matches!(b, Block::ToolCall { .. })) {
        Stop::ToolUse
    } else {
        stop
    };
    let usage = Usage {
        input_tokens: value.pointer("/usage/prompt_tokens").and_then(Value::as_u64).unwrap_or(0),
        output_tokens: value.pointer("/usage/completion_tokens").and_then(Value::as_u64).unwrap_or(0),
        cache_read_tokens: value
            .pointer("/usage/prompt_tokens_details/cached_tokens")
            .and_then(Value::as_u64)
            .unwrap_or(0),
    };
    Ok(Response {
        message: Message {
            role: Role::Assistant,
            blocks,
            raw: Some(Raw { kind: ProviderKind::Openai, content: message.clone() }),
        },
        stop,
        usage,
        model: value["model"].as_str().unwrap_or_default().to_owned(),
    })
}
