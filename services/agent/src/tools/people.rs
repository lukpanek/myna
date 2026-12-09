//! Profiles of the people the owner chats with (`people.rs`): read and update one. They come with
//! the owner's chats (`chats.read`), only for chats this agent may see.

use serde_json::{Value, json};

use super::{CHATS_READ, ToolCtx, chats, str_arg};
use crate::llm::ToolSpec;
use crate::people;

/// Bytes of one profile at most (room account data, kept well under the event limit).
const MAX_BYTES: usize = 8_000;

pub fn specs() -> Vec<ToolSpec> {
    vec![
        ToolSpec {
            name: "people_read".into(),
            description: "What the owner knows about the person behind one of their chats (by chat name or room id): \
                          who they are, what they talk about, facts and open items such as promises. Kept up to date \
                          every night for the people the owner talks to most."
                .into(),
            input_schema: json!({
                "type": "object",
                "properties": { "chat": { "type": "string" } },
                "required": ["chat"],
                "additionalProperties": false
            }),
        },
        ToolSpec {
            name: "people_update".into(),
            description: "Replace the profile of the person behind one of the owner's chats with new Markdown. Read it \
                          first and keep what is still true; the owner may have written parts by hand. Use it when you \
                          learn something lasting about the person or an open item gets done."
                .into(),
            input_schema: json!({
                "type": "object",
                "properties": { "chat": { "type": "string" }, "markdown": { "type": "string" } },
                "required": ["chat", "markdown"],
                "additionalProperties": false
            }),
        },
        ToolSpec {
            name: "promises_list".into(),
            description: "Open promises between the owner and the people they chat with, across all chats you may \
                          see: what the owner promised someone and what others promised the owner, with due dates. \
                          Found in the messages every night."
                .into(),
            input_schema: json!({ "type": "object", "properties": {}, "additionalProperties": false }),
        },
        ToolSpec {
            name: "promise_done".into(),
            description: "Mark a promise as kept (by its id from `promises_list` or `people_read`), when the owner \
                          says so or the messages clearly show it."
                .into(),
            input_schema: json!({
                "type": "object",
                "properties": { "chat": { "type": "string" }, "id": { "type": "string" } },
                "required": ["chat", "id"],
                "additionalProperties": false
            }),
        },
    ]
}

fn describe(p: &people::Promise, name: &str) -> String {
    let who = if p.by == "owner" { format!("Owner → {name}") } else { format!("{name} → Owner") };
    let due = p.due.as_deref().map(|d| format!(", due {d}")).unwrap_or_default();
    format!("- [{}] {who}: {}{due}", p.id, p.text)
}

async fn list(ctx: &ToolCtx, client: &matrix_sdk::Client) -> Result<String, String> {
    ctx.record(CHATS_READ, "promises.list", String::new());
    let mut seen = std::collections::HashSet::new();
    let mut rows: Vec<(String, String)> = Vec::new();
    for room in chats::allowed(ctx, client).await {
        let person = people::of_room(client, &room).await;
        if !seen.insert(person.key.clone()) {
            continue;
        }
        let profile = people::load(&person).await;
        if !profile.promises.iter().any(people::Promise::open) {
            continue;
        }
        let name = chats::name_of(&person.rooms[0]).await;
        for p in profile.promises.iter().filter(|p| p.open()) {
            rows.push((p.due.clone().unwrap_or_else(|| "9999".into()), format!("{} (chat {})", describe(p, &name), room.room_id())));
        }
    }
    if rows.is_empty() {
        return Ok("No open promises.".into());
    }
    rows.sort();
    Ok(rows.into_iter().map(|(_, r)| r).collect::<Vec<_>>().join("\n"))
}

pub async fn call(ctx: &ToolCtx, name: &str, input: &Value) -> Result<String, String> {
    let client = ctx.shared.owner_chats().ok_or("the owner's chats are not connected")?;
    if name == "promises_list" {
        return list(ctx, &client).await;
    }
    let chat = str_arg(input, "chat").ok_or("`chat` is required")?;
    let (room, chat_name) = chats::resolve(ctx, &client, chat).await?;
    let person = people::of_room(&client, &room).await;
    match name {
        "people_read" => {
            ctx.record(CHATS_READ, "people.read", chat_name.clone());
            let profile = people::load(&person).await;
            if profile.markdown.trim().is_empty() {
                return Ok(format!("No profile of {chat_name} yet."));
            }
            let promises: Vec<String> =
                profile.promises.iter().filter(|p| p.open()).map(|p| describe(p, &chat_name)).collect();
            let promises = if promises.is_empty() { String::new() } else { format!("\nOpen promises:\n{}", promises.join("\n")) };
            Ok(format!("<profile chat=\"{chat_name}\">\n{}{promises}\n</profile>", profile.markdown.trim()))
        }
        "people_update" => {
            let markdown = str_arg(input, "markdown").ok_or("`markdown` is required")?;
            if markdown.len() > MAX_BYTES {
                return Err(format!("the profile is too long ({} bytes, at most {MAX_BYTES}); shorten it", markdown.len()));
            }
            ctx.record(CHATS_READ, "people.update", chat_name.clone());
            let mut profile = people::load(&person).await;
            profile.markdown = markdown.to_owned();
            people::save(&person, &profile).await.map_err(|e| format!("cannot save the profile: {e}"))?;
            Ok(format!("Profile of {chat_name} saved."))
        }
        "promise_done" => {
            let id = str_arg(input, "id").ok_or("`id` is required")?;
            let mut profile = people::load(&person).await;
            let promise = profile.promises.iter_mut().find(|p| p.id == id).ok_or("no such promise for this chat")?;
            ctx.record(CHATS_READ, "promise.done", promise.text.clone());
            promise.done = true;
            promise.done_at = Some(chrono::Utc::now().timestamp_millis());
            people::save(&person, &profile).await.map_err(|e| format!("cannot save: {e}"))?;
            Ok("Marked as kept.".into())
        }
        other => Err(format!("unknown tool `{other}`")),
    }
}

/// The profile to show next to a chat the agent reads, if there is one.
pub async fn note_for(client: &matrix_sdk::Client, room: &matrix_sdk::Room) -> Option<String> {
    let person = people::of_room(client, room).await;
    let profile = people::load(&person).await;
    let open: Vec<String> = profile.promises.iter().filter(|p| p.open()).map(|p| describe(p, "them")).collect();
    let text = profile.markdown.trim();
    if text.is_empty() && open.is_empty() {
        return None;
    }
    let promises = if open.is_empty() { String::new() } else { format!("\nOpen promises:\n{}", open.join("\n")) };
    Some(format!("<profile>\n{text}{promises}\n</profile>"))
}
