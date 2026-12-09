import { ClientEvent, type MatrixClient, type MatrixEvent } from 'matrix-js-sdk';
import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { AGENTS_LAYOUT } from '@/matrix/agents';
import type { AgentNotifyLevel } from './model';
import type { AgentsMode } from './use-agents';

/*
 * Layout of the Agenti page. Favourites (big circles on top), categories and notification levels
 * sync through account data (`app.myna.agents.layout`) for live agents; the demo keeps its own
 * copy in localStorage. Selection, open panel and collapsed sections are per device.
 */

export interface Category {
  id: string;
  name: string;
}

export interface SharedLayout {
  favourites: string[];
  categories: Category[];
  /** Agent id → category id; missing = the default "Agenti" section. */
  categoryByAgent: Record<string, string>;
  /** Conversation (room) id → notification level; missing = `all`. */
  notify: Record<string, AgentNotifyLevel>;
  /** Manual order of agents (all sections) and workspaces; ids not listed go last. */
  agentOrder: string[];
  workspaceOrder: string[];
}

const EMPTY: SharedLayout = { favourites: [], categories: [], categoryByAgent: {}, notify: {}, agentOrder: [], workspaceOrder: [] };

/** Items ranked by `order`; the ones missing from it keep their relative order at the end. */
export function sortByOrder<T>(items: T[], order: string[], key: (item: T) => string): T[] {
  const rank = new Map(order.map((id, i) => [id, i]));
  return items
    .map((item, i) => ({ item, rank: rank.get(key(item)) ?? order.length + i }))
    .sort((a, b) => a.rank - b.rank)
    .map((x) => x.item);
}

/** `ids` with `id` moved right before (or after) `targetId`. */
function placeIn(ids: string[], id: string, targetId: string, after: boolean): string[] {
  const rest = ids.filter((x) => x !== id);
  const i = rest.indexOf(targetId);
  if (i < 0 || id === targetId) return ids;
  rest.splice(after ? i + 1 : i, 0, id);
  return rest;
}

interface LayoutState {
  selectedId: string | null;
  panelOpen: boolean;
  collapsed: Record<string, boolean>;
  demo: SharedLayout;
  live: SharedLayout;

  select: (conversationId: string, opts?: { panel?: boolean }) => void;
  togglePanel: () => void;
  toggleCollapsed: (key: string) => void;
}

export const useAgentsLayout = create<LayoutState>()(
  persist(
    (set) => ({
      selectedId: null,
      panelOpen: false,
      collapsed: {},
      demo: EMPTY,
      live: EMPTY,

      select: (selectedId, opts) => set((s) => ({ selectedId, panelOpen: opts?.panel ?? s.panelOpen })),
      togglePanel: () => set((s) => ({ panelOpen: !s.panelOpen })),
      toggleCollapsed: (key) => set((s) => ({ collapsed: { ...s.collapsed, [key]: !s.collapsed[key] } })),
    }),
    {
      name: 'myna.agents',
      version: 3,
      partialize: (s) => ({ selectedId: s.selectedId, collapsed: s.collapsed, demo: s.demo }),
      // v1 kept favourites and categories at the top level (demo only back then); v2 had no order.
      migrate: (persisted, version) => {
        const old = (persisted ?? {}) as Record<string, unknown>;
        if (version >= 2) return { ...old, demo: sanitize(old.demo) } as never;
        return {
          selectedId: old.selectedId ?? null,
          collapsed: old.collapsed ?? {},
          demo: sanitize({ ...old, notify: {} }),
        } as never;
      },
    },
  ),
);

function sanitize(raw: unknown): SharedLayout {
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  const record = <T,>(v: unknown, ok: (x: unknown) => x is T): Record<string, T> =>
    v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).filter(([, x]) => ok(x))) : {};
  return {
    favourites: strings(o.favourites),
    categories: Array.isArray(o.categories)
      ? o.categories.filter((c): c is Category => typeof c?.id === 'string' && typeof c?.name === 'string')
      : [],
    categoryByAgent: record(o.categoryByAgent, (x): x is string => typeof x === 'string'),
    notify: record(o.notify, (x): x is AgentNotifyLevel => x === 'all' || x === 'important' || x === 'mute'),
    agentOrder: strings(o.agentOrder),
    workspaceOrder: strings(o.workspaceOrder),
  };
}

let client: MatrixClient | null = null;
let writeTimer: ReturnType<typeof setTimeout> | null = null;

function update(mode: AgentsMode, fn: (layout: SharedLayout) => SharedLayout) {
  useAgentsLayout.setState((s) => ({ [mode]: fn(s[mode]) }) as Partial<LayoutState>);
  if (mode !== 'live' || !client) return;
  if (writeTimer) clearTimeout(writeTimer);
  writeTimer = setTimeout(() => {
    writeTimer = null;
    const c = client;
    if (!c) return;
    c.setAccountData(AGENTS_LAYOUT as never, useAgentsLayout.getState().live as never).catch((err: unknown) =>
      console.warn('agents: layout not saved', err),
    );
  }, 400);
}

/** Actions on the layout of the shown source; live ones end up in account data. */
export function layoutActions(mode: AgentsMode) {
  return {
    toggleFavourite: (agentId: string) =>
      update(mode, (l) => ({
        ...l,
        favourites: l.favourites.includes(agentId) ? l.favourites.filter((id) => id !== agentId) : [...l.favourites, agentId],
      })),
    addCategory: (name: string, moveAgentId?: string) => {
      const id = `cat-${Date.now().toString(36)}`;
      update(mode, (l) => ({
        ...l,
        categories: [...l.categories, { id, name }],
        categoryByAgent: moveAgentId ? { ...l.categoryByAgent, [moveAgentId]: id } : l.categoryByAgent,
      }));
      return id;
    },
    renameCategory: (id: string, name: string) =>
      update(mode, (l) => ({ ...l, categories: l.categories.map((c) => (c.id === id ? { ...c, name } : c)) })),
    deleteCategory: (id: string) =>
      update(mode, (l) => ({
        ...l,
        categories: l.categories.filter((c) => c.id !== id),
        categoryByAgent: Object.fromEntries(Object.entries(l.categoryByAgent).filter(([, cat]) => cat !== id)),
      })),
    moveToCategory: (agentId: string, categoryId: string | null) =>
      update(mode, (l) => {
        const next = { ...l.categoryByAgent };
        if (categoryId) next[agentId] = categoryId;
        else delete next[agentId];
        return { ...l, categoryByAgent: next };
      }),
    /**
     * Drops an agent before/after another one; `orderedIds` is the shown order of all agents. The
     * agent joins the target's category, so dragging between sections moves it too.
     */
    placeAgent: (agentId: string, targetId: string, after: boolean, orderedIds: string[]) =>
      update(mode, (l) => {
        const categoryByAgent = { ...l.categoryByAgent };
        const target = l.categoryByAgent[targetId];
        if (target && l.categories.some((c) => c.id === target)) categoryByAgent[agentId] = target;
        else delete categoryByAgent[agentId];
        return { ...l, categoryByAgent, agentOrder: placeIn(orderedIds, agentId, targetId, after) };
      }),
    placeFavourite: (agentId: string, targetId: string, after: boolean) =>
      update(mode, (l) => ({ ...l, favourites: placeIn(l.favourites, agentId, targetId, after) })),
    placeWorkspace: (workspaceId: string, targetId: string, after: boolean, orderedIds: string[]) =>
      update(mode, (l) => ({ ...l, workspaceOrder: placeIn(orderedIds, workspaceId, targetId, after) })),
    setNotify: (conversationId: string, level: AgentNotifyLevel) =>
      update(mode, (l) => {
        const notify = { ...l.notify };
        if (level === 'all') delete notify[conversationId];
        else notify[conversationId] = level;
        return { ...l, notify };
      }),
    /** Drops a deleted agent from favourites and categories. */
    forget: (agentId: string, conversationId: string) =>
      update(mode, (l) => {
        const { [agentId]: _cat, ...categoryByAgent } = l.categoryByAgent;
        const { [conversationId]: _level, ...notify } = l.notify;
        return {
          ...l,
          favourites: l.favourites.filter((id) => id !== agentId),
          agentOrder: l.agentOrder.filter((id) => id !== agentId),
          categoryByAgent,
          notify,
        };
      }),
  };
}

/** Layout and actions for the shown source. */
export function useLayout(mode: AgentsMode) {
  const layout = useAgentsLayout((s) => s[mode]);
  return { ...layout, ...layoutActions(mode) };
}

/** Notification level of a live agent conversation (used by desktop notifications). */
export function agentNotifyLevel(conversationId: string): AgentNotifyLevel {
  return useAgentsLayout.getState().live.notify[conversationId] ?? 'all';
}

/** Loads the synced layout and follows changes from other devices. Returns a cleanup function. */
export function attachLayoutSync(c: MatrixClient): () => void {
  client = c;
  const load = () => useAgentsLayout.setState({ live: sanitize(c.getAccountData(AGENTS_LAYOUT as never)?.getContent()) });
  const onAccountData = (event: MatrixEvent) => {
    // Our own pending write wins over an older echo.
    if (event.getType() === AGENTS_LAYOUT && !writeTimer) load();
  };
  load();
  c.on(ClientEvent.AccountData, onAccountData);
  return () => {
    c.off(ClientEvent.AccountData, onAccountData);
    if (writeTimer) clearTimeout(writeTimer);
    writeTimer = null;
    client = null;
    useAgentsLayout.setState({ live: EMPTY });
  };
}
