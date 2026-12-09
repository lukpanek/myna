//! The manager account: keeps the control room with the owner, answers Myna's requests
//! (`create_agent`, `delete_agent`, `connect_chats`, `disconnect_chats`, `mcp_add`, `mcp_remove`,
//! `mcp_refresh`, `mcp_auto`, `people_refresh`) and runs every agent.

use anyhow::{Context, bail};
use matrix_sdk::config::SyncSettings;
use matrix_sdk::event_handler::RawEvent;
use matrix_sdk::ruma::api::client::room::create_room::v3::{Request as CreateRoom, RoomPreset};
use matrix_sdk::ruma::events::room::encrypted::OriginalSyncRoomEncryptedEvent;
use matrix_sdk::ruma::events::room::message::OriginalSyncRoomMessageEvent;
use matrix_sdk::ruma::serde::Raw;
use matrix_sdk::ruma::OwnedUserId;
use matrix_sdk::{Client, Room, RoomMemberships};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::Mutex;

use crate::agent::{AGENT_CONFIG, Agent, Shared};
use crate::config::MatrixConfig;
use crate::matrix;
use crate::store::{Account, Store, random_secret};
use crate::synapse::SynapseAdmin;

pub const AGENTS_CONTROL: &str = "app.myna.agents.control";
const REQUEST_KEY: &str = "app.myna.agents.request";
const RESPONSE_KEY: &str = "app.myna.agents.response";

pub struct Manager {
    cfg: MatrixConfig,
    data_dir: PathBuf,
    store: Store,
    admin: SynapseAdmin,
    shared: Arc<Shared>,
    agents: Mutex<HashMap<String, Agent>>,
    control: Mutex<Option<Room>>,
    /// Sync loop of the service's device on the owner's account.
    owner_sync: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

fn encrypted() -> Value {
    json!({ "type": "m.room.encryption", "state_key": "", "content": { "algorithm": "m.megolm.v1.aes-sha2" } })
}

fn raw<T>(value: Value) -> anyhow::Result<Raw<T>> {
    Ok(Raw::from_json(serde_json::value::to_raw_value(&value)?))
}

impl Manager {
    pub fn new(cfg: MatrixConfig, data_dir: PathBuf, store: Store, shared: Arc<Shared>) -> anyhow::Result<Arc<Self>> {
        let admin = SynapseAdmin::new(&cfg.homeserver, &cfg.admin_token_env)?;
        Ok(Arc::new(Self {
            cfg,
            data_dir,
            store,
            admin,
            shared,
            agents: Mutex::default(),
            control: Mutex::default(),
            owner_sync: Mutex::default(),
        }))
    }

    fn manager_id(&self) -> String {
        self.cfg.user_id(&self.cfg.manager)
    }

    /// Creates the account on first start, or after state.json was lost.
    async fn ensure_account(&self, user_id: &str, display_name: &str) -> anyhow::Result<()> {
        if self.store.contains(user_id).await {
            return Ok(());
        }
        let account = Account { password: random_secret(40), store_passphrase: random_secret(40), ..Default::default() };
        self.admin.upsert_bot(user_id, &account.password, display_name).await?;
        matrix::forget(&self.data_dir, user_id);
        self.store.put(user_id, account).await
    }

    /// Logs everyone in, starts every agent, then serves the control room until the process ends.
    pub async fn run(self: Arc<Self>) -> anyhow::Result<()> {
        let manager_id = self.manager_id();
        self.ensure_account(&manager_id, "Myna Agents").await?;
        let client = matrix::connect(&self.cfg, &self.data_dir, &self.store, &manager_id).await?;
        let first = client.sync_once(SyncSettings::default()).await?;

        match matrix::restore_owner(&self.cfg, &self.data_dir, &self.store).await {
            Ok(Some(owner)) => self.start_owner_sync(owner).await,
            Ok(None) => {}
            Err(error) => tracing::error!(%error, "cannot restore the owner's chat session"),
        }
        let control = self.control_room(&client).await?;
        *self.control.lock().await = Some(control.clone());
        tracing::info!(room = %control.room_id(), "control room ready");

        // MCP connections: reconnect in the background, republish whenever a status changes.
        let this = self.clone();
        tokio::spawn(async move {
            let connections = this.shared.connections.clone();
            let refresh = connections.clone();
            tokio::spawn(async move { refresh.refresh_all().await });
            loop {
                connections.changed.notified().await;
                // Several changes in a row land in one update.
                tokio::time::sleep(std::time::Duration::from_millis(500)).await;
                this.publish_control_state().await;
            }
        });

        // Google / Microsoft accounts: republish when one is added, removed or needs a new sign-in.
        let this = self.clone();
        tokio::spawn(async move {
            let check = this.shared.accounts.clone();
            tokio::spawn(async move { check.check_all().await });
            loop {
                this.shared.accounts.changed.notified().await;
                this.publish_control_state().await;
            }
        });

        // Nightly profiles of the people the owner talks to most.
        tokio::spawn(crate::people::nightly(self.shared.clone()));

        for user_id in self.store.agents(&[&manager_id, &self.shared.owner]).await {
            if let Err(error) = self.start_agent(&user_id).await {
                tracing::error!(%error, user_id, "agent did not start");
            }
        }

        let this = self.clone();
        let control_id = control.room_id().to_owned();
        client.add_event_handler(move |event: OriginalSyncRoomMessageEvent, room: Room, raw: RawEvent| {
            let this = this.clone();
            let control_id = control_id.clone();
            async move {
                if room.room_id() != control_id {
                    return;
                }
                let request = serde_json::from_str::<Value>(raw.0.get())
                    .ok()
                    .and_then(|v| v.pointer(&format!("/content/{REQUEST_KEY}")).cloned());
                tracing::info!(sender = %event.sender, request = request.is_some(), "control room message");
                if event.sender.as_str() != this.shared.owner {
                    tracing::warn!(sender = %event.sender, owner = %this.shared.owner, "ignored: not the owner");
                    return;
                }
                let Some(request) = request else { return };
                let event_id = event.event_id.clone();
                tokio::spawn(async move { this.answer(&room, request, event_id).await });
            }
        });

        // Messages the manager could not decrypt never reach the handler above; say so.
        let control_id = control.room_id().to_owned();
        client.add_event_handler(move |event: OriginalSyncRoomEncryptedEvent, room: Room| {
            let control_id = control_id.clone();
            async move {
                if room.room_id() == control_id {
                    tracing::warn!(sender = %event.sender, "cannot decrypt a control room message (missing room key)");
                }
            }
        });

        client.sync(SyncSettings::default().token(first.next_batch)).await?;
        Ok(())
    }

    /// The DM with the owner marked with `app.myna.agents.control`; created when missing. The
    /// marker carries the providers so Myna's model picker shows what this service offers.
    async fn control_room(&self, client: &Client) -> anyhow::Result<Room> {
        let state = self.control_state();
        for room in client.joined_rooms() {
            if room.get_state_event(AGENTS_CONTROL.into(), "").await?.is_some() {
                room.send_state_event_raw(AGENTS_CONTROL, "", state).await?;
                self.ensure_owner_invited(&room).await?;
                return Ok(room);
            }
        }
        let owner: OwnedUserId = self.shared.owner.as_str().try_into()?;
        let mut request = CreateRoom::new();
        request.name = Some("Myna Agenti".into());
        request.is_direct = true;
        request.preset = Some(RoomPreset::TrustedPrivateChat);
        request.invite = vec![owner];
        request.initial_state =
            vec![raw(encrypted())?, raw(json!({ "type": AGENTS_CONTROL, "state_key": "", "content": state }))?];
        Ok(client.create_room(request).await?)
    }

    /// `app.myna.agents.control`: the providers, and whether the owner's chats are connected.
    fn control_state(&self) -> Value {
        let mut state = self.shared.providers.describe();
        state["chats"] = match self.shared.owner_chats() {
            Some(client) => json!({ "device_id": client.device_id().map(|d| d.to_string()) }),
            None => Value::Null,
        };
        state["mcp"] = self.shared.connections.describe();
        state["accounts"] = self.shared.accounts.describe();
        state
    }

    async fn publish_control_state(&self) {
        let Some(room) = self.control.lock().await.clone() else { return };
        if let Err(error) = room.send_state_event_raw(AGENTS_CONTROL, "", self.control_state()).await {
            tracing::warn!(%error, "cannot update the control room state");
        }
    }

    async fn start_owner_sync(&self, client: Client) {
        *self.shared.owner_chats.write().unwrap() = Some(client.clone());
        let sync = tokio::spawn(async move {
            if let Err(error) = client.sync(SyncSettings::default()).await {
                tracing::error!(%error, "sync of the owner's chats stopped");
            }
        });
        if let Some(old) = self.owner_sync.lock().await.replace(sync) {
            old.abort();
        }
        tracing::info!("owner's chats connected");
    }

    async fn stop_owner_sync(&self) -> Option<Client> {
        if let Some(sync) = self.owner_sync.lock().await.take() {
            sync.abort();
        }
        self.shared.owner_chats.write().unwrap().take()
    }

    /// Signs the service in to the owner's account (a new device) with a login token or password
    /// from Myna, plus the exported secrets bundle. Neither is stored.
    async fn connect_chats(&self, request: &Value) -> anyhow::Result<Value> {
        let login = match (request["login_token"].as_str(), request["password"].as_str()) {
            (Some(token), _) if !token.is_empty() => matrix::OwnerLogin::Token(token.to_owned()),
            (_, Some(password)) if !password.is_empty() => matrix::OwnerLogin::Password(password.to_owned()),
            _ => bail!("missing login_token or password"),
        };
        let secrets = match request.get("secrets").filter(|s| s.is_object()) {
            Some(value) => match serde_json::from_value(value.clone()) {
                Ok(bundle) => Some(bundle),
                Err(error) => {
                    tracing::warn!(%error, "unreadable secrets bundle; old messages will stay encrypted");
                    None
                }
            },
            None => None,
        };
        if let Some(old) = self.stop_owner_sync().await {
            let _ = old.matrix_auth().logout().await;
        }
        let client = matrix::login_owner(&self.cfg, &self.data_dir, &self.store, login, secrets).await?;
        let device_id = client.device_id().map(|d| d.to_string());
        self.start_owner_sync(client).await;
        self.publish_control_state().await;
        Ok(json!({ "ok": true, "device_id": device_id }))
    }

    async fn disconnect_chats(&self) -> anyhow::Result<Value> {
        if let Some(client) = self.stop_owner_sync().await
            && let Err(error) = client.matrix_auth().logout().await {
                tracing::warn!(%error, "logout of the owner's chat device failed; remove it in Myna's sessions");
            }
        matrix::forget_owner(&self.data_dir, &self.store, &self.shared.owner).await;
        self.publish_control_state().await;
        tracing::info!("owner's chats disconnected");
        Ok(json!({ "ok": true }))
    }

    /// `mcp_add { name, url, auth, id? }` (`id` = sign in again to that connection); `auth` is `{ type: "none" }`, `{ type: "bearer", token }` or
    /// `{ type: "oauth", access_token, refresh_token?, expires_in?, token_endpoint, client_id,
    /// client_secret?, resource? }` (Myna ran the OAuth flow).
    async fn mcp_add(&self, request: &Value) -> anyhow::Result<Value> {
        use crate::connections::{Auth, OAuthTokens};
        let auth = &request["auth"];
        let text = |key: &str| auth[key].as_str().filter(|s| !s.is_empty()).map(str::to_owned);
        let auth = match auth["type"].as_str().unwrap_or("none") {
            "none" => Auth::None,
            "bearer" => Auth::Bearer { token: text("token").context("missing token")? },
            "oauth" => Auth::Oauth(OAuthTokens {
                access_token: text("access_token").context("missing access_token")?,
                refresh_token: text("refresh_token"),
                expires_at_ms: auth["expires_in"].as_i64().map(|s| chrono::Utc::now().timestamp_millis() + s * 1000),
                token_endpoint: text("token_endpoint").context("missing token_endpoint")?,
                client_id: text("client_id").context("missing client_id")?,
                client_secret: text("client_secret"),
                resource: text("resource"),
            }),
            other => bail!("unknown auth type `{other}`"),
        };
        let name = request["name"].as_str().unwrap_or_default();
        let url = request["url"].as_str().context("missing url")?;
        let replace = request["id"].as_str().filter(|s| !s.is_empty());
        let id = self.shared.connections.add(name, url, auth, replace).await?;
        Ok(json!({ "ok": true, "id": id }))
    }

    async fn ensure_owner_invited(&self, room: &Room) -> anyhow::Result<()> {
        let owner: OwnedUserId = self.shared.owner.as_str().try_into()?;
        let present = room
            .members(RoomMemberships::JOIN | RoomMemberships::INVITE)
            .await?
            .iter()
            .any(|m| m.user_id() == owner);
        if !present {
            room.invite_user_by_id(&owner).await?;
        }
        Ok(())
    }

    async fn answer(&self, room: &Room, request: Value, event_id: matrix_sdk::ruma::OwnedEventId) {
        let request_id = request["request_id"].as_str().unwrap_or_default().to_owned();
        let kind = request["type"].as_str().unwrap_or_default().to_owned();
        tracing::info!(kind, request_id, "control request");
        let result = match kind.as_str() {
            "create_agent" => self.create_agent(&request).await,
            "delete_agent" => self.delete_agent(request["user_id"].as_str().unwrap_or_default()).await,
            "connect_chats" => {
                let result = self.connect_chats(&request).await;
                // The request carried a password or login token and the owner's keys.
                if let Err(error) = room.redact(&event_id, Some("contained login secrets"), None).await {
                    tracing::warn!(%error, "cannot redact the connect_chats request");
                }
                result
            }
            "disconnect_chats" => self.disconnect_chats().await,
            "mcp_add" => {
                let result = self.mcp_add(&request).await;
                // The request may carry a token.
                if request["auth"]["type"].as_str().is_some_and(|t| t != "none")
                    && let Err(error) = room.redact(&event_id, Some("contained credentials"), None).await {
                        tracing::warn!(%error, "cannot redact the mcp_add request");
                    }
                result
            }
            "mcp_remove" => {
                let id = request["id"].as_str().unwrap_or_default();
                self.shared.connections.remove(id).await.map(|()| json!({ "ok": true }))
            }
            "mcp_auto" => {
                let id = request["id"].as_str().unwrap_or_default();
                let tool = request["tool"].as_str().unwrap_or_default();
                let auto = request["auto"].as_bool().unwrap_or(false);
                self.shared.connections.set_auto(id, tool, auto).map(|()| json!({ "ok": true }))
            }
            "mcp_refresh" => {
                let id = request["id"].as_str().unwrap_or_default();
                self.shared.connections.refresh(id).await.map(|()| json!({ "ok": true }))
            }
            "people_refresh" => {
                let room_id = request["room_id"].as_str().unwrap_or_default();
                crate::people::refresh(&self.shared, room_id, request["lang"].as_str()).await.map(|markdown| json!({ "markdown": markdown }))
            }
            "oauth_start" => self.oauth_start(&request),
            "oauth_finish" => {
                let result = self.oauth_finish(&request).await;
                // The code is single-use and bound to the PKCE verifier, but it has no business
                // staying in the timeline.
                if let Err(error) = room.redact(&event_id, Some("contained an authorization code"), None).await {
                    tracing::warn!(%error, "cannot redact the oauth_finish request");
                }
                result
            }
            "oauth_disconnect" => {
                let provider = crate::accounts::Provider::parse(request["provider"].as_str().unwrap_or_default());
                match provider {
                    Ok(provider) => self
                        .shared
                        .accounts
                        .remove(provider, request["account"].as_str())
                        .await
                        .map(|()| json!({ "ok": true })),
                    Err(error) => Err(error),
                }
            }
            "connect" | "disconnect" => Err(anyhow::anyhow!("Gmail and Outlook are not supported yet.")),
            other => Err(anyhow::anyhow!("unknown request `{other}`")),
        };
        let (body, mut response) = match result {
            Ok(fields) => (format!("✓ {kind}"), fields),
            Err(error) => {
                tracing::warn!(%error, kind, "control request failed");
                (format!("✗ {kind}: {error}"), json!({ "ok": false, "error": error.to_string() }))
            }
        };
        response["request_id"] = json!(request_id);
        response.as_object_mut().map(|o| o.entry("ok").or_insert(json!(true)));
        let content = json!({ "msgtype": "m.notice", "body": body, RESPONSE_KEY: response });
        if let Err(error) = room.send_raw("m.room.message", content).await {
            tracing::warn!(%error, "cannot send control response");
        }
    }

    /// `oauth_start { provider, redirect_uri, login_hint? }` → `{ auth_url, state }` (see accounts.rs).
    fn oauth_start(&self, request: &Value) -> anyhow::Result<Value> {
        let provider = crate::accounts::Provider::parse(request["provider"].as_str().unwrap_or_default())?;
        let redirect_uri = request["redirect_uri"].as_str().context("missing redirect_uri")?;
        let (auth_url, state) = self.shared.accounts.start(provider, redirect_uri, request["login_hint"].as_str())?;
        Ok(json!({ "ok": true, "auth_url": auth_url, "state": state }))
    }

    /// `oauth_finish { state, code }` → `{ provider, account, email }`.
    async fn oauth_finish(&self, request: &Value) -> anyhow::Result<Value> {
        let state = request["state"].as_str().context("missing state")?;
        let code = request["code"].as_str().filter(|c| !c.is_empty()).context("missing code")?;
        let (provider, id, email) = self.shared.accounts.finish(state, code).await?;
        Ok(json!({ "ok": true, "provider": provider.id(), "account": id, "email": email }))
    }

    async fn create_agent(&self, request: &Value) -> anyhow::Result<Value> {
        let name = request["name"].as_str().filter(|n| !n.trim().is_empty()).context("missing name")?.trim();
        let mut config = request["config"].clone();
        if !config.is_object() {
            config = json!({});
        }
        config["name"] = json!(name);

        let user_id = self.free_user_id(request["slug"].as_str().unwrap_or(name)).await?;
        self.ensure_account(&user_id, name).await?;
        let client = matrix::connect(&self.cfg, &self.data_dir, &self.store, &user_id).await?;
        client.account().set_display_name(Some(name)).await?;

        let owner: OwnedUserId = self.shared.owner.as_str().try_into()?;
        let mut create = CreateRoom::new();
        create.is_direct = true;
        create.preset = Some(RoomPreset::TrustedPrivateChat);
        create.invite = vec![owner];
        create.initial_state =
            vec![raw(encrypted())?, raw(json!({ "type": AGENT_CONFIG, "state_key": "", "content": config }))?];
        let room = client.create_room(create).await?;
        let room_id = room.room_id().to_string();
        self.store.update(&user_id, |a| a.room_id = Some(room_id.clone())).await?;

        let agent = Agent::start(client, self.shared.clone()).await?;
        self.agents.lock().await.insert(user_id.clone(), agent);
        tracing::info!(user_id, room_id, "agent created");
        Ok(json!({ "ok": true, "user_id": user_id, "room_id": room_id }))
    }

    /// `@agent-<slug>`, with a number when taken (also by a deactivated account).
    async fn free_user_id(&self, slug: &str) -> anyhow::Result<String> {
        let clean: String = slug
            .to_lowercase()
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '-' })
            .collect::<String>()
            .trim_matches('-')
            .chars()
            .take(32)
            .collect();
        let base = format!("agent-{}", if clean.is_empty() { "x" } else { &clean });
        for n in 1..100 {
            let localpart = if n == 1 { base.clone() } else { format!("{base}-{n}") };
            let user_id = self.cfg.user_id(&localpart);
            if !self.store.contains(&user_id).await && !self.admin.exists(&user_id).await? {
                return Ok(user_id);
            }
        }
        bail!("no free user id for `{slug}`")
    }

    async fn start_agent(&self, user_id: &str) -> anyhow::Result<()> {
        let client = matrix::connect(&self.cfg, &self.data_dir, &self.store, user_id).await?;
        let agent = Agent::start(client, self.shared.clone()).await?;
        self.agents.lock().await.insert(user_id.to_owned(), agent);
        tracing::info!(user_id, "agent running");
        Ok(())
    }

    async fn delete_agent(&self, user_id: &str) -> anyhow::Result<Value> {
        if user_id == self.manager_id() || !self.store.contains(user_id).await {
            bail!("unknown agent `{user_id}`");
        }
        if let Some(agent) = self.agents.lock().await.remove(user_id) {
            for room in agent.client.joined_rooms() {
                let _ = room.leave().await;
            }
        }
        self.admin.deactivate(user_id).await?;
        self.store.remove(user_id).await?;
        matrix::forget(&self.data_dir, user_id);
        tracing::info!(user_id, "agent deleted");
        Ok(json!({ "ok": true }))
    }
}
