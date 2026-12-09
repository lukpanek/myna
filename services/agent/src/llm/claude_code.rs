//! Claude through the owner's own Claude subscription: the service runs the unmodified Claude Code
//! CLI in print mode (`claude -p`), signed in with the owner's token from `claude setup-token`
//! (`CLAUDE_CODE_OAUTH_TOKEN` in the service environment).
//!
//! The service never calls the Claude API with that token itself; Anthropic allows subscription
//! credentials only in Claude Code and its own apps. Claude Code therefore owns the tool loop here:
//! the agent's tools reach it as an MCP server (`--mcp-config`), built-in tools are off except the
//! web ones when the agent may use the web (`--tools WebSearch,WebFetch`), and anything not
//! explicitly allowed is denied (`--permission-mode dontAsk`).
//!
//! Every run is a fresh session (`--no-session-persistence`); the room history goes into the prompt
//! as text, like for the other providers. An approval therefore never parks a Claude Code process:
//! the service performs the approved action itself and starts a new run to report back.

use serde_json::{Value, json};
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;

use super::{LlmError, Usage};
use crate::media::Image;

const RUN_TIMEOUT: Duration = Duration::from_secs(600);

pub struct ClaudeCode {
    command: String,
    work_dir: PathBuf,
}

pub struct RunRequest<'a> {
    pub model: &'a str,
    pub system: &'a str,
    /// The whole input of the run: recent room history plus the new trigger.
    pub prompt: &'a str,
    /// `{ "mcpServers": { … } }` with the agent's tools.
    pub mcp_config: Option<&'a Value>,
    /// Tool names Claude may call without asking, e.g. `mcp__myna__memory_read`.
    pub allowed_tools: &'a [String],
    /// Claude Code's own tools to switch on, e.g. `WebSearch`; empty = none.
    pub builtin_tools: &'a [&'a str],
    pub effort: Option<&'a str>,
    /// Pictures that go with the prompt (the owner's newest message); sent as stream-json input.
    pub images: &'a [Image],
    /// Called for each built-in tool call (name, input) as it happens, for the live run card.
    pub on_builtin: Option<&'a (dyn Fn(&str, &Value) + Send + Sync)>,
    /// Streams the answer as it is written (`--include-partial-messages`).
    pub on_text: Option<&'a (dyn Fn(TextEvent) + Send + Sync)>,
}

/// The answer as it streams.
#[derive(Debug, Clone, PartialEq)]
pub enum TextEvent {
    Delta(String),
    /// A new model turn started or a tool call began: what streamed so far was not the answer.
    Reset,
}

#[derive(Debug)]
pub struct RunResult {
    pub text: String,
    pub turns: u64,
    pub usage: Usage,
}

impl ClaudeCode {
    pub fn new(command: Option<String>, work_dir: PathBuf) -> Self {
        Self { command: command.unwrap_or_else(|| "claude".into()), work_dir }
    }

    pub async fn run(&self, request: &RunRequest<'_>) -> Result<RunResult, LlmError> {
        std::fs::create_dir_all(&self.work_dir)
            .map_err(|e| LlmError::ClaudeCode(format!("cannot create {}: {e}", self.work_dir.display())))?;

        let mut cmd = Command::new(&self.command);
        // stream-json: one JSON object per line, so the built-in tool calls are visible too.
        cmd.args(["-p", "--output-format", "stream-json", "--verbose", "--no-session-persistence"])
            .args(["--model", request.model])
            .args(["--system-prompt", request.system])
            // No shell or files from Claude Code itself: only the agent's tools (and maybe the web).
            .args(["--tools", &request.builtin_tools.join(",")])
            .args(["--permission-mode", "dontAsk"])
            .arg("--strict-mcp-config");
        if let Some(config) = request.mcp_config {
            cmd.args(["--mcp-config", &config.to_string()]);
        }
        let allowed: Vec<String> =
            request.allowed_tools.iter().cloned().chain(request.builtin_tools.iter().map(|t| t.to_string())).collect();
        if !allowed.is_empty() {
            cmd.arg("--allowedTools").args(&allowed);
        }
        if let Some(effort) = request.effort {
            cmd.args(["--effort", effort]);
        }
        if !request.images.is_empty() {
            cmd.args(["--input-format", "stream-json"]);
        }
        if request.on_text.is_some() {
            cmd.arg("--include-partial-messages");
        }
        cmd.current_dir(&self.work_dir)
            // An API key in the environment would win over the subscription and bill the API.
            .env_remove("ANTHROPIC_API_KEY")
            .env_remove("ANTHROPIC_AUTH_TOKEN")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        let mut child = cmd
            .spawn()
            .map_err(|e| LlmError::ClaudeCode(format!("cannot start `{}`: {e}", self.command)))?;
        // The prompt goes through stdin: room history can be longer than an argument may be.
        // Closing stdin afterwards ends the input, also in stream-json mode.
        if let Some(mut stdin) = child.stdin.take() {
            let input = if request.images.is_empty() {
                request.prompt.to_owned()
            } else {
                let mut content = vec![json!({ "type": "text", "text": request.prompt })];
                content.extend(request.images.iter().map(|image| {
                    json!({ "type": "image", "source": { "type": "base64", "media_type": image.media_type, "data": image.data } })
                }));
                let message = json!({
                    "type": "user",
                    "message": { "role": "user", "content": content },
                    "parent_tool_use_id": null,
                    "session_id": "",
                });
                format!("{message}\n")
            };
            stdin
                .write_all(input.as_bytes())
                .await
                .map_err(|e| LlmError::ClaudeCode(format!("cannot write prompt: {e}")))?;
        }
        let stderr_task = child.stderr.take().map(|mut stderr| {
            tokio::spawn(async move {
                let mut text = String::new();
                let _ = stderr.read_to_string(&mut text).await;
                text
            })
        });
        let stdout = child.stdout.take().ok_or_else(|| LlmError::ClaudeCode("no stdout".into()))?;

        // Read events as they come: on a usage limit Claude Code keeps waiting and retrying, and the
        // owner should hear about it now, not when the run times out.
        let mut stream = Stream::default();
        let mut lines = BufReader::new(stdout).lines();
        let read = tokio::time::timeout(RUN_TIMEOUT, async {
            while let Some(line) = lines.next_line().await.map_err(|e| LlmError::ClaudeCode(e.to_string()))? {
                let seen = stream.builtin_calls.len();
                if let Some(error) = stream.feed(&line) {
                    return Err(error);
                }
                if let Some(callback) = request.on_text {
                    for event in stream.text_events.drain(..) {
                        callback(event);
                    }
                }
                if let Some(callback) = request.on_builtin {
                    for (name, input) in &stream.builtin_calls[seen..] {
                        callback(name, input);
                    }
                }
            }
            Ok(())
        })
        .await;
        match read {
            Err(_) => {
                let _ = child.kill().await;
                return Err(stream.limit_error().unwrap_or(LlmError::Timeout));
            }
            Ok(Err(error)) => {
                let _ = child.kill().await;
                return Err(error);
            }
            Ok(Ok(())) => {}
        }
        let status = child.wait().await.map_err(|e| LlmError::ClaudeCode(e.to_string()))?;
        let stderr = match stderr_task {
            Some(task) => task.await.unwrap_or_default(),
            None => String::new(),
        };

        let Stream { result, .. } = stream;
        let Some(value) = result else {
            if let Some(error) = limit_error_of(stream.rejected || stream.rate_limit_retries > 0, stream.resets_at) {
                return Err(error);
            }
            let detail = if stderr.trim().is_empty() { stream.last_line.trim() } else { stderr.trim() };
            return Err(LlmError::ClaudeCode(format!("{status}: {}", tail(detail, 500))));
        };
        let text = value["result"].as_str().unwrap_or_default().to_owned();
        if value["is_error"].as_bool().unwrap_or(false) || value["subtype"].as_str().is_some_and(|s| s != "success") {
            if let Some(error) = limit_error_of(stream.rejected || stream.rate_limit_retries > 0, stream.resets_at) {
                return Err(error);
            }
            let reason = if text.is_empty() { value["subtype"].as_str().unwrap_or("error").to_owned() } else { text };
            return Err(LlmError::ClaudeCode(reason));
        }
        Ok(RunResult {
            text,
            turns: value["num_turns"].as_u64().unwrap_or(0),
            usage: Usage {
                input_tokens: value.pointer("/usage/input_tokens").and_then(Value::as_u64).unwrap_or(0),
                output_tokens: value.pointer("/usage/output_tokens").and_then(Value::as_u64).unwrap_or(0),
                cache_read_tokens: value.pointer("/usage/cache_read_input_tokens").and_then(Value::as_u64).unwrap_or(0),
            },
        })
    }
}

fn tail(text: &str, max: usize) -> &str {
    let start = text.len().saturating_sub(max);
    let start = (start..text.len()).find(|&i| text.is_char_boundary(i)).unwrap_or(text.len());
    &text[start..]
}

/// What the run's `stream-json` output said so far.
#[derive(Default)]
struct Stream {
    builtin_calls: Vec<(String, Value)>,
    result: Option<Value>,
    /// Claude Code reported the subscription's usage limit as reached.
    rejected: bool,
    /// When that limit lifts, Unix seconds.
    resets_at: Option<i64>,
    rate_limit_retries: u32,
    last_line: String,
    text_events: Vec<TextEvent>,
}

impl Stream {
    /// Takes one output line; an error means the run should stop now.
    fn feed(&mut self, line: &str) -> Option<LlmError> {
        if !line.trim().is_empty() {
            self.last_line = line.to_owned();
        }
        let Ok(event) = serde_json::from_str::<Value>(line) else { return None };
        match event["type"].as_str() {
            Some("assistant") => {
                for block in event.pointer("/message/content").and_then(Value::as_array).into_iter().flatten() {
                    let name = block["name"].as_str().unwrap_or_default();
                    if block["type"] == "tool_use" && !name.starts_with("mcp__") {
                        self.builtin_calls.push((name.to_owned(), block["input"].clone()));
                    }
                }
            }
            Some("result") => self.result = Some(event),
            Some("stream_event") => {
                let inner = &event["event"];
                match inner["type"].as_str() {
                    Some("message_start") => self.text_events.push(TextEvent::Reset),
                    Some("content_block_start") if inner.pointer("/content_block/type") == Some(&json!("tool_use")) => {
                        self.text_events.push(TextEvent::Reset)
                    }
                    Some("content_block_delta") if inner.pointer("/delta/type") == Some(&json!("text_delta")) => {
                        if let Some(text) = inner.pointer("/delta/text").and_then(Value::as_str) {
                            self.text_events.push(TextEvent::Delta(text.to_owned()));
                        }
                    }
                    _ => {}
                }
            }
            Some("rate_limit_event") => {
                let info = &event["rate_limit_info"];
                if info["status"] == "rejected" {
                    self.rejected = true;
                    self.resets_at = info["resetsAt"].as_i64().map(|t| if t > 100_000_000_000 { t / 1000 } else { t });
                    tracing::warn!(resets_at = self.resets_at, kind = info["rateLimitType"].as_str(), "Claude usage limit reached");
                }
            }
            Some("system") if event["subtype"] == "api_retry" => {
                let delay_ms = event["retry_delay_ms"].as_i64().unwrap_or(0);
                tracing::warn!(
                    attempt = event["attempt"].as_u64(),
                    status = event["error_status"].as_u64(),
                    error = event["error"].as_str(),
                    delay_ms,
                    "Claude Code is retrying"
                );
                if event["error_status"] == 429 || event["error"] == "rate_limit" {
                    self.rate_limit_retries += 1;
                    // A limit that will not lift within a minute: stop and tell the owner instead.
                    if self.rejected || delay_ms > 60_000 || self.rate_limit_retries >= 3 {
                        if self.resets_at.is_none() && delay_ms > 0 {
                            self.resets_at = Some(chrono::Utc::now().timestamp() + delay_ms / 1000);
                        }
                        return self.limit_error();
                    }
                }
            }
            _ => {}
        }
        None
    }

    fn limit_error(&self) -> Option<LlmError> {
        limit_error_of(self.rejected || self.rate_limit_retries > 0, self.resets_at)
    }
}

fn limit_error_of(limited: bool, resets_at: Option<i64>) -> Option<LlmError> {
    limited.then_some(LlmError::RateLimited { resets_at })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn usage_limit_stops_on_the_retry_after_rejection() {
        let mut stream = Stream::default();
        let rejected = r#"{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","resetsAt":1796730000,"rateLimitType":"five_hour"}}"#;
        assert!(stream.feed(rejected).is_none());
        let retry = r#"{"type":"system","subtype":"api_retry","attempt":1,"max_retries":10,"retry_delay_ms":5000,"error_status":429,"error":"rate_limit"}"#;
        match stream.feed(retry) {
            Some(LlmError::RateLimited { resets_at }) => assert_eq!(resets_at, Some(1796730000)),
            other => panic!("expected a rate limit, got {other:?}"),
        }
    }

    #[test]
    fn partial_messages_stream_text_and_reset_on_tools() {
        let mut stream = Stream::default();
        for line in [
            r#"{"type":"stream_event","event":{"type":"message_start","message":{}}}"#,
            r#"{"type":"stream_event","event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Ahoj"}}}"#,
            r#"{"type":"stream_event","event":{"type":"content_block_start","index":1,"content_block":{"type":"tool_use","name":"x"}}}"#,
            r#"{"type":"stream_event","event":{"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{"}}}"#,
        ] {
            assert!(stream.feed(line).is_none());
        }
        assert_eq!(
            stream.text_events,
            vec![TextEvent::Reset, TextEvent::Delta("Ahoj".into()), TextEvent::Reset]
        );
    }

    #[test]
    fn short_retries_continue() {
        let mut stream = Stream::default();
        let retry = r#"{"type":"system","subtype":"api_retry","attempt":1,"retry_delay_ms":2000,"error_status":529,"error":"overloaded"}"#;
        assert!(stream.feed(retry).is_none());
        let rate = r#"{"type":"system","subtype":"api_retry","attempt":2,"retry_delay_ms":4000,"error_status":429,"error":"rate_limit"}"#;
        assert!(stream.feed(rate).is_none());
        assert!(stream.limit_error().is_some());
    }
}
