import {
  ClientEvent,
  EventType,
  KnownMembership,
  type MatrixClient,
  type MatrixEvent,
  MatrixEventEvent,
  type Room,
  RoomEvent,
  RoomMemberEvent,
  RoomStateEvent,
} from 'matrix-js-sdk';
import { toast } from 'sonner';
import { create } from 'zustand';
import { t } from '@/i18n';
import { openExternal } from '@/lib/native';
import {
  AGENT_CONFIG,
  AGENT_STATE_TYPES,
  type AgentConfigContent,
  type AgentTaskContent,
  ControlError,
  WORKSPACE,
  WORKSPACE_CONTEXT,
  agentConfig,
  agentConnections,
  agentDoc,
  agentTasks,
  agentTimeline,
  agentUserId,
  answerApproval,
  isAgentRoom,
  controlChatsConnected,
  controlAccounts,
  controlMcpConnections,
  controlProviders,
  isControlInvite,
  isControlRoom,
  isWorkspace,
  sendAgentMessage,
  sendControlRequest,
  workspaceBrief,
  writeAgentConfig,
  writeAgentDoc,
  type RunStepContent,
  stopAgentRun,
  writeAgentTask,
} from '@/matrix/agents';
import { NO_ACCOUNTS, SignInCancelled, signInAccount } from './accounts';
import { type AvatarConfig, avatarPng, sanitizeAvatar } from './dicebear';
import { attachLayoutSync, layoutActions } from './layout-store';
import { mcpCredentials, toMcpServer } from './mcp';
import {
  type Agent,
  type AgentPatch,
  type AgentsSource,
  type Conversation,
  type Message,
  type NewRoom,
  type RunStep,
  type Task,
  type Workspace,
  slugify,
  DEFAULT_PROVIDERS,
} from './model';

/*
 * Live source for the Agenti page: agents, workspaces and conversations read from Matrix
 * (docs/AGENTS.md). Edits are optimistic: they show at once and are written to room state
 * after a short pause, so typing a persona does not send a state event per key.
 */

interface LiveState extends AgentsSource {
  /** The server runs the agent service or has agent rooms; otherwise the page shows the demo. */
  available: boolean;
  controlRoomId?: string;
  /** The service invited the owner into its control room and Myna hasn't joined yet. */
  controlInviteId?: string;
  acceptControlInvite: () => Promise<void>;
}

const MEGOLM = { type: EventType.RoomEncryption, state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } };
const SAVE_DELAY = 700;
export const DEFAULT_CRON = '0 9 * * *';

let client: MatrixClient | null = null;
/** Agent id → edits not yet confirmed by a state event. */
const overrides = new Map<string, AgentPatch>();
/** Agents whose edits were written; their override drops with the next state event. */
const settled = new Set<string>();
const saveTimers = new Map<string, ReturnType<typeof setTimeout>>();

function requireClient(): MatrixClient {
  if (!client) throw new Error('agents: no client');
  return client;
}

function spaceChildren(space: Room): string[] {
  return space.currentState
    .getStateEvents(EventType.SpaceChild)
    .filter((e) => Array.isArray(e.getContent().via) && e.getStateKey())
    .map((e) => e.getStateKey()!);
}

const joined = (room: Room) => room.getMyMembership() === KnownMembership.Join;

function toTasks(room: Room): Task[] {
  return agentTasks(room).map((task) => ({
    id: task.id,
    title: typeof task.title === 'string' && task.title ? task.title : task.id,
    prompt: typeof task.prompt === 'string' ? task.prompt : undefined,
    tz: typeof task.tz === 'string' ? task.tz : undefined,
    schedule: '',
    cron: typeof task.cron === 'string' ? task.cron : undefined,
    at: typeof task.at === 'string' ? task.at : undefined,
    enabled: task.enabled !== false,
  }));
}

function toAgent(room: Room): Agent {
  const config = agentConfig(room);
  const userId = agentUserId(room) ?? room.roomId;
  const member = room.getMember(userId);
  const strings = (value: unknown) => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []);
  return {
    id: userId,
    roomId: room.roomId,
    name: typeof config.name === 'string' && config.name ? config.name : (member?.rawDisplayName ?? userId),
    avatar: sanitizeAvatar(config.avatar, userId),
    role: typeof config.role === 'string' ? config.role : '',
    soul: agentDoc(room, 'soul'),
    memory: agentDoc(room, 'memory'),
    provider: typeof config.provider === 'string' ? config.provider : '',
    model: typeof config.model === 'string' ? config.model : '',
    tools: strings(config.tools),
    tasks: toTasks(room),
    connections: agentConnections(room),
    chatRooms: strings(config.chat_rooms),
    accounts: Array.isArray(config.accounts) ? strings(config.accounts) : null,
  };
}

/** Run cards from before steps carried a `kind` started their summary with an emoji. */
const LEGACY_STEP_EMOJI: Record<string, Record<string, string>> = {
  'chats.read': { '📋': 'chats.list', '📖': 'chats.read', '🔎': 'chats.search' },
  chat: { '🔎': 'chat.search' },
  files: { '📎': 'file.send', '📄': 'file.read' },
  'web.search': { '🔎': 'web.search' },
  tasks: { '⏰': 'task.create', '✏️': 'task.update', '🗑': 'task.delete' },
};

function runStep(s: RunStepContent): RunStep {
  const tool = String(s.tool ?? '');
  let summary = String(s.summary ?? '');
  let kind = String(s.kind ?? '');
  if (!kind) {
    const [emoji, ...rest] = summary.split(' ');
    const legacy = emoji === '⏳' ? 'approval' : LEGACY_STEP_EMOJI[tool]?.[emoji];
    if (legacy) {
      kind = legacy;
      summary = rest.join(' ');
    } else if (tool === 'web.search' && /^https?:\/\//.test(summary)) {
      kind = 'web.fetch';
    }
  }
  return { tool, kind, summary };
}

function toMessages(room: Room, me: string, agentIds: Set<string>): Message[] {
  return agentTimeline(room, me).map((item): Message => {
    switch (item.kind) {
      case 'text': {
        const sender = item.sender === me ? 'me' : item.sender;
        const senderName =
          sender === 'me' || agentIds.has(sender) ? undefined : (room.getMember(sender)?.rawDisplayName ?? sender);
        return {
          kind: 'text',
          id: item.id,
          sender,
          senderName,
          ts: item.ts,
          text: item.text,
          suggestions: item.suggestions,
          streaming: item.streaming,
        };
      }
      case 'media': {
        const sender = item.sender === me ? 'me' : item.sender;
        const senderName =
          sender === 'me' || agentIds.has(sender) ? undefined : (room.getMember(sender)?.rawDisplayName ?? sender);
        return { kind: 'media', id: item.id, sender, senderName, ts: item.ts, event: item.event };
      }
      case 'run':
        return {
          kind: 'run',
          id: item.id,
          sender: item.sender,
          ts: item.ts,
          status: item.run.status ?? 'done',
          steps: (item.run.steps ?? []).map(runStep),
        };
      case 'error': {
        const { code, detail, resets_at } = item.error;
        return {
          kind: 'error',
          id: item.id,
          sender: item.sender,
          ts: item.ts,
          code: code === 'rate_limit' || code === 'timeout' || code === 'stopped' ? code : 'failed',
          detail: String(detail ?? ''),
          resetsAt: typeof resets_at === 'number' ? resets_at : undefined,
        };
      }
      case 'approval': {
        const { approval } = item;
        const status = approval.status ?? 'pending';
        return {
          kind: 'approval',
          id: item.id,
          sender: item.sender,
          ts: item.ts,
          tool: String(approval.tool ?? ''),
          title: String(approval.summary ?? approval.tool ?? ''),
          fields: (approval.preview?.fields ?? []).filter((f) => typeof f?.label === 'string' && typeof f?.value === 'string'),
          body: typeof approval.preview?.body === 'string' ? approval.preview.body : '',
          status: status === 'pending' && item.answered ? item.answered : status,
        };
      }
    }
  });
}

function typingAgent(room: Room, agentIds: Set<string>): string | undefined {
  return room.getMembers().find((m) => m.typing && agentIds.has(m.userId))?.userId;
}

/** Rooms that feed the page; anything else does not trigger a rebuild. */
let relevantRooms = new Set<string>();

function build(c: MatrixClient): Pick<
  LiveState,
  | 'agents'
  | 'conversations'
  | 'workspaces'
  | 'working'
  | 'available'
  | 'canCreateAgents'
  | 'controlRoomId'
  | 'controlInviteId'
  | 'providers'
  | 'chatsConnected'
  | 'mcpServers'
  | 'accounts'
> {
  const me = c.getSafeUserId();
  const rooms = c.getRooms().filter(joined);
  const control = rooms.find(isControlRoom);
  const agentRooms = rooms.filter((r) => !r.isSpaceRoom() && isAgentRoom(r));
  const agents = agentRooms.map(toAgent).map((a) => (overrides.has(a.id) ? { ...a, ...overrides.get(a.id) } : a));
  const agentIds = new Set(agents.map((a) => a.id));

  const conversations: Record<string, Conversation> = {};
  const working: Record<string, string | undefined> = {};
  const relevant = new Set<string>(control ? [control.roomId] : []);

  for (const room of agentRooms) {
    const agent = agents.find((a) => a.roomId === room.roomId)!;
    if (room.currentState.maySendStateEvent(AGENT_CONFIG, me)) backfillAvatar(c, room, agent);
    conversations[room.roomId] = {
      id: room.roomId,
      kind: 'agent',
      name: agent.name,
      agentIds: [agent.id],
      messages: toMessages(room, me, agentIds),
    };
    working[room.roomId] = typingAgent(room, agentIds);
    relevant.add(room.roomId);
  }

  const workspaces: Workspace[] = [];
  for (const space of rooms.filter(isWorkspace)) {
    relevant.add(space.roomId);
    const roomIds: string[] = [];
    for (const childId of spaceChildren(space)) {
      const room = c.getRoom(childId);
      relevant.add(childId);
      if (!room || !joined(room)) continue;
      const members = room.getJoinedMembers().map((m) => m.userId).filter((id) => agentIds.has(id));
      conversations[room.roomId] = {
        id: room.roomId,
        kind: 'room',
        name: room.name,
        workspaceId: space.roomId,
        agentIds: members,
        messages: toMessages(room, me, agentIds),
      };
      working[room.roomId] = typingAgent(room, agentIds);
      roomIds.push(room.roomId);
    }
    workspaces.push({ id: space.roomId, name: space.name, brief: workspaceBrief(space), roomIds });
  }
  relevantRooms = relevant;

  return {
    agents,
    conversations,
    workspaces,
    working,
    available: !!control || agentRooms.length > 0,
    canCreateAgents: !!control,
    controlRoomId: control?.roomId,
    controlInviteId: control ? undefined : c.getRooms().find(isControlInvite)?.roomId,
    providers: (control && controlProviders(control)) || DEFAULT_PROVIDERS,
    chatsConnected: !!control && controlChatsConnected(control),
    mcpServers: control ? controlMcpConnections(control).map(toMcpServer) : [],
    accounts: control ? controlAccounts(control) : NO_ACCOUNTS,
  };
}

function rebuild() {
  if (client) useLiveAgents.setState(build(client));
}

function controlRoom(): string {
  const id = useLiveAgents.getState().controlRoomId;
  if (!id) throw new ControlError('failed', 'no control room');
  return id;
}

/**
 * How the service signs in to the owner's account: a short-lived login token when the homeserver
 * offers one (the password then only confirms it here), else the password itself.
 */
async function chatLogin(c: MatrixClient, password: string): Promise<{ login_token: string } | { password: string }> {
  let tokenLogin = false;
  try {
    const caps = (await c.getCapabilities()) as Record<string, { enabled?: boolean } | undefined>;
    tokenLogin = !!caps['m.get_login_token']?.enabled;
  } catch {
    // Older servers: no capabilities, no token login.
  }
  if (!tokenLogin) return { password };
  try {
    return { login_token: (await c.requestLoginToken()).login_token };
  } catch (error) {
    const session = (error as { data?: { session?: string } }).data?.session;
    if (!session) throw error;
    const auth = { type: 'm.login.password', identifier: { type: 'm.id.user', user: c.getSafeUserId() }, password, session };
    return { login_token: (await c.requestLoginToken(auth as never)).login_token };
  }
}

/** Uploads the still avatar as PNG; `undefined` when that fails (the agent keeps its old picture). */
async function uploadAvatar(c: MatrixClient, avatar: AvatarConfig): Promise<string | undefined> {
  try {
    const { content_uri } = await c.uploadContent(await avatarPng(avatar), { name: 'agent-avatar.png', type: 'image/png' });
    return content_uri;
  } catch (error) {
    console.warn('[agents] avatar upload failed', error);
    return undefined;
  }
}

/** Agents created before profile pictures existed get theirs once per session. */
const avatarBackfill = new Set<string>();
function backfillAvatar(c: MatrixClient, room: Room, agent: Agent) {
  if (agentConfig(room).avatar_mxc || avatarBackfill.has(room.roomId)) return;
  avatarBackfill.add(room.roomId);
  void (async () => {
    const mxc = await uploadAvatar(c, agent.avatar);
    if (!mxc) return;
    await writeAgentConfig(c, room.roomId, { ...agentConfig(room), avatar_mxc: mxc }).catch(() => undefined);
  })();
}

/** The service's own reason when it gave one, otherwise what went wrong on the way. */
function controlErrorText(error: unknown): string {
  console.error('[agents] control request failed', error);
  if (error instanceof ControlError && error.code === 'timeout') return t('agents.serviceTimeout');
  const detail = error instanceof Error && error.message && error.message !== 'failed' ? error.message : '';
  return detail ? t('agents.serviceFailedDetail', { detail }) : t('agents.serviceFailed');
}

/** Writes the pending edits of one agent: config fields, tasks, memory. */
async function save(agentId: string) {
  saveTimers.delete(agentId);
  const c = requireClient();
  const patch = overrides.get(agentId);
  const agent = useLiveAgents.getState().agents.find((a) => a.id === agentId);
  const room = agent ? c.getRoom(agent.roomId) : null;
  if (!patch || !agent || !room) return;
  try {
    const configKeys = ['name', 'avatar', 'role', 'provider', 'model', 'tools', 'chatRooms', 'accounts'] as const;
    if (configKeys.some((k) => k in patch)) {
      const config: AgentConfigContent = { ...agentConfig(room) };
      if (patch.name !== undefined) config.name = patch.name;
      if (patch.avatar !== undefined) {
        config.avatar = { ...patch.avatar };
        config.avatar_mxc = (await uploadAvatar(c, patch.avatar)) ?? config.avatar_mxc;
      }
      if (patch.role !== undefined) config.role = patch.role;
      if (patch.provider !== undefined) config.provider = patch.provider;
      if (patch.model !== undefined) config.model = patch.model;
      if (patch.tools !== undefined) config.tools = patch.tools;
      if (patch.chatRooms !== undefined) config.chat_rooms = patch.chatRooms;
      if (patch.accounts === null) delete config.accounts;
      else if (patch.accounts !== undefined) config.accounts = patch.accounts;
      await writeAgentConfig(c, room.roomId, config);
    }
    if (patch.tasks) {
      const before = new Map(agentTasks(room).map((task) => [task.id, task]));
      for (const task of patch.tasks) {
        const prev = before.get(task.id);
        before.delete(task.id);
        // Either a one-off (`at`) or a repeating cron; keep unknown keys the service may add.
        const { id: _, ...rest } = prev ?? { id: '' };
        const next: AgentTaskContent = { ...rest, title: task.title, enabled: task.enabled };
        if (task.prompt) next.prompt = task.prompt;
        else delete next.prompt;
        if (task.tz) next.tz = task.tz;
        if (task.at) {
          next.at = task.at;
          delete next.cron;
        } else {
          next.cron = task.cron ?? prev?.cron ?? DEFAULT_CRON;
          delete next.at;
        }
        const keys = ['title', 'prompt', 'cron', 'at', 'tz'] as const;
        const changed = !prev || keys.some((k) => prev[k] !== next[k]) || (prev.enabled !== false) !== next.enabled;
        if (changed) await writeAgentTask(c, room.roomId, task.id, next);
      }
      for (const removed of before.keys()) await writeAgentTask(c, room.roomId, removed, null);
    }
    if (patch.soul !== undefined) await writeAgentDoc(c, room.roomId, 'soul', patch.soul);
    if (patch.memory !== undefined) await writeAgentDoc(c, room.roomId, 'memory', patch.memory);
    settled.add(agentId);
  } catch (error) {
    overrides.delete(agentId);
    toast.error(error instanceof RangeError ? t('agents.docTooLarge') : t('agents.saveFailed'));
    rebuild();
  }
}

async function createRoomIn(workspaceId: string, { name, agentIds }: NewRoom): Promise<string> {
  const c = requireClient();
  const via = [c.getDomain() ?? ''];
  const { room_id } = await c.createRoom({
    name,
    preset: 'private_chat' as never,
    invite: agentIds,
    initial_state: [MEGOLM, { type: EventType.SpaceParent, state_key: workspaceId, content: { via, canonical: true } }],
  });
  await c.sendStateEvent(workspaceId, EventType.SpaceChild, { via }, room_id);
  return room_id;
}

export const useLiveAgents = create<LiveState>()(() => ({
  agents: [],
  conversations: {},
  workspaces: [],
  working: {},
  available: false,
  canCreateAgents: false,
  providers: DEFAULT_PROVIDERS,
  chatsConnected: false,
  mcpServers: [],
  accounts: NO_ACCOUNTS,

  connectChats: async (password) => {
    const c = requireClient();
    // Cross-signing keys + key backup key, so the service's device is verified and can read old
    // messages. Missing when this Myna has no private cross-signing keys.
    let secrets: unknown;
    try {
      secrets = await c.getCrypto()?.exportSecretsBundle?.();
    } catch (error) {
      console.warn('[agents] cannot export the secrets bundle', error);
    }
    const login = await chatLogin(c, password);
    await sendControlRequest(c, controlRoom(), { type: 'connect_chats', ...login, secrets }, 90_000);
    return { keysShared: !!secrets };
  },

  disconnectChats: async () => {
    await sendControlRequest(requireClient(), controlRoom(), { type: 'disconnect_chats' });
  },

  acceptControlInvite: async () => {
    const id = useLiveAgents.getState().controlInviteId;
    if (!id) return;
    await requireClient()
      .joinRoom(id)
      .catch(() => toast.error(t('agents.joinServiceFailed')));
  },

  send: async (conversationId, text) => {
    const conv = useLiveAgents.getState().conversations[conversationId];
    const agents = useLiveAgents.getState().agents.filter((a) => conv?.agentIds.includes(a.id));
    const mentions = agents.filter((a) => text.includes(`@${a.name}`)).map((a) => a.id);
    await sendAgentMessage(requireClient(), conversationId, text, mentions).catch(() => {
      toast.error(t('agents.sendFailed'));
    });
  },

  stop: async (conversationId) => {
    await stopAgentRun(requireClient(), conversationId).catch(() => {
      toast.error(t('agents.sendFailed'));
    });
  },

  resolveApproval: async (conversationId, messageId, approved) => {
    await answerApproval(requireClient(), conversationId, messageId, approved).catch(() => {
      toast.error(t('agents.sendFailed'));
    });
  },

  updateAgent: (agentId, patch) => {
    overrides.set(agentId, { ...overrides.get(agentId), ...patch });
    settled.delete(agentId);
    useLiveAgents.setState((s) => ({ agents: s.agents.map((a) => (a.id === agentId ? { ...a, ...patch } : a)) }));
    clearTimeout(saveTimers.get(agentId));
    saveTimers.set(agentId, setTimeout(() => void save(agentId), SAVE_DELAY));
  },

  createAgent: async (input) => {
    const c = requireClient();
    try {
      const avatarMxc = await uploadAvatar(c, input.avatar);
      const response = await sendControlRequest(c, controlRoom(), {
        type: 'create_agent',
        slug: slugify(input.name),
        name: input.name,
        config: {
          name: input.name,
          role: input.role,
          tools: input.tools,
          avatar: { ...input.avatar },
          ...(avatarMxc ? { avatar_mxc: avatarMxc } : {}),
        },
      }, 90_000); // a new account: login, keys, cross-signing, room
      if (!response.room_id) throw new ControlError('failed');
      await c.joinRoom(response.room_id).catch(() => undefined);
      if (input.soul) await writeAgentDoc(c, response.room_id, 'soul', input.soul).catch(() => undefined);
      return response.room_id;
    } catch (error) {
      throw new Error(controlErrorText(error));
    }
  },

  deleteAgent: async (agentId) => {
    const c = requireClient();
    const agent = useLiveAgents.getState().agents.find((a) => a.id === agentId);
    if (!agent) return;
    try {
      await sendControlRequest(c, controlRoom(), { type: 'delete_agent', user_id: agentId });
    } catch (error) {
      throw new Error(controlErrorText(error));
    }
    layoutActions('live').forget(agentId, agent.roomId);
    await c.leave(agent.roomId).catch(() => undefined);
    await c.forget(agent.roomId).catch(() => undefined);
  },

  createWorkspace: async ({ name, brief, room }) => {
    const c = requireClient();
    const { room_id: spaceId } = await c.createRoom({
      name,
      preset: 'private_chat' as never,
      creation_content: { type: 'm.space' },
      initial_state: [
        { type: WORKSPACE, state_key: '', content: { version: 1 } },
        { type: WORKSPACE_CONTEXT, state_key: '', content: { brief } },
      ],
    });
    return createRoomIn(spaceId, room);
  },

  createRoom: (workspaceId, input) => createRoomIn(workspaceId, input),

  renameWorkspace: async (workspaceId, name) => {
    await requireClient().setRoomName(workspaceId, name);
  },

  connect: async (agentId, service) => {
    try {
      const response = await sendControlRequest(requireClient(), controlRoom(), { type: 'connect', agent: agentId, service });
      if (response.auth_url) await openExternal(response.auth_url);
    } catch (error) {
      toast.error(controlErrorText(error));
    }
  },

  disconnect: async (agentId, connectionId) => {
    try {
      await sendControlRequest(requireClient(), controlRoom(), { type: 'disconnect', agent: agentId, connection_id: connectionId });
    } catch (error) {
      toast.error(controlErrorText(error));
    }
  },

  addMcpServer: async (input) => {
    const c = requireClient();
    const roomId = controlRoom();
    const auth = await mcpCredentials(input);
    try {
      // The service connects and lists the tools before it answers.
      await sendControlRequest(c, roomId, { type: 'mcp_add', name: input.name.trim(), url: input.url.trim(), auth, id: input.replaceId }, 90_000);
    } catch (error) {
      throw new Error(controlErrorText(error));
    }
  },

  removeMcpServer: async (id) => {
    try {
      await sendControlRequest(requireClient(), controlRoom(), { type: 'mcp_remove', id });
    } catch (error) {
      toast.error(controlErrorText(error));
    }
  },

  refreshMcpServer: async (id) => {
    try {
      await sendControlRequest(requireClient(), controlRoom(), { type: 'mcp_refresh', id }, 90_000);
    } catch (error) {
      toast.error(controlErrorText(error));
    }
  },

  setMcpToolAuto: async (id, tool, auto) => {
    try {
      await sendControlRequest(requireClient(), controlRoom(), { type: 'mcp_auto', id, tool, auto });
    } catch (error) {
      toast.error(controlErrorText(error));
    }
  },

  connectAccount: async (provider, loginHint) => {
    try {
      const email = await signInAccount(requireClient(), controlRoom(), provider, loginHint);
      toast.success(t('agents.accountConnected', { email }));
    } catch (error) {
      if (error instanceof SignInCancelled) return;
      toast.error(error instanceof ControlError ? controlErrorText(error) : String((error as Error)?.message ?? error));
    }
  },

  disconnectAccount: async (provider, accountId) => {
    try {
      await sendControlRequest(requireClient(), controlRoom(), { type: 'oauth_disconnect', provider, account: accountId });
    } catch (error) {
      toast.error(controlErrorText(error));
    }
  },
}));

/** Keeps `useLiveAgents` in sync with the client. Returns a cleanup function. */
export function attachAgentsStore(c: MatrixClient): () => void {
  client = c;
  const detachLayout = attachLayoutSync(c);
  let timer: ReturnType<typeof setTimeout> | null = null;
  const schedule = () => {
    if (timer === null) {
      timer = setTimeout(() => {
        timer = null;
        rebuild();
      }, 80);
    }
  };
  const isRelevant = (room: Room | null | undefined) =>
    !!room &&
    (relevantRooms.has(room.roomId) || isAgentRoom(room) || isControlRoom(room) || isControlInvite(room) || isWorkspace(room));

  const onTimeline = (_e: MatrixEvent, room: Room | undefined) => {
    if (isRelevant(room)) schedule();
  };
  const onState = (event: MatrixEvent) => {
    const type = event.getType();
    const room = c.getRoom(event.getRoomId());
    if (type === AGENT_CONFIG || type === WORKSPACE || AGENT_STATE_TYPES.has(type)) {
      // A confirmed write: the optimistic edit is no longer needed.
      const agentId = room ? agentUserId(room) : undefined;
      if (agentId && settled.has(agentId)) {
        settled.delete(agentId);
        overrides.delete(agentId);
      }
      schedule();
    } else if (type === EventType.SpaceChild || type === EventType.RoomMember || isRelevant(room)) {
      schedule();
    }
  };
  const onRoom = (room: Room) => {
    if (isRelevant(room)) schedule();
  };
  const onTyping = (_e: MatrixEvent, member: { roomId: string }) => {
    if (relevantRooms.has(member.roomId)) schedule();
  };
  const onDecrypted = (event: MatrixEvent) => {
    if (relevantRooms.has(event.getRoomId() ?? '')) schedule();
  };

  c.on(RoomEvent.Timeline, onTimeline);
  c.on(RoomEvent.LocalEchoUpdated, onTimeline);
  c.on(RoomEvent.Redaction, onTimeline);
  c.on(RoomEvent.MyMembership, onRoom);
  c.on(RoomEvent.Name, onRoom);
  c.on(RoomStateEvent.Events, onState);
  c.on(RoomMemberEvent.Typing, onTyping);
  c.on(MatrixEventEvent.Decrypted, onDecrypted);
  c.on(ClientEvent.Room, onRoom);
  c.on(ClientEvent.Sync, schedule);
  schedule();

  return () => {
    detachLayout();
    if (timer) clearTimeout(timer);
    for (const id of saveTimers.values()) clearTimeout(id);
    saveTimers.clear();
    overrides.clear();
    settled.clear();
    c.off(RoomEvent.Timeline, onTimeline);
    c.off(RoomEvent.LocalEchoUpdated, onTimeline);
    c.off(RoomEvent.Redaction, onTimeline);
    c.off(RoomEvent.MyMembership, onRoom);
    c.off(RoomEvent.Name, onRoom);
    c.off(RoomStateEvent.Events, onState);
    c.off(RoomMemberEvent.Typing, onTyping);
    c.off(MatrixEventEvent.Decrypted, onDecrypted);
    c.off(ClientEvent.Room, onRoom);
    c.off(ClientEvent.Sync, schedule);
    client = null;
    useLiveAgents.setState({
      agents: [],
      conversations: {},
      workspaces: [],
      working: {},
      available: false,
      canCreateAgents: false,
      controlRoomId: undefined,
      providers: DEFAULT_PROVIDERS,
      chatsConnected: false,
      mcpServers: [],
      accounts: NO_ACCOUNTS,
    });
  };
}
