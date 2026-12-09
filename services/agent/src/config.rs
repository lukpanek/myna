//! `agent.toml`: homeserver, owner and model providers. Secrets only through env vars.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::Path;

#[derive(Debug, Deserialize)]
pub struct Config {
    /// Missing for `myna-agent smoke`, required for `myna-agent run`.
    pub matrix: Option<MatrixConfig>,
    /// Provider id (`cerit`, `claude`, …) → settings. Agents pick one in `app.myna.agent.config`.
    pub providers: BTreeMap<String, ProviderConfig>,
    /// Provider used by agents that don't name one.
    pub default_provider: String,
    /// Service state: crypto stores, sqlite, Claude Code working directories.
    #[serde(default = "default_data_dir")]
    pub data_dir: std::path::PathBuf,
    /// The owner's time zone (IANA name): the time in prompts, task schedules.
    #[serde(default = "default_timezone")]
    pub timezone: String,
    /// Web search for chat providers (Claude Code brings its own).
    pub search: Option<SearchConfig>,
    /// Speech to text for voice messages that arrive without a transcript from Myna.
    pub transcription: Option<TranscriptionConfig>,
    /// OAuth app for the owner's Google account (Gmail, Google Calendar).
    pub google: Option<OAuthApp>,
    /// OAuth app for the owner's Microsoft account (Outlook, Microsoft 365).
    pub microsoft: Option<OAuthApp>,
    /// Slack app (PKCE, user scopes) for the owner's Slack workspaces.
    pub slack: Option<OAuthApp>,
    /// Profiles of the people the owner talks to (`people.rs`).
    #[serde(default)]
    pub people: PeopleConfig,
}

/// `[people]`: nightly profiles of the people the owner talks to most. Only people with enough
/// two-way conversation qualify; anyone else gets a profile only when the owner asks in Myna.
#[derive(Debug, Clone, Deserialize)]
#[serde(default)]
pub struct PeopleConfig {
    pub enabled: bool,
    /// Local hour (0–23, `timezone`) of the nightly update.
    pub hour: u32,
    /// Profiles written per night at most; the most active people go first.
    pub max_per_night: usize,
    /// Activity window in days.
    pub days: i64,
    /// Messages in the window (both sides) for a person to count as important.
    pub min_messages: usize,
    /// Of those, at least this many from the owner: newsletters and spam don't qualify.
    pub min_owner_messages: usize,
    /// New messages since the last update before a profile is rewritten.
    pub min_new_messages: usize,
    /// Provider and model for the profiles; missing = `default_provider` and its first model.
    pub provider: Option<String>,
    pub model: Option<String>,
}

impl Default for PeopleConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            hour: 3,
            max_per_night: 15,
            days: 30,
            min_messages: 10,
            min_owner_messages: 3,
            min_new_messages: 4,
            provider: None,
            model: None,
        }
    }
}

/// An OAuth client registered by whoever runs the service: Google "Desktop app" client, or a
/// Microsoft Entra app with the "Mobile and desktop applications" platform and the redirect URI
/// `http://localhost`, or a Slack app with PKCE turned on and the redirect URL
/// `http://localhost:53682/callback`. Myna signs in through a loopback redirect on the owner's machine.
#[derive(Debug, Clone, Deserialize)]
pub struct OAuthApp {
    pub client_id: String,
    /// Env var with the client secret: required by Google, unset for a Microsoft public client.
    pub client_secret_env: Option<String>,
    /// Microsoft only: `common` (default; work and personal accounts), `organizations`,
    /// `consumers` or a tenant id.
    pub tenant: Option<String>,
    /// Mobile Myna (it cannot listen on a loopback port): Google needs a separate client of type
    /// iOS (no secret; redirect `com.googleusercontent.apps.<id>:/oauth2redirect`), Microsoft uses
    /// `client_id` unless this is set.
    #[serde(default)]
    pub mobile_client_id: Option<String>,
    /// The app-scheme redirect mobile Myna signs in with. Google: derived from
    /// `mobile_client_id` when unset; Microsoft: required for mobile sign-in, e.g.
    /// `myna://oauth/microsoft` (registered on the Entra app as a mobile/desktop redirect URI).
    #[serde(default)]
    pub mobile_redirect_uri: Option<String>,
    /// Slack only: the loopback redirect registered on the app (Slack matches the port exactly);
    /// default `http://localhost:53682/callback`.
    #[serde(default)]
    pub redirect_uri: Option<String>,
}

impl OAuthApp {
    pub fn client_secret(&self) -> Option<String> {
        self.client_secret_env.as_deref().and_then(|env| std::env::var(env).ok()).filter(|s| !s.is_empty())
    }

    /// Client id and redirect URI for mobile sign-in, when configured.
    pub fn mobile(&self, google: bool) -> Option<(String, String)> {
        let nonempty = |v: &Option<String>| v.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned);
        if google {
            let client = nonempty(&self.mobile_client_id)?;
            let redirect = nonempty(&self.mobile_redirect_uri).unwrap_or_else(|| {
                let prefix = client.trim_end_matches(".apps.googleusercontent.com");
                format!("com.googleusercontent.apps.{prefix}:/oauth2redirect")
            });
            Some((client, redirect))
        } else {
            let redirect = nonempty(&self.mobile_redirect_uri)?;
            Some((nonempty(&self.mobile_client_id).unwrap_or_else(|| self.client_id.clone()), redirect))
        }
    }

    pub fn tenant(&self) -> &str {
        self.tenant.as_deref().filter(|t| !t.is_empty()).unwrap_or("common")
    }
}

/// An OpenAI-compatible `/audio/transcriptions` endpoint (Whisper and alike).
#[derive(Debug, Clone, Deserialize)]
pub struct TranscriptionConfig {
    /// e.g. `https://llm.ai.e-infra.cz/v1`
    pub base_url: String,
    pub model: String,
    pub api_key_env: Option<String>,
    /// ISO 639-1 code; the model guesses when unset.
    pub language: Option<String>,
}

fn default_timezone() -> String {
    "Europe/Prague".into()
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum SearchConfig {
    /// A SearXNG instance with the JSON format enabled (`search.formats: [html, json]`).
    Searxng { url: String },
    /// Brave Search API; the key comes from the env var.
    Brave {
        #[serde(default = "default_brave_key_env")]
        api_key_env: String,
    },
}

fn default_brave_key_env() -> String {
    "BRAVE_API_KEY".into()
}

fn default_data_dir() -> std::path::PathBuf {
    "data".into()
}

#[derive(Debug, Clone, Deserialize)]
pub struct MatrixConfig {
    /// Client-server API base URL, e.g. `https://matrix.example.cz`.
    pub homeserver: String,
    /// The part after the colon in user ids, e.g. `example.cz`.
    pub server_name: String,
    /// The only user the agents obey.
    pub owner: String,
    /// Localpart of the manager account.
    #[serde(default = "default_manager")]
    pub manager: String,
    /// Env var with an access token of a Synapse admin (creates and deactivates agent accounts).
    #[serde(default = "default_admin_token_env")]
    pub admin_token_env: String,
}

fn default_manager() -> String {
    "myna-agents".into()
}

fn default_admin_token_env() -> String {
    "SYNAPSE_ADMIN_TOKEN".into()
}

impl MatrixConfig {
    pub fn user_id(&self, localpart: &str) -> String {
        format!("@{localpart}:{}", self.server_name)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ProviderKind {
    /// OpenAI-compatible chat completions (CERIT).
    Openai,
    /// Claude Messages API with a Console API key (billed per token).
    Anthropic,
    /// Claude Code CLI signed in with the owner's Claude subscription.
    ClaudeCode,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ProviderConfig {
    pub kind: ProviderKind,
    /// Shown in Myna next to the model picker.
    pub name: String,
    /// Where the data goes, shown to the owner ("Data odchází na: …").
    pub host: String,
    pub base_url: Option<String>,
    /// Name of the env var holding the API key; keys never live in the config file.
    /// Not used by `claude-code`, which reads `CLAUDE_CODE_OAUTH_TOKEN` itself.
    pub api_key_env: Option<String>,
    /// `claude-code`: path to the `claude` binary (default: `claude` on PATH).
    pub command: Option<String>,
    /// First one is the default for new agents.
    pub models: Vec<String>,
    /// Claude only: `low` … `max`.
    pub effort: Option<String>,
    /// The models take images. Default: yes for Claude, no for OpenAI-compatible providers (set it
    /// for a vision model).
    pub vision: Option<bool>,
}

impl ProviderConfig {
    pub fn sees_images(&self) -> bool {
        self.vision.unwrap_or(self.kind != ProviderKind::Openai)
    }
}

impl Config {
    pub fn load(path: &Path) -> anyhow::Result<Self> {
        let text = std::fs::read_to_string(path)
            .map_err(|e| anyhow::anyhow!("cannot read {}: {e}", path.display()))?;
        let config: Config = toml::from_str(&text)?;
        anyhow::ensure!(
            config.timezone.parse::<chrono_tz::Tz>().is_ok(),
            "timezone `{}` is not an IANA time zone",
            config.timezone
        );
        anyhow::ensure!(config.people.hour < 24, "[people] hour must be 0–23");
        anyhow::ensure!(
            config.providers.contains_key(&config.default_provider),
            "default_provider `{}` is not in [providers]",
            config.default_provider
        );
        for (id, p) in &config.providers {
            anyhow::ensure!(!p.models.is_empty(), "provider `{id}` lists no models");
            anyhow::ensure!(
                p.kind == ProviderKind::ClaudeCode || p.api_key_env.is_some(),
                "provider `{id}` needs api_key_env"
            );
        }
        Ok(config)
    }
}
