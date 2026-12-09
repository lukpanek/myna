import { type MessageKey, t } from '@/i18n';
import type { MatrixEvent } from 'matrix-js-sdk';
import type { AccountProvider, OwnerAccounts } from './accounts';
import type { AvatarConfig } from './dicebear';

/*
 * View model of the Agenti page. Two sources fill it: the live store (Matrix rooms written by
 * the myna-agent service, live-store.ts) and the demo store (mock data, demo-store.ts).
 */

export type ToolId =
  | 'gmail.read'
  | 'gmail.send'
  | 'outlook.read'
  | 'outlook.send'
  | 'calendar.read'
  | 'calendar.write'
  | 'slack.read'
  | 'slack.send'
  | 'chats.read'
  | 'chats.send'
  | 'web.search'
  | 'memory'
  | 'tasks'
  | 'delegate';

/**
 * `sideEffect`: acts outside the agent and waits for approval. `own`: changes only the agent's own
 * data (memory, tasks), no approval. Neither: read-only.
 */
export const TOOLS: { id: ToolId; label: MessageKey; sideEffect: boolean; own?: boolean }[] = [
  { id: 'gmail.read', label: 'agents.toolGmailRead', sideEffect: false },
  { id: 'gmail.send', label: 'agents.toolGmailSend', sideEffect: true },
  { id: 'outlook.read', label: 'agents.toolOutlookRead', sideEffect: false },
  { id: 'outlook.send', label: 'agents.toolOutlookSend', sideEffect: true },
  { id: 'calendar.read', label: 'agents.toolCalendarRead', sideEffect: false },
  { id: 'calendar.write', label: 'agents.toolCalendarWrite', sideEffect: true },
  { id: 'slack.read', label: 'agents.toolSlackRead', sideEffect: false },
  { id: 'slack.send', label: 'agents.toolSlackSend', sideEffect: true },
  { id: 'chats.read', label: 'agents.toolChatsRead', sideEffect: false },
  { id: 'chats.send', label: 'agents.toolChatsSend', sideEffect: true },
  { id: 'web.search', label: 'agents.toolWebSearch', sideEffect: false },
  { id: 'memory', label: 'agents.toolMemory', sideEffect: false, own: true },
  { id: 'tasks', label: 'agents.toolTasks', sideEffect: false, own: true },
  { id: 'delegate', label: 'agents.toolDelegate', sideEffect: false },
];

/** Run card labels of the tools every agent has (no switch). */
export const CORE_TOOL_LABELS: Record<string, MessageKey> = { files: 'agents.toolFiles', chat: 'agents.toolChat' };

/** A model provider of the agent service (`[providers.*]` in its agent.toml). */
export interface ProviderInfo {
  id: string;
  name: string;
  /** Where conversations go; shown to the owner. */
  host: string;
  models: string[];
}

/** Until the service publishes its providers in the control room. */
export const DEFAULT_PROVIDERS: ProviderInfo[] = [
  {
    id: 'cerit',
    name: 'CERIT AI',
    host: 'llm.ai.e-infra.cz',
    models: ['gpt-oss-120b', 'qwen3-235b', 'deepseek-r1', 'llama-4-scout'],
  },
  { id: 'claude', name: 'Claude', host: 'api.anthropic.com', models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'] },
];

/** The provider an agent runs on: its own choice, else the one offering its model, else the default. */
export function providerOf(providers: ProviderInfo[], agent: Pick<Agent, 'provider' | 'model'>): ProviderInfo {
  return (
    providers.find((p) => p.id === agent.provider) ??
    providers.find((p) => !!agent.model && p.models.includes(agent.model)) ??
    providers[0] ??
    DEFAULT_PROVIDERS[0]
  );
}

/** Built-in connections. */
export const SERVICES = ['gmail', 'outlook', 'calendar', 'slack', 'chats'] as const;
export type ServiceId = (typeof SERVICES)[number];
/** An agent may use one of the owner's MCP connections when its `tools` hold `mcp:<connection id>`. */
export const MCP_PREFIX = 'mcp:';

/** One of the owner's MCP connections (Settings → Propojení), shared by all agents. */
export interface McpServer {
  id: string;
  name: string;
  url: string;
  auth: 'none' | 'bearer' | 'oauth';
  status: 'connecting' | 'ok' | 'auth' | 'error';
  error?: string | null;
  tools: McpTool[];
}

export interface McpTool {
  name: string;
  title?: string | null;
  description?: string;
  /** The server marks it read-only: it never needs approval. */
  readOnly: boolean;
  /** Runs without approval (read-only, or allowed by the owner). */
  auto: boolean;
}

/** `replaceId`: sign in again to that connection (it keeps its id, so agents keep it on). */
export type NewMcpServer = { name: string; url: string; replaceId?: string } & (
  | { auth: 'oauth' }
  | { auth: 'bearer'; token: string }
  | { auth: 'none' }
);

export interface Task {
  id: string;
  title: string;
  /** The instruction the agent gets when the task fires; empty = the title. */
  prompt?: string;
  /** IANA zone for `cron`; unset = the service default. */
  tz?: string;
  /** Free text (demo) … */
  schedule: string;
  /** … or a cron expression (live), shown via `describeSchedule`. */
  cron?: string;
  /** One-off (live): RFC 3339; the service removes the task when it fires. */
  at?: string;
  enabled: boolean;
}

export interface Agent {
  /** Demo: a slug; live: the agent's Matrix user id. */
  id: string;
  /** The agent's own conversation (DM). */
  roomId: string;
  name: string;
  avatar: AvatarConfig;
  role: string;
  /** `soul.md`: personality and instructions (markdown). */
  soul: string;
  /** `memory.md`: the agent's notebook (markdown); the agent edits it too. */
  memory: string;
  /** Provider id; empty = the service default. */
  provider: string;
  model: string;
  tools: string[];
  tasks: Task[];
  /** Connected services → account label. */
  connections: Record<string, { account?: string }>;
  /** Chats the agent may read (owner-chat tools); `*` = all. */
  chatRooms: string[];
  /** Google / Microsoft accounts it may use (ids); `null` = all of them. */
  accounts: string[] | null;
}

export type AgentPatch = Partial<
  Pick<Agent, 'name' | 'avatar' | 'role' | 'soul' | 'memory' | 'provider' | 'model' | 'tools' | 'tasks' | 'chatRooms' | 'accounts'>
>;

export type Sender = 'me' | string;

export interface RunStep {
  tool: string;
  /** What the step did (`chats.read`, `memory.add`, …); picks the icon and verb. Empty when unknown. */
  kind?: string;
  summary: string;
}

export type Message =
  | {
      kind: 'text';
      id: string;
      sender: Sender;
      senderName?: string;
      ts: number;
      text: string;
      /** Quick replies the agent offers (buttons under its newest message). */
      suggestions?: string[];
      /** The agent is still writing it (streamed reply, live only). */
      streaming?: boolean;
    }
  /** A file, image, video or voice message (live only), rendered like in a chat. */
  | { kind: 'media'; id: string; sender: Sender; senderName?: string; ts: number; event: MatrixEvent }
  | { kind: 'run'; id: string; sender: string; ts: number; status: 'running' | 'done' | 'failed' | 'stopped'; steps: RunStep[] }
  /** A run that failed: usage limit, timeout or another error (live only). */
  | {
      kind: 'error';
      id: string;
      sender: string;
      ts: number;
      code: 'rate_limit' | 'timeout' | 'stopped' | 'failed';
      detail: string;
      resetsAt?: number;
    }
  | {
      kind: 'approval';
      id: string;
      sender: string;
      ts: number;
      tool: string;
      title: string;
      fields: { label: string; value: string }[];
      body: string;
      status: 'pending' | 'approved' | 'rejected' | 'expired';
    };

export interface Conversation {
  /** Demo: `dm:<agent>` / `room:<name>`; live: the Matrix room id. */
  id: string;
  /** `agent`: DM with one agent; `room`: a workspace room with several agents. */
  kind: 'agent' | 'room';
  name: string;
  agentIds: string[];
  workspaceId?: string;
  messages: Message[];
}

export interface Workspace {
  id: string;
  name: string;
  brief: string;
  roomIds: string[];
}

export interface NewAgent {
  name: string;
  avatar: AvatarConfig;
  role: string;
  soul: string;
  tools: string[];
}

/** Desktop notifications of an agent DM or workspace room. */
export type AgentNotifyLevel = 'all' | 'important' | 'mute';
export const NOTIFY_LEVELS: { value: AgentNotifyLevel; label: MessageKey; hint: MessageKey }[] = [
  { value: 'all', label: 'agents.notifyAll', hint: 'agents.notifyAllHint' },
  { value: 'important', label: 'agents.notifyImportant', hint: 'agents.notifyImportantHint' },
  { value: 'mute', label: 'agents.notifyMute', hint: 'agents.notifyMuteHint' },
];

export interface NewRoom {
  name: string;
  agentIds: string[];
}

/** What the page reads. */
export interface AgentsData {
  agents: Agent[];
  conversations: Record<string, Conversation>;
  workspaces: Workspace[];
  /** Conversation id → agent working there right now. */
  working: Record<string, string | undefined>;
  /** Creating agents needs the agent service (live) or nothing (demo). */
  canCreateAgents: boolean;
  providers: ProviderInfo[];
  /** The agent service can read the owner's chats (signed in to their account). */
  chatsConnected: boolean;
  /** The owner's MCP connections. */
  mcpServers: McpServer[];
  /** The owner's Google / Microsoft accounts (Gmail, Calendar, Outlook), shared by all agents. */
  accounts: OwnerAccounts;
}

/** What the page does; the live store talks to Matrix, the demo store edits mock data. */
export interface AgentsActions {
  send: (conversationId: string, text: string) => Promise<void>;
  resolveApproval: (conversationId: string, messageId: string, approved: boolean) => Promise<void>;
  /** Ends what the agents in the conversation are doing right now. */
  stop: (conversationId: string) => Promise<void>;
  updateAgent: (agentId: string, patch: AgentPatch) => void;
  /** Resolves to the new agent's conversation id. */
  createAgent: (input: NewAgent) => Promise<string>;
  /** Removes the agent (live: asks the service, then leaves its room). */
  deleteAgent: (agentId: string) => Promise<void>;
  /** Resolves to the first room's conversation id. */
  createWorkspace: (input: { name: string; brief: string; room: NewRoom }) => Promise<string>;
  createRoom: (workspaceId: string, input: NewRoom) => Promise<string>;
  /** Live: renames the workspace space for everyone in it. */
  renameWorkspace: (workspaceId: string, name: string) => Promise<void>;
  connect: (agentId: string, service: string) => Promise<void>;
  disconnect: (agentId: string, connectionId: string) => Promise<void>;
  /** Signs in if needed (OAuth in the browser), then hands the connection to the service. Throws a localized error. */
  addMcpServer: (input: NewMcpServer) => Promise<void>;
  removeMcpServer: (id: string) => Promise<void>;
  refreshMcpServer: (id: string) => Promise<void>;
  setMcpToolAuto: (id: string, tool: string, auto: boolean) => Promise<void>;
  /** Signs in to the account in the browser and hands it to the service. Shows its own errors. */
  /** `loginHint`: the address to sign in again (preselected in the provider's picker). */
  connectAccount: (provider: AccountProvider, loginHint?: string) => Promise<void>;
  /** `accountId`: `google:me@gmail.com`. */
  disconnectAccount: (provider: AccountProvider, accountId: string) => Promise<void>;
  /** Signs the agent service in to the owner's account (all agents share it). */
  connectChats: (password: string) => Promise<{ keysShared: boolean }>;
  disconnectChats: () => Promise<void>;
}

export type AgentsSource = AgentsData & AgentsActions;

export interface AgentTemplate {
  key: 'mail' | 'calendar' | 'research' | 'blank';
  name: MessageKey;
  role: MessageKey;
  soul?: MessageKey;
  tools: ToolId[];
}

export const TEMPLATES: AgentTemplate[] = [
  { key: 'mail', name: 'agents.tplMailName', role: 'agents.tplMailRole', soul: 'agents.tplMailPersona', tools: ['gmail.read', 'gmail.send', 'memory', 'tasks'] },
  {
    key: 'calendar',
    name: 'agents.tplCalendarName',
    role: 'agents.tplCalendarRole',
    soul: 'agents.tplCalendarPersona',
    tools: ['calendar.read', 'calendar.write', 'memory', 'tasks'],
  },
  {
    key: 'research',
    name: 'agents.tplResearchName',
    role: 'agents.tplResearchRole',
    soul: 'agents.tplResearchPersona',
    tools: ['web.search', 'memory', 'tasks'],
  },
  { key: 'blank', name: 'agents.tplBlankName', role: 'agents.tplBlankRole', tools: ['memory', 'tasks', 'web.search'] },
];

export function pendingApprovals(conv: Conversation | undefined): number {
  return conv ? conv.messages.filter((m) => m.kind === 'approval' && m.status === 'pending').length : 0;
}

export function slugify(name: string): string {
  const slug = name
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  return slug || 'agent';
}

/** "0 9 * * *" → "Každý den v 9:00"; other cron expressions stay as they are. */
export function describeSchedule(task: Task): string {
  if (task.at) {
    const at = new Date(task.at);
    if (Number.isNaN(at.getTime())) return task.at;
    const time = at.toLocaleString(undefined, { day: 'numeric', month: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
    return t('agents.cronOnce', { time });
  }
  if (!task.cron) return task.schedule;
  const match = task.cron.trim().match(/^(\d{1,2}) (\d{1,2}) \* \* (\*|1-5)$/);
  if (!match) return task.cron;
  const time = `${Number(match[2])}:${match[1].padStart(2, '0')}`;
  return match[3] === '*' ? t('agents.cronDaily', { time }) : t('agents.cronWeekdays', { time });
}
