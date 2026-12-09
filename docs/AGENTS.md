# Myna Agents — design

Personal AI agents in the spirit of Meta Muse / xAI Grok Bot: **standalone**, always-on, act for the
owner (with approval), connected to the owner's services. Several specialized agents, grouped into
workspaces. Agents are *not* bots inside bridged chats; the owner's chats are one of their tools.

Status: app side done. Service (`services/agent/`): phases 1–2 written (manager, control room,
`create_agent` / `delete_agent`, chat with agents on CERIT or Claude) and tested against Synapse.
Phase 3: general and Myna tools with run cards (see *Tools* below), scheduled tasks, approvals,
the owner's chats, MCP connections (Settings → Propojení), Gmail, Google Calendar and Slack. Outlook tools and workspaces not written. Myna reads/writes everything below
(`src/matrix/agents.ts`, live store `src/features/agents/live-store.ts`); until the server has agent
rooms or a control room, the Agenti page shows mock data (`demo-store.ts`).

## Principles

- **Everything goes through Matrix.** Myna never talks to the agent service directly. Agents are
  Matrix users, conversations are encrypted rooms, config is room state. History, sync across
  devices and access from a phone (any Matrix client) come for free.
- **Text fallback everywhere.** Every custom payload rides on an `m.room.message` with a readable
  `body`, so an agent is usable from Element on a phone; Myna renders the rich version.
- **No side effect without approval** (v1). Read-only tools run freely; anything that sends,
  books, deletes or writes waits for the owner's ✅.
- **One owner per service.** The service obeys one Matrix user (`owner` in config) and nobody else.

## Architecture

```
┌──────────┐      Matrix (E2EE)      ┌──────────────┐        ┌──────────────────────────┐
│  Myna    │ ◄─────────────────────► │  homeserver  │ ◄────► │  myna-agent (service)    │
│ (desktop)│                         │  + bridges   │        │  one process, N agents   │
└──────────┘                         └──────────────┘        │  ├ LLM: CERIT / Claude   │
      │ opens OAuth URL in browser                           │  ├ Gmail / MS Graph      │
      └─────────────────────────── HTTPS callback ─────────► │  ├ MCP (remote, HTTP)    │
                                                             │  └ owner's chats (ph. 3) │
                                                             └──────────────────────────┘
```

- **Service:** Rust, tokio, `matrix-sdk` (features `e2e-encryption`, `sqlite`); MCP client and server
  written by hand (`connections.rs`, `mcp.rs`).
  Lives in this repo under `services/agent/` (own Cargo crate, not part of the Tauri workspace).
  Ships as one Docker image next to the homeserver; one data volume.
- **LLM providers** (`[providers.<id>]` in `agent.toml`, picked per agent):
  - `kind = "openai"`: any OpenAI-compatible `/chat/completions` with `tools`, first CERIT
    AI-as-a-Service (`llm.ai.e-infra.cz`, data stays in CZ). The model must support tool calling.
  - `kind = "claude-code"` (default for Claude): the owner's own Claude subscription. The service runs
    the unmodified Claude Code CLI (`claude -p`) signed in with the owner's `claude setup-token`
    token (`CLAUDE_CODE_OAUTH_TOKEN`). Anthropic allows subscription credentials only inside Claude
    Code and its own apps, so the service never calls the API with that token itself. Claude Code
    runs the tool loop: built-in tools off (`--tools ""`), the agent's tools come from the service as
    an MCP server (`--mcp-config`, `--strict-mcp-config`), everything else denied
    (`--permission-mode dontAsk`), API keys stripped from its env. One fresh session per run, room
    history in the prompt. Side-effect tools only *propose* (post the approval and return "waiting
    for approval"); on ✅ the service performs the action itself and starts a new run to report.
    Usage counts against the subscription's limits, shared with the owner's own Claude Code use.
  - `kind = "anthropic"` (optional): Claude Messages API with a Console key, billed per token (raw HTTP
    with `reqwest`, there is no official Rust SDK; not through an OpenAI-compatible shim).
  Keys only in env vars (`api_key_env`). The service publishes `{ providers: [{ id, name, host,
  models }] }` in the control room state (`app.myna.agents.control`); Myna's model picker groups by
  provider and shows the host as "where data goes". Without it Myna shows built-in defaults.
- **Claude API specifics** (`llm/anthropic.rs`, only for `kind = "anthropic"`): API version `2026-10-21`; thinking left at the model
  default (always on for Opus 5.5), depth via `output_config.effort` (per provider in `agent.toml`;
  `high` for tool-heavy agents, Opus 5.5 defaults to `medium`); `fallbacks: "default"` (beta
  `server-side-fallback-2026-07-01`) so a refusal is retried on the fallback model; the system
  prompt is one cached block. Thinking blocks are bound to the exact conversation: within a run the
  assistant turns go back verbatim (`Message.raw`), a parked run (waiting for approval) is stored
  with its full transcript and resumed unchanged, and the current time goes into the messages, never
  into the system prompt. History rebuilt from Matrix between runs is plain text without thinking.

## Identities and rooms

| Thing | Matrix |
|---|---|
| Manager | The service's own account `@myna-agents:<server>`. Creates agent accounts, answers Myna's control requests. |
| Control room | DM owner ↔ manager, room state `app.myna.agents.control` (empty marker). |
| Agent | Regular account `@agent-<slug>:<server>` (`user_type: bot`), created by the manager via the Synapse admin API with a random password. Own device ("Myna Agent"), encrypted sqlite store, self-signed cross-signing. |
| Agent room | DM owner ↔ agent, created by the agent; owner gets PL 100. Marker: state `app.myna.agent.config`. |
| Workspace | Matrix space created by the owner, state `app.myna.workspace` marker. Rooms inside = projects/topics; agents are invited where they work. |

### Room state (agent room)

`app.myna.agent.config` (state_key `""`), written by Myna, read by the service:

```jsonc
{
  "name": "Pošťák",
  // DiceBear "gaze" (CC0), rendered locally by Myna; unset fields follow from the seed
  "avatar": { "seed": "Postak", "shape": "square", "eyes": "happy", "body": "#1971c2", "animated": true },
  "avatar_mxc": "mxc://…",        // still PNG of the avatar, uploaded by Myna
  "provider": "cerit",            // [providers.<id>] in agent.toml; missing = default_provider
  "model": "…",
  "tools": ["memory", "gmail.read", "gmail.send"],
  "chat_rooms": ["!abc:server"],   // allowlist for owner-chat tools (phase 3)
  "accounts": ["google:me@gmail.com"],   // Google / Microsoft accounts it may use; missing = all
  "delegates": ["@agent-planovac:server"]   // agents it may hand work to (phase 5)
}
```

Myna renders the avatar as a PNG on every avatar change (and once for older agents) and stores
its `avatar_mxc`; the service copies `name` and `avatar_mxc` to the agent's Matrix profile at start
and before each run, so notifications and other clients show the same face.

`app.myna.agent.task` (state_key = task id): scheduled work, made in Myna or by the agent
(`task_*` tools). Either `cron` (recurring, at most every 30 min) or `at` (one-off, RFC 3339; the
service removes the task when it fires). `tz` defaults to `timezone` in agent.toml. Tasks made in
Myna may lack `prompt`; the title is the instruction then. Missed cron runs (service down) are
skipped, missed one-offs fire late.

```jsonc
{ "title": "Ranní přehled pošty", "prompt": "Projdi nepřečtené maily…",
  "cron": "0 8 * * 1-5", "tz": "Europe/Prague", "enabled": true }
{ "title": "Zubař", "prompt": "Připomeň majiteli, ať zavolá zubaři.", "at": "2026-12-09T09:00:00+01:00", "enabled": true }
```

`app.myna.agent.connections` (state_key `""`, written by the service):
`{ "connected": { "gmail": { "account": "me@gmail.com" } } }`. MCP connections are not per agent:
they belong to the owner (control room state `mcp`, see *Control requests*); an agent uses the ones
listed in its `tools` as `mcp:<connection id>`.

Two markdown documents, each `{ "markdown": "…" }` (state_key `""`, max 60 kB so the event stays under
the 64 KB limit; Myna refuses to save larger ones):

- `app.myna.agent.soul` — **soul.md**, who the agent is, how it talks, what it must never do. Written
  by the owner in Myna's markdown editor; the service only reads it (system prompt).
- `app.myna.agent.memory` — **memory.md**, the agent's notebook. The agent's `memory` tool appends and
  rewrites it; the owner can edit it too. Last write wins (state events), so the service re-reads it
  right before writing.

Legacy shapes still read by Myna: `config.persona` → soul, `memory.facts[]` → `- fact` lines.

`app.myna.workspace.context` on a space: `{ "brief": "…" }`, appended to the system prompt of any
agent working in a room of that space.

### Timeline payloads

Each is an `m.room.message` (`msgtype: m.notice`) with a readable `body` plus one extra key:

- **Quick replies** `app.myna.agent.suggestions: ["Ano", "Ne"]` on an agent's text reply (up to 4).
  Myna shows buttons under the newest message; a click sends the text.
- **Run card** `app.myna.agent.run`: `{ run_id, status: "running"|"done"|"failed", steps: [{ tool, kind, summary }] }`.
  `kind` (`chats.read`, `memory.add`, `web.fetch`, …) picks the icon and verb in Myna; `summary` is plain text
  (no emoji).
  Posted with the first tool step (`status: "running"`), edited via `m.replace` as steps come (bursts
  within ~0.7 s merged) and once more with the outcome (`done` / `failed` / `stopped`). Runs without
  tools get no card. Body e.g. "🔧 Hledám v Gmailu…".
- **Streamed reply** (Claude Code agents, `--include-partial-messages`): the reply is posted once its
  first sentence is finished, with `app.myna.agent.streaming: true`, and edited (`m.replace`, at most
  every 0.6 s) as further sentences or lines finish (inside a code block only whole lines). Myna types
  the new text in smoothly with a caret and keeps the view at the bottom while you are there. The last edit carries
  the finished reply and `app.myna.agent.streamed: true` on the edit itself: Myna notifies about that
  edit only, never about the draft. Text before a tool call is not streamed (redacted if it was
  already posted), so the answer lands below the run card. Stopped or failed runs leave the draft,
  marked finished. Chat providers (CERIT, Claude API) post the reply whole.
- **Stop** `app.myna.agent.stop` (message-like event, `{}`), sent by the owner from Myna's composer
  (the send button turns into Stop while an agent types or a run card is running). The service drops
  the runs in that room (Claude Code is killed, HTTP calls cancelled) and posts an error notice with
  `code: "stopped"`.
- **Voice transcript** `app.myna.transcript` `{ text, lang }` inside a voice message Myna sends to an
  agent room (on-device, macOS 26+). Without it the service uses `[transcription]` from agent.toml
  (OpenAI-compatible `/audio/transcriptions`), else tells the agent there is no transcript.
- **Error** `app.myna.agent.error`: `{ code: "rate_limit"|"timeout"|"failed", detail, resets_at? }` (ms) on a notice
  when a run fails. Myna renders a localized card ("limit resets at …"); the body is an English fallback.
  Claude Code runs are read as a stream: a `rate_limit_event` with `status: "rejected"` followed by a
  rate-limit `api_retry` (or a retry delay over a minute, or 3 rate-limit retries) stops the run at once
  instead of waiting for the 10-minute timeout.
- **Approval** `app.myna.agent.approval`: `{ id, tool, summary, preview, status: "pending"|"approved"|"rejected"|"expired" }`.
  `preview` shows the exact effect (recipient, subject, full text). Body ends with "Schval ✅, zamítni ❌".
  The owner answers with an `m.annotation` reaction ✅ / ❌ (Myna's buttons send the same reaction);
  the service ignores reactions from anyone else and edits the message with the final status.

### Control requests (control room)

Myna → manager, `m.room.message` with `app.myna.agents.request`; manager answers in a reply with
`app.myna.agents.response` (`{ request_id, ok, error? , … }`).

- `create_agent { slug, name, config }` → `{ user_id, room_id }`; the manager creates the agent DM with
  `config` as initial `app.myna.agent.config` state and invites the owner; Myna joins `room_id`.
- `delete_agent { user_id }` → the manager stops the agent, removes its tasks, connections and OAuth
  tokens, leaves its rooms and deactivates the account. Myna leaves and forgets the agent DM and drops
  it from the synced layout.
- `mcp_add { name, url, auth, id? }` → `{ id }`: one of the owner's MCP connections. `auth` is
  `{ type: "none" }`, `{ type: "bearer", token }` or `{ type: "oauth", access_token, refresh_token?,
  expires_in?, token_endpoint, client_id, client_secret?, resource? }`. Myna runs the OAuth flow
  itself (`src-tauri/src/mcp_oauth.rs`: protected resource metadata → authorization server metadata
  → dynamic client registration → PKCE in the browser with a loopback redirect
  `http://127.0.0.1:<port>/callback` → code exchange), so the service needs no public callback; the
  service refreshes the tokens from then on. Mobile Myna runs the same flow in JS
  (`src/features/agents/oauth.ts`) with the redirect `myna://oauth/mcp` in the system auth session.
  The manager connects, lists the tools, stores the
  connection in `data/connections.json` (0600) and **redacts the request** when it carried
  credentials. With `id` the existing connection gets the new credentials (sign in again) and keeps
  its id.
- `mcp_remove { id }`, `mcp_refresh { id }` (reconnect, reload tools), `mcp_auto { id, tool, auto }`
  (the owner lets a tool run without approval).
- The control room state carries `mcp: [{ id, name, url, auth: "none"|"bearer"|"oauth", status:
  "connecting"|"ok"|"auth"|"error", error?, tools: [{ name, title?, description, read_only, auto }] }]`,
  no secrets; republished whenever a status or tool list changes.
- `connect_chats { login_token | password, secrets? }` → `{ device_id }`. The manager logs in to the
  owner's account as a new device ("Myna Agent (chaty)"; `login_token` from `POST
  /login/get_token` when the server offers `m.get_login_token`, else the password), imports
  `secrets` (Myna's `exportSecretsBundle()`: cross-signing private keys + key backup key, the same
  bundle as QR login) so the device is verified and can download old room keys, then **redacts the
  request**. Only the session (token, device id, store passphrase) is kept, under the owner's id in
  state.json; the store lives in `data/matrix/owner-<localpart>`. The control room state gets
  `chats: { device_id }` (`null` when disconnected).
- `disconnect_chats` → logs that device out and deletes its store.
- `people_refresh { room_id, lang }` → `{ markdown }`: writes the profile of the person behind that chat now
  (see *People* below), whatever their activity. Takes up to a few minutes; Myna waits 3 min.
- `oauth_start { provider: "google"|"microsoft", redirect_uri, login_hint? }` → `{ auth_url, state }`. Myna first
  opens a loopback listener on the owner's machine (`src-tauri/src/account_oauth.rs`,
  `http://127.0.0.1:<port>/callback` for Google, `http://localhost:<port>/callback` for Microsoft);
  the service makes the PKCE verifier and `state` (kept in memory for 15 min) and builds the URL
  with its own client id. Myna opens it in the browser and catches the redirect.
  Mobile Myna (`../myna-mobile`) cannot listen on a loopback port: it sends the app-scheme redirect
  the service publishes as `accounts.<provider>.mobile_redirect` (Google: a separate iOS client,
  `[google] mobile_client_id`, redirect `com.googleusercontent.apps.<id>:/oauth2redirect`;
  Microsoft: `[microsoft] mobile_redirect_uri`, e.g. `myna://oauth/microsoft`, registered on the
  Entra app). The service then builds the URL with the mobile client, redeems the code without a
  secret and remembers the client per account for refreshes.
  `login_hint` (an address) preselects the account when signing in again; Google always shows the
  account picker (`prompt=select_account consent`) so another account can be added.
- `oauth_finish { state, code }` → `{ provider, account, email }`. The service redeems the code with
  the verifier and its client secret, reads the address (Google userinfo / Graph `/me`), stores the
  account and **redacts the request**. Any number of accounts per provider, keyed by address
  (`account` id `google:me@gmail.com`); signing in again with the same address replaces its tokens.
- `oauth_disconnect { provider, account? }` → forgets that account (Google: its grant is revoked
  too). Without `account` (clients from before several accounts) the provider's first one goes.

The control room state carries `accounts: { google: { configured, mobile_redirect, accounts, account },
microsoft: … }`; `accounts` is a list of `{ id, email, name, scopes, status: "ok"|"reauth",
connected_at }`, `account` its first item (or `null`) for older clients; `configured` says whether
agent.toml has the provider's app. No tokens ever go to Matrix. `data/accounts.json` is
`{ accounts: [...] }` (the first version, one account per provider, is read and converted).

Myna therefore needs no admin rights on the homeserver.

## People

Profiles of the people the owner chats with (`services/agent/src/people.rs`): who they are, what
they talk about, facts worth remembering, open items (promises both ways, unanswered questions).
One person = one DM, or the DMs the owner linked in Myna (`cz.myna.contacts`).

- **Storage:** room account data `app.myna.person` on the owner's account, the same content in every DM
  of the person: `{ markdown, updated_at, until, promises }` (ms; `until` = newest message covered).
  Not end-to-end encrypted, like the agent documents.
- **Promises** are separate items, not part of the markdown: `{ id, text, by: "owner"|"them", due?
  (YYYY-MM-DD), at (ms), done?, done_at?, dismissed? }`. The model answers with JSON `{ profile,
  promises }`; the service merges (`people::merge`): known ids get updated, done never reopens, new
  ones repeating a known text are dropped, done ones go after 60 days. `dismissed` = the owner said
  "not a promise" (hidden, kept so it is not found again).
- **Nightly** at `[people] hour` (agent.toml), while the owner's chats are connected: only important
  people get a profile: at least `min_messages` messages in the last `days`, `min_owner_messages` of
  them from the owner, or a favourite chat; low-priority chats never. An existing profile is rewritten
  only after `min_new_messages` new messages. At most `max_per_night`, most active first; a usage limit
  ends the night. One model call per person (provider/model from `[people]`, else the default).
- **Language:** Myna's language (`cs`/`sk`/`en`): `lang` in `people_refresh`, and for the nightly run
  global account data `app.myna.locale` `{ locale }`, which Myna keeps in step with its setting. The
  prompt names the language and gives the headings in it; an older profile in another language is
  translated on its next update.
- **On request:** anyone else when the owner presses *Vytvořit profil* in the chat details
  (`people_refresh`).
- **Myna:** section *Co si pamatuju* in the details of a DM (`src/features/details/person-profile.tsx`):
  shows, regenerates and edits the profile and the person's open promises (edits are written straight
  to the account data; the model keeps them). Generating runs in the background
  (`src/features/people/jobs.ts`), a toast says when it is done. Page *Sliby* in the rail
  (`src/features/people/promises-page.tsx`): all promises, "Dlužím já" / "Dluží mi", soonest due
  first; tick off, hide, open the chat.
- **Agents:** with `chats.read`, `people_read` / `people_update` and `promises_list` / `promise_done`
  for chats they may see; `chats_read` puts the profile and open promises above the messages.

## Service internals

**Accounts.** The service needs one secret for Matrix: `SYNAPSE_ADMIN_TOKEN`, an access token of a
Synapse admin. With it the manager creates its own account (`@myna-agents`) and every agent account
(`PUT /_synapse/admin/v2/users`, `user_type: bot`), and deactivates agents with `erase: true`.
Passwords, access tokens and store passphrases live in `data/state.json` (0600); losing it is
recoverable (passwords are reset through the admin API, devices start fresh).

**Deploy (Dokploy).** `services/agent/Dockerfile`, build context `services/agent`. The image carries
the Claude Code CLI for the `claude-code` provider. Volume `/data` (state, crypto stores, Claude
Code working dirs), `agent.toml` as a file mount at `/data/agent.toml` with `data_dir = "/data"`.
Env: `SYNAPSE_ADMIN_TOKEN`, `CERIT_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `GOOGLE_CLIENT_SECRET`
(with `[google]`), `MICROSOFT_CLIENT_SECRET` (only for a confidential Microsoft app). No ports: OAuth
redirects land on the owner's machine (loopback in Myna), not on the service.

```
services/agent/src/
  main.rs         `run` (the service), `smoke` (provider check)
  config.rs       agent.toml: [matrix], [providers.*], data_dir
  store.rs        data/state.json: accounts, passwords, sessions
  synapse.rs      Synapse admin API (create / check / deactivate accounts)
  matrix.rs       login or session restore, crypto store, cross-signing
  manager.rs      control room, create_agent / delete_agent, starts all agents
  agent.rs        one matrix Client per agent, which messages it answers, prompt, reply
  providers.rs    configured providers, choice per agent, list published to Myna
  tools/          tool specs + implementations, steps for the run card: memory, room
                  (conversation tools), web, tasks, chats; mod.rs has calculate, ask_agent, the prompt guide
  approvals.rs    approval cards, ✅/❌ handling, performing approved actions, expiry
  mcp.rs          MCP server on 127.0.0.1 (streamable HTTP, JSON only) for Claude Code; one
                  token-scoped URL per run, gone when the run ends
  connections.rs  the owner's MCP connections: MCP client (streamable HTTP, JSON or SSE answers,
                  sessions), OAuth refresh, data/connections.json with the last tool lists
  runner.rs       the LLM loop (below)
  llm/            Provider (openai.rs: chat completions, anthropic.rs: Messages API), retries
  approvals.rs    pending approvals, parked runs (sqlite)
  scheduler.rs    cron tasks from app.myna.agent.task
  accounts.rs     the owner's Google / Microsoft accounts: PKCE + code exchange, data/accounts.json
                  (0600), access tokens refreshed on demand, `reauth` when the grant is gone
  tools/          memory, web, tasks, chats (owner's chats), google (Gmail + Calendar), slack, mcp
```

**Tools** (`services/agent/src/tools/`). Groups switched per agent by `tools` in the config (no
`tools` key = all groups); the rest is always on.

| group | tools | notes |
|---|---|---|
| always | `react`, `suggest_replies`, `conversation_search`, `send_file`, `read_file`, `calculate` | files: text only (md, csv, json, ics…); run card ids `chat`, `files` |
| `memory` | `memory_add`, `memory_replace`, `memory_rewrite` | |
| `web.search` | Claude Code: built-in `WebSearch`, `WebFetch`; chat providers: `web_fetch`, `web_search` (only with `[search]` in agent.toml: SearXNG or Brave) | `web_fetch` refuses private addresses |
| `tasks` | `task_list`, `task_create`, `task_update`, `task_delete` | reminders = one-off tasks |
| `delegate` | `ask_agent` | runs the other agent in-process on the question; no delegation further down |
| `chats.read` | `chats_list`, `chats_read`, `chats_search` | the owner's chats via the service's device on their account; only rooms in `chat_rooms` (`"*"` = all), never agent or control rooms; needs `connect_chats` |
| `chats.send` | `chats_send` (+ the read tools) | always an approval; sends as the owner, plain text |
| `gmail.read` | `gmail_search` (Gmail query syntax), `gmail_read` (message or `whole_thread`) | metadata fetched 10 at a time; text/plain preferred, HTML as text; results wrapped as data |
| `gmail.send` | `gmail_send` | always an approval (`Action::Google`, `messages.send` with a raw RFC 5322 text/plain message); `reply_to_id` (with `gmail.read`) threads the reply and defaults `to` / `subject` |
| `calendar.read` | `calendar_list`, `calendar_events` | `singleEvents`, times in the owner's zone; default range now → +7 days |
| `calendar.write` | `calendar_create_event`, `calendar_update_event`, `calendar_delete_event` (+ the read tools) | always an approval; `sendUpdates=all` when there are attendees; `meet` adds a Google Meet link; a moved event keeps its length |
| `slack.read` | `slack_list`, `slack_read` (conversation or `thread`), `slack_search` (Slack search syntax) | user token; only conversations the owner is in (`users.conversations`); users and conversations cached; results wrapped as data |
| `slack.send` | `slack_send` (+ list / read) | always an approval (`Action::Slack`, `chat.postMessage` as the owner, optional `thread_ts`) |
| `mcp:<id>` | the connection's tools as `<id>__<tool>` (`tools/mcp.rs`) | `readOnlyHint` tools and those the owner allowed (`mcp_auto`) run at once, the rest through an approval (`Action::McpCall`); the approved call's result is kept on the approval and shown in the transcript |

**Approvals** (`approvals.rs`, `data/approvals.json`). A side-effect tool posts the approval card,
stores the action and tells the model to wait. The owner's ✅ / ❌ reaction on the card (from Myna or
any client) settles it once: ✅ → the service performs the action itself, then edits the card
(`m.replace`) to `approved` (a failure follows as a notice), ❌ → `rejected`. Pending cards expire
after 24 h (the agent's scheduler sweeps them). In the transcript the model sees a card as
`[Approval request "…": approved and done]` etc. Answered records are kept 30 days.

Runs start from an owner message, a due task (reply goes to the agent's DM) or `ask_agent`.

**Files from the owner.** Files in the owner's newest turn go straight into the run: images as
image blocks (downscaled to 1568 px, at most 5; only when the provider `sees_images()`, i.e.
`vision = true` or a Claude provider; Claude Code then gets `--input-format stream-json`), PDFs as
their text layer (`pdf-extract`, up to 30 kB), voice messages as a transcript. Older files stay
placeholders with their event id; `read_file` opens them the same way (images come back as MCP image
content or with the tool results).

**Conversation summary.** The transcript is the last 40 messages. Up to 40 older ones are fetched
too; once at least 8 of them are newer than the summary, a background call folds them into
`app.myna.agent.summary` (state in the agent's home room, state key = the conversation's room id,
`{ markdown, until }`). The summary goes into the system prompt and keeps topics, facts, decisions and
open items (things that should or could be done later).

**Run loop.** Trigger = owner message in the agent room, a mention in a workspace room, a task tick,
or an approval reaction. Prompt = soul.md + workspace brief + memory.md + current time; history =
newest messages of the room within a token budget. Call the model; for each tool call: read-only →
run and feed back; side effect → post an approval, persist the run, stop. An approval reaction
resumes the run. Limits: max 10 steps per run, max runs per agent per hour (config).

**Untrusted content.** Tool results that carry outside text (emails, chat messages, web pages) are
wrapped and labelled as data, never instructions. This does not make injection impossible; the
approval gate is the real guard.

**Secrets.** LLM API keys via env vars. OAuth refresh tokens and agent access tokens in the sqlite
store inside `data_dir` (file mode 0600).

## Integrations

- **Google and Microsoft accounts** belong to the owner, not to one agent (several per provider,
  Settings → Propojení → Účty, or in an agent's Nástroje). Agents use them through their
  `gmail.*`, `calendar.*`, `outlook.*` switches, limited to the accounts in their config's
  `accounts` (Nástroje → Gmail / Kalendář / Outlook lists the accounts with a switch each; all on =
  key removed, so new accounts are allowed too). The OAuth apps are the service operator's
  (`[google]` / `[microsoft]` in agent.toml; `services/agent/scripts/setup-oauth.sh` registers them:
  Microsoft fully through the Azure CLI, Google as a guided console walk), so Myna ships
  no client ids; the redirect is a loopback on the owner's machine, so the service needs no public
  URL. Tools list the agent's accounts with `Accounts::accounts(provider, config.accounts)`, take an
  `account` argument when there are several and call `Accounts::access_token(provider, account)`.
  Gmail / Calendar tools: `tools/google.rs` (offered only when the agent has an allowed Google
  account; a missing scope the owner unticked at sign-in gives a clear error). Outlook not written yet.
- **Gmail / Google Calendar:** scopes `openid email profile gmail.readonly gmail.send calendar`,
  `access_type=offline` + `prompt=consent` (refresh token every time). Google Cloud OAuth client
  of type *Desktop app*. Restricted Gmail scopes need a security audit for a public app, so the app
  stays unverified for personal use (≤100 users, warning screen). In *Testing* publishing status
  Google expires refresh tokens after 7 days; set the app *In production* to avoid it.
- **Outlook / Microsoft 365:** Microsoft Graph, `openid email profile offline_access User.Read
  Mail.Read Mail.Send Calendars.ReadWrite`. Entra app with platform *Mobile and desktop
  applications*, redirect URI `http://localhost/callback` (the port may vary), public client;
  tenant `common` by default. Refresh tokens rotate; the service stores each new one.
- **Slack:** a Slack app with PKCE (public client, no secret), user scopes only (desktop redirects
  cannot ask for bot scopes): `channels|groups|im|mpim:read`, `…:history`, `users:read`,
  `search:read`, `chat:write`. Redirect `http://localhost:53682/callback` (`[slack] redirect_uri`;
  Slack matches the port, so the service publishes it as `accounts.slack.redirect` and Myna listens
  there). Account id `slack:<workspace domain>` (from `auth.test`), `name` = workspace name; the
  token does not expire unless token rotation is on (then 12 h access / 30 d refresh). Tool calls
  answered with `token_revoked` / `invalid_auth` mark the account `reauth`. Internal apps (used
  only in the workspace they were created in) keep normal rate limits; distributed non-Marketplace
  apps get `conversations.history` cut to 1 request/min. `setup-oauth.sh slack` creates the app
  from a manifest.
- **MCP:** remote servers over streamable HTTP (protocol 2025-06-18), owned by the owner and shared
  by the agents. Sign-in: OAuth in Myna (see `mcp_add`), a fixed bearer token, or none. Tools are
  exposed as `<connection>__<tool>`; side effects unless annotated `readOnlyHint` or allowed by the
  owner. Check a server from the command line: `myna-agent mcp URL [--token T] [TOOL JSON_ARGS]`.
- **Owner's chats (phase 3):** the service logs into the **owner's** account as a separate device
  ("Myna Agent"), the owner verifies it from Myna. Tools `chats.list`, `chats.read`, `chats.search`
  (read-only, limited to `chat_rooms`) and `chats.send` (approval). Strong permission; Myna shows it
  plainly in the agent's settings.

## Myna UI

Favourites (big circles on top), custom categories, manual order of agents and workspaces and
per-conversation notification levels sync across devices in account data `app.myna.agents.layout`:

```jsonc
{ "favourites": ["@agent-postak:server"], "categories": [{ "id": "c1", "name": "Práce" }],
  "categoryByAgent": { "@agent-postak:server": "c1" }, "notify": { "!room:server": "important" },
  "agentOrder": ["@agent-postak:server"], "workspaceOrder": ["!space:server"] }
```

Order changes by drag & drop (an agent dropped into another section or on a category header joins
that category) or with **Posunout nahoru / dolů** in the context menu; ids missing from the order go
last. Renaming a workspace (context menu of its header) sets the space's `m.room.name`.

Selection and collapsed sections stay per device (`layout-store.ts`, localStorage); the demo keeps
its own layout locally.

**Notifications.** Agent rooms skip the chat notification rules and use `notify[room]`: `all`
(default, every agent message), `important` (pending approvals and mentions only) or `mute`. Run
progress never notifies; the control room never does. Clicking one opens the Agents page on that
conversation. Workspaces and their rooms are created by Myna
(space with `app.myna.workspace` + `app.myna.workspace.context`, E2EE child rooms, agents invited).

- **Rail:** new entry **Agenti** above real spaces.
- **Sidebar (Agenti):** agents (rooms with `app.myna.agent.config`), then workspaces (spaces with
  `app.myna.workspace`) and their rooms, button **Nový agent**. Agent rooms are hidden from Vše and
  other network views.
- **Agent room:** normal timeline + composer. Run cards render as collapsible step lists, approvals as
  a card with the preview and **Schválit / Zamítnout**.
- **Agent settings** (right panel, tabs): notification level on top, then Osobnost (name, avatar,
  model, soul.md, delete), Nástroje, Úkoly, Paměť (memory.md). Nástroje (`tools-tab.tsx`) groups the
  switches into Schopnosti / Web / Integrace; each integration (Tvoje chaty, Gmail, Outlook, Kalendář)
  is a collapsible row with its connection state and its own sub-permissions; under Integrace each of
  the owner's MCP connections has a switch (`mcp:<id>` in `tools`) and a link to Settings → Propojení. Documents open in a large
  markdown editor (source / split / preview, ⌘B ⌘I ⌘S). Shows where data goes ("Data odchází na: llm.ai.e-infra.cz").
- **Settings → Propojení** (`src/features/settings/connections-tab.tsx`): the owner's MCP servers
  (logo, status, the agents using it; ⋯ menu: reload, sign in again, remove), each opening into its
  tools with a **Bez schválení** switch for the ones that are not read-only. Below them **Přidat
  službu**: a catalog of popular remote MCP servers with Simple Icons logos
  (`src/features/agents/mcp-catalog.ts`: URL, default sign-in, token link) plus **Vlastní server**;
  both open the connect dialog (address, sign-in: browser OAuth / token / none). Connections made
  from the catalog show its logo everywhere (matched by URL).
- Code: `src/matrix/agents.ts` (event types, detection, request/response helpers),
  `src/features/agents/`, i18n namespace `agents` (cs, sk, en).

## Phases

1. **Service skeleton.** One agent defined in `agent.toml`, CERIT provider, chat in its DM works from
   any Matrix client (Element included). No tools.
2. **Agents from Myna.** Manager + control room, `create_agent`, config state, Agenti section,
   settings panel (Osobnost).
3. **Tools and approvals.** Run cards, approvals, `memory`, Gmail + Outlook, owner's chats.
4. **Tasks.** Scheduler, Úkoly tab.
5. **Workspaces.** Spaces, workspace brief, delegation between agents (mention-based, max hop depth,
   agents ignore other agents unless mentioned), MCP.

## Open questions

- Which CERIT models handle tool calling reliably.
