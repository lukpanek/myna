//! The configured providers, ready to use, and the choice per agent (provider + model).

use anyhow::bail;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::Path;

use crate::config::{Config, ProviderConfig, ProviderKind};
use crate::llm::claude_code::{ClaudeCode, RunRequest};
use crate::llm::{Message, Provider, Request};

pub enum Backend {
    Chat(Provider),
    Code(ClaudeCode),
}

pub struct Ready {
    pub config: ProviderConfig,
    pub backend: Backend,
}

pub struct Providers {
    default: String,
    ready: BTreeMap<String, Ready>,
}

pub struct Picked<'a> {
    pub config: &'a ProviderConfig,
    pub backend: &'a Backend,
    pub model: String,
}

impl Picked<'_> {
    /// One answer to one prompt, without tools (summaries, profiles). Claude Code runs at low effort.
    pub async fn complete(&self, system: &str, prompt: &str) -> anyhow::Result<String> {
        let text = match self.backend {
            Backend::Chat(provider) => {
                let messages = [Message::user(prompt)];
                let request = Request { model: &self.model, system, messages: &messages, tools: &[], effort: None };
                provider.complete(&request).await?.message.text()
            }
            Backend::Code(claude) => {
                let request = RunRequest {
                    model: &self.model,
                    system,
                    prompt,
                    mcp_config: None,
                    allowed_tools: &[],
                    builtin_tools: &[],
                    effort: Some("low"),
                    images: &[],
                    on_builtin: None,
                    on_text: None,
                };
                claude.run(&request).await?.text
            }
        };
        Ok(text)
    }
}

impl Providers {
    /// Providers whose key is missing are skipped with a warning, so one bad key doesn't stop all.
    pub fn new(config: &Config, data_dir: &Path) -> Self {
        let mut ready = BTreeMap::new();
        for (id, p) in &config.providers {
            let backend = match p.kind {
                ProviderKind::ClaudeCode => {
                    Backend::Code(ClaudeCode::new(p.command.clone(), data_dir.join("claude-code").join(id)))
                }
                _ => match Provider::new(p) {
                    Ok(Some(provider)) => Backend::Chat(provider),
                    Ok(None) => unreachable!(),
                    Err(error) => {
                        tracing::warn!(provider = id, %error, "provider disabled");
                        continue;
                    }
                },
            };
            ready.insert(id.clone(), Ready { config: p.clone(), backend });
        }
        Self { default: config.default_provider.clone(), ready }
    }

    /// The agent's provider (or the default) and its model (or the provider's first).
    pub fn pick(&self, provider: Option<&str>, model: Option<&str>) -> anyhow::Result<Picked<'_>> {
        let id = provider.filter(|p| self.ready.contains_key(*p)).unwrap_or(&self.default);
        let Some(ready) = self.ready.get(id) else {
            bail!("provider `{id}` is not available (missing API key?)");
        };
        let model = model
            .filter(|m| ready.config.models.iter().any(|x| x == m) || provider == Some(id))
            .map(str::to_owned)
            .unwrap_or_else(|| ready.config.models[0].clone());
        Ok(Picked { config: &ready.config, backend: &ready.backend, model })
    }

    /// What Myna shows in the model picker (control room state).
    pub fn describe(&self) -> Value {
        let providers: Vec<Value> = self
            .ready
            .iter()
            .map(|(id, r)| json!({ "id": id, "name": r.config.name, "host": r.config.host, "models": r.config.models }))
            .collect();
        json!({ "providers": providers, "default_provider": self.default })
    }
}
