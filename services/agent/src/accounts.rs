//! The owner's Google, Microsoft and Slack accounts (Gmail + Google Calendar, Outlook / Microsoft
//! 365, Slack workspaces).
//!
//! The OAuth apps belong to whoever runs the service (`[google]` / `[microsoft]` / `[slack]` in agent.toml,
//! secrets in env vars), so Myna ships no client ids. The flow:
//!
//! 1. Myna opens a loopback listener on the owner's machine (`http://127.0.0.1:<port>/`) and sends
//!    `oauth_start { provider, redirect_uri }`. The service makes the PKCE verifier and `state`,
//!    keeps them in memory and answers with the authorization URL.
//! 2. Myna opens the URL in the browser; the provider redirects to the loopback with `code`.
//! 3. Myna sends `oauth_finish { state, code }`; the service redeems the code with its client
//!    secret and the verifier (the code alone is useless), reads the account's address and keeps
//!    the tokens in `data/accounts.json` (0600). Access tokens are refreshed here on demand.
//!
//! Any number of accounts per provider, told apart by their address (`id` = `google:me@gmail.com`;
//! Slack: the workspace, `slack:firma.slack.com`).
//! Signing in with an address that is already there replaces its tokens. Agents may be limited to
//! some of them (`accounts` in `app.myna.agent.config`, ids; missing = all). When a refresh token
//! stops working (revoked, expired) the account is marked `reauth` and Myna offers to sign in again.
//!
//! Slack differs: a PKCE app (public client, no secret) with user scopes only, a fixed loopback
//! redirect (Slack matches the port; `redirect_uri` in `[slack]`, published in the control room
//! so Myna listens there), errors as `{ "ok": false }` with HTTP 200, the user token under
//! `authed_user`, and it never expires unless token rotation is on for the app.

use anyhow::{Context, bail};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use crate::config::OAuthApp;
use crate::store::random_secret;

/// Refresh access tokens this long before they expire.
const REFRESH_EARLY_MS: i64 = 120_000;
/// How long a started sign-in waits for `oauth_finish`.
const PENDING_TTL: Duration = Duration::from_secs(15 * 60);

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Provider {
    Google,
    Microsoft,
    Slack,
}

/// Where Myna listens for the Slack redirect unless `[slack] redirect_uri` says otherwise.
pub const SLACK_REDIRECT: &str = "http://localhost:53682/callback";

impl Provider {
    pub const ALL: [Provider; 3] = [Provider::Google, Provider::Microsoft, Provider::Slack];

    pub fn parse(id: &str) -> anyhow::Result<Self> {
        match id {
            "google" => Ok(Self::Google),
            "microsoft" => Ok(Self::Microsoft),
            "slack" => Ok(Self::Slack),
            other => bail!("unknown account provider `{other}`"),
        }
    }

    pub fn id(self) -> &'static str {
        match self {
            Self::Google => "google",
            Self::Microsoft => "microsoft",
            Self::Slack => "slack",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Google => "Google",
            Self::Microsoft => "Microsoft",
            Self::Slack => "Slack",
        }
    }

    /// Gmail read + send, Google Calendar; Outlook mail read + send, Outlook calendar; Slack (user
    /// token): conversations, history, people, search, posting as the owner.
    fn scopes(self) -> &'static [&'static str] {
        match self {
            Self::Google => &[
                "openid",
                "email",
                "profile",
                "https://www.googleapis.com/auth/gmail.readonly",
                "https://www.googleapis.com/auth/gmail.send",
                "https://www.googleapis.com/auth/calendar",
            ],
            Self::Microsoft => &[
                "openid",
                "email",
                "profile",
                "offline_access",
                "User.Read",
                "Mail.Read",
                "Mail.Send",
                "Calendars.ReadWrite",
            ],
            Self::Slack => &[
                "channels:read",
                "channels:history",
                "groups:read",
                "groups:history",
                "im:read",
                "im:history",
                "mpim:read",
                "mpim:history",
                "users:read",
                "search:read",
                "chat:write",
            ],
        }
    }

    fn authorize_url(self, app: &OAuthApp) -> String {
        match self {
            Self::Google => "https://accounts.google.com/o/oauth2/v2/auth".into(),
            Self::Microsoft => format!("https://login.microsoftonline.com/{}/oauth2/v2.0/authorize", app.tenant()),
            Self::Slack => "https://slack.com/oauth/v2/authorize".into(),
        }
    }

    fn token_url(self, app: &OAuthApp) -> String {
        match self {
            Self::Google => "https://oauth2.googleapis.com/token".into(),
            Self::Microsoft => format!("https://login.microsoftonline.com/{}/oauth2/v2.0/token", app.tenant()),
            Self::Slack => "https://slack.com/api/oauth.v2.access".into(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Stored {
    provider: Provider,
    email: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    name: Option<String>,
    /// Scopes the owner actually granted (Google lets them untick some).
    #[serde(default)]
    scopes: Vec<String>,
    refresh_token: String,
    #[serde(default)]
    access_token: String,
    #[serde(default)]
    expires_at_ms: i64,
    /// The refresh token stopped working; the owner has to sign in again.
    #[serde(default)]
    reauth: bool,
    connected_at_ms: i64,
    /// Signed in from mobile Myna: tokens belong to the app's mobile client (no secret).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    mobile_client_id: Option<String>,
    /// Slack: the workspace and the owner's user in it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    team_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    user_id: Option<String>,
}

struct Pending {
    provider: Provider,
    verifier: String,
    redirect_uri: String,
    /// `Some` for a mobile sign-in (public client, no secret).
    mobile_client_id: Option<String>,
    created: Instant,
}

#[derive(Default, Deserialize)]
struct TokenResponse {
    access_token: String,
    #[serde(default)]
    refresh_token: Option<String>,
    #[serde(default)]
    expires_in: Option<i64>,
    #[serde(default)]
    scope: Option<String>,
}

impl Stored {
    fn id(&self) -> String {
        account_id(self.provider, &self.email)
    }
}

/// `google:me@gmail.com`: stable across sign-ins, used in agent configs and control requests.
pub fn account_id(provider: Provider, email: &str) -> String {
    format!("{}:{}", provider.id(), email.trim().to_lowercase())
}

/// `data/accounts.json`.
#[derive(Default, Serialize, Deserialize)]
struct File {
    accounts: Vec<Stored>,
}

impl File {
    /// Reads the file; the first version kept one account per provider (`{ "google": {…} }`).
    fn parse(text: &str) -> anyhow::Result<Self> {
        let value: Value = serde_json::from_str(text)?;
        if value.get("accounts").is_some_and(Value::is_array) {
            return Ok(serde_json::from_value(value)?);
        }
        let mut accounts = Vec::new();
        for (provider, mut account) in serde_json::from_value::<BTreeMap<String, Value>>(value)? {
            account["provider"] = json!(provider);
            accounts.push(serde_json::from_value(account)?);
        }
        Ok(Self { accounts })
    }
}

/// A signed-in account, as tools see it.
#[derive(Debug, Clone)]
pub struct AccountInfo {
    pub id: String,
    #[allow(dead_code)]
    pub provider: Provider,
    /// Slack: the workspace's domain (`firma.slack.com`).
    pub email: String,
    /// Slack: the workspace's name.
    pub name: Option<String>,
    pub scopes: Vec<String>,
    pub reauth: bool,
    /// Slack: the owner's user id in the workspace.
    pub user_id: Option<String>,
}

pub struct Accounts {
    path: PathBuf,
    http: reqwest::Client,
    google: Option<OAuthApp>,
    microsoft: Option<OAuthApp>,
    slack: Option<OAuthApp>,
    state: Mutex<Vec<Stored>>,
    pending: Mutex<HashMap<String, Pending>>,
    /// One refresh at a time (Microsoft rotates refresh tokens).
    refresh: tokio::sync::Mutex<()>,
    /// An account was added, removed or needs a new sign-in; the manager republishes.
    pub changed: tokio::sync::Notify,
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// Access tokens without `expires_in` (Slack without token rotation) never expire.
fn expiry(expires_in: Option<i64>) -> i64 {
    match expires_in {
        Some(seconds) => now_ms() + seconds * 1000,
        None => i64::MAX / 2,
    }
}

/// Slack answers `{ ok, error }` with HTTP 200; the user token sits under `authed_user` after a
/// sign-in and at the top after a refresh. Scopes are comma separated.
fn slack_tokens(body: &str) -> Result<TokenResponse, (String, String)> {
    let value: Value = serde_json::from_str(body).map_err(|e| (String::new(), format!("unexpected Slack answer: {e}")))?;
    if value["ok"].as_bool() != Some(true) {
        let code = value["error"].as_str().unwrap_or("unknown_error").to_owned();
        return Err((code.clone(), code));
    }
    let source = if value["authed_user"]["access_token"].is_string() { &value["authed_user"] } else { &value };
    let str = |key: &str| source[key].as_str().filter(|s| !s.is_empty()).map(str::to_owned);
    Ok(TokenResponse {
        access_token: str("access_token").ok_or((String::new(), "Slack returned no user token".to_owned()))?,
        refresh_token: str("refresh_token"),
        expires_in: source["expires_in"].as_i64(),
        scope: str("scope").map(|s| s.replace(',', " ")),
    })
}

/// The provider's own error text (`error_description`, `error`) or the HTTP status.
fn oauth_error(status: reqwest::StatusCode, body: &str) -> (String, String) {
    let value: Value = serde_json::from_str(body).unwrap_or(Value::Null);
    let code = value["error"].as_str().unwrap_or_default().to_owned();
    let text = value["error_description"]
        .as_str()
        .map(|s| s.lines().next().unwrap_or(s).to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| if code.is_empty() { format!("HTTP {status}") } else { code.clone() });
    (code, text)
}

impl Accounts {
    pub fn open(
        data_dir: &Path,
        google: Option<OAuthApp>,
        microsoft: Option<OAuthApp>,
        slack: Option<OAuthApp>,
    ) -> anyhow::Result<Self> {
        let path = data_dir.join("accounts.json");
        let state = match std::fs::read_to_string(&path) {
            Ok(text) => File::parse(&text).with_context(|| format!("cannot read {}", path.display()))?.accounts,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(e) => return Err(e.into()),
        };
        for (provider, app) in [("google", &google), ("microsoft", &microsoft)] {
            if let Some(app) = app
                && let Some(env) = &app.client_secret_env
                    && std::env::var(env).map(|v| v.is_empty()).unwrap_or(true) {
                        tracing::warn!(provider, env, "OAuth client secret env var is not set");
                    }
        }
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(30))
            .user_agent(concat!("myna-agent/", env!("CARGO_PKG_VERSION")))
            .build()?;
        Ok(Self {
            path,
            http,
            google,
            microsoft,
            slack,
            state: Mutex::new(state),
            pending: Mutex::default(),
            refresh: tokio::sync::Mutex::new(()),
            changed: tokio::sync::Notify::new(),
        })
    }

    fn app(&self, provider: Provider) -> Option<&OAuthApp> {
        match provider {
            Provider::Google => self.google.as_ref(),
            Provider::Microsoft => self.microsoft.as_ref(),
            Provider::Slack => self.slack.as_ref(),
        }
    }

    /// The one loopback redirect a provider accepts (Slack), which Myna then listens on.
    fn fixed_redirect(&self, provider: Provider) -> Option<String> {
        match provider {
            Provider::Slack => Some(
                self.slack
                    .as_ref()
                    .and_then(|app| app.redirect_uri.clone())
                    .filter(|r| !r.trim().is_empty())
                    .unwrap_or_else(|| SLACK_REDIRECT.to_owned()),
            ),
            _ => None,
        }
    }

    /// Mobile sign-in (an app-scheme redirect); not for Slack yet.
    fn mobile(&self, provider: Provider) -> Option<(String, String)> {
        match provider {
            Provider::Slack => None,
            _ => self.app(provider)?.mobile(provider == Provider::Google),
        }
    }

    fn require_app(&self, provider: Provider) -> anyhow::Result<&OAuthApp> {
        self.app(provider).with_context(|| {
            format!("the agent service has no [{}] app in agent.toml (see agent.example.toml)", provider.id())
        })
    }

    fn save(&self, state: &[Stored]) {
        let result = (|| -> anyhow::Result<()> {
            let tmp = self.path.with_extension("json.tmp");
            std::fs::write(&tmp, serde_json::to_vec_pretty(&json!({ "accounts": state }))?)?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600))?;
            }
            std::fs::rename(&tmp, &self.path)?;
            Ok(())
        })();
        if let Err(error) = result {
            tracing::error!(%error, "cannot save accounts.json");
        }
    }

    /// For the control room state: per provider whether the service has an app for it and which
    /// accounts are signed in (`account` = the first one, for clients from before several
    /// accounts). Never any token.
    pub fn describe(&self) -> Value {
        let state = self.state.lock().unwrap();
        let mut out = serde_json::Map::new();
        for provider in Provider::ALL {
            let accounts: Vec<Value> = state
                .iter()
                .filter(|a| a.provider == provider)
                .map(|a| {
                    json!({
                        "id": a.id(),
                        "email": a.email,
                        "name": a.name,
                        "scopes": a.scopes,
                        "status": if a.reauth { "reauth" } else { "ok" },
                        "connected_at": a.connected_at_ms,
                    })
                })
                .collect();
            // Mobile Myna signs in with this redirect (an app scheme) when the app has one.
            let mobile_redirect = self.mobile(provider).map(|(_, r)| r);
            out.insert(
                provider.id().into(),
                json!({
                    "configured": self.app(provider).is_some(),
                    "mobile_redirect": mobile_redirect,
                    "redirect": self.fixed_redirect(provider),
                    "account": accounts.first(),
                    "accounts": accounts,
                }),
            );
        }
        Value::Object(out)
    }

    /// The provider's accounts an agent may use (`allowed`: ids from its config, `None` = all),
    /// also those that need a new sign-in (tools then fail with a clear error).
    pub fn accounts(&self, provider: Provider, allowed: Option<&[String]>) -> Vec<AccountInfo> {
        self.state
            .lock()
            .unwrap()
            .iter()
            .filter(|a| a.provider == provider && allowed.is_none_or(|ids| ids.contains(&a.id())))
            .map(|a| AccountInfo {
                id: a.id(),
                provider: a.provider,
                email: a.email.clone(),
                name: a.name.clone(),
                scopes: a.scopes.clone(),
                reauth: a.reauth,
                user_id: a.user_id.clone(),
            })
            .collect()
    }

    /// The stored account by id or by address (`me@gmail.com`).
    fn find<'a>(state: &'a [Stored], provider: Provider, account: &str) -> Option<&'a Stored> {
        let id = if account.contains(':') { account.to_lowercase() } else { account_id(provider, account) };
        state.iter().find(|a| a.provider == provider && a.id() == id)
    }

    /// Step 1: the authorization URL for Myna to open. `redirect_uri` is a loopback address
    /// (desktop: Google "Desktop app" and Microsoft "Mobile and desktop" clients accept any port
    /// there) or exactly the app-scheme redirect of the mobile client (`OAuthApp::mobile`).
    /// `login_hint`: the address to sign in again (preselected in the provider's account picker).
    pub fn start(&self, provider: Provider, redirect_uri: &str, login_hint: Option<&str>) -> anyhow::Result<(String, String)> {
        let app = self.require_app(provider)?;
        let redirect = reqwest::Url::parse(redirect_uri).context("invalid redirect_uri")?;
        let loopback = redirect.scheme() == "http" && matches!(redirect.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"));
        if let Some(fixed) = self.fixed_redirect(provider)
            && redirect_uri != fixed
        {
            bail!("{} signs in only through {fixed} (update Myna)", provider.label());
        }
        let mobile_client_id = if loopback {
            None
        } else {
            match self.mobile(provider) {
                Some((client, allowed)) if allowed == redirect_uri => Some(client),
                Some(_) => bail!("redirect_uri must be a loopback address or the mobile redirect from agent.toml"),
                None => bail!(
                    "mobile sign-in is not set up: add mobile_{} to [{}] in agent.toml",
                    if provider == Provider::Google { "client_id" } else { "redirect_uri" },
                    provider.id()
                ),
            }
        };
        let client_id = mobile_client_id.clone().unwrap_or_else(|| app.client_id.clone());
        let verifier = random_secret(64);
        let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
        let state = random_secret(32);

        let mut url = reqwest::Url::parse(&provider.authorize_url(app))?;
        {
            let mut q = url.query_pairs_mut();
            q.append_pair("client_id", &client_id).append_pair("redirect_uri", redirect_uri);
            if provider == Provider::Slack {
                // A user token only: PKCE (desktop) redirects cannot ask for bot scopes.
                q.append_pair("user_scope", &provider.scopes().join(","));
            } else {
                q.append_pair("response_type", "code").append_pair("scope", &provider.scopes().join(" "));
            }
            q.append_pair("state", &state)
                .append_pair("code_challenge", &challenge)
                .append_pair("code_challenge_method", "S256");
            match provider {
                // `offline` + `consent`: Google hands out a refresh token only on a consent screen;
                // `select_account` so another account can be added while one is signed in.
                Provider::Google => {
                    q.append_pair("access_type", "offline")
                        .append_pair("prompt", "select_account consent")
                        .append_pair("include_granted_scopes", "true");
                }
                Provider::Microsoft => {
                    q.append_pair("prompt", "select_account").append_pair("response_mode", "query");
                }
                Provider::Slack => {}
            }
            if let Some(hint) = login_hint.map(str::trim).filter(|h| !h.is_empty()) {
                if provider == Provider::Slack {
                    // Signing in to a known workspace again: preselect it.
                    let state = self.state.lock().unwrap();
                    if let Some(team) = Self::find(&state, provider, hint).and_then(|a| a.team_id.clone()) {
                        q.append_pair("team", &team);
                    }
                } else {
                    q.append_pair("login_hint", hint);
                }
            }
        }

        let mut pending = self.pending.lock().unwrap();
        pending.retain(|_, p| p.created.elapsed() < PENDING_TTL);
        pending.insert(
            state.clone(),
            Pending { provider, verifier, redirect_uri: redirect_uri.to_owned(), mobile_client_id, created: Instant::now() },
        );
        Ok((url.into(), state))
    }

    /// Step 3: redeems the code and stores the account (replacing the tokens of the same address).
    /// Returns the provider, the account id and the address.
    pub async fn finish(&self, state: &str, code: &str) -> anyhow::Result<(Provider, String, String)> {
        let pending = self
            .pending
            .lock()
            .unwrap()
            .remove(state)
            .filter(|p| p.created.elapsed() < PENDING_TTL)
            .context("the sign-in expired or was already used; start again")?;
        let provider = pending.provider;
        let app = self.require_app(provider)?;

        let mut form = vec![
            ("grant_type", "authorization_code".to_owned()),
            ("code", code.to_owned()),
            ("redirect_uri", pending.redirect_uri.clone()),
            ("code_verifier", pending.verifier.clone()),
            ("client_id", pending.mobile_client_id.clone().unwrap_or_else(|| app.client_id.clone())),
        ];
        if let (None, Some(secret)) = (&pending.mobile_client_id, app.client_secret()) {
            form.push(("client_secret", secret));
        }
        if provider == Provider::Microsoft {
            form.push(("scope", provider.scopes().join(" ")));
        }
        let tokens = self.token_request(provider, app, &form).await.map_err(|(_, text)| anyhow::anyhow!(text))?;
        // Slack user tokens do not expire unless the app turned token rotation on.
        let refresh_token = match (tokens.refresh_token.clone(), provider) {
            (Some(token), _) => token,
            (None, Provider::Slack) if tokens.expires_in.is_none() => String::new(),
            (None, _) => bail!(
                "{} did not return a refresh token; remove Myna's access in the account settings and try again",
                provider.label()
            ),
        };
        let scopes: Vec<String> = match &tokens.scope {
            Some(s) => s.split_whitespace().map(str::to_owned).collect(),
            None => provider.scopes().iter().map(|s| (*s).to_owned()).collect(),
        };
        let me = self.whoami(provider, &tokens.access_token).await?;
        let (email, name) = (me.email, me.name);

        let account = Stored {
            provider,
            email: email.clone(),
            name,
            scopes,
            refresh_token,
            access_token: tokens.access_token,
            expires_at_ms: expiry(tokens.expires_in),
            reauth: false,
            connected_at_ms: now_ms(),
            mobile_client_id: pending.mobile_client_id,
            team_id: me.team_id,
            user_id: me.user_id,
        };
        let id = account.id();
        {
            let mut state = self.state.lock().unwrap();
            // Slack: the same workspace even if its address changed.
            let same = |a: &Stored| a.id() == id || (a.team_id.is_some() && a.team_id == account.team_id && a.provider == provider);
            match state.iter_mut().find(|a| same(a)) {
                // Signed in again (e.g. after `reauth`): new tokens, same place in the list.
                Some(existing) => *existing = account,
                None => state.push(account),
            }
            self.save(&state);
        }
        tracing::info!(provider = provider.id(), email, "account connected");
        self.changed.notify_one();
        Ok((provider, id, email))
    }

    /// Forgets the account (id or address; `None` = the provider's first one, as older clients
    /// mean it) and revokes its token where the provider allows it.
    pub async fn remove(&self, provider: Provider, account: Option<&str>) -> anyhow::Result<()> {
        let old = {
            let mut state = self.state.lock().unwrap();
            let id = match account {
                Some(account) => Self::find(&state, provider, account).map(Stored::id),
                None => state.iter().find(|a| a.provider == provider).map(Stored::id),
            };
            let old = id.and_then(|id| state.iter().position(|a| a.id() == id)).map(|i| state.remove(i));
            self.save(&state);
            old
        };
        if let Some(old) = old {
            self.revoke(&old).await;
            tracing::info!(provider = provider.id(), email = old.email, "account disconnected");
        }
        self.changed.notify_one();
        Ok(())
    }

    /// At start: refreshes every account once, so a revoked grant shows up in Myna right away
    /// instead of at the first tool call.
    pub async fn check_all(&self) {
        let ids: Vec<(Provider, String)> = self.state.lock().unwrap().iter().map(|a| (a.provider, a.id())).collect();
        for (provider, id) in ids {
            if let Err(error) = self.access_token(provider, Some(&id)).await {
                tracing::warn!(account = id, %error, "account check failed");
            }
        }
    }

    /// A valid access token for the account (id or address), refreshed when it is about to
    /// expire. `None` works while the provider has exactly one account.
    pub async fn access_token(&self, provider: Provider, account: Option<&str>) -> anyhow::Result<String> {
        let id = {
            let state = self.state.lock().unwrap();
            match account {
                Some(account) => Self::find(&state, provider, account).map(Stored::id).with_context(|| {
                    format!("no {} account {account} is connected (the owner connects one in Myna: Settings → Connections)", provider.label())
                })?,
                None => {
                    let mine: Vec<&Stored> = state.iter().filter(|a| a.provider == provider).collect();
                    match mine.as_slice() {
                        [one] => one.id(),
                        [] => bail!(
                            "no {} account is connected (the owner connects one in Myna: Settings → Connections)",
                            provider.label()
                        ),
                        many => bail!(
                            "several {} accounts are connected ({}); say which one",
                            provider.label(),
                            many.iter().map(|a| a.email.as_str()).collect::<Vec<_>>().join(", ")
                        ),
                    }
                }
            }
        };
        let fresh = |state: &[Stored]| -> anyhow::Result<Option<String>> {
            let account = state.iter().find(|a| a.id() == id).context("the account was disconnected")?;
            if account.reauth {
                bail!(
                    "the {} account {} needs a new sign-in (the owner reconnects it in Myna: Settings → Connections)",
                    provider.label(),
                    account.email
                );
            }
            Ok((!account.access_token.is_empty() && account.expires_at_ms - REFRESH_EARLY_MS > now_ms())
                .then(|| account.access_token.clone()))
        };
        if let Some(token) = fresh(&self.state.lock().unwrap())? {
            return Ok(token);
        }
        let _guard = self.refresh.lock().await;
        // Someone else may have refreshed while we waited.
        let (refresh_token, mobile_client_id) = {
            let state = self.state.lock().unwrap();
            if let Some(token) = fresh(&state)? {
                return Ok(token);
            }
            let account = state.iter().find(|a| a.id() == id).context("the account was disconnected")?;
            (account.refresh_token.clone(), account.mobile_client_id.clone())
        };
        if refresh_token.is_empty() {
            let email = self.mark_reauth(&id);
            bail!(
                "the {} account {email} needs a new sign-in (the owner reconnects it in Myna: Settings → Connections)",
                provider.label()
            );
        }
        let app = self.require_app(provider)?;
        let mut form = vec![
            ("grant_type", "refresh_token".to_owned()),
            ("refresh_token", refresh_token),
            ("client_id", mobile_client_id.clone().unwrap_or_else(|| app.client_id.clone())),
        ];
        if let (None, Some(secret)) = (&mobile_client_id, app.client_secret()) {
            form.push(("client_secret", secret));
        }
        if provider == Provider::Microsoft {
            form.push(("scope", provider.scopes().join(" ")));
        }
        match self.token_request(provider, app, &form).await {
            Ok(tokens) => {
                let mut state = self.state.lock().unwrap();
                let Some(account) = state.iter_mut().find(|a| a.id() == id) else { bail!("the account was disconnected") };
                account.access_token = tokens.access_token.clone();
                account.expires_at_ms = expiry(tokens.expires_in.or(Some(3600)));
                if let Some(rotated) = tokens.refresh_token {
                    account.refresh_token = rotated;
                }
                self.save(&state);
                Ok(tokens.access_token)
            }
            Err((code, text)) if matches!(code.as_str(), "invalid_grant" | "invalid_refresh_token" | "token_revoked") => {
                let email = self.mark_reauth(&id);
                tracing::warn!(provider = provider.id(), email, text, "refresh token rejected; the owner has to sign in again");
                bail!(
                    "the {} account {email} needs a new sign-in (the owner reconnects it in Myna: Settings → Connections)",
                    provider.label()
                )
            }
            Err((_, text)) => bail!("{} sign-in failed: {text}", provider.label()),
        }
    }

    /// The account's grant is gone (refresh rejected, or a tool call got `token_revoked`): Myna
    /// offers to sign in again. Returns its address.
    pub fn mark_reauth(&self, id: &str) -> String {
        let email = {
            let mut state = self.state.lock().unwrap();
            let email = state.iter_mut().find(|a| a.id() == id).map(|a| {
                a.reauth = true;
                a.access_token.clear();
                a.email.clone()
            });
            self.save(&state);
            email.unwrap_or_default()
        };
        self.changed.notify_one();
        email
    }

    async fn token_request(
        &self,
        provider: Provider,
        app: &OAuthApp,
        form: &[(&str, String)],
    ) -> Result<TokenResponse, (String, String)> {
        let response = self
            .http
            .post(provider.token_url(app))
            .header("Accept", "application/json")
            .form(form)
            .send()
            .await
            .map_err(|e| (String::new(), format!("{} is unreachable: {e}", provider.label())))?;
        let status = response.status();
        let body = response.text().await.unwrap_or_default();
        if !status.is_success() {
            return Err(oauth_error(status, &body));
        }
        if provider == Provider::Slack {
            return slack_tokens(&body);
        }
        serde_json::from_str(&body).map_err(|e| (String::new(), format!("unexpected token response: {e}")))
    }

    /// Who signed in: address and display name (Slack: the workspace's domain and name, plus the
    /// team and user ids).
    async fn whoami(&self, provider: Provider, access_token: &str) -> anyhow::Result<Me> {
        let url = match provider {
            Provider::Google => "https://openidconnect.googleapis.com/v1/userinfo",
            Provider::Microsoft => "https://graph.microsoft.com/v1.0/me?$select=displayName,mail,userPrincipalName",
            Provider::Slack => "https://slack.com/api/auth.test",
        };
        let response = self.http.get(url).bearer_auth(access_token).send().await?;
        let status = response.status();
        let body: Value = response.json().await.unwrap_or(Value::Null);
        anyhow::ensure!(status.is_success(), "cannot read the {} profile (HTTP {status})", provider.label());
        let str = |key: &str| body[key].as_str().filter(|s| !s.is_empty()).map(str::to_owned);
        let (email, name) = match provider {
            Provider::Google => (str("email"), str("name")),
            Provider::Microsoft => (str("mail").or_else(|| str("userPrincipalName")), str("displayName")),
            Provider::Slack => {
                anyhow::ensure!(body["ok"].as_bool() == Some(true), "Slack: {}", str("error").unwrap_or_default());
                let domain = str("url").and_then(|u| reqwest::Url::parse(&u).ok()?.host_str().map(str::to_owned));
                return Ok(Me {
                    email: domain.or_else(|| str("team_id")).context("Slack did not say which workspace")?,
                    name: str("team"),
                    team_id: str("team_id"),
                    user_id: str("user_id"),
                });
            }
        };
        Ok(Me { email: email.context("the profile has no e-mail address")?, name, team_id: None, user_id: None })
    }

    /// Best effort: Google revokes the whole grant, Slack the user token; Microsoft has no
    /// revocation endpoint for a single refresh token (the owner removes the app at
    /// account.microsoft.com / myapps).
    async fn revoke(&self, account: &Stored) {
        let request = match account.provider {
            Provider::Google => self.http.post("https://oauth2.googleapis.com/revoke").form(&[("token", &account.refresh_token)]),
            Provider::Slack if !account.access_token.is_empty() => {
                self.http.post("https://slack.com/api/auth.revoke").bearer_auth(&account.access_token)
            }
            _ => return,
        };
        match request.send().await {
            Ok(r) if r.status().is_success() || r.status() == reqwest::StatusCode::BAD_REQUEST => {}
            Ok(r) => tracing::warn!(status = %r.status(), provider = account.provider.id(), "token revocation failed"),
            Err(error) => tracing::warn!(%error, provider = account.provider.id(), "token revocation failed"),
        }
    }
}

/// Who signed in ([`Accounts::whoami`]).
struct Me {
    email: String,
    name: Option<String>,
    team_id: Option<String>,
    user_id: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn accounts() -> Accounts {
        let dir = std::env::temp_dir().join(format!("myna-accounts-{}", random_secret(8)));
        std::fs::create_dir_all(&dir).unwrap();
        let app = |id: &str| OAuthApp {
            client_id: id.into(),
            client_secret_env: None,
            tenant: None,
            mobile_client_id: None,
            mobile_redirect_uri: None,
            redirect_uri: None,
        };
        let google = OAuthApp { mobile_client_id: Some("123-ios.apps.googleusercontent.com".into()), ..app("g-client") };
        let microsoft = OAuthApp { mobile_redirect_uri: Some("myna://oauth/microsoft".into()), ..app("m-client") };
        Accounts::open(&dir, Some(google), Some(microsoft), Some(app("s-client"))).unwrap()
    }

    #[test]
    fn mobile_sign_in_uses_the_mobile_client() {
        let accounts = accounts();
        let describe = accounts.describe();
        assert_eq!(describe["google"]["mobile_redirect"], "com.googleusercontent.apps.123-ios:/oauth2redirect");
        assert_eq!(describe["microsoft"]["mobile_redirect"], "myna://oauth/microsoft");
        let (url, state) = accounts.start(Provider::Google, "com.googleusercontent.apps.123-ios:/oauth2redirect", None).unwrap();
        assert!(url.contains("client_id=123-ios.apps.googleusercontent.com"));
        assert!(accounts.pending.lock().unwrap()[&state].mobile_client_id.is_some());
        let (url, _) = accounts.start(Provider::Microsoft, "myna://oauth/microsoft", None).unwrap();
        assert!(url.contains("client_id=m-client"));
        assert!(accounts.start(Provider::Microsoft, "myna://oauth/other", None).is_err());
        assert!(accounts.start(Provider::Google, "myna://oauth/google", None).is_err());
    }

    #[test]
    fn builds_authorization_urls() {
        let accounts = accounts();
        let (url, state) = accounts.start(Provider::Google, "http://127.0.0.1:5555/callback", Some("me@gmail.com")).unwrap();
        let url = reqwest::Url::parse(&url).unwrap();
        let q: HashMap<String, String> = url.query_pairs().into_owned().collect();
        assert_eq!(url.host_str(), Some("accounts.google.com"));
        assert_eq!(q["client_id"], "g-client");
        assert_eq!(q["state"], state);
        assert_eq!(q["access_type"], "offline");
        assert_eq!(q["code_challenge_method"], "S256");
        assert!(q["scope"].contains("gmail.send"));
        assert_eq!(q["login_hint"], "me@gmail.com");
        assert_eq!(q["prompt"], "select_account consent");
        let pending = accounts.pending.lock().unwrap();
        let verifier = &pending[&state].verifier;
        assert_eq!(q["code_challenge"], URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes())));
        drop(pending);

        let (url, _) = accounts.start(Provider::Microsoft, "http://localhost:5555/callback", None).unwrap();
        assert!(url.starts_with("https://login.microsoftonline.com/common/oauth2/v2.0/authorize?"));
        assert!(url.contains("offline_access"));
    }

    #[test]
    fn slack_signs_in_with_user_scopes_on_its_fixed_redirect() {
        let accounts = accounts();
        assert_eq!(accounts.describe()["slack"]["redirect"], SLACK_REDIRECT);
        assert!(accounts.start(Provider::Slack, "http://localhost:5555/callback", None).is_err());
        let (url, _) = accounts.start(Provider::Slack, SLACK_REDIRECT, None).unwrap();
        let url = reqwest::Url::parse(&url).unwrap();
        let q: HashMap<String, String> = url.query_pairs().into_owned().collect();
        assert_eq!(url.host_str(), Some("slack.com"));
        assert!(q["user_scope"].contains("search:read,chat:write"));
        assert!(!q.contains_key("scope"));
        assert_eq!(q["code_challenge_method"], "S256");

        let signed_in = r#"{ "ok": true, "team": { "id": "T1" }, "authed_user": { "id": "U1", "scope": "chat:write,im:read", "access_token": "xoxp-1", "token_type": "user" } }"#;
        let tokens = slack_tokens(signed_in).unwrap();
        assert_eq!((tokens.access_token.as_str(), tokens.refresh_token, tokens.expires_in), ("xoxp-1", None, None));
        assert_eq!(tokens.scope.as_deref(), Some("chat:write im:read"));
        let refreshed = r#"{ "ok": true, "access_token": "xoxe.xoxp-2", "refresh_token": "xoxe-1-r", "expires_in": 43200, "token_type": "user" }"#;
        assert_eq!(slack_tokens(refreshed).unwrap().refresh_token.as_deref(), Some("xoxe-1-r"));
        assert_eq!(slack_tokens(r#"{ "ok": false, "error": "invalid_refresh_token" }"#).err().unwrap().0, "invalid_refresh_token");
    }

    #[test]
    fn rejects_foreign_redirects() {
        let accounts = accounts();
        assert!(accounts.start(Provider::Google, "https://evil.example/callback", None).is_err());
        assert!(accounts.start(Provider::Google, "http://192.168.1.2:80/callback", None).is_err());
    }

    #[tokio::test]
    async fn unknown_state_is_refused() {
        let accounts = accounts();
        let error = accounts.finish("nope", "code").await.unwrap_err();
        assert!(error.to_string().contains("start again"));
        assert!(accounts.describe()["google"]["configured"].as_bool().unwrap());
        assert!(accounts.describe()["google"]["account"].is_null());
        assert_eq!(accounts.describe()["google"]["accounts"], json!([]));
    }

    fn stored(provider: Provider, email: &str) -> Stored {
        Stored {
            provider,
            email: email.into(),
            name: None,
            scopes: Vec::new(),
            refresh_token: "r".into(),
            access_token: format!("token-{email}"),
            expires_at_ms: now_ms() + 3_600_000,
            reauth: false,
            connected_at_ms: 0,
            mobile_client_id: None,
            team_id: None,
            user_id: None,
        }
    }

    #[test]
    fn reads_the_one_account_per_provider_file() {
        let old = r#"{ "google": { "email": "a@gmail.com", "refresh_token": "r", "connected_at_ms": 1 },
                       "microsoft": { "email": "b@firma.cz", "refresh_token": "s", "connected_at_ms": 2 } }"#;
        let file = File::parse(old).unwrap();
        let ids: Vec<String> = file.accounts.iter().map(Stored::id).collect();
        assert_eq!(ids, ["google:a@gmail.com", "microsoft:b@firma.cz"]);
        let new = serde_json::to_string(&file).unwrap();
        assert_eq!(File::parse(&new).unwrap().accounts.len(), 2);
    }

    #[tokio::test]
    async fn several_accounts_per_provider() {
        let accounts = accounts();
        accounts.state.lock().unwrap().extend([
            stored(Provider::Google, "a@gmail.com"),
            stored(Provider::Google, "B@gmail.com"),
            stored(Provider::Microsoft, "c@firma.cz"),
        ]);
        let describe = accounts.describe();
        assert_eq!(describe["google"]["accounts"].as_array().unwrap().len(), 2);
        assert_eq!(describe["google"]["account"]["email"], "a@gmail.com");
        assert_eq!(describe["google"]["accounts"][1]["id"], "google:b@gmail.com");

        // One account: no need to name it; several: name it by address or id.
        assert_eq!(accounts.access_token(Provider::Microsoft, None).await.unwrap(), "token-c@firma.cz");
        assert!(accounts.access_token(Provider::Google, None).await.unwrap_err().to_string().contains("several"));
        assert_eq!(accounts.access_token(Provider::Google, Some("b@gmail.com")).await.unwrap(), "token-B@gmail.com");
        assert_eq!(accounts.access_token(Provider::Google, Some("google:a@gmail.com")).await.unwrap(), "token-a@gmail.com");

        let allowed = vec!["google:b@gmail.com".to_owned()];
        let mine = accounts.accounts(Provider::Google, Some(&allowed));
        assert_eq!(mine.iter().map(|a| a.email.as_str()).collect::<Vec<_>>(), ["B@gmail.com"]);

        accounts.remove(Provider::Google, Some("google:a@gmail.com")).await.unwrap();
        assert_eq!(accounts.accounts(Provider::Google, None).len(), 1);
        // Older clients name no account: the first one goes.
        accounts.remove(Provider::Google, None).await.unwrap();
        assert!(accounts.accounts(Provider::Google, None).is_empty());
    }
}
