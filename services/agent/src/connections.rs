//! The owner's MCP connections: remote MCP servers (streamable HTTP) the agents may use as tools.
//!
//! Connections belong to the owner, not to one agent: Myna adds them in Settings → Propojení
//! (`mcp_add` control request) and each agent gets the ones switched on in its `tools`
//! (`mcp:<id>`). Myna runs the OAuth flow itself (loopback redirect on the owner's machine) and
//! hands the tokens over; the service only refreshes them. Stored in `data/connections.json`
//! (0600) with the last known tool list, so agents have their tools right after a restart.
//!
//! Client side of MCP 2025-06-18: `initialize` + `notifications/initialized`, `tools/list`,
//! `tools/call`; responses as JSON or as an SSE stream. No server-initiated requests.

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use crate::media::Image;

const PROTOCOL_VERSION: &str = "2025-06-18";
/// Refresh OAuth tokens this long before they expire.
const REFRESH_EARLY_MS: i64 = 60_000;
/// Text of one tool result handed to the model.
const RESULT_MAX: usize = 30_000;
const MAX_TOOL_PAGES: usize = 10;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Auth {
    None,
    /// A fixed token (API key) sent as `Authorization: Bearer`.
    Bearer { token: String },
    Oauth(OAuthTokens),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OAuthTokens {
    pub access_token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub refresh_token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at_ms: Option<i64>,
    pub token_endpoint: String,
    pub client_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client_secret: Option<String>,
    /// RFC 8707 resource indicator (the server URL), sent along with refreshes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resource: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteTool {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default)]
    pub description: String,
    pub input_schema: Value,
    /// `annotations.readOnlyHint`: runs without approval.
    #[serde(default)]
    pub read_only: bool,
    /// The owner lets it run without approval (set from `Stored::auto` when handed out).
    #[serde(skip)]
    pub auto: bool,
}

impl RemoteTool {
    pub fn label(&self) -> &str {
        self.title.as_deref().unwrap_or(&self.name)
    }

    pub fn needs_approval(&self) -> bool {
        !self.read_only && !self.auto
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Stored {
    id: String,
    name: String,
    url: String,
    auth: Auth,
    #[serde(default)]
    tools: Vec<RemoteTool>,
    /// Tools the owner lets run without approval (besides the read-only ones).
    #[serde(default)]
    auto: std::collections::BTreeSet<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Status {
    Connecting,
    Ok,
    /// The server refuses the credentials; the owner has to sign in again.
    Auth,
    Error,
}

impl Status {
    fn as_str(self) -> &'static str {
        match self {
            Status::Connecting => "connecting",
            Status::Ok => "ok",
            Status::Auth => "auth",
            Status::Error => "error",
        }
    }
}

/// The MCP session with one server (not persisted).
#[derive(Default)]
struct Session {
    initialized: bool,
    id: Option<String>,
    protocol: Option<String>,
}

struct Live {
    status: Status,
    error: Option<String>,
    session: Session,
}

impl Default for Live {
    fn default() -> Self {
        Self { status: Status::Connecting, error: None, session: Session::default() }
    }
}

/// One tool call's outcome, ready for the model.
pub struct CallOutput {
    pub text: String,
    pub images: Vec<Image>,
    pub is_error: bool,
}

#[derive(Debug, thiserror::Error)]
enum RpcError {
    #[error("the server refused the sign-in (401)")]
    Unauthorized,
    #[error("session expired")]
    SessionGone,
    #[error("{0}")]
    Other(String),
}

pub struct Connections {
    path: PathBuf,
    http: reqwest::Client,
    state: Mutex<BTreeMap<String, Stored>>,
    live: Mutex<HashMap<String, Live>>,
    next_id: AtomicU64,
    /// One OAuth refresh / session setup at a time (refresh tokens may rotate).
    setup: tokio::sync::Mutex<()>,
    /// Statuses or tool lists changed; the manager republishes the control room state.
    pub changed: tokio::sync::Notify,
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// `linear`, `notion-2`: short, safe in tool names.
fn slug(name: &str) -> String {
    let clean: String = name
        .to_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect::<String>()
        .split('-')
        .filter(|p| !p.is_empty())
        .collect::<Vec<_>>()
        .join("-");
    let short: String = clean.chars().take(16).collect();
    let short = short.trim_end_matches('-');
    if short.is_empty() { "mcp".into() } else { short.into() }
}

impl Connections {
    pub fn open(data_dir: &Path) -> anyhow::Result<Self> {
        std::fs::create_dir_all(data_dir)?;
        let path = data_dir.join("connections.json");
        let state: BTreeMap<String, Stored> = match std::fs::read_to_string(&path) {
            Ok(text) => serde_json::from_str(&text)?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => BTreeMap::new(),
            Err(e) => return Err(e.into()),
        };
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(90))
            .user_agent(concat!("myna-agent/", env!("CARGO_PKG_VERSION")))
            .build()?;
        Ok(Self {
            path,
            http,
            state: Mutex::new(state),
            live: Mutex::default(),
            next_id: AtomicU64::new(1),
            setup: tokio::sync::Mutex::new(()),
            changed: tokio::sync::Notify::new(),
        })
    }

    fn save(&self, state: &BTreeMap<String, Stored>) {
        let result = (|| -> anyhow::Result<()> {
            let tmp = self.path.with_extension("json.tmp");
            std::fs::write(&tmp, serde_json::to_vec_pretty(state)?)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600))?;
            }
            std::fs::rename(&tmp, &self.path)?;
            Ok(())
        })();
        if let Err(error) = result {
            tracing::error!(%error, "cannot save connections.json");
        }
    }

    fn get(&self, id: &str) -> Option<Stored> {
        self.state.lock().unwrap().get(id).cloned()
    }

    fn set_status(&self, id: &str, status: Status, error: Option<String>) {
        let mut live = self.live.lock().unwrap();
        let entry = live.entry(id.to_owned()).or_default();
        if entry.status != status || entry.error != error {
            entry.status = status;
            entry.error = error;
            self.changed.notify_one();
        }
    }

    /// For the control room state (no secrets).
    pub fn describe(&self) -> Value {
        let state = self.state.lock().unwrap();
        let live = self.live.lock().unwrap();
        let list: Vec<Value> = state
            .values()
            .map(|c| {
                let l = live.get(&c.id);
                let auth = match c.auth {
                    Auth::None => "none",
                    Auth::Bearer { .. } => "bearer",
                    Auth::Oauth(_) => "oauth",
                };
                json!({
                    "id": c.id,
                    "name": c.name,
                    "url": c.url,
                    "auth": auth,
                    "status": l.map_or(Status::Connecting, |l| l.status).as_str(),
                    "error": l.and_then(|l| l.error.clone()),
                    "tools": c.tools.iter().map(|t| json!({
                        "name": t.name,
                        "title": t.title,
                        "description": t.description.chars().take(300).collect::<String>(),
                        "read_only": t.read_only,
                        "auto": t.read_only || c.auto.contains(&t.name),
                    })).collect::<Vec<_>>(),
                })
            })
            .collect();
        Value::Array(list)
    }

    /// Name and tools of a usable connection (`None` when it does not exist).
    pub fn tools(&self, id: &str) -> Option<(String, Vec<RemoteTool>)> {
        self.state.lock().unwrap().get(id).map(|c| {
            let tools = c.tools.iter().cloned().map(|mut t| {
                t.auto = c.auto.contains(&t.name);
                t
            });
            (c.name.clone(), tools.collect())
        })
    }

    /// Lets a tool run without approval (or asks again).
    pub fn set_auto(&self, id: &str, tool: &str, auto: bool) -> anyhow::Result<()> {
        let mut state = self.state.lock().unwrap();
        let entry = state.get_mut(id).ok_or_else(|| anyhow::anyhow!("unknown connection `{id}`"))?;
        if auto {
            entry.auto.insert(tool.to_owned());
        } else {
            entry.auto.remove(tool);
        }
        self.save(&state);
        self.changed.notify_one();
        Ok(())
    }

    /// Status for prompts: `None` when it works, else why not.
    pub fn problem(&self, id: &str) -> Option<String> {
        if !self.state.lock().unwrap().contains_key(id) {
            return Some("not connected".into());
        }
        let live = self.live.lock().unwrap();
        match live.get(id).map(|l| l.status) {
            Some(Status::Auth) => Some("the sign-in expired".into()),
            _ => None,
        }
    }

    /// Checks the server, stores the connection, returns its id. With `replace`, the existing
    /// connection gets the new credentials and keeps its id (agents keep it switched on).
    pub async fn add(&self, name: &str, url: &str, auth: Auth, replace: Option<&str>) -> anyhow::Result<String> {
        let name = name.trim();
        let url = url.trim();
        anyhow::ensure!(url.starts_with("https://") || url.starts_with("http://"), "the address must start with https://");
        let name = if name.is_empty() {
            reqwest::Url::parse(url).ok().and_then(|u| u.host_str().map(str::to_owned)).unwrap_or_else(|| "MCP".into())
        } else {
            name.to_owned()
        };
        let (id, auto) = {
            let state = self.state.lock().unwrap();
            match replace {
                Some(id) => {
                    let old = state.get(id).ok_or_else(|| anyhow::anyhow!("unknown connection `{id}`"))?;
                    (id.to_owned(), old.auto.clone())
                }
                None => {
                    let base = slug(&name);
                    let id = (1..)
                        .map(|n| if n == 1 { base.clone() } else { format!("{base}-{n}") })
                        .find(|candidate| !state.contains_key(candidate))
                        .unwrap();
                    (id, Default::default())
                }
            }
        };
        let mut stored = Stored { id: id.clone(), name, url: url.to_owned(), auth, tools: Vec::new(), auto };
        let mut session = Session::default();
        stored.tools = self.list_tools(&mut stored, &mut session).await.map_err(|e| anyhow::anyhow!("{e}"))?;
        tracing::info!(id, tools = stored.tools.len(), "MCP connection added");
        {
            let mut state = self.state.lock().unwrap();
            state.insert(id.clone(), stored);
            self.save(&state);
        }
        self.live.lock().unwrap().insert(id.clone(), Live { status: Status::Ok, error: None, session });
        self.changed.notify_one();
        Ok(id)
    }

    pub async fn remove(&self, id: &str) -> anyhow::Result<()> {
        let removed = {
            let mut state = self.state.lock().unwrap();
            let removed = state.remove(id);
            self.save(&state);
            removed
        };
        anyhow::ensure!(removed.is_some(), "unknown connection `{id}`");
        let session = self.live.lock().unwrap().remove(id).map(|l| l.session);
        // Politely end the session; failures do not matter.
        if let (Some(stored), Some(Session { id: Some(session_id), .. })) = (removed, session) {
            let mut request = self.http.delete(&stored.url).header("Mcp-Session-Id", session_id);
            if let Some(token) = token_of(&stored.auth) {
                request = request.bearer_auth(token);
            }
            let _ = request.timeout(Duration::from_secs(5)).send().await;
        }
        self.changed.notify_one();
        Ok(())
    }

    /// Reconnects and reloads the tool list.
    pub async fn refresh(&self, id: &str) -> anyhow::Result<()> {
        let mut stored = self.get(id).ok_or_else(|| anyhow::anyhow!("unknown connection `{id}`"))?;
        self.set_status(id, Status::Connecting, None);
        let mut session = Session::default();
        match self.list_tools(&mut stored, &mut session).await {
            Ok(tools) => {
                {
                    let mut state = self.state.lock().unwrap();
                    if let Some(entry) = state.get_mut(id) {
                        entry.tools = tools;
                        if let Auth::Oauth(tokens) = &stored.auth {
                            entry.auth = Auth::Oauth(tokens.clone());
                        }
                    }
                    self.save(&state);
                }
                self.live.lock().unwrap().entry(id.to_owned()).or_default().session = session;
                self.set_status(id, Status::Ok, None);
                self.changed.notify_one();
                Ok(())
            }
            Err(error) => {
                let status = if matches!(error, RpcError::Unauthorized) { Status::Auth } else { Status::Error };
                self.set_status(id, status, Some(error.to_string()));
                Err(anyhow::anyhow!("{error}"))
            }
        }
    }

    /// At start: reconnects everything (failures only mark the connection).
    pub async fn refresh_all(&self) {
        let ids: Vec<String> = self.state.lock().unwrap().keys().cloned().collect();
        for id in ids {
            if let Err(error) = self.refresh(&id).await {
                tracing::warn!(%error, id, "MCP connection unavailable");
            }
        }
    }

    /// Calls one tool. `Err` = the call did not happen (network, auth); a tool error comes back as
    /// `Ok` with `is_error`.
    pub async fn call(&self, id: &str, tool: &str, arguments: &Value) -> Result<CallOutput, String> {
        let params = json!({ "name": tool, "arguments": arguments });
        let result = self.rpc(id, "tools/call", params).await.map_err(|e| e.to_string())?;
        Ok(call_output(&result))
    }

    /// A request on the live session; sets the session up first and once more when it expired.
    async fn rpc(&self, id: &str, method: &str, params: Value) -> Result<Value, RpcError> {
        for attempt in 0..2 {
            let mut stored = self.get(id).ok_or_else(|| RpcError::Other(format!("unknown connection `{id}`")))?;
            let (session_id, protocol, ready) = {
                let live = self.live.lock().unwrap();
                let s = live.get(id).map(|l| &l.session);
                (s.and_then(|s| s.id.clone()), s.and_then(|s| s.protocol.clone()), s.is_some_and(|s| s.initialized))
            };
            let (session_id, protocol) = if ready {
                (session_id, protocol)
            } else {
                let _guard = self.setup.lock().await;
                let mut session = Session::default();
                if let Err(error) = self.initialize(&mut stored, &mut session).await {
                    self.mark_failure(id, &error);
                    return Err(error);
                }
                let out = (session.id.clone(), session.protocol.clone());
                self.live.lock().unwrap().entry(id.to_owned()).or_default().session = session;
                out
            };
            let body = json!({ "jsonrpc": "2.0", "id": self.next_id.fetch_add(1, Ordering::Relaxed), "method": method, "params": params });
            match self.authorized_post(&mut stored, session_id.as_deref(), protocol.as_deref(), &body).await {
                Ok((reply, _)) => {
                    self.set_status(id, Status::Ok, None);
                    return reply_result(reply);
                }
                Err(RpcError::SessionGone) if attempt == 0 => {
                    self.live.lock().unwrap().entry(id.to_owned()).or_default().session = Session::default();
                }
                Err(error) => {
                    self.mark_failure(id, &error);
                    return Err(error);
                }
            }
        }
        Err(RpcError::Other("the server keeps dropping the session".into()))
    }

    fn mark_failure(&self, id: &str, error: &RpcError) {
        match error {
            RpcError::Unauthorized => self.set_status(id, Status::Auth, Some(error.to_string())),
            RpcError::Other(text) => self.set_status(id, Status::Error, Some(text.clone())),
            RpcError::SessionGone => {}
        }
    }

    async fn initialize(&self, stored: &mut Stored, session: &mut Session) -> Result<(), RpcError> {
        let body = json!({
            "jsonrpc": "2.0",
            "id": self.next_id.fetch_add(1, Ordering::Relaxed),
            "method": "initialize",
            "params": {
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": { "name": "myna-agent", "title": "Myna Agents", "version": env!("CARGO_PKG_VERSION") },
            },
        });
        let (reply, session_id) = self.authorized_post(stored, None, None, &body).await?;
        let result = reply_result(reply)?;
        session.id = session_id;
        session.protocol = result["protocolVersion"].as_str().map(str::to_owned);
        let note = json!({ "jsonrpc": "2.0", "method": "notifications/initialized" });
        self.authorized_post(stored, session.id.as_deref(), session.protocol.as_deref(), &note).await?;
        session.initialized = true;
        Ok(())
    }

    async fn list_tools(&self, stored: &mut Stored, session: &mut Session) -> Result<Vec<RemoteTool>, RpcError> {
        let _guard = self.setup.lock().await;
        self.initialize(stored, session).await?;
        let mut tools = Vec::new();
        let mut cursor: Option<String> = None;
        for _ in 0..MAX_TOOL_PAGES {
            let params = match &cursor {
                Some(c) => json!({ "cursor": c }),
                None => json!({}),
            };
            let body = json!({ "jsonrpc": "2.0", "id": self.next_id.fetch_add(1, Ordering::Relaxed), "method": "tools/list", "params": params });
            let (reply, _) = self.authorized_post(stored, session.id.as_deref(), session.protocol.as_deref(), &body).await?;
            let result = reply_result(reply)?;
            for tool in result["tools"].as_array().into_iter().flatten() {
                let Some(name) = tool["name"].as_str() else { continue };
                let mut schema = tool["inputSchema"].clone();
                if !schema.is_object() {
                    schema = json!({ "type": "object", "properties": {} });
                }
                tools.push(RemoteTool {
                    name: name.to_owned(),
                    title: tool["title"]
                        .as_str()
                        .or_else(|| tool["annotations"]["title"].as_str())
                        .map(str::to_owned),
                    description: tool["description"].as_str().unwrap_or_default().to_owned(),
                    input_schema: schema,
                    read_only: tool["annotations"]["readOnlyHint"].as_bool().unwrap_or(false),
                    auto: false,
                });
            }
            cursor = result["nextCursor"].as_str().filter(|c| !c.is_empty()).map(str::to_owned);
            if cursor.is_none() {
                break;
            }
        }
        Ok(tools)
    }

    /// POST with credentials; an expired OAuth token is refreshed and the request sent once more.
    /// Fresh tokens are written back into `stored` and the store.
    async fn authorized_post(
        &self,
        stored: &mut Stored,
        session: Option<&str>,
        protocol: Option<&str>,
        body: &Value,
    ) -> Result<(Option<Value>, Option<String>), RpcError> {
        if let Auth::Oauth(tokens) = &stored.auth
            && tokens.expires_at_ms.is_some_and(|at| at - REFRESH_EARLY_MS < now_ms()) && tokens.refresh_token.is_some() {
                self.refresh_tokens(stored).await?;
            }
        match self.post(stored, session, protocol, body).await {
            Err(RpcError::Unauthorized) if matches!(&stored.auth, Auth::Oauth(t) if t.refresh_token.is_some()) => {
                self.refresh_tokens(stored).await?;
                self.post(stored, session, protocol, body).await
            }
            other => other,
        }
    }

    async fn refresh_tokens(&self, stored: &mut Stored) -> Result<(), RpcError> {
        // Another call may have refreshed meanwhile (refresh tokens can be single-use).
        if let Some(Stored { auth: Auth::Oauth(current), .. }) = self.get(&stored.id)
            && let Auth::Oauth(mine) = &stored.auth
                && current.access_token != mine.access_token {
                    stored.auth = Auth::Oauth(current);
                    return Ok(());
                }
        let Auth::Oauth(tokens) = &stored.auth else { return Ok(()) };
        let Some(refresh_token) = tokens.refresh_token.clone() else { return Err(RpcError::Unauthorized) };
        let mut form = vec![
            ("grant_type", "refresh_token".to_owned()),
            ("refresh_token", refresh_token.clone()),
            ("client_id", tokens.client_id.clone()),
        ];
        if let Some(secret) = &tokens.client_secret {
            form.push(("client_secret", secret.clone()));
        }
        if let Some(resource) = &tokens.resource {
            form.push(("resource", resource.clone()));
        }
        let response = self
            .http
            .post(&tokens.token_endpoint)
            .header("Accept", "application/json")
            .form(&form)
            .send()
            .await
            .map_err(|e| RpcError::Other(format!("token refresh failed: {e}")))?;
        if response.status().is_client_error() {
            tracing::warn!(id = stored.id, status = %response.status(), "OAuth refresh refused");
            return Err(RpcError::Unauthorized);
        }
        let value: Value = response
            .error_for_status()
            .map_err(|e| RpcError::Other(format!("token refresh failed: {e}")))?
            .json()
            .await
            .map_err(|e| RpcError::Other(format!("token refresh failed: {e}")))?;
        let access = value["access_token"].as_str().ok_or(RpcError::Unauthorized)?;
        let mut fresh = tokens.clone();
        fresh.access_token = access.to_owned();
        fresh.refresh_token = value["refresh_token"].as_str().map(str::to_owned).or(Some(refresh_token));
        fresh.expires_at_ms = value["expires_in"].as_i64().map(|s| now_ms() + s * 1000);
        stored.auth = Auth::Oauth(fresh.clone());
        let mut state = self.state.lock().unwrap();
        if let Some(entry) = state.get_mut(&stored.id) {
            entry.auth = Auth::Oauth(fresh);
            self.save(&state);
        }
        tracing::info!(id = stored.id, "OAuth token refreshed");
        Ok(())
    }

    /// One JSON-RPC message. Returns the reply (none for notifications) and the session id the
    /// server assigned.
    async fn post(
        &self,
        stored: &Stored,
        session: Option<&str>,
        protocol: Option<&str>,
        body: &Value,
    ) -> Result<(Option<Value>, Option<String>), RpcError> {
        let mut request = self
            .http
            .post(&stored.url)
            .header("Accept", "application/json, text/event-stream")
            .json(body);
        if let Some(token) = token_of(&stored.auth) {
            request = request.bearer_auth(token);
        }
        if let Some(session) = session {
            request = request.header("Mcp-Session-Id", session);
        }
        if let Some(protocol) = protocol {
            request = request.header("MCP-Protocol-Version", protocol);
        }
        let response = request.send().await.map_err(|e| RpcError::Other(format!("cannot reach the server: {e}")))?;
        let status = response.status();
        if status == reqwest::StatusCode::UNAUTHORIZED || status == reqwest::StatusCode::FORBIDDEN {
            return Err(RpcError::Unauthorized);
        }
        if status == reqwest::StatusCode::NOT_FOUND && session.is_some() {
            return Err(RpcError::SessionGone);
        }
        if !status.is_success() {
            let text = response.text().await.unwrap_or_default();
            let text: String = text.chars().take(200).collect();
            return Err(RpcError::Other(format!("server answered {status}: {text}")));
        }
        let session_id =
            response.headers().get("mcp-session-id").and_then(|v| v.to_str().ok()).map(str::to_owned);
        if status == reqwest::StatusCode::ACCEPTED || body.get("id").is_none() {
            return Ok((None, session_id));
        }
        let is_sse = response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.starts_with("text/event-stream"));
        let text = response.text().await.map_err(|e| RpcError::Other(format!("reading the answer failed: {e}")))?;
        let id = &body["id"];
        let reply = if is_sse {
            sse_messages(&text).into_iter().find(|m| &m["id"] == id && (m.get("result").is_some() || m.get("error").is_some()))
        } else {
            match serde_json::from_str::<Value>(&text) {
                Ok(Value::Array(batch)) => batch.into_iter().find(|m| &m["id"] == id),
                Ok(single) => Some(single),
                Err(e) => return Err(RpcError::Other(format!("unreadable answer: {e}"))),
            }
        };
        match reply {
            Some(reply) => Ok((Some(reply), session_id)),
            None => Err(RpcError::Other("the server sent no answer".into())),
        }
    }
}

fn token_of(auth: &Auth) -> Option<&str> {
    match auth {
        Auth::None => None,
        Auth::Bearer { token } => Some(token),
        Auth::Oauth(tokens) => Some(&tokens.access_token),
    }
}

fn reply_result(reply: Option<Value>) -> Result<Value, RpcError> {
    let reply = reply.ok_or_else(|| RpcError::Other("the server sent no answer".into()))?;
    if let Some(error) = reply.get("error") {
        let message = error["message"].as_str().unwrap_or("unknown error");
        return Err(RpcError::Other(format!("server error: {message}")));
    }
    Ok(reply.get("result").cloned().unwrap_or(Value::Null))
}

/// JSON messages in an SSE body (`data:` lines of each event, joined).
fn sse_messages(text: &str) -> Vec<Value> {
    let mut out = Vec::new();
    for event in text.replace("\r\n", "\n").split("\n\n") {
        let data: Vec<&str> = event
            .lines()
            .filter_map(|line| line.strip_prefix("data:"))
            .map(|d| d.strip_prefix(' ').unwrap_or(d))
            .collect();
        if data.is_empty() {
            continue;
        }
        if let Ok(value) = serde_json::from_str::<Value>(&data.join("\n")) {
            out.push(value);
        }
    }
    out
}

/// `tools/call` result → text (and pictures) for the model.
fn call_output(result: &Value) -> CallOutput {
    let mut parts = Vec::new();
    let mut images = Vec::new();
    for item in result["content"].as_array().into_iter().flatten() {
        match item["type"].as_str() {
            Some("text") => parts.push(item["text"].as_str().unwrap_or_default().to_owned()),
            Some("image") => {
                if let (Some(data), Some(mime)) = (item["data"].as_str(), item["mimeType"].as_str()) {
                    images.push(Image { media_type: mime.to_owned(), data: data.to_owned() });
                }
            }
            Some("resource") => {
                let resource = &item["resource"];
                match resource["text"].as_str() {
                    Some(text) => parts.push(text.to_owned()),
                    None => parts.push(format!("[resource {}]", resource["uri"].as_str().unwrap_or("?"))),
                }
            }
            Some("resource_link") => parts.push(format!(
                "[link: {} {}]",
                item["name"].as_str().unwrap_or_default(),
                item["uri"].as_str().unwrap_or_default()
            )),
            Some(other) => parts.push(format!("[{other} content]")),
            None => {}
        }
    }
    if parts.is_empty()
        && let Some(structured) = result.get("structuredContent").filter(|v| !v.is_null()) {
            parts.push(structured.to_string());
        }
    let text = crate::tools::clip(&parts.join("\n"), RESULT_MAX);
    CallOutput { text, images, is_error: result["isError"].as_bool().unwrap_or(false) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slugs_are_short_and_safe() {
        assert_eq!(slug("Linear"), "linear");
        assert_eq!(slug("Můj Notion!"), "m-j-notion");
        assert_eq!(slug("   "), "mcp");
        assert_eq!(slug("a-very-long-server-name-here").len(), 16);
    }

    #[test]
    fn reads_sse_bodies() {
        let body = "event: message\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"ping\"}\n\nevent: message\r\ndata: {\"jsonrpc\":\"2.0\",\"id\":3,\"result\":{}}\r\n\r\n";
        let messages = sse_messages(body);
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[1]["id"], 3);
    }

    #[test]
    fn tool_results_become_text() {
        let out = call_output(&json!({
            "content": [{ "type": "text", "text": "hello" }, { "type": "resource_link", "name": "doc", "uri": "https://x" }],
            "isError": true
        }));
        assert!(out.is_error);
        assert_eq!(out.text, "hello\n[link: doc https://x]");
    }
}
