import {
  EventType,
  type MatrixClient,
  type MatrixEvent,
  MatrixEventEvent,
  MsgType,
  RelationType,
  type Room,
  RoomEvent,
} from 'matrix-js-sdk';

/*
 * Matrix side of personal agents (docs/AGENTS.md). Agents are Matrix users run by the
 * `myna-agent` service; Myna only reads room state and timeline payloads and writes
 * config, reactions and control requests. Pure protocol: no React, no UI types.
 */

export const AGENT_CONFIG = 'app.myna.agent.config';
export const AGENT_TASK = 'app.myna.agent.task';
/** Markdown documents of an agent: its personality (`soul.md`) and its notebook (`memory.md`). */
export const AGENT_SOUL = 'app.myna.agent.soul';
export const AGENT_MEMORY = 'app.myna.agent.memory';
export type AgentDoc = 'soul' | 'memory';
/** State events cap at 64 KiB; keep room for the JSON around the text. */
export const AGENT_DOC_MAX_BYTES = 60_000;
/** Account data: favourites, categories and notification levels of the Agenti page. */
export const AGENTS_LAYOUT = 'app.myna.agents.layout';
/** Written by the service: which services the agent is connected to. */
export const AGENT_CONNECTIONS = 'app.myna.agent.connections';
export const AGENTS_CONTROL = 'app.myna.agents.control';
export const WORKSPACE = 'app.myna.workspace';
export const WORKSPACE_CONTEXT = 'app.myna.workspace.context';

export const RUN_KEY = 'app.myna.agent.run';
export const APPROVAL_KEY = 'app.myna.agent.approval';
export const REQUEST_KEY = 'app.myna.agents.request';
export const RESPONSE_KEY = 'app.myna.agents.response';

export const APPROVE_REACTION = '✅';
export const REJECT_REACTION = '❌';

/** State event types whose change reshapes the agent list (rooms-store and the agents store watch them). */
export const AGENT_STATE_TYPES = new Set([
  AGENT_CONFIG,
  AGENT_TASK,
  AGENT_SOUL,
  AGENT_MEMORY,
  AGENT_CONNECTIONS,
  AGENTS_CONTROL,
  WORKSPACE,
  WORKSPACE_CONTEXT,
]);

export interface AgentConfigContent {
  /** The agent's Matrix user; defaults to the room creator. */
  user_id?: string;
  name?: string;
  role?: string;
  /** Avatar options (DiceBear "gaze"); validated by the UI before rendering. */
  avatar?: Record<string, unknown>;
  /** PNG of the avatar uploaded by Myna; the service sets it as the agent's profile picture. */
  avatar_mxc?: string;
  /** Legacy: the personality before `app.myna.agent.soul`; read as the soul when that is missing. */
  persona?: string;
  provider?: string;
  model?: string;
  tools?: string[];
  chat_rooms?: string[];
  /** Google / Microsoft accounts it may use (`google:me@gmail.com`); missing = all. */
  accounts?: string[];
  delegates?: string[];
}

export interface AgentTaskContent {
  title?: string;
  prompt?: string;
  cron?: string;
  /** One-off run, RFC 3339 (the service removes the task afterwards). */
  at?: string;
  tz?: string;
  enabled?: boolean;
}

export interface AgentConnectionsContent {
  /** Service id (`gmail`, `outlook`, `calendar`, `chats`, `mcp:<name>`) → account label. */
  connected?: Record<string, { account?: string }>;
}

export interface RunStepContent {
  tool?: string;
  kind?: string;
  summary?: string;
}

export interface RunContent {
  run_id?: string;
  status?: 'running' | 'done' | 'failed' | 'stopped';
  steps?: RunStepContent[];
}

export interface ApprovalContent {
  id?: string;
  tool?: string;
  summary?: string;
  preview?: { fields?: { label: string; value: string }[]; body?: string };
  status?: 'pending' | 'approved' | 'rejected' | 'expired';
}

export type ControlRequest =
  | { type: 'create_agent'; slug: string; name: string; config: AgentConfigContent }
  | { type: 'delete_agent'; user_id: string }
  | { type: 'connect'; agent: string; service: string }
  | { type: 'disconnect'; agent: string; connection_id: string }
  /** Adds one of the owner's MCP connections; a request with credentials is redacted afterwards. */
  | { type: 'mcp_add'; name: string; url: string; auth: McpAuth; id?: string }
  | { type: 'mcp_remove'; id: string }
  | { type: 'mcp_refresh'; id: string }
  /** Lets a tool run without the owner's approval (or asks again). */
  | { type: 'mcp_auto'; id: string; tool: string; auto: boolean }
  /** Signs the service in to the owner's account; the manager redacts the request afterwards. */
  | { type: 'connect_chats'; login_token?: string; password?: string; secrets?: unknown }
  | { type: 'disconnect_chats' }
  /** Google / Microsoft sign-in: the service answers with the authorization URL (and `state`). */
  | { type: 'oauth_start'; provider: AccountProvider; redirect_uri: string; login_hint?: string }
  /** Hands over the code from the redirect; the manager redacts the request afterwards. */
  | { type: 'oauth_finish'; state: string; code: string }
  /** `account`: its id; without it the service removes the provider's first account. */
  | { type: 'oauth_disconnect'; provider: AccountProvider; account?: string }
  /** Writes the profile of the person behind this chat now (whatever their activity). */
  | { type: 'people_refresh'; room_id: string; lang: string };

export interface ControlResponse {
  request_id: string;
  ok: boolean;
  error?: string;
  user_id?: string;
  room_id?: string;
  auth_url?: string;
  /** `mcp_add`: the new connection's id. */
  id?: string;
  /** `oauth_start`: ties the redirect to this sign-in. */
  state?: string;
  /** `oauth_finish`: the signed-in address. */
  email?: string;
  /** `people_refresh`: the new profile. */
  markdown?: string;
}

/** The owner's accounts the service signs in to with OAuth (its own apps in agent.toml). */
export type AccountProvider = 'google' | 'microsoft' | 'slack';
export const ACCOUNT_PROVIDERS: AccountProvider[] = ['google', 'microsoft', 'slack'];

export interface AccountContent {
  /** `google:me@gmail.com`; what agent configs list in `accounts`. */
  id: string;
  email: string;
  name?: string | null;
  scopes: string[];
  /** `reauth`: the refresh token stopped working, sign in again. */
  status: 'ok' | 'reauth';
}

/** Per provider: whether the service has an OAuth app for it and who is signed in. */
export type AccountsContent = Record<
  AccountProvider,
  {
    configured: boolean;
    accounts: AccountContent[];
    /** The one loopback redirect the provider accepts (Slack: its port is registered on the app). */
    redirect?: string | null;
  }
>;

export const accountId = (provider: AccountProvider, email: string) => `${provider}:${email.trim().toLowerCase()}`;

/** The owner's Google / Microsoft / Slack accounts from the control room state, validated. */
export function controlAccounts(room: Room): AccountsContent {
  const raw = room.currentState.getStateEvents(AGENTS_CONTROL, '')?.getContent<AgentsControlContent>().accounts;
  const out = {} as AccountsContent;
  for (const provider of ACCOUNT_PROVIDERS) {
    const entry = raw && typeof raw === 'object' ? (raw as Record<string, unknown>)[provider] : undefined;
    const e = entry && typeof entry === 'object' ? (entry as Record<string, unknown>) : {};
    // Services from before several accounts publish only `account`.
    const list: unknown[] = Array.isArray(e.accounts) ? e.accounts : e.account ? [e.account] : [];
    const accounts: AccountContent[] = [];
    for (const item of list) {
      const a = item && typeof item === 'object' ? (item as Record<string, unknown>) : null;
      if (!a || typeof a.email !== 'string') continue;
      accounts.push({
        id: typeof a.id === 'string' ? a.id : accountId(provider, a.email),
        email: a.email,
        name: typeof a.name === 'string' ? a.name : null,
        scopes: Array.isArray(a.scopes) ? a.scopes.filter((s): s is string => typeof s === 'string') : [],
        status: a.status === 'reauth' ? 'reauth' : 'ok',
      });
    }
    out[provider] = { configured: e.configured === true, accounts, redirect: typeof e.redirect === 'string' ? e.redirect : null };
  }
  return out;
}

/** Credentials of an MCP connection as Myna hands them to the service. */
export type McpAuth =
  | { type: 'none' }
  | { type: 'bearer'; token: string }
  | {
      type: 'oauth';
      access_token: string;
      refresh_token?: string;
      expires_in?: number;
      token_endpoint: string;
      client_id: string;
      client_secret?: string;
      resource?: string;
    };

function state<T>(room: Room, type: string, stateKey = ''): T | undefined {
  const event = room.currentState.getStateEvents(type, stateKey);
  const content = event?.getContent();
  return content && Object.keys(content).length > 0 ? (content as T) : undefined;
}

export const isAgentRoom = (room: Room) => !!room.currentState.getStateEvents(AGENT_CONFIG, '');
export const isControlRoom = (room: Room) => !!room.currentState.getStateEvents(AGENTS_CONTROL, '');

/** Localpart of the service's manager account (`[matrix] manager` in agent.toml). */
export const MANAGER_LOCALPART = 'myna-agents';

/**
 * A pending invite into the control room. The invite carries only the standard stripped state,
 * not our marker, so the inviter decides.
 */
export function isControlInvite(room: Room): boolean {
  if (room.getMyMembership() !== 'invite') return false;
  if (isControlRoom(room)) return true;
  const me = room.client.getUserId();
  const inviter = (me && room.getMember(me)?.events.member?.getSender()) || room.getDMInviter();
  return !!inviter && inviter.slice(1).split(':')[0] === MANAGER_LOCALPART;
}

/** Control room state, written by the service: which providers and models agents may use. */
export interface AgentsControlContent {
  providers?: { id: string; name: string; host: string; models: string[] }[];
  /** The service's device on the owner's account (owner-chat tools); `null` = not connected. */
  chats?: { device_id?: string } | null;
  /** The owner's MCP connections (no credentials). */
  mcp?: McpConnectionContent[];
  /** The owner's Google / Microsoft accounts; read with `controlAccounts`. */
  accounts?: unknown;
}

export interface McpConnectionContent {
  id: string;
  name: string;
  url: string;
  auth: 'none' | 'bearer' | 'oauth';
  status: 'connecting' | 'ok' | 'auth' | 'error';
  error?: string | null;
  tools: { name: string; title?: string | null; description?: string; read_only?: boolean; auto?: boolean }[];
}

/** MCP connections the service publishes, validated. */
export function controlMcpConnections(room: Room): McpConnectionContent[] {
  const raw = room.currentState.getStateEvents(AGENTS_CONTROL, '')?.getContent<AgentsControlContent>().mcp;
  if (!Array.isArray(raw)) return [];
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  const STATUSES = ['connecting', 'ok', 'auth', 'error'] as const;
  return raw
    .filter((c) => c && typeof c === 'object' && str(c.id))
    .map((c) => ({
      id: str(c.id),
      name: str(c.name) || str(c.id),
      url: str(c.url),
      auth: c.auth === 'oauth' || c.auth === 'bearer' ? c.auth : 'none',
      status: STATUSES.includes(c.status) ? c.status : 'connecting',
      error: str(c.error) || null,
      tools: (Array.isArray(c.tools) ? c.tools : [])
        .filter((tool) => tool && typeof tool === 'object' && str(tool.name))
        .map((tool) => ({
          name: str(tool.name),
          title: str(tool.title) || null,
          description: str(tool.description),
          read_only: tool.read_only === true,
          auto: tool.auto === true,
        })),
    }));
}

/** Whether the service is signed in to the owner's account for the chat tools. */
export function controlChatsConnected(room: Room): boolean {
  const chats = room.currentState.getStateEvents(AGENTS_CONTROL, '')?.getContent<AgentsControlContent>().chats;
  return !!chats && typeof chats === 'object';
}

/** Providers the service offers, validated; `undefined` when it publishes none. */
export function controlProviders(room: Room): NonNullable<AgentsControlContent['providers']> | undefined {
  const raw = room.currentState.getStateEvents(AGENTS_CONTROL, '')?.getContent<AgentsControlContent>().providers;
  if (!Array.isArray(raw)) return undefined;
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  const list = raw
    .filter((p) => p && typeof p === 'object' && str(p.id))
    .map((p) => ({
      id: str(p.id),
      name: str(p.name) || str(p.id),
      host: str(p.host),
      models: Array.isArray(p.models) ? p.models.filter((m): m is string => typeof m === 'string') : [],
    }))
    .filter((p) => p.models.length > 0);
  return list.length ? list : undefined;
}
export const isWorkspace = (room: Room) => room.isSpaceRoom() && !!room.currentState.getStateEvents(WORKSPACE, '');

export function agentConfig(room: Room): AgentConfigContent {
  return state<AgentConfigContent>(room, AGENT_CONFIG) ?? {};
}

/** The agent's user id: `user_id` from the config, else whoever created the room. */
export function agentUserId(room: Room): string | undefined {
  const fromConfig = agentConfig(room).user_id;
  if (typeof fromConfig === 'string') return fromConfig;
  return room.currentState.getStateEvents(EventType.RoomCreate, '')?.getSender() ?? undefined;
}

export function agentTasks(room: Room): ({ id: string } & AgentTaskContent)[] {
  return room.currentState
    .getStateEvents(AGENT_TASK)
    .filter((e) => Object.keys(e.getContent()).length > 0)
    .map((e) => ({ id: e.getStateKey() ?? '', ...e.getContent<AgentTaskContent>() }));
}

/** `soul.md` / `memory.md` as markdown (an old `facts` list reads as bullet points). */
export function agentDoc(room: Room, doc: AgentDoc): string {
  const content = state<{ markdown?: unknown; facts?: unknown }>(room, doc === 'soul' ? AGENT_SOUL : AGENT_MEMORY);
  if (typeof content?.markdown === 'string') return content.markdown;
  if (doc === 'memory' && Array.isArray(content?.facts)) {
    return content.facts.filter((f): f is string => typeof f === 'string').map((f) => `- ${f}`).join('\n');
  }
  if (doc === 'soul' && typeof agentConfig(room).persona === 'string') return agentConfig(room).persona!;
  return '';
}

export function agentConnections(room: Room): Record<string, { account?: string }> {
  return state<AgentConnectionsContent>(room, AGENT_CONNECTIONS)?.connected ?? {};
}

export function workspaceBrief(space: Room): string {
  const brief = state<{ brief?: unknown }>(space, WORKSPACE_CONTEXT)?.brief;
  return typeof brief === 'string' ? brief : '';
}

/** One timeline entry of an agent or workspace room, edits already applied. */
export type AgentTimelineItem =
  | { kind: 'text'; id: string; sender: string; ts: number; text: string; suggestions?: string[]; streaming?: boolean }
  | { kind: 'media'; id: string; sender: string; ts: number; event: MatrixEvent }
  | { kind: 'run'; id: string; sender: string; ts: number; run: RunContent }
  | { kind: 'error'; id: string; sender: string; ts: number; error: ErrorContent }
  | {
      kind: 'approval';
      id: string;
      sender: string;
      ts: number;
      approval: ApprovalContent;
      /** The owner's reaction, before the service confirms it with an edit. */
      answered?: 'approved' | 'rejected';
    };

function ownAnswer(room: Room, eventId: string, me: string): 'approved' | 'rejected' | undefined {
  const mine = room.relations
    .getChildEventsForEvent(eventId, RelationType.Annotation, EventType.Reaction)
    ?.getAnnotationsBySender()?.[me];
  if (!mine) return undefined;
  for (const reaction of mine) {
    if (reaction.isRedacted()) continue;
    const key = reaction.getRelation()?.key;
    if (key === APPROVE_REACTION) return 'approved';
    if (key === REJECT_REACTION) return 'rejected';
  }
  return undefined;
}

/** Quick replies on an agent's message (`string[]`), shown as buttons. */
export const SUGGESTIONS_KEY = 'app.myna.agent.suggestions';
/** On an agent reply still being written (posted, then edited a paragraph at a time). */
export const STREAMING_KEY = 'app.myna.agent.streaming';
/** On the edit that finishes a streamed reply: the one to notify about. */
export const STREAMED_KEY = 'app.myna.agent.streamed';
/** A failed run (services/agent `error_content`). */
export const ERROR_KEY = 'app.myna.agent.error';

export interface ErrorContent {
  code?: string;
  detail?: string;
  /** When a usage limit lifts, ms. */
  resets_at?: number;
}
const MEDIA_TYPES = new Set<string>([MsgType.File, MsgType.Image, MsgType.Video, MsgType.Audio]);

/** Messages, files, run cards and approvals from the loaded live timeline. */
export function agentTimeline(room: Room, me: string): AgentTimelineItem[] {
  const items: AgentTimelineItem[] = [];
  for (const event of room.getLiveTimeline().getEvents()) {
    if (event.getType() !== EventType.RoomMessage || event.isRedacted()) continue;
    if (event.isRelation(RelationType.Replace)) continue;
    const id = event.getId();
    const sender = event.getSender();
    if (!id || !sender) continue;
    const content = event.getContent();
    const base = { id, sender, ts: event.getTs() };
    if (content[APPROVAL_KEY]) {
      items.push({ kind: 'approval', ...base, approval: content[APPROVAL_KEY], answered: ownAnswer(room, id, me) });
    } else if (content[RUN_KEY]) {
      items.push({ kind: 'run', ...base, run: content[RUN_KEY] });
    } else if (content[ERROR_KEY]) {
      items.push({ kind: 'error', ...base, error: content[ERROR_KEY] });
    } else if (typeof content.msgtype === 'string' && MEDIA_TYPES.has(content.msgtype)) {
      items.push({ kind: 'media', ...base, event });
    } else if (typeof content.body === 'string' && !content[REQUEST_KEY] && !content[RESPONSE_KEY]) {
      const raw = content[SUGGESTIONS_KEY];
      const suggestions = Array.isArray(raw) ? raw.filter((s): s is string => typeof s === 'string' && !!s.trim()).slice(0, 4) : [];
      items.push({
        kind: 'text',
        ...base,
        text: content.body,
        ...(suggestions.length ? { suggestions } : {}),
        ...(content[STREAMING_KEY] ? { streaming: true } : {}),
      });
    }
  }
  return items;
}

export async function sendAgentMessage(client: MatrixClient, roomId: string, text: string, mentions: string[] = []) {
  await client.sendMessage(roomId, {
    msgtype: MsgType.Text,
    body: text,
    'm.mentions': { user_ids: mentions },
  });
}

/** On-device transcript of a voice message sent to an agent: `{ text, lang }` (services/agent media.rs). */
export const TRANSCRIPT_KEY = 'app.myna.transcript';

/** Stop: the service ends the agent's runs in the room (services/agent `STOP_EVENT`). */
export const STOP_EVENT = 'app.myna.agent.stop';

export async function stopAgentRun(client: MatrixClient, roomId: string) {
  // Custom event type: the SDK's typed overloads only know spec events.
  await client.sendEvent(roomId, STOP_EVENT as never, {} as never);
}

/** Approve or reject with a reaction; works the same from any Matrix client. */
export async function answerApproval(client: MatrixClient, roomId: string, eventId: string, approve: boolean) {
  await client.sendEvent(roomId, EventType.Reaction, {
    'm.relates_to': {
      rel_type: RelationType.Annotation,
      event_id: eventId,
      key: approve ? APPROVE_REACTION : REJECT_REACTION,
    },
  });
}

export async function writeAgentConfig(client: MatrixClient, roomId: string, config: AgentConfigContent) {
  // Custom state type: the SDK's typed overloads only know spec state events.
  await client.sendStateEvent(roomId, AGENT_CONFIG as never, config as never, '');
}

/** Writes one task; `null` removes it (empty content). */
export async function writeAgentTask(client: MatrixClient, roomId: string, taskId: string, task: AgentTaskContent | null) {
  await client.sendStateEvent(roomId, AGENT_TASK as never, (task ?? {}) as never, taskId);
}

export async function writeAgentDoc(client: MatrixClient, roomId: string, doc: AgentDoc, markdown: string) {
  if (new TextEncoder().encode(markdown).length > AGENT_DOC_MAX_BYTES) throw new RangeError('agent doc too large');
  await client.sendStateEvent(roomId, (doc === 'soul' ? AGENT_SOUL : AGENT_MEMORY) as never, { markdown } as never, '');
}

export class ControlError extends Error {
  constructor(public readonly code: 'timeout' | 'failed', message?: string) {
    super(message ?? code);
  }
}

/**
 * Sends a request to the agent manager in the control room and waits for its reply
 * (a message carrying `app.myna.agents.response` with the same `request_id`).
 */
export function sendControlRequest(
  client: MatrixClient,
  controlRoomId: string,
  request: ControlRequest,
  timeoutMs = 30_000,
): Promise<ControlResponse> {
  const requestId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  return new Promise<ControlResponse>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      client.off(RoomEvent.Timeline, onTimeline);
      client.off(MatrixEventEvent.Decrypted, onDecrypted);
    };
    // The control room is encrypted: a response may arrive before it can be read.
    const onDecrypted = (event: MatrixEvent) => onTimeline(event, client.getRoom(event.getRoomId()) ?? undefined);
    const onTimeline = (event: MatrixEvent, room: Room | undefined) => {
      if (room?.roomId !== controlRoomId) return;
      const response = event.getContent()[RESPONSE_KEY] as ControlResponse | undefined;
      if (response?.request_id !== requestId) return;
      cleanup();
      if (response.ok) resolve(response);
      else reject(new ControlError('failed', response.error));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new ControlError('timeout'));
    }, timeoutMs);
    client.on(RoomEvent.Timeline, onTimeline);
    client.on(MatrixEventEvent.Decrypted, onDecrypted);
    client
      .sendMessage(controlRoomId, {
        msgtype: MsgType.Notice,
        body: `Myna: ${request.type}`,
        [REQUEST_KEY]: { request_id: requestId, ...request },
      } as never)
      .catch((error: unknown) => {
        cleanup();
        reject(error);
      });
  });
}
