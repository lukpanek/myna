import { create } from 'zustand';
import { t } from '@/i18n';
import { accountId } from '@/matrix/agents';
import { type AvatarConfig, randomSeed } from './dicebear';
import { layoutActions } from './layout-store';
import { hostOf } from './mcp';
import {
  type Agent,
  type AgentsSource,
  type Conversation,
  DEFAULT_PROVIDERS,
  MCP_PREFIX,
  type McpServer,
  type Message,
  slugify,
  type Workspace,
} from './model';

/*
 * Mock source for the Agenti page (used while no agent service runs). The seed conversations
 * are sample content, not UI strings.
 */

const now = Date.now();
const ago = (minutes: number) => now - minutes * 60_000;
let seq = 0;
const nextId = (prefix: string) => `${prefix}-${Date.now().toString(36)}-${(seq++).toString(36)}`;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const SEED_AGENTS: Agent[] = [
  {
    id: 'chief',
    roomId: 'dm:chief',
    name: 'Muse',
    avatar: { seed: 'Muse', shape: 'circle', eyes: 'shine', body: '#5f3dc4', animated: true },
    role: 'Koordinátor, rozděluje práci ostatním',
    soul: `# Muse

Jsi můj osobní asistent a **koordinátor**.

## Jak pracuješ

- Úkoly rozdělíš specializovaným agentům (Pošťák, Plánovač, Rešeršista).
- Hlídáš termíny a připomeneš, co hoří.
- Na konci mi dáš krátké shrnutí.

## Styl

Mluvíš česky, stručně a k věci. Žádné omáčky.`,
    provider: 'claude',
    model: 'claude-opus-5-5',
    tools: ['delegate', 'memory', 'calendar.read', 'chats.read'],
    tasks: [{ id: 't1', title: 'Večerní shrnutí dne', schedule: 'Po–Pá v 18:00', enabled: true }],
    memory: `# Zápisník

- Schůzky radši odpoledne
- Rekonstrukce webu má deadline **20. 12.**`,
    connections: { calendar: { account: 'me@gmail.com' }, chats: {} },
    chatRooms: ['!a', '!b', '!c'],
    accounts: null,
  },
  {
    id: 'mail',
    roomId: 'dm:mail',
    name: 'Pošťák',
    avatar: { seed: 'Postak', shape: 'square', eyes: 'happy', body: '#1971c2', animated: true },
    role: 'Třídí poštu a připravuje odpovědi',
    soul: `# Pošťák

Jsi stručný asistent na poštu.

## Úkoly

- Každý den projdeš nepřečtené e-maily a vytáhneš to důležité.
- K důležitým připravíš návrh odpovědi.

## Pravidla

- **Nic neodesíláš bez schválení.**
- Newslettery a reklamy ignoruješ.`,
    provider: 'cerit',
    model: 'qwen3-235b',
    tools: ['gmail.read', 'gmail.send', 'outlook.read', 'outlook.send', 'memory'],
    tasks: [
      { id: 't2', title: 'Ranní přehled pošty', schedule: 'Po–Pá v 8:00', enabled: true },
      { id: 't3', title: 'Upozornit na neodpovězené maily starší 3 dnů', schedule: 'Každý den v 15:00', enabled: false },
    ],
    memory: `# Zápisník

- Newslettery nehlásit
- Faktury přeposílat účetní (Jana)`,
    connections: { gmail: { account: 'me@gmail.com' }, outlook: { account: 'me@firma.cz' } },
    chatRooms: [],
    accounts: null,
  },
  {
    id: 'planner',
    roomId: 'dm:planner',
    name: 'Plánovač',
    avatar: { seed: 'Planovac', shape: 'hexagon', eyes: 'dots', body: '#0c8599', animated: true },
    role: 'Hlídá kalendář a domlouvá schůzky',
    soul: `# Plánovač

Hlídáš kalendář.

- Upozorníš na kolize.
- Navrhneš volné termíny a připravíš pozvánky.
- Ráno pošleš přehled dne.`,
    provider: 'cerit',
    model: 'gpt-oss-120b',
    tools: ['calendar.read', 'calendar.write', 'memory'],
    tasks: [{ id: 't4', title: 'Přehled dne', schedule: 'Po–Pá v 7:30', enabled: true }],
    memory: '',
    connections: { calendar: { account: 'me@gmail.com' } },
    chatRooms: [],
    accounts: null,
  },
  {
    id: 'research',
    roomId: 'dm:research',
    name: 'Rešeršista',
    avatar: { seed: 'Reserse', shape: 'egg', eyes: 'big', body: '#e8590c', animated: true },
    role: 'Hledá a shrnuje informace',
    soul: `# Rešeršista

Hledáš informace na webu a ve sdílených zdrojích.

- Vždy uvedeš **zdroje**.
- Odlišíš fakta od odhadů.`,
    provider: 'cerit',
    model: 'deepseek-r1',
    tools: ['web.search', 'memory', 'mcp:linear', 'mcp:notion'],
    tasks: [],
    memory: '',
    connections: {},
    chatRooms: [],
    accounts: null,
  },
];

const SEED_MCP: McpServer[] = [
  {
    id: 'linear',
    name: 'Linear',
    url: 'https://mcp.linear.app/mcp',
    auth: 'oauth',
    status: 'ok',
    tools: [
      { name: 'list_issues', title: 'List issues', readOnly: true, auto: true },
      { name: 'get_issue', title: 'Get issue', readOnly: true, auto: true },
      { name: 'create_issue', title: 'Create issue', readOnly: false, auto: false },
      { name: 'create_comment', title: 'Create comment', readOnly: false, auto: false },
    ],
  },
  {
    id: 'notion',
    name: 'Notion',
    url: 'https://mcp.notion.com/mcp',
    auth: 'oauth',
    status: 'auth',
    error: 'the server refused the sign-in (401)',
    tools: [
      { name: 'search', title: 'Search', readOnly: true, auto: true },
      { name: 'create_pages', title: 'Create pages', readOnly: false, auto: false },
    ],
  },
];

const SEED_CONVERSATIONS: Conversation[] = [
  {
    id: 'dm:mail',
    kind: 'agent',
    name: 'Pošťák',
    agentIds: ['mail'],
    messages: [
      { kind: 'text', id: 'm1', sender: 'me', ts: ago(42), text: 'Projdi poštu z dneška a řekni mi, co je důležité.' },
      {
        kind: 'run',
        id: 'm2',
        sender: 'mail',
        ts: ago(41),
        status: 'done',
        steps: [
          { tool: 'gmail.read', summary: 'Gmail: 14 nepřečtených, 9 newsletterů přeskočeno' },
          { tool: 'outlook.read', summary: 'Outlook: 4 nepřečtené' },
          { tool: 'memory', summary: 'Pravidlo: newslettery nehlásit' },
        ],
      },
      {
        kind: 'text',
        id: 'm3',
        sender: 'mail',
        ts: ago(41),
        text:
          'Důležité jsou 3 věci:\n\n• Petr Novák se ptá, jestli platí schůzka ve čtvrtek ve 14:00.\n• Faktura od Webhostingu (1 290 Kč) má splatnost v pátek. Přeposlal bych ji Janě.\n• Klient z rekonstrukce webu poslal připomínky k homepage (PDF, 6 bodů).\n\nZbytek počká. Mám Petrovi odpovědět?',
      },
      { kind: 'text', id: 'm4', sender: 'me', ts: ago(38), text: 'Jo, napiš mu, že čtvrtek mi sedí, ale radši až v 15:00.' },
      {
        kind: 'run',
        id: 'm5',
        sender: 'mail',
        ts: ago(38),
        status: 'done',
        steps: [{ tool: 'calendar.read', summary: 'Kalendář: čtvrtek 15:00–16:00 volno' }],
      },
      {
        kind: 'approval',
        id: 'm6',
        sender: 'mail',
        ts: ago(37),
        tool: 'gmail.send',
        title: 'Odeslat e-mail',
        fields: [
          { label: 'Komu', value: 'petr.novak@example.com' },
          { label: 'Předmět', value: 'Re: Schůzka ve čtvrtek' },
        ],
        body: 'Ahoj Petře,\n\nčtvrtek mi sedí, jen bych to posunul na 15:00, jestli ti to vyhovuje.\n\nDíky!',
        status: 'pending',
      },
    ],
  },
  {
    id: 'dm:chief',
    kind: 'agent',
    name: 'Muse',
    agentIds: ['chief'],
    messages: [
      {
        kind: 'text',
        id: 'c1',
        sender: 'chief',
        ts: ago(60 * 14),
        text:
          'Dobré ráno! Dnes máš 3 schůzky, první v 10:00 (standup). Pošťák má 2 věci ke schválení a Rešeršista dokončil srovnání hostingů v #rekonstrukce-webu.',
      },
    ],
  },
  {
    id: 'dm:planner',
    kind: 'agent',
    name: 'Plánovač',
    agentIds: ['planner'],
    messages: [
      {
        kind: 'text',
        id: 'p1',
        sender: 'planner',
        ts: ago(60 * 15),
        text: 'Přehled dne:\n\n• 10:00 Standup (15 min)\n• 13:00 Oběd s Martinou\n• 16:30 Call s klientem: rekonstrukce webu\n\nVe čtvrtek ve 14:00 máš kolizi: zubař a schůzka s Petrem.',
      },
    ],
  },
  {
    id: 'dm:research',
    kind: 'agent',
    name: 'Rešeršista',
    agentIds: ['research'],
    messages: [],
  },
  {
    id: 'room:web',
    kind: 'room',
    name: 'rekonstrukce-webu',
    workspaceId: 'work',
    agentIds: ['chief', 'research', 'planner'],
    messages: [
      { kind: 'text', id: 'w1', sender: 'me', ts: ago(180), text: '@Muse potřebuju vybrat hosting pro nový web a domluvit s klientem prezentaci.' },
      {
        kind: 'text',
        id: 'w2',
        sender: 'chief',
        ts: ago(179),
        text: 'Rozděluju:\n\n• @Rešeršista porovná 3 hostingy (cena, výkon, podpora v ČR).\n• @Plánovač najde termín na prezentaci příští týden.',
      },
      {
        kind: 'run',
        id: 'w3',
        sender: 'research',
        ts: ago(170),
        status: 'done',
        steps: [
          { tool: 'web.search', summary: 'Hledám: hosting ČR srovnání 2026' },
          { tool: 'web.search', summary: 'Ceníky: 3 poskytovatelé' },
          { tool: 'memory', summary: 'Kontext prostoru: rozpočet do 500 Kč/měsíc' },
        ],
      },
      {
        kind: 'text',
        id: 'w4',
        sender: 'research',
        ts: ago(168),
        text: 'Hotovo. Do rozpočtu 500 Kč/měsíc se vejdou dva ze tří. Doporučuju toho s datacentrem v Praze: nejlepší odezva a podpora v češtině. Tabulku jsem dal do Notionu.',
      },
      {
        kind: 'text',
        id: 'w5',
        sender: 'planner',
        ts: ago(165),
        text: 'Klient má volno v úterý 10:00 nebo ve středu 14:00. Ty máš volné oba. Mám poslat pozvánku na úterý?',
      },
    ],
  },
  {
    id: 'room:invoices',
    kind: 'room',
    name: 'faktury',
    workspaceId: 'work',
    agentIds: ['mail'],
    messages: [
      {
        kind: 'text',
        id: 'f1',
        sender: 'mail',
        ts: ago(60 * 20),
        text: 'Tento měsíc zatím 4 faktury, celkem 18 420 Kč. 3 jsou přeposlané Janě, 1 čeká na tvoje schválení v DM.',
      },
    ],
  },
  {
    id: 'room:trip',
    kind: 'room',
    name: 'dovolena-2027',
    workspaceId: 'personal',
    agentIds: ['research', 'planner'],
    messages: [],
  },
];

const SEED_WORKSPACES: Workspace[] = [
  {
    id: 'work',
    name: 'Práce',
    brief: 'Freelance webový vývoj. Klient: rekonstrukce webu, deadline 20. 12. Rozpočet na hosting do 500 Kč/měsíc.',
    roomIds: ['room:web', 'room:invoices'],
  },
  { id: 'personal', name: 'Osobní', brief: 'Plánování dovolené na jaro 2027, 2 dospělí, rozpočet 60 000 Kč.', roomIds: ['room:trip'] },
];

interface DemoState extends AgentsSource {
  pushMessage: (conversationId: string, message: Message) => void;
  patchMessage: (conversationId: string, messageId: string, patch: (m: Message) => Message) => void;
}

export const useAgentsDemo = create<DemoState>()((set, get) => ({
  agents: SEED_AGENTS,
  conversations: Object.fromEntries(SEED_CONVERSATIONS.map((c) => [c.id, c])),
  workspaces: SEED_WORKSPACES,
  working: {},
  canCreateAgents: true,
  providers: DEFAULT_PROVIDERS,
  chatsConnected: false,
  mcpServers: SEED_MCP,
  accounts: {
    google: {
      configured: true,
      accounts: [
        { id: 'google:me@gmail.com', email: 'me@gmail.com', name: 'Já', scopes: [], status: 'ok' },
        { id: 'google:me@muni.cz', email: 'me@muni.cz', name: 'Já', scopes: [], status: 'reauth' },
      ],
    },
    microsoft: { configured: true, accounts: [] },
    slack: { configured: false, accounts: [] },
  },

  connectAccount: async (provider, loginHint) => {
    const taken = get().accounts[provider].accounts.length;
    const email = loginHint ?? `${provider === 'google' ? 'me' : 'ja'}${taken ? taken + 1 : ''}@${provider === 'google' ? 'gmail.com' : 'firma.cz'}`;
    const id = accountId(provider, email);
    set((s) => {
      const list = s.accounts[provider].accounts.filter((a) => a.id !== id);
      return {
        accounts: {
          ...s.accounts,
          [provider]: { configured: true, accounts: [...list, { id, email, name: null, scopes: [], status: 'ok' as const }] },
        },
      };
    });
  },
  disconnectAccount: async (provider, id) => {
    set((s) => ({
      accounts: { ...s.accounts, [provider]: { configured: true, accounts: s.accounts[provider].accounts.filter((a) => a.id !== id) } },
    }));
  },

  connectChats: async () => {
    set({ chatsConnected: true });
    return { keysShared: true };
  },
  disconnectChats: async () => set({ chatsConnected: false }),

  pushMessage: (conversationId, message) =>
    set((s) => {
      const conv = s.conversations[conversationId];
      if (!conv) return {};
      return { conversations: { ...s.conversations, [conversationId]: { ...conv, messages: [...conv.messages, message] } } };
    }),
  patchMessage: (conversationId, messageId, patch) =>
    set((s) => {
      const conv = s.conversations[conversationId];
      if (!conv) return {};
      const messages = conv.messages.map((m) => (m.id === messageId ? patch(m) : m));
      return { conversations: { ...s.conversations, [conversationId]: { ...conv, messages } } };
    }),

  // Canned reply: a short run card, then a text answer from the first agent of the conversation.
  send: async (conversationId, text) => {
    const { conversations, pushMessage, patchMessage } = get();
    const conv = conversations[conversationId];
    if (!conv) return;
    pushMessage(conversationId, { kind: 'text', id: nextId('msg'), sender: 'me', ts: Date.now(), text });
    const agentId = conv.agentIds[0];
    if (!agentId) return;
    const runId = nextId('run');
    set((s) => ({ working: { ...s.working, [conversationId]: agentId } }));
    await wait(500);
    pushMessage(conversationId, {
      kind: 'run',
      id: runId,
      sender: agentId,
      ts: Date.now(),
      status: 'running',
      steps: [{ tool: 'memory', summary: t('agents.demoThinking') }],
    });
    await wait(1200);
    patchMessage(conversationId, runId, (m) => (m.kind === 'run' ? { ...m, status: 'done' } : m));
    set((s) => ({ working: { ...s.working, [conversationId]: undefined } }));
    pushMessage(conversationId, { kind: 'text', id: nextId('msg'), sender: agentId, ts: Date.now(), text: t('agents.demoReply') });
  },

  stop: async (conversationId) => {
    set((s) => ({ working: { ...s.working, [conversationId]: undefined } }));
  },

  resolveApproval: async (conversationId, messageId, approved) => {
    const message = get().conversations[conversationId]?.messages.find((m) => m.id === messageId);
    if (!message || message.kind !== 'approval' || message.status !== 'pending') return;
    get().patchMessage(conversationId, messageId, (m) =>
      m.kind === 'approval' ? { ...m, status: approved ? 'approved' : 'rejected' } : m,
    );
    await wait(600);
    get().pushMessage(conversationId, {
      kind: 'text',
      id: nextId('msg'),
      sender: message.sender,
      ts: Date.now(),
      text: t(approved ? 'agents.approvedReply' : 'agents.rejectedReply'),
    });
  },

  updateAgent: (id, patch) => set((s) => ({ agents: s.agents.map((a) => (a.id === id ? { ...a, ...patch } : a)) })),

  createAgent: async (input) => {
    const id = nextId('agent');
    const roomId = `dm:${id}`;
    const agent: Agent = { ...input, id, roomId, provider: 'cerit', model: 'gpt-oss-120b', tasks: [], memory: '', connections: {}, chatRooms: [], accounts: null };
    const conv: Conversation = { id: roomId, kind: 'agent', name: input.name, agentIds: [id], messages: [] };
    set((s) => ({ agents: [...s.agents, agent], conversations: { ...s.conversations, [roomId]: conv } }));
    return roomId;
  },

  deleteAgent: async (agentId) => {
    const agent = get().agents.find((a) => a.id === agentId);
    if (!agent) return;
    layoutActions('demo').forget(agentId, agent.roomId);
    set((s) => {
      const { [agent.roomId]: _removed, ...conversations } = s.conversations;
      for (const [id, conv] of Object.entries(conversations)) {
        if (conv.agentIds.includes(agentId)) conversations[id] = { ...conv, agentIds: conv.agentIds.filter((x) => x !== agentId) };
      }
      return { agents: s.agents.filter((a) => a.id !== agentId), conversations };
    });
  },

  createWorkspace: async ({ name, brief, room }) => {
    const workspaceId = nextId('ws');
    set((s) => ({ workspaces: [...s.workspaces, { id: workspaceId, name, brief, roomIds: [] }] }));
    return get().createRoom(workspaceId, room);
  },

  createRoom: async (workspaceId, { name, agentIds }) => {
    const roomId = nextId('room');
    const conv: Conversation = { id: roomId, kind: 'room', name, workspaceId, agentIds, messages: [] };
    set((s) => ({
      conversations: { ...s.conversations, [roomId]: conv },
      workspaces: s.workspaces.map((w) => (w.id === workspaceId ? { ...w, roomIds: [...w.roomIds, roomId] } : w)),
    }));
    return roomId;
  },

  renameWorkspace: async (workspaceId, name) => {
    set((s) => ({ workspaces: s.workspaces.map((w) => (w.id === workspaceId ? { ...w, name } : w)) }));
  },

  connect: async (agentId, service) => {
    const key = service;
    const account = service === 'gmail' || service === 'calendar' ? 'me@gmail.com' : service === 'outlook' ? 'me@firma.cz' : undefined;
    set((s) => ({
      agents: s.agents.map((a) => (a.id === agentId ? { ...a, connections: { ...a.connections, [key]: { account } } } : a)),
    }));
  },

  disconnect: async (agentId, connectionId) => {
    set((s) => ({
      agents: s.agents.map((a) => {
        if (a.id !== agentId) return a;
        const { [connectionId]: _removed, ...rest } = a.connections;
        return { ...a, connections: rest };
      }),
    }));
  },

  addMcpServer: async ({ name, url, replaceId }) => {
    if (replaceId) {
      set((s) => ({ mcpServers: s.mcpServers.map((m) => (m.id === replaceId ? { ...m, status: 'ok', error: null } : m)) }));
      return;
    }
    const label = name.trim() || hostOf(url) || 'MCP';
    const base = slugify(label).slice(0, 16);
    let id = base;
    for (let n = 2; get().mcpServers.some((m) => m.id === id); n++) id = `${base}-${n}`;
    const server: McpServer = {
      id,
      name: label,
      url: url.trim(),
      auth: 'oauth',
      status: 'ok',
      tools: [
        { name: 'search', title: 'Search', readOnly: true, auto: true },
        { name: 'create', title: 'Create', readOnly: false, auto: false },
      ],
    };
    set((s) => ({ mcpServers: [...s.mcpServers, server] }));
  },

  removeMcpServer: async (id) => {
    set((s) => ({
      mcpServers: s.mcpServers.filter((m) => m.id !== id),
      agents: s.agents.map((a) => ({ ...a, tools: a.tools.filter((x) => x !== `${MCP_PREFIX}${id}`) })),
    }));
  },

  refreshMcpServer: async () => {},

  setMcpToolAuto: async (id, tool, auto) => {
    set((s) => ({
      mcpServers: s.mcpServers.map((m) =>
        m.id === id ? { ...m, tools: m.tools.map((x) => (x.name === tool ? { ...x, auto: auto || x.readOnly } : x)) } : m,
      ),
    }));
  },
}));

export function newAvatar(): AvatarConfig {
  return { seed: randomSeed(), animated: true };
}
