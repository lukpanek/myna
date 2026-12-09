//! memory.md, the agent's notebook (state `app.myna.agent.memory` in its DM, `{ markdown }`).
//! The owner edits the same document in Myna; last write wins.

use serde_json::{Value, json};

use super::{MEMORY, ToolCtx, str_arg};
use crate::llm::ToolSpec;

pub const AGENT_MEMORY: &str = "app.myna.agent.memory";
/// Same cap as Myna's editor: the state event must stay under 64 KB.
const MEMORY_MAX_BYTES: usize = 60_000;

pub fn specs() -> Vec<ToolSpec> {
    vec![
        ToolSpec {
            name: "memory_add".into(),
            description: "Save a lasting fact to your memory.md (the owner's preferences, people, \
                          ongoing matters, decisions). One short line per fact. Use `section` to file it \
                          under a `## heading` (created when missing)."
                .into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "note": { "type": "string", "description": "The fact, one line, no leading dash." },
                    "section": { "type": "string", "description": "Optional heading, e.g. \"Lidé\" or \"Preference\"." }
                },
                "required": ["note"],
                "additionalProperties": false
            }),
        },
        ToolSpec {
            name: "memory_replace".into(),
            description: "Change or delete part of memory.md: `old` must match exactly one place in the \
                          current text; `new` replaces it (empty string deletes it). Use it to correct \
                          outdated facts."
                .into(),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "old": { "type": "string" },
                    "new": { "type": "string" }
                },
                "required": ["old", "new"],
                "additionalProperties": false
            }),
        },
        ToolSpec {
            name: "memory_rewrite".into(),
            description: "Replace the whole memory.md, e.g. to reorganize it. Keep every fact that is \
                          still true. Prefer memory_add / memory_replace for small changes."
                .into(),
            input_schema: json!({
                "type": "object",
                "properties": { "markdown": { "type": "string" } },
                "required": ["markdown"],
                "additionalProperties": false
            }),
        },
    ]
}

pub async fn call(ctx: &ToolCtx, name: &str, input: &Value) -> Result<String, String> {
    match name {
        "memory_add" => {
            let note = str_arg(input, "note").ok_or("`note` is required")?;
            let note = note.trim_start_matches(['-', '*', ' ']).replace('\n', " ");
            let mut memory = ctx.memory.lock().await;
            let next = add_note(&memory, &note, str_arg(input, "section"));
            save(ctx, &next).await?;
            *memory = next;
            ctx.record(MEMORY, "memory.add", note.clone());
            Ok(format!("Saved: {note}"))
        }
        "memory_replace" => {
            let old = input.get("old").and_then(Value::as_str).filter(|o| !o.is_empty()).ok_or("`old` is required")?;
            let new = input.get("new").and_then(Value::as_str).unwrap_or_default();
            let mut memory = ctx.memory.lock().await;
            match memory.matches(old).count() {
                0 => return Err("`old` was not found in memory.md; read it again from the prompt".into()),
                1 => {}
                n => return Err(format!("`old` matches {n} places; include more surrounding text")),
            }
            let next = memory.replacen(old, new, 1);
            save(ctx, &next).await?;
            *memory = next;
            let (kind, summary) = if new.trim().is_empty() {
                ("memory.remove", old.trim().to_owned())
            } else {
                ("memory.replace", format!("{} → {}", old.trim(), new.trim()))
            };
            ctx.record(MEMORY, kind, summary);
            Ok("memory.md updated".into())
        }
        "memory_rewrite" => {
            let markdown = input.get("markdown").and_then(Value::as_str).ok_or("`markdown` is required")?;
            let mut memory = ctx.memory.lock().await;
            save(ctx, markdown).await?;
            *memory = markdown.to_owned();
            ctx.record(MEMORY, "memory.rewrite", String::new());
            Ok("memory.md rewritten".into())
        }
        other => Err(format!("unknown tool `{other}`")),
    }
}

async fn save(ctx: &ToolCtx, markdown: &str) -> Result<(), String> {
    if markdown.len() > MEMORY_MAX_BYTES {
        return Err(format!(
            "memory.md would be {} bytes, the limit is {MEMORY_MAX_BYTES}; condense it with memory_rewrite",
            markdown.len()
        ));
    }
    ctx.home
        .send_state_event_raw(AGENT_MEMORY, "", json!({ "markdown": markdown }))
        .await
        .map(|_| ())
        .map_err(|e| format!("saving memory.md failed: {e}"))
}

/// Appends `- note`, under `## section` when given (the heading is created when missing).
fn add_note(memory: &str, note: &str, section: Option<&str>) -> String {
    let line = format!("- {note}");
    let body = memory.trim_end();
    let Some(section) = section else {
        return if body.is_empty() { format!("{line}\n") } else { format!("{body}\n{line}\n") };
    };
    let heading = format!("## {section}");
    let lines: Vec<&str> = body.lines().collect();
    let Some(start) = lines.iter().position(|l| l.trim().eq_ignore_ascii_case(&heading)) else {
        let sep = if body.is_empty() { "" } else { "\n\n" };
        return format!("{body}{sep}{heading}\n{line}\n");
    };
    // End of the section: next heading of the same or higher level, else end of file.
    let end = lines[start + 1..]
        .iter()
        .position(|l| l.starts_with("# ") || l.starts_with("## "))
        .map(|i| start + 1 + i)
        .unwrap_or(lines.len());
    // Insert after the last non-empty line of the section.
    let mut at = end;
    while at > start + 1 && lines[at - 1].trim().is_empty() {
        at -= 1;
    }
    let mut out: Vec<String> = lines.iter().map(|l| l.to_string()).collect();
    out.insert(at, line);
    format!("{}\n", out.join("\n"))
}

#[cfg(test)]
mod tests {
    use super::add_note;

    #[test]
    fn adds_to_sections() {
        assert_eq!(add_note("", "a", None), "- a\n");
        assert_eq!(add_note("- a", "b", None), "- a\n- b\n");
        assert_eq!(add_note("- a", "b", Some("Lidé")), "- a\n\n## Lidé\n- b\n");
        let doc = "## Lidé\n- Petr\n\n## Práce\n- X\n";
        assert_eq!(add_note(doc, "Jana", Some("Lidé")), "## Lidé\n- Petr\n- Jana\n\n## Práce\n- X\n");
        assert_eq!(add_note(doc, "Y", Some("Práce")), "## Lidé\n- Petr\n\n## Práce\n- X\n- Y\n");
    }
}
