//! Scheduled tasks: state `app.myna.agent.task` in the agent's DM, state key = task id,
//! `{ title, prompt, cron | at, tz?, enabled }`. Myna shows and edits them too; an empty content
//! removes a task. The scheduler in `agent.rs` asks [`due`] every 30 s.

use chrono::{DateTime, FixedOffset, NaiveDateTime, TimeZone, Utc};
use chrono_tz::Tz;
use croner::Cron;
use matrix_sdk::Room;
use matrix_sdk::deserialized_responses::RawAnySyncOrStrippedState;
use serde_json::{Map, Value, json};

use super::{TASKS, ToolCtx, str_arg};
use crate::llm::ToolSpec;
use crate::store::random_secret;

pub const AGENT_TASK: &str = "app.myna.agent.task";
/// Recurring tasks may not fire more often than this.
const MIN_INTERVAL_MINUTES: i64 = 30;
const MAX_TASKS: usize = 50;

struct Task {
    id: String,
    content: Map<String, Value>,
}

impl Task {
    fn str(&self, key: &str) -> Option<&str> {
        self.content.get(key).and_then(Value::as_str).filter(|s| !s.is_empty())
    }
    fn title(&self) -> &str {
        self.str("title").unwrap_or(&self.id)
    }
    /// Tasks made in Myna may have only a title; it then serves as the instruction.
    fn prompt(&self) -> &str {
        self.str("prompt").unwrap_or_else(|| self.title())
    }
    fn enabled(&self) -> bool {
        self.content.get("enabled").and_then(Value::as_bool) != Some(false)
    }
    fn tz(&self, default: Tz) -> Tz {
        self.str("tz").and_then(|t| t.parse().ok()).unwrap_or(default)
    }
    fn at(&self) -> Option<DateTime<FixedOffset>> {
        self.str("at").and_then(|a| DateTime::parse_from_rfc3339(a).ok())
    }
    fn cron(&self) -> Option<Cron> {
        self.str("cron").and_then(|c| c.parse().ok())
    }
}

pub struct DueTask {
    pub id: String,
    pub title: String,
    pub prompt: String,
    /// One-off: removed when it fires.
    pub once: bool,
}

async fn load(home: &Room) -> Vec<Task> {
    let Ok(events) = home.get_state_events(AGENT_TASK.into()).await else { return Vec::new() };
    events
        .into_iter()
        .filter_map(|raw| {
            let json = match raw {
                RawAnySyncOrStrippedState::Sync(raw) => raw.json().get().to_owned(),
                RawAnySyncOrStrippedState::Stripped(raw) => raw.json().get().to_owned(),
            };
            let value: Value = serde_json::from_str(&json).ok()?;
            let id = value["state_key"].as_str()?.to_owned();
            let content = value["content"].as_object()?.clone();
            (!content.is_empty()).then_some(Task { id, content })
        })
        .collect()
}

/// Tasks that fell due in `(since, now]`.
pub async fn due(home: &Room, tz: Tz, since: DateTime<Utc>, now: DateTime<Utc>) -> Vec<DueTask> {
    let mut out = Vec::new();
    for task in load(home).await {
        if !task.enabled() {
            continue;
        }
        let once = task.at().is_some();
        let fire = if let Some(at) = task.at() {
            at <= now
        } else if let Some(cron) = task.cron() {
            let start = since.with_timezone(&task.tz(tz));
            cron.find_next_occurrence(&start, false).is_ok_and(|next| next <= now)
        } else {
            false
        };
        if fire {
            out.push(DueTask { id: task.id.clone(), title: task.title().to_owned(), prompt: task.prompt().to_owned(), once });
        }
    }
    out
}

pub async fn remove(home: &Room, id: &str) -> anyhow::Result<()> {
    home.send_state_event_raw(AGENT_TASK, id, json!({})).await?;
    Ok(())
}

pub fn specs(tz: Tz) -> Vec<ToolSpec> {
    let schedule = json!({
        "at": {
            "type": "string",
            "description": format!("One-off: local date and time, e.g. 2026-12-24T18:00 (in {tz} unless `tz` is given).")
        },
        "cron": {
            "type": "string",
            "description": "Recurring: 5-field cron (minute hour day month weekday), e.g. \"0 8 * * 1-5\" = weekdays at 8:00. At most every 30 minutes."
        },
        "tz": { "type": "string", "description": format!("IANA time zone; default {tz}.") }
    });
    let mut create_props = json!({
        "title": { "type": "string", "description": "Short name shown in Myna." },
        "prompt": { "type": "string", "description": "What to do when it fires, as an instruction to yourself." }
    });
    let mut update_props = json!({
        "id": { "type": "string" },
        "title": { "type": "string" },
        "prompt": { "type": "string" },
        "enabled": { "type": "boolean" }
    });
    for (key, value) in schedule.as_object().unwrap() {
        create_props[key] = value.clone();
        update_props[key] = value.clone();
    }
    vec![
        ToolSpec {
            name: "task_list".into(),
            description: "List your scheduled tasks and reminders with their ids and next run.".into(),
            input_schema: json!({ "type": "object", "properties": {}, "additionalProperties": false }),
        },
        ToolSpec {
            name: "task_create".into(),
            description: "Schedule a task: give exactly one of `at` (one-off, e.g. a reminder) or `cron` (recurring)."
                .into(),
            input_schema: json!({
                "type": "object",
                "properties": create_props,
                "required": ["title", "prompt"],
                "additionalProperties": false
            }),
        },
        ToolSpec {
            name: "task_update".into(),
            description: "Change a task by id; only the given fields change. Setting `at` or `cron` replaces the schedule."
                .into(),
            input_schema: json!({
                "type": "object",
                "properties": update_props,
                "required": ["id"],
                "additionalProperties": false
            }),
        },
        ToolSpec {
            name: "task_delete".into(),
            description: "Delete a task by id.".into(),
            input_schema: json!({
                "type": "object",
                "properties": { "id": { "type": "string" } },
                "required": ["id"],
                "additionalProperties": false
            }),
        },
    ]
}

pub async fn call(ctx: &ToolCtx, name: &str, input: &Value) -> Result<String, String> {
    let tz = ctx.shared.tz;
    match name {
        "task_list" => {
            let tasks = load(&ctx.home).await;
            if tasks.is_empty() {
                return Ok("No tasks.".into());
            }
            Ok(tasks
                .iter()
                .map(|t| {
                    let state = if t.enabled() { "" } else { " [paused]" };
                    format!("- {} \"{}\"{state}: {}. Prompt: {}", t.id, t.title(), describe(t, tz), t.prompt())
                })
                .collect::<Vec<_>>()
                .join("\n"))
        }
        "task_create" => {
            let title = str_arg(input, "title").ok_or("`title` is required")?;
            let prompt = str_arg(input, "prompt").ok_or("`prompt` is required")?;
            if load(&ctx.home).await.len() >= MAX_TASKS {
                return Err(format!("you already have {MAX_TASKS} tasks; delete some first"));
            }
            let mut content = Map::new();
            content.insert("title".into(), json!(title));
            content.insert("prompt".into(), json!(prompt));
            content.insert("enabled".into(), json!(true));
            apply_schedule(&mut content, input, tz, true)?;
            let task = Task { id: format!("t{}", random_secret(10).to_lowercase()), content };
            save(ctx, &task).await?;
            let when = describe(&task, tz);
            ctx.record(TASKS, "task.create", format!("{title} · {when}"));
            Ok(format!("Created task {}: {when}", task.id))
        }
        "task_update" => {
            let id = str_arg(input, "id").ok_or("`id` is required")?;
            let mut task = load(&ctx.home).await.into_iter().find(|t| t.id == id).ok_or(format!("no task `{id}`"))?;
            for key in ["title", "prompt"] {
                if let Some(value) = str_arg(input, key) {
                    task.content.insert(key.into(), json!(value));
                }
            }
            if let Some(enabled) = input.get("enabled").and_then(Value::as_bool) {
                task.content.insert("enabled".into(), json!(enabled));
            }
            apply_schedule(&mut task.content, input, tz, false)?;
            save(ctx, &task).await?;
            let when = describe(&task, tz);
            ctx.record(TASKS, "task.update", format!("{} · {when}", task.title()));
            Ok(format!("Updated task {id}: {when}"))
        }
        "task_delete" => {
            let id = str_arg(input, "id").ok_or("`id` is required")?;
            let task = load(&ctx.home).await.into_iter().find(|t| t.id == id).ok_or(format!("no task `{id}`"))?;
            remove(&ctx.home, id).await.map_err(|e| format!("cannot delete: {e}"))?;
            ctx.record(TASKS, "task.delete", task.title().to_string());
            Ok(format!("Deleted task {id}"))
        }
        other => Err(format!("unknown tool `{other}`")),
    }
}

async fn save(ctx: &ToolCtx, task: &Task) -> Result<(), String> {
    ctx.home
        .send_state_event_raw(AGENT_TASK, &task.id, Value::Object(task.content.clone()))
        .await
        .map(|_| ())
        .map_err(|e| format!("saving the task failed: {e}"))
}

/// Writes `at` / `cron` / `tz` from the tool input. `required`: one of `at` and `cron` must be given.
fn apply_schedule(content: &mut Map<String, Value>, input: &Value, default_tz: Tz, required: bool) -> Result<(), String> {
    let tz = match str_arg(input, "tz") {
        Some(name) => {
            let tz: Tz = name.parse().map_err(|_| format!("`{name}` is not an IANA time zone"))?;
            content.insert("tz".into(), json!(name));
            tz
        }
        None => content.get("tz").and_then(Value::as_str).and_then(|t| t.parse().ok()).unwrap_or(default_tz),
    };
    match (str_arg(input, "at"), str_arg(input, "cron")) {
        (Some(_), Some(_)) => Err("give either `at` or `cron`, not both".into()),
        (Some(at), None) => {
            let at = parse_at(at, tz)?;
            if at < Utc::now() - chrono::Duration::minutes(1) {
                return Err(format!("{} is in the past", at.with_timezone(&tz).format("%Y-%m-%d %H:%M")));
            }
            content.remove("cron");
            content.insert("at".into(), json!(at.to_rfc3339()));
            Ok(())
        }
        (None, Some(cron)) => {
            check_cron(cron, tz)?;
            content.remove("at");
            content.insert("cron".into(), json!(cron));
            Ok(())
        }
        (None, None) if required => Err("give `at` (one-off) or `cron` (recurring)".into()),
        (None, None) => Ok(()),
    }
}

/// `2026-12-24T18:00`, `2026-12-24 18:00[:00]` in `tz`, or RFC 3339 with an offset.
pub(crate) fn parse_at(text: &str, tz: Tz) -> Result<DateTime<FixedOffset>, String> {
    if let Ok(at) = DateTime::parse_from_rfc3339(text) {
        return Ok(at);
    }
    for format in ["%Y-%m-%dT%H:%M", "%Y-%m-%d %H:%M", "%Y-%m-%dT%H:%M:%S", "%Y-%m-%d %H:%M:%S"] {
        if let Ok(naive) = NaiveDateTime::parse_from_str(text, format) {
            let local = tz.from_local_datetime(&naive).earliest().ok_or(format!("{text} does not exist in {tz}"))?;
            return Ok(local.fixed_offset());
        }
    }
    Err(format!("cannot read `{text}`; use e.g. 2026-12-24T18:00"))
}

fn check_cron(text: &str, tz: Tz) -> Result<(), String> {
    let cron: Cron = text.parse().map_err(|e| format!("bad cron `{text}`: {e}"))?;
    let now = Utc::now().with_timezone(&tz);
    let first = cron.find_next_occurrence(&now, false).map_err(|e| format!("`{text}` never fires: {e}"))?;
    let second = cron.find_next_occurrence(&first, false).map_err(|e| format!("`{text}`: {e}"))?;
    if second - first < chrono::Duration::minutes(MIN_INTERVAL_MINUTES) {
        return Err(format!("`{text}` fires too often; at most every {MIN_INTERVAL_MINUTES} minutes"));
    }
    Ok(())
}

fn describe(task: &Task, default_tz: Tz) -> String {
    let tz = task.tz(default_tz);
    if let Some(at) = task.at() {
        return format!("once at {}", at.with_timezone(&tz).format("%Y-%m-%d %H:%M"));
    }
    let Some(text) = task.str("cron") else { return "no schedule".into() };
    match task.cron().and_then(|c| c.find_next_occurrence(&Utc::now().with_timezone(&tz), false).ok()) {
        Some(next) => format!("cron `{text}`, next {}", next.format("%Y-%m-%d %H:%M")),
        None => format!("cron `{text}` (invalid)"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_local_times() {
        let tz: Tz = "Europe/Prague".parse().unwrap();
        assert_eq!(parse_at("2026-12-24T18:00", tz).unwrap().to_rfc3339(), "2026-12-24T18:00:00+01:00");
        assert_eq!(parse_at("2026-07-01 08:30", tz).unwrap().to_rfc3339(), "2026-07-01T08:30:00+02:00");
        assert!(parse_at("zítra", tz).is_err());
    }

    #[test]
    fn limits_cron() {
        let tz: Tz = "Europe/Prague".parse().unwrap();
        assert!(check_cron("0 8 * * 1-5", tz).is_ok());
        assert!(check_cron("*/5 * * * *", tz).is_err());
        assert!(check_cron("nonsense", tz).is_err());
    }
}
