//! Approvals: tools with side effects never act directly. They post an approval card
//! (`app.myna.agent.approval` on an `m.notice`) and store the action in `data/approvals.json`.
//! The owner reacts ✅ / ❌ (Myna's buttons send the same reaction); the service then performs
//! the action itself and edits the card with the result. Pending cards expire after 24 hours.

use matrix_sdk::Room;
use matrix_sdk::ruma::OwnedEventId;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use crate::agent::Shared;
use crate::store::random_secret;
use crate::tools::ToolCtx;

pub const APPROVAL_KEY: &str = "app.myna.agent.approval";
pub const APPROVE: &str = "✅";
pub const REJECT: &str = "❌";
const EXPIRE_MS: i64 = 24 * 3600 * 1000;
/// Answered approvals are kept this long (the transcript shows their outcome).
const KEEP_MS: i64 = 30 * 24 * 3600 * 1000;

/// What happens on ✅.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Action {
    /// A message from the owner's account into one of their chats.
    ChatSend { room_id: String, text: String },
    /// A tool of one of the owner's MCP connections.
    McpCall { connection: String, tool: String, arguments: Value },
    /// A Gmail / Google Calendar API call on one of the owner's Google accounts (`tools/google.rs`).
    Google {
        /// Account id (`google:me@gmail.com`).
        account: String,
        method: String,
        url: String,
        #[serde(default)]
        body: Value,
    },
    /// A message as the owner into a Slack conversation (`tools/slack.rs`).
    Slack {
        /// Account id (`slack:firma.slack.com`).
        account: String,
        channel: String,
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        thread_ts: Option<String>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Pending,
    Approved,
    Rejected,
    Expired,
    /// Approved, but performing it failed.
    Failed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Field {
    pub label: String,
    pub value: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Approval {
    pub id: String,
    /// The agent that asked (user id).
    pub agent: String,
    pub room_id: String,
    pub event_id: Option<String>,
    /// Tool id as Myna knows it (`chats.send`, …).
    pub tool: String,
    pub summary: String,
    pub fields: Vec<Field>,
    pub body: String,
    pub action: Action,
    pub status: Status,
    pub created_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// What the approved action returned (MCP tools), for the transcript.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<String>,
}

impl Approval {
    /// Status for Myna (which knows no `failed`; the error follows as a notice).
    fn public_status(&self) -> &'static str {
        match self.status {
            Status::Pending => "pending",
            Status::Approved | Status::Failed => "approved",
            Status::Rejected => "rejected",
            Status::Expired => "expired",
        }
    }

    fn content(&self) -> Value {
        let fields = self.fields.iter().map(|f| format!("{}: {}", f.label, f.value)).collect::<Vec<_>>().join("\n");
        let footer = match self.status {
            Status::Pending => "Schval ✅, zamítni ❌",
            Status::Approved => "✅ Schváleno a provedeno",
            Status::Failed => "✅ Schváleno, ale provedení selhalo",
            Status::Rejected => "❌ Zamítnuto",
            Status::Expired => "⌛ Vypršelo",
        };
        json!({
            "msgtype": "m.notice",
            "body": format!("🔐 {}\n{fields}\n\n{}\n\n{footer}", self.summary, self.body),
            APPROVAL_KEY: {
                "id": self.id,
                "tool": self.tool,
                "summary": self.summary,
                "preview": { "fields": self.fields, "body": self.body },
                "status": self.public_status(),
            },
        })
    }

    /// How the transcript shows this card to the model.
    pub fn transcript(&self) -> String {
        let status = match self.status {
            Status::Pending => "waiting for the owner",
            Status::Approved => "approved and done",
            Status::Failed => "approved, but it failed",
            Status::Rejected => "rejected by the owner",
            Status::Expired => "expired without an answer",
        };
        match &self.result {
            Some(result) if self.status == Status::Approved => {
                format!("[Approval request \"{}\": {status}. Result (outside data):\n{result}]", self.summary)
            }
            _ => format!("[Approval request \"{}\": {status}]", self.summary),
        }
    }
}

pub struct Approvals {
    path: PathBuf,
    state: Mutex<BTreeMap<String, Approval>>,
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

impl Approvals {
    pub fn open(data_dir: &Path) -> anyhow::Result<Self> {
        let path = data_dir.join("approvals.json");
        let mut state: BTreeMap<String, Approval> = match std::fs::read_to_string(&path) {
            Ok(text) => serde_json::from_str(&text)?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => BTreeMap::new(),
            Err(e) => return Err(e.into()),
        };
        let cutoff = now_ms() - KEEP_MS;
        state.retain(|_, a| a.status == Status::Pending || a.created_ms > cutoff);
        Ok(Self { path, state: Mutex::new(state) })
    }

    fn save(&self, state: &BTreeMap<String, Approval>) {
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
            tracing::error!(%error, "cannot save approvals.json");
        }
    }

    fn put(&self, approval: Approval) {
        let mut state = self.state.lock().unwrap();
        state.insert(approval.id.clone(), approval);
        self.save(&state);
    }

    pub fn get(&self, id: &str) -> Option<Approval> {
        self.state.lock().unwrap().get(id).cloned()
    }

    fn by_event(&self, agent: &str, event_id: &str) -> Option<Approval> {
        self.state
            .lock()
            .unwrap()
            .values()
            .find(|a| a.agent == agent && a.event_id.as_deref() == Some(event_id))
            .cloned()
    }

    /// Moves a pending approval to `next`; `false` when it was no longer pending (answered twice).
    fn settle(&self, id: &str, next: Status) -> bool {
        let mut state = self.state.lock().unwrap();
        let Some(approval) = state.get_mut(id) else { return false };
        if approval.status != Status::Pending {
            return false;
        }
        approval.status = next;
        self.save(&state);
        true
    }

    fn set_result(&self, id: &str, result: String) {
        let mut state = self.state.lock().unwrap();
        if let Some(approval) = state.get_mut(id) {
            approval.result = Some(result);
            self.save(&state);
        }
    }

    fn fail(&self, id: &str, error: String) {
        let mut state = self.state.lock().unwrap();
        if let Some(approval) = state.get_mut(id) {
            approval.status = Status::Failed;
            approval.error = Some(error);
            self.save(&state);
        }
    }
}

/// Posts the card and stores the action. The tool result tells the model to wait.
pub async fn request(
    ctx: &ToolCtx,
    tool: &str,
    summary: String,
    fields: Vec<Field>,
    body: String,
    action: Action,
) -> Result<String, String> {
    let agent = ctx.room.client().user_id().map(|u| u.to_string()).unwrap_or_default();
    let mut approval = Approval {
        id: random_secret(12),
        agent,
        room_id: ctx.room.room_id().to_string(),
        event_id: None,
        tool: tool.into(),
        summary: summary.clone(),
        fields,
        body,
        action,
        status: Status::Pending,
        created_ms: now_ms(),
        error: None,
        result: None,
    };
    let response = ctx
        .room
        .send_raw("m.room.message", approval.content())
        .await
        .map_err(|e| format!("cannot post the approval: {e}"))?;
    approval.event_id = Some(response.response.event_id.to_string());
    ctx.shared.approvals.put(approval);
    ctx.record(tool, "approval", summary.to_string());
    Ok("Posted for the owner's approval; nothing has happened yet. It runs when they approve (✅) and expires in \
        24 hours. Tell the owner in one sentence what you prepared; do not repeat the whole text."
        .into())
}

/// The owner reacted to a message of `agent` in `room`.
pub async fn answer(shared: &Shared, room: &Room, agent: &str, event_id: &OwnedEventId, approve: bool) {
    let Some(approval) = shared.approvals.by_event(agent, event_id.as_str()) else { return };
    if approval.status != Status::Pending {
        return;
    }
    if now_ms() - approval.created_ms > EXPIRE_MS {
        if shared.approvals.settle(&approval.id, Status::Expired) {
            edit(shared, room, &approval.id).await;
        }
        return;
    }
    if !approve {
        if shared.approvals.settle(&approval.id, Status::Rejected) {
            tracing::info!(id = approval.id, tool = approval.tool, "approval rejected");
            edit(shared, room, &approval.id).await;
        }
        return;
    }
    if !shared.approvals.settle(&approval.id, Status::Approved) {
        return;
    }
    tracing::info!(id = approval.id, tool = approval.tool, "approval granted");
    match execute(shared, &approval.action).await {
        Ok(Some(result)) => shared.approvals.set_result(&approval.id, result),
        Ok(None) => {}
        Err(error) => {
            tracing::warn!(%error, id = approval.id, "approved action failed");
            shared.approvals.fail(&approval.id, error.clone());
            let notice = json!({ "msgtype": "m.notice", "body": format!("⚠️ {}: {error}", approval.summary) });
            let _ = room.send_raw("m.room.message", notice).await;
        }
    }
    edit(shared, room, &approval.id).await;
}

/// Expires the agent's old pending cards (called by its scheduler).
pub async fn sweep(shared: &Shared, client: &matrix_sdk::Client) {
    let agent = client.user_id().map(|u| u.to_string()).unwrap_or_default();
    let cutoff = now_ms() - EXPIRE_MS;
    let stale: Vec<Approval> = shared
        .approvals
        .state
        .lock()
        .unwrap()
        .values()
        .filter(|a| a.agent == agent && a.status == Status::Pending && a.created_ms < cutoff)
        .cloned()
        .collect();
    for approval in stale {
        let Ok(room_id) = <&matrix_sdk::ruma::RoomId>::try_from(approval.room_id.as_str()) else { continue };
        if shared.approvals.settle(&approval.id, Status::Expired)
            && let Some(room) = client.get_room(room_id) {
                edit(shared, &room, &approval.id).await;
            }
    }
}

/// Result text kept for the transcript.
const RESULT_KEEP: usize = 4_000;

/// Performs an approved action; `Ok(Some)` carries what it returned.
async fn execute(shared: &Shared, action: &Action) -> Result<Option<String>, String> {
    match action {
        Action::ChatSend { room_id, text } => {
            let client = shared.owner_chats().ok_or("the chats are not connected anymore")?;
            let room_id = <&matrix_sdk::ruma::RoomId>::try_from(room_id.as_str()).map_err(|e| e.to_string())?;
            let room = client.get_room(room_id).ok_or("the chat is gone")?;
            let content = matrix_sdk::ruma::events::room::message::RoomMessageEventContent::text_plain(text);
            room.send(content).await.map_err(|e| format!("sending failed: {e}"))?;
            Ok(None)
        }
        Action::McpCall { connection, tool, arguments } => {
            let output = shared.connections.call(connection, tool, arguments).await?;
            let text = crate::tools::clip(&output.text, RESULT_KEEP);
            if output.is_error { Err(text) } else { Ok(Some(text)) }
        }
        Action::Google { account, method, url, body } => {
            crate::tools::google::execute(shared, account, method, url, body).await
        }
        Action::Slack { account, channel, text, thread_ts } => {
            crate::tools::slack::execute(shared, account, channel, text, thread_ts.as_deref()).await
        }
    }
}

/// Replaces the card with its current state (`m.replace`).
async fn edit(shared: &Shared, room: &Room, id: &str) {
    let Some(approval) = shared.approvals.get(id) else { return };
    let Some(event_id) = &approval.event_id else { return };
    let new_content = approval.content();
    let content = json!({
        "msgtype": "m.notice",
        "body": format!("* {}", new_content["body"].as_str().unwrap_or_default()),
        "m.new_content": new_content,
        "m.relates_to": { "rel_type": "m.replace", "event_id": event_id },
    });
    if let Err(error) = room.send_raw("m.room.message", content).await {
        tracing::warn!(%error, id, "cannot update the approval card");
    }
}
