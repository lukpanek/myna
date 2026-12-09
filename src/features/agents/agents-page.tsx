import {
  AlarmClockPlus,
  BookOpen,
  Bot,
  CalendarClock,
  CalendarDays,
  CalendarRange,
  Check,
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  Eraser,
  FileText,
  FolderInput,
  FolderPlus,
  Globe,
  Hash,
  Hourglass,
  Inbox,
  Info,
  LayoutGrid,
  LoaderCircle,
  Mail,
  MailOpen,
  MessageSquareText,
  MessagesSquare,
  BookUser,
  Contact,
  NotebookPen,
  NotebookText,
  Paperclip,
  Pencil,
  PencilLine,
  Plug,
  Plus,
  Search,
  SendHorizontal,
  ShieldCheck,
  SlidersHorizontal,
  Square,
  Star,
  StarOff,
  TextSearch,
  Trash2,
  TriangleAlert,
  Users,
  Wrench,
  X,
  type LucideIcon,
} from 'lucide-react';
import { type DragEvent, type KeyboardEvent, type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { MxAvatar } from '@/components/mx-avatar';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { type MessageKey, t } from '@/i18n';
import { formatFullTime, formatMessageTime } from '@/lib/time';
import { cn } from '@/lib/utils';
import { Composer as MatrixComposer } from '@/features/composer/composer';
import { MessageContent } from '@/features/room/message-content';
import { getCryptoStartError } from '@/matrix/client';
import { useMatrixClient } from '@/matrix/context';
import { useUi } from '@/store/ui';
import { AgentAvatar } from './agent-avatar';
import { AgentPanel } from './agent-panel';
import { sortByOrder, useAgentsLayout, useLayout } from './layout-store';
import { useLiveAgents } from './live-store';
import { StreamingMarkdown } from './markdown-editor';
import { type Agent, type AgentsSource, type Conversation, type Message, CORE_TOOL_LABELS, MCP_PREFIX, TOOLS, pendingApprovals } from './model';
import { NewAgentDialog } from './new-agent-dialog';
import { type AgentsMode, useAgents } from './use-agents';
import { CategoryNameDialog, DeleteAgentDialog, NewRoomDialog, NewWorkspaceDialog, RenameWorkspaceDialog } from './workspace-dialogs';

export type Source = AgentsSource & { mode: AgentsMode };

type DialogState =
  | { kind: 'agent' }
  | { kind: 'workspace' }
  | { kind: 'room'; workspaceId: string }
  | { kind: 'renameWorkspace'; workspaceId: string }
  | { kind: 'category'; categoryId?: string; moveAgentId?: string }
  | { kind: 'delete'; agentId: string }
  | null;

/** "Agenti": personal agents and workspaces (docs/AGENTS.md); demo data until the service runs. */
export function AgentsPage() {
  const source = useAgents();
  const selectedId = useAgentsLayout((s) => s.selectedId);
  const panelOpen = useAgentsLayout((s) => s.panelOpen);
  const [dialog, setDialog] = useState<DialogState>(null);

  const conversation =
    (selectedId ? source.conversations[selectedId] : undefined) ??
    (source.agents[0] ? source.conversations[source.agents[0].roomId] : undefined);

  return (
    <>
      <AgentsSidebar source={source} selectedId={conversation?.id} onDialog={setDialog} />
      <main className="flex min-w-0 flex-1 flex-col">
        {conversation ? (
          <ConversationView key={conversation.id} source={source} conversation={conversation} />
        ) : (
          <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">{t('agents.noSelection')}</div>
        )}
      </main>
      {panelOpen && conversation && <AgentPanel source={source} conversation={conversation} />}

      <NewAgentDialog source={source} open={dialog?.kind === 'agent'} onOpenChange={(open) => !open && setDialog(null)} />
      <NewWorkspaceDialog source={source} open={dialog?.kind === 'workspace'} onOpenChange={(open) => !open && setDialog(null)} />
      <NewRoomDialog
        source={source}
        workspaceId={dialog?.kind === 'room' ? dialog.workspaceId : null}
        onOpenChange={(open) => !open && setDialog(null)}
      />
      <RenameWorkspaceDialog
        source={source}
        workspaceId={dialog?.kind === 'renameWorkspace' ? dialog.workspaceId : null}
        onOpenChange={(open) => !open && setDialog(null)}
      />
      <CategoryNameDialog
        mode={source.mode}
        target={dialog?.kind === 'category' ? dialog : null}
        onOpenChange={(open) => !open && setDialog(null)}
      />
      <DeleteAgentDialog
        source={source}
        agent={dialog?.kind === 'delete' ? (source.agents.find((a) => a.id === dialog.agentId) ?? null) : null}
        onOpenChange={(open) => !open && setDialog(null)}
      />
    </>
  );
}

function AgentsSidebar({
  source,
  selectedId,
  onDialog,
}: {
  source: Source;
  selectedId?: string;
  onDialog: (dialog: DialogState) => void;
}) {
  const sidebarWidth = useUi((s) => s.sidebarWidth);
  const local = useAgentsLayout();
  const shared = useLayout(source.mode);
  const layout = { ...local, ...shared };
  const { conversations, working } = source;
  const agents = sortByOrder(source.agents, layout.agentOrder, (a) => a.id);
  const workspaces = sortByOrder(source.workspaces, layout.workspaceOrder, (w) => w.id);
  const agentIds = agents.map((a) => a.id);
  const busy = (agent: Agent) => Object.values(working).includes(agent.id);

  const favourites = layout.favourites.map((id) => agents.find((a) => a.id === id)).filter((a): a is Agent => !!a);
  const listed = agents.filter((a) => !layout.favourites.includes(a.id));
  const inCategory = (categoryId: string | null) =>
    listed.filter((a) => {
      const cat = layout.categoryByAgent[a.id];
      const known = !!cat && layout.categories.some((c) => c.id === cat);
      return categoryId ? cat === categoryId : !known;
    });
  const uncategorized = inCategory(null);

  /** Up/down within the shown section, for the context menus. */
  const steps = (ids: string[], id: string, place: (target: string, after: boolean) => void) => {
    const i = ids.indexOf(id);
    return {
      up: i > 0 ? () => place(ids[i - 1], false) : undefined,
      down: i >= 0 && i < ids.length - 1 ? () => place(ids[i + 1], true) : undefined,
    };
  };
  const placeAgent = (id: string, target: string, after: boolean) => layout.placeAgent(id, target, after, agentIds);

  const agentRow = (agent: Agent, _i: number, section: Agent[]) => (
    <Sortable key={agent.id} kind="agent" id={agent.id} onPlace={placeAgent}>
      <AgentMenu
        agent={agent}
        mode={source.mode}
        onDialog={onDialog}
        move={steps(
          section.map((a) => a.id),
          agent.id,
          (target, after) => placeAgent(agent.id, target, after),
        )}
      >
        <SidebarRow active={selectedId === agent.roomId} onClick={() => layout.select(agent.roomId)}>
          <AgentAvatar agent={agent} size={32} />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[14px] leading-5 font-medium text-foreground">{agent.name}</span>
            <span className="block truncate text-[12px] leading-4 text-muted-foreground">
              {busy(agent) ? t('agents.runRunning') : agent.role}
            </span>
          </span>
          <RowStatus busy={busy(agent)} pending={pendingApprovals(conversations[agent.roomId])} />
        </SidebarRow>
      </AgentMenu>
    </Sortable>
  );

  return (
    <aside
      style={{ width: sidebarWidth }}
      className="flex shrink-0 flex-col border-r border-sidebar-border bg-sidebar text-sidebar-foreground"
    >
      <header className="flex h-14 shrink-0 items-center gap-2 border-b border-sidebar-border pr-2 pl-4">
        <h2 className="truncate text-[15px] font-bold text-foreground">{t('agents.pageTitle')}</h2>
        {source.mode === 'demo' && (
          <Badge variant="secondary" className="text-[11px]">
            {t('agents.demoBadge')}
          </Badge>
        )}
        <DropdownMenu>
          <Tooltip>
            <TooltipTrigger asChild>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon" className="ml-auto size-8" aria-label={t('agents.createMenu')}>
                  <Plus className="size-4" />
                </Button>
              </DropdownMenuTrigger>
            </TooltipTrigger>
            <TooltipContent>{t('agents.createMenu')}</TooltipContent>
          </Tooltip>
          <DropdownMenuContent align="end" className="w-60">
            <DropdownMenuItem disabled={!source.canCreateAgents} onSelect={() => onDialog({ kind: 'agent' })}>
              <Bot />
              {t('agents.newAgent')}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => onDialog({ kind: 'workspace' })}>
              <LayoutGrid />
              {t('agents.newWorkspace')}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => onDialog({ kind: 'category' })}>
              <FolderPlus />
              {t('agents.newCategory')}
            </DropdownMenuItem>
            {!source.canCreateAgents && (
              <p className="px-2 pt-1 pb-1.5 text-xs text-muted-foreground">{t('agents.needsService')}</p>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto px-2 pt-2 pb-3">
        {favourites.length > 0 && (
          <div className="grid grid-cols-4 gap-x-1 gap-y-2 px-1 pt-1 pb-3">
            {favourites.map((agent) => (
              <Sortable key={agent.id} kind="favourite" id={agent.id} axis="x" className="grid min-w-0" onPlace={layout.placeFavourite}>
                <AgentMenu
                  agent={agent}
                  mode={source.mode}
                  onDialog={onDialog}
                  move={steps(
                    favourites.map((a) => a.id),
                    agent.id,
                    (target, after) => layout.placeFavourite(agent.id, target, after),
                  )}
                >
                  <FavouriteTile
                    agent={agent}
                    active={selectedId === agent.roomId}
                    busy={busy(agent)}
                    pending={pendingApprovals(conversations[agent.roomId])}
                    onClick={() => layout.select(agent.roomId)}
                  />
                </AgentMenu>
              </Sortable>
            ))}
          </div>
        )}

        {layout.categories.map((category) => {
          const members = inCategory(category.id);
          const key = `cat:${category.id}`;
          return (
            <div key={category.id} className="mb-2">
              <ContextMenu>
                <ContextMenuTrigger asChild>
                  <DropTarget kind="agent" onDrop={(id) => layout.moveToCategory(id, category.id)}>
                    <SectionHeader
                      title={category.name}
                      collapsed={!!layout.collapsed[key]}
                      onToggle={() => layout.toggleCollapsed(key)}
                    />
                  </DropTarget>
                </ContextMenuTrigger>
                <ContextMenuContent className="w-48">
                  <ContextMenuItem onSelect={() => onDialog({ kind: 'category', categoryId: category.id })}>
                    <Pencil />
                    {t('agents.renameCategory')}
                  </ContextMenuItem>
                  <ContextMenuSeparator />
                  <ContextMenuItem variant="destructive" onSelect={() => layout.deleteCategory(category.id)}>
                    <Trash2 />
                    {t('agents.deleteCategory')}
                  </ContextMenuItem>
                </ContextMenuContent>
              </ContextMenu>
              {!layout.collapsed[key] &&
                (members.length > 0 ? (
                  members.map(agentRow)
                ) : (
                  <p className="px-3 pb-1 text-[12px] text-muted-foreground">{t('agents.emptyCategory')}</p>
                ))}
            </div>
          );
        })}

        {(uncategorized.length > 0 || agents.length === 0) && (
          <div className="mb-2">
            <DropTarget kind="agent" onDrop={(id) => layout.moveToCategory(id, null)}>
              <SectionHeader
                title={t('agents.sectionAgents')}
                collapsed={!!layout.collapsed.agents}
                onToggle={() => layout.toggleCollapsed('agents')}
              />
            </DropTarget>
            {!layout.collapsed.agents &&
              (agents.length === 0 ? (
                <p className="px-3 pb-1 text-[12px] text-muted-foreground">{t('agents.noAgents')}</p>
              ) : (
                uncategorized.map(agentRow)
              ))}
          </div>
        )}

        {workspaces.map((ws) => {
          const key = `ws:${ws.id}`;
          const move = steps(
            workspaces.map((w) => w.id),
            ws.id,
            (target, after) => layout.placeWorkspace(ws.id, target, after, workspaces.map((w) => w.id)),
          );
          return (
            <div key={ws.id} className="group/ws mt-3">
              <Sortable
                kind="workspace"
                id={ws.id}
                className="flex items-center"
                onPlace={(id, target, after) => layout.placeWorkspace(id, target, after, workspaces.map((w) => w.id))}
              >
                <ContextMenu>
                  <ContextMenuTrigger asChild>
                    <div className="min-w-0 flex-1">
                      <SectionHeader title={ws.name} collapsed={!!layout.collapsed[key]} onToggle={() => layout.toggleCollapsed(key)} />
                    </div>
                  </ContextMenuTrigger>
                  <ContextMenuContent className="w-52">
                    <ContextMenuItem onSelect={() => onDialog({ kind: 'renameWorkspace', workspaceId: ws.id })}>
                      <Pencil />
                      {t('agents.renameWorkspace')}
                    </ContextMenuItem>
                    <ContextMenuItem onSelect={() => onDialog({ kind: 'room', workspaceId: ws.id })}>
                      <Plus />
                      {t('agents.newRoom')}
                    </ContextMenuItem>
                    <MoveItems move={move} />
                  </ContextMenuContent>
                </ContextMenu>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      aria-label={t('agents.newRoom')}
                      onClick={() => onDialog({ kind: 'room', workspaceId: ws.id })}
                      className="mr-1 flex size-6 items-center justify-center rounded text-muted-foreground opacity-0 group-hover/ws:opacity-100 hover:bg-sidebar-accent hover:text-foreground focus-visible:opacity-100"
                    >
                      <Plus className="size-3.5" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent>{t('agents.newRoom')}</TooltipContent>
                </Tooltip>
              </Sortable>
              {!layout.collapsed[key] &&
                ws.roomIds.map((roomId) => {
                  const room = conversations[roomId];
                  if (!room) return null;
                  const roomAgents = room.agentIds.map((id) => agents.find((a) => a.id === id)).filter((a): a is Agent => !!a);
                  return (
                    <SidebarRow key={roomId} active={selectedId === roomId} onClick={() => layout.select(roomId)} compact>
                      <Hash className="size-4 shrink-0 text-muted-foreground" />
                      <span className="min-w-0 flex-1 truncate text-[14px] text-foreground">{room.name}</span>
                      {working[roomId] && <LoaderCircle className="size-3.5 shrink-0 animate-spin text-muted-foreground" />}
                      <span className="flex shrink-0 -space-x-1.5">
                        {roomAgents.slice(0, 3).map((a) => (
                          <AgentAvatar key={a.id} agent={a} size={18} still className="ring-2 ring-sidebar" />
                        ))}
                      </span>
                    </SidebarRow>
                  );
                })}
            </div>
          );
        })}
      </div>

      {source.mode === 'live' && <CryptoMissing />}
      {source.mode === 'demo' && <ServiceInvite />}
      {source.mode === 'demo' && (
        <p className="border-t border-sidebar-border px-4 py-3 text-[11px] leading-4 text-muted-foreground">{t('agents.demoNotice')}</p>
      )}
    </aside>
  );
}

function RowStatus({ busy, pending }: { busy: boolean; pending: number }) {
  if (busy) return <LoaderCircle className="size-3.5 shrink-0 animate-spin text-muted-foreground" />;
  if (pending <= 0) return null;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="h-4 min-w-4 shrink-0 rounded-full bg-mention px-1 text-center text-[10px] leading-4 font-semibold text-mention-foreground tabular-nums">
          {pending}
        </span>
      </TooltipTrigger>
      <TooltipContent>{t('agents.pendingApprovals', { count: pending })}</TooltipContent>
    </Tooltip>
  );
}

/** Favourite agent: a big circle with the name under it. */
function FavouriteTile({
  agent,
  active,
  busy,
  pending,
  onClick,
  ...rest
}: {
  agent: Agent;
  active: boolean;
  busy: boolean;
  pending: number;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      {...rest}
      className="group flex min-w-0 flex-col items-center gap-1 rounded-lg px-0.5 py-1 outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span
        className={cn(
          'relative rounded-full p-0.5 ring-2 transition-colors',
          active ? 'ring-primary' : 'ring-transparent group-hover:ring-border',
        )}
      >
        <AgentAvatar agent={agent} size={48} />
        {pending > 0 && (
          <span className="absolute -top-0.5 -right-0.5 h-4 min-w-4 rounded-full bg-mention px-1 text-center text-[10px] leading-4 font-semibold text-mention-foreground tabular-nums ring-2 ring-sidebar">
            {pending}
          </span>
        )}
        {busy && (
          <span className="absolute -right-0.5 -bottom-0.5 flex size-4 items-center justify-center rounded-full bg-sidebar">
            <LoaderCircle className="size-3 animate-spin text-muted-foreground" />
          </span>
        )}
      </span>
      <span className={cn('w-full truncate text-center text-[12px]', active ? 'font-semibold text-foreground' : 'text-muted-foreground')}>
        {agent.name}
      </span>
    </button>
  );
}

/** Right-click menu of an agent: favourite, category, settings. */
function AgentMenu({
  agent,
  mode,
  onDialog,
  move,
  children,
}: {
  agent: Agent;
  mode: AgentsMode;
  onDialog: (dialog: DialogState) => void;
  move: Move;
  children: ReactNode;
}) {
  const layout = { ...useAgentsLayout(), ...useLayout(mode) };
  const favourite = layout.favourites.includes(agent.id);
  const current = layout.categories.some((c) => c.id === layout.categoryByAgent[agent.id])
    ? layout.categoryByAgent[agent.id]
    : undefined;
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent className="w-56">
        <ContextMenuItem onSelect={() => layout.toggleFavourite(agent.id)}>
          {favourite ? <StarOff /> : <Star />}
          {favourite ? t('agents.removeFavourite') : t('agents.addFavourite')}
        </ContextMenuItem>
        <ContextMenuSub>
          <ContextMenuSubTrigger>
            <FolderInput />
            {t('agents.moveTo')}
          </ContextMenuSubTrigger>
          <ContextMenuSubContent className="w-52">
            <ContextMenuItem onSelect={() => layout.moveToCategory(agent.id, null)}>
              <Check className={cn(current && 'invisible')} />
              {t('agents.sectionAgents')}
            </ContextMenuItem>
            {layout.categories.map((c) => (
              <ContextMenuItem key={c.id} onSelect={() => layout.moveToCategory(agent.id, c.id)}>
                <Check className={cn(current !== c.id && 'invisible')} />
                {c.name}
              </ContextMenuItem>
            ))}
            <ContextMenuSeparator />
            <ContextMenuItem onSelect={() => onDialog({ kind: 'category', moveAgentId: agent.id })}>
              <FolderPlus />
              {t('agents.newCategory')}
            </ContextMenuItem>
          </ContextMenuSubContent>
        </ContextMenuSub>
        <MoveItems move={move} />
        <ContextMenuSeparator />
        <ContextMenuItem onSelect={() => layout.select(agent.roomId, { panel: true })}>
          <SlidersHorizontal />
          {t('agents.settings')}
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem variant="destructive" onSelect={() => onDialog({ kind: 'delete', agentId: agent.id })}>
          <Trash2 />
          {t('agents.deleteAgent')}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

type Move = { up?: () => void; down?: () => void };

function MoveItems({ move }: { move: Move }) {
  if (!move.up && !move.down) return null;
  return (
    <>
      <ContextMenuSeparator />
      <ContextMenuItem disabled={!move.up} onSelect={move.up}>
        <ArrowUp />
        {t('agents.moveUp')}
      </ContextMenuItem>
      <ContextMenuItem disabled={!move.down} onSelect={move.down}>
        <ArrowDown />
        {t('agents.moveDown')}
      </ContextMenuItem>
    </>
  );
}

const dragType = (kind: string) => `application/x-myna-${kind}`;

/**
 * Drag handle and drop target in one: drop another item of the same kind on it to put that item
 * before or after this one (by the pointer's half). A line shows where it lands.
 */
function Sortable({
  kind,
  id,
  axis = 'y',
  className,
  onPlace,
  children,
}: {
  kind: string;
  id: string;
  axis?: 'x' | 'y';
  className?: string;
  onPlace: (id: string, targetId: string, after: boolean) => void;
  children: ReactNode;
}) {
  const [over, setOver] = useState<'before' | 'after' | null>(null);
  const type = dragType(kind);
  const side = (e: DragEvent<HTMLDivElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return (axis === 'x' ? e.clientX > r.left + r.width / 2 : e.clientY > r.top + r.height / 2) ? 'after' : 'before';
  };
  return (
    <div
      draggable
      className={cn('relative', className)}
      onDragStart={(e) => {
        e.stopPropagation();
        e.dataTransfer.setData(type, id);
        e.dataTransfer.effectAllowed = 'move';
      }}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes(type)) return;
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = 'move';
        setOver(side(e));
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(null);
      }}
      onDrop={(e) => {
        setOver(null);
        const dragged = e.dataTransfer.getData(type);
        if (!dragged) return;
        e.preventDefault();
        e.stopPropagation();
        if (dragged !== id) onPlace(dragged, id, side(e) === 'after');
      }}
    >
      {over && (
        <span
          className={cn(
            'pointer-events-none absolute z-10 rounded-full bg-primary',
            axis === 'x' ? 'inset-y-1 w-0.5' : 'inset-x-1 h-0.5',
            axis === 'x' ? (over === 'before' ? '-left-px' : '-right-px') : over === 'before' ? '-top-px' : '-bottom-px',
          )}
        />
      )}
      {children}
    </div>
  );
}

/** Section header that takes a dragged item (e.g. an agent dropped on a category). */
function DropTarget({
  kind,
  onDrop,
  children,
  ...rest
}: {
  kind: string;
  onDrop: (id: string) => void;
  children: ReactNode;
}) {
  const [over, setOver] = useState(false);
  const type = dragType(kind);
  return (
    <div
      {...rest}
      className={cn('rounded-md transition-colors', over && 'bg-primary/10')}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes(type)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        setOver(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false);
      }}
      onDrop={(e) => {
        setOver(false);
        const dragged = e.dataTransfer.getData(type);
        if (!dragged) return;
        e.preventDefault();
        onDrop(dragged);
      }}
    >
      {children}
    </div>
  );
}

function SectionHeader({ title, collapsed, onToggle }: { title: string; collapsed: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      onClick={onToggle}
      className="flex h-7 w-full min-w-0 items-end gap-1 px-1 pb-1.5 text-[13px] font-medium text-muted-foreground hover:text-foreground"
    >
      {collapsed ? <ChevronRight className="size-3.5 shrink-0" /> : <ChevronDown className="size-3.5 shrink-0" />}
      <span className="truncate">{title}</span>
    </button>
  );
}

/** `rest` carries the context-menu trigger props when wrapped in one. */
function SidebarRow({
  active,
  onClick,
  compact,
  children,
  ...rest
}: {
  active: boolean;
  onClick: () => void;
  compact?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      {...rest}
      className={cn(
        'flex w-full items-center gap-2.5 rounded-md px-2 text-left transition-colors',
        compact ? 'h-8' : 'h-12',
        active
          ? 'bg-sidebar-accent text-sidebar-accent-foreground [--avatar-ring:var(--sidebar-accent)]'
          : 'hover:bg-sidebar-accent/60 [--avatar-ring:var(--sidebar)] hover:[--avatar-ring:var(--sidebar-accent)]',
      )}
    >
      {children}
    </button>
  );
}

function ConversationView({ source, conversation }: { source: Source; conversation: Conversation }) {
  const { agents } = source;
  const panelOpen = useAgentsLayout((s) => s.panelOpen);
  const togglePanel = useAgentsLayout((s) => s.togglePanel);
  const workingId = source.working[conversation.id];
  const workspace = source.workspaces.find((w) => w.id === conversation.workspaceId);
  const agent = conversation.kind === 'agent' ? agents.find((a) => a.id === conversation.agentIds[0]) : undefined;
  const workingAgent = workingId ? agents.find((a) => a.id === workingId) : undefined;
  const lastRun = conversation.messages.findLast((m) => m.kind === 'run');
  // A card left `running` by a crashed service must not keep the button forever (runs time out at 10 min).
  const busy =
    !!workingAgent || (lastRun?.kind === 'run' && lastRun.status === 'running' && Date.now() - lastRun.ts < 11 * 60_000);

  // Scroll lock: while the view sits at the bottom it follows new messages and a streaming reply.
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const lastMessage = conversation.messages.at(-1);
  useLayoutEffect(() => {
    stick.current = true;
  }, [conversation.id]);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    // Your own message always brings you down.
    if (lastMessage?.sender === 'me') stick.current = true;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [conversation.id, conversation.messages.length, workingId, lastMessage?.sender]);
  useEffect(() => {
    const el = scrollRef.current;
    const content = contentRef.current;
    if (!el || !content) return;
    const onScroll = () => {
      stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    };
    const follow = new ResizeObserver(() => {
      if (stick.current) el.scrollTop = el.scrollHeight;
    });
    el.addEventListener('scroll', onScroll, { passive: true });
    follow.observe(content);
    follow.observe(el);
    return () => {
      el.removeEventListener('scroll', onScroll);
      follow.disconnect();
    };
  }, []);

  const title = agent ? agent.name : conversation.name;
  const subtitle = agent
    ? [agent.role, agent.model].filter(Boolean).join(' · ')
    : [workspace?.name, conversation.agentIds.map((id) => agents.find((a) => a.id === id)?.name).join(', ')]
        .filter(Boolean)
        .join(' · ');

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex h-14 shrink-0 items-center gap-3 border-b px-5">
        {agent ? <AgentAvatar agent={agent} size={32} /> : <Hash className="size-5 text-muted-foreground" />}
        <div className="flex min-w-0 flex-col">
          <span className="truncate text-[15px] leading-5 font-semibold">{title}</span>
          <span className="truncate text-xs leading-4 text-muted-foreground">{subtitle}</span>
        </div>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button variant="ghost" size="icon" className={cn('ml-auto', panelOpen && 'bg-accent')} onClick={togglePanel}>
              {agent ? <SlidersHorizontal /> : <Info />}
            </Button>
          </TooltipTrigger>
          <TooltipContent>{agent ? t('agents.settings') : t('agents.roomInfo')}</TooltipContent>
        </Tooltip>
      </header>

      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto">
        <div ref={contentRef} className="py-4">
          {conversation.messages.length === 0 && agent && <AgentIntro agent={agent} />}
          {conversation.messages.map((m, i) => {
            const prev = conversation.messages[i - 1];
            const last = i === conversation.messages.length - 1;
            return (
              <MessageItem
                key={m.id}
                message={m}
                source={source}
                conversationId={conversation.id}
                continued={!!prev && prev.sender === m.sender && m.ts - prev.ts < 5 * 60_000}
                suggestions={last && m.kind === 'text' && m.sender !== 'me' ? m.suggestions : undefined}
              />
            );
          })}
        </div>
      </div>

      <div className="h-5 shrink-0 truncate px-5 text-xs leading-5 text-muted-foreground" aria-live="polite">
        {workingAgent && (
          <>
            <span className="mr-1.5 inline-flex gap-0.5 align-middle">
              {[0, 1, 2].map((i) => (
                <span
                  key={i}
                  className="size-1 animate-bounce rounded-full bg-muted-foreground"
                  style={{ animationDelay: `${i * 150}ms` }}
                />
              ))}
            </span>
            {t('agents.working', { name: workingAgent.name })}
          </>
        )}
      </div>

      <ConversationComposer
        source={source}
        conversationId={conversation.id}
        placeholder={agent ? t('agents.composerAgent', { name: agent.name }) : t('agents.composerRoom', { name: conversation.name })}
        onStop={busy ? () => void source.stop(conversation.id) : undefined}
      />
    </div>
  );
}

function AgentIntro({ agent }: { agent: Agent }) {
  return (
    <div className="flex flex-col items-center px-8 pt-16 text-center">
      <AgentAvatar agent={agent} size={64} />
      <h3 className="mt-3 text-lg font-semibold">{agent.name}</h3>
      <p className="mt-1 text-sm text-muted-foreground">{agent.role}</p>
    </div>
  );
}

function MessageItem({
  message,
  source,
  conversationId,
  continued,
  suggestions,
}: {
  message: Message;
  source: Source;
  conversationId: string;
  continued: boolean;
  /** Quick replies, only on the newest message. */
  suggestions?: string[];
}) {
  const client = useMatrixClient();
  const agent = message.sender === 'me' ? undefined : source.agents.find((a) => a.id === message.sender);
  const me = client.getUser(client.getSafeUserId());
  const myName = me?.displayName || t('agents.you');
  const otherName = message.kind === 'text' || message.kind === 'media' ? message.senderName : undefined;
  const name = agent?.name ?? (message.sender === 'me' ? myName : (otherName ?? message.sender));

  return (
    <div className={cn('group/row flex gap-2 px-5 hover:bg-muted/40', continued ? 'py-0.5' : 'mt-2 pt-1 pb-0.5')}>
      <div className="w-9 shrink-0">
        {continued ? (
          <time
            title={formatFullTime(message.ts)}
            className="invisible block pt-[3px] text-right text-[11px] leading-[18px] text-muted-foreground tabular-nums group-hover/row:visible"
          >
            {formatMessageTime(message.ts)}
          </time>
        ) : (
          <span className="mt-0.5 block">
            {agent ? (
              <AgentAvatar agent={agent} size={36} />
            ) : message.sender === 'me' ? (
              <MxAvatar mxc={me?.avatarUrl} name={myName} seed={client.getSafeUserId()} size={36} />
            ) : (
              <MxAvatar name={name} seed={message.sender} size={36} />
            )}
          </span>
        )}
      </div>
      <div className="min-w-0 flex-1 text-[15px] leading-[22px]">
        {!continued && (
          <div className="flex items-baseline gap-2">
            <span className="truncate font-semibold">{name}</span>
            {agent && (
              <span className="rounded bg-muted px-1 text-[10px] leading-4 font-semibold tracking-wide text-muted-foreground uppercase">
                {t('agents.aiBadge')}
              </span>
            )}
            <time title={formatFullTime(message.ts)} className="shrink-0 text-xs text-muted-foreground tabular-nums">
              {formatMessageTime(message.ts)}
            </time>
          </div>
        )}
        {message.kind === 'text' &&
          (agent ? (
            <StreamingMarkdown markdown={message.text} streaming={!!message.streaming} className="selectable" />
          ) : (
            <div className="selectable whitespace-pre-wrap">
              <MentionText text={message.text} agents={source.agents} />
            </div>
          ))}
        {message.kind === 'media' && <MessageContent event={message.event} senderName={name} />}
        {suggestions && suggestions.length > 0 && (
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {suggestions.map((s) => (
              <Button
                key={s}
                variant="outline"
                size="sm"
                className="h-7 rounded-full px-3 text-[13px]"
                onClick={() => void source.send(conversationId, s)}
              >
                {s}
              </Button>
            ))}
          </div>
        )}
        {message.kind === 'run' && <RunCard message={message} />}
        {message.kind === 'error' && <ErrorCard message={message} />}
        {message.kind === 'approval' && (
          <ApprovalCard message={message} onAnswer={(approved) => void source.resolveApproval(conversationId, message.id, approved)} />
        )}
      </div>
    </div>
  );
}

/** Highlights `@Name` when it names an agent. */
function MentionText({ text, agents }: { text: string; agents: Agent[] }) {
  const parts = text.split(/(@[\p{L}\p{N}_-]+)/u);
  return (
    <>
      {parts.map((part, i) => {
        const agent = part.startsWith('@') ? agents.find((a) => a.name === part.slice(1)) : undefined;
        return agent ? (
          <span key={i} className="rounded bg-primary/10 px-0.5 font-medium text-primary">
            {part}
          </span>
        ) : (
          part
        );
      })}
    </>
  );
}

export function toolLabel(tool: string): string {
  const known = TOOLS.find((x) => x.id === tool);
  if (known) return t(known.label);
  const core = CORE_TOOL_LABELS[tool];
  if (core) return t(core);
  // One of the owner's MCP connections (`mcp:<id>`).
  return tool.startsWith(MCP_PREFIX) ? `MCP · ${tool.slice(MCP_PREFIX.length)}` : tool;
}

/** Icon and verb per step kind the service records (`Step.kind` in services/agent/src/tools/mod.rs). */
const STEP_KINDS: Record<string, { icon: LucideIcon; label: MessageKey; empty?: MessageKey }> = {
  'chats.list': { icon: MessagesSquare, label: 'agents.stepChatsList', empty: 'agents.stepChatsListAll' },
  'chats.read': { icon: BookOpen, label: 'agents.stepChatsRead' },
  'chats.search': { icon: TextSearch, label: 'agents.stepChatsSearch' },
  'people.read': { icon: Contact, label: 'agents.stepPeopleRead' },
  'people.update': { icon: BookUser, label: 'agents.stepPeopleUpdate' },
  'chat.search': { icon: MessageSquareText, label: 'agents.stepChatSearch' },
  'gmail.search': { icon: Inbox, label: 'agents.stepGmailSearch' },
  'gmail.read': { icon: MailOpen, label: 'agents.stepGmailRead' },
  'calendar.list': { icon: CalendarRange, label: 'agents.stepCalendarList' },
  'calendar.events': { icon: CalendarDays, label: 'agents.stepCalendarEvents' },
  'slack.list': { icon: Hash, label: 'agents.stepSlackList' },
  'slack.read': { icon: BookOpen, label: 'agents.stepSlackRead' },
  'slack.search': { icon: TextSearch, label: 'agents.stepSlackSearch' },
  'web.search': { icon: Search, label: 'agents.stepWebSearch' },
  'web.fetch': { icon: Globe, label: 'agents.stepWebFetch' },
  'memory.add': { icon: NotebookPen, label: 'agents.stepMemoryAdd' },
  'memory.replace': { icon: PencilLine, label: 'agents.stepMemoryReplace' },
  'memory.remove': { icon: Eraser, label: 'agents.stepMemoryRemove' },
  'memory.rewrite': { icon: NotebookText, label: 'agents.stepMemoryRewrite' },
  'task.create': { icon: AlarmClockPlus, label: 'agents.stepTaskCreate' },
  'task.update': { icon: CalendarClock, label: 'agents.stepTaskUpdate' },
  'task.delete': { icon: Trash2, label: 'agents.stepTaskDelete' },
  'file.send': { icon: Paperclip, label: 'agents.stepFileSend' },
  'file.read': { icon: FileText, label: 'agents.stepFileRead' },
  delegate: { icon: Users, label: 'agents.stepDelegate' },
  approval: { icon: Hourglass, label: 'agents.stepApproval' },
  'mcp.call': { icon: Plug, label: 'agents.stepMcpCall' },
};

/** Fallback icon by tool group, for steps without a known kind. */
const TOOL_ICONS: Record<string, LucideIcon> = {
  memory: NotebookPen,
  'web.search': Globe,
  tasks: CalendarClock,
  files: FileText,
  chat: MessageSquareText,
  'chats.read': MessagesSquare,
  'chats.send': Hourglass,
  'gmail.read': Mail,
  'gmail.send': Hourglass,
  'calendar.read': CalendarDays,
  'calendar.write': Hourglass,
  'slack.read': Hash,
  'slack.send': Hourglass,
  delegate: Users,
};

function RunCard({ message }: { message: Extract<Message, { kind: 'run' }> }) {
  const running = message.status === 'running';
  const [open, setOpen] = useState(running);
  useEffect(() => {
    if (!running) setOpen(false);
  }, [running]);

  return (
    <div className="my-1 max-w-xl rounded-lg border bg-muted/30 text-[13px]">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-muted-foreground hover:text-foreground"
      >
        {running ? <LoaderCircle className="size-3.5 animate-spin" /> : <Wrench className="size-3.5" />}
        <span className="font-medium">
          {running
            ? t('agents.runRunning')
            : message.status === 'failed'
              ? t('agents.runFailed')
              : message.status === 'stopped'
                ? t('agents.runStopped', { count: message.steps.length })
                : t('agents.runSteps', { count: message.steps.length })}
        </span>
        {open ? <ChevronDown className="ml-auto size-3.5" /> : <ChevronRight className="ml-auto size-3.5" />}
      </button>
      {open && (
        <ol className="grid gap-1 border-t px-3 py-2">
          {message.steps.map((step, i) => {
            const last = i === message.steps.length - 1;
            const kind = step.kind ? STEP_KINDS[step.kind] : undefined;
            const Icon = kind?.icon ?? TOOL_ICONS[step.tool] ?? Wrench;
            const verb = kind && t(!step.summary && kind.empty ? kind.empty : kind.label);
            return (
              <li key={i} className="flex items-start gap-2">
                {running && last ? (
                  <LoaderCircle className="mt-0.5 size-3.5 shrink-0 animate-spin text-muted-foreground" />
                ) : (
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Icon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
                    </TooltipTrigger>
                    {step.tool && <TooltipContent>{toolLabel(step.tool)}</TooltipContent>}
                  </Tooltip>
                )}
                <span className="min-w-0 break-words">
                  {verb ? (
                    <>
                      <span className="text-muted-foreground">{verb}</span>
                      {step.summary && <span className="ml-1.5 text-foreground">{step.summary}</span>}
                    </>
                  ) : (
                    <>
                      <span className="text-foreground">{step.summary}</span>
                      {step.tool && <span className="ml-1.5 text-muted-foreground">· {toolLabel(step.tool)}</span>}
                    </>
                  )}
                </span>
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}

function ErrorCard({ message }: { message: Extract<Message, { kind: 'error' }> }) {
  if (message.code === 'stopped') {
    return (
      <div className="my-1 flex items-center gap-1.5 text-[13px] text-muted-foreground">
        <Square className="size-3 fill-current" />
        {t('agents.errorStopped')}
      </div>
    );
  }
  const text =
    message.code === 'rate_limit'
      ? message.resetsAt
        ? t('agents.errorRateLimitUntil', { time: formatFullTime(message.resetsAt) })
        : t('agents.errorRateLimit')
      : message.code === 'timeout'
        ? t('agents.errorTimeout')
        : t('agents.errorFailed');
  return (
    <div className="my-1 flex max-w-xl items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-[13px] text-amber-900 dark:text-amber-200">
      <TriangleAlert className="mt-0.5 size-4 shrink-0" />
      <div className="min-w-0">
        <div>{text}</div>
        {message.code === 'failed' && message.detail && (
          <div className="selectable mt-0.5 break-words text-xs opacity-80">{message.detail}</div>
        )}
      </div>
    </div>
  );
}

function ApprovalCard({
  message,
  onAnswer,
}: {
  message: Extract<Message, { kind: 'approval' }>;
  onAnswer: (approved: boolean) => void;
}) {
  const pending = message.status === 'pending';
  const statusText = {
    pending: t('agents.approvalPending'),
    approved: t('agents.approvalApproved'),
    rejected: t('agents.approvalRejected'),
    expired: t('agents.approvalExpired'),
  }[message.status];

  return (
    <div
      className={cn(
        'my-1.5 max-w-xl overflow-hidden rounded-lg border text-[13px]',
        pending && 'border-amber-500/50 ring-1 ring-amber-500/20',
      )}
    >
      <div
        className={cn(
          'flex items-center gap-2 border-b px-3 py-2',
          pending ? 'bg-amber-500/10 text-amber-800 dark:text-amber-300' : 'bg-muted/40 text-muted-foreground',
        )}
      >
        <ShieldCheck className="size-4 shrink-0" />
        <span className="truncate font-semibold">{message.title}</span>
        {message.tool && <span className="shrink-0 text-xs opacity-80">· {toolLabel(message.tool)}</span>}
        <span className="ml-auto shrink-0 text-xs font-medium">{statusText}</span>
      </div>
      {message.fields.length > 0 && (
        <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 px-3 pt-2.5">
          {message.fields.map((f) => (
            <div key={f.label} className="contents">
              <dt className="text-muted-foreground">{f.label}</dt>
              <dd className="min-w-0 truncate font-medium">{f.value}</dd>
            </div>
          ))}
        </dl>
      )}
      {message.body && (
        <p className="selectable mx-3 my-2.5 rounded-md bg-muted/50 px-3 py-2 whitespace-pre-wrap">{message.body}</p>
      )}
      {pending ? (
        <div className="flex justify-end gap-2 border-t px-3 py-2">
          <Button size="sm" variant="ghost" onClick={() => onAnswer(false)}>
            <X />
            {t('agents.reject')}
          </Button>
          <Button size="sm" onClick={() => onAnswer(true)}>
            <Check />
            {t('agents.approve')}
          </Button>
        </div>
      ) : (
        <div
          className={cn(
            'flex items-center gap-1.5 border-t px-3 py-2 text-xs font-medium',
            message.status === 'approved' ? 'text-emerald-700 dark:text-emerald-400' : 'text-muted-foreground',
          )}
        >
          {message.status === 'approved' ? <Check className="size-3.5" /> : <X className="size-3.5" />}
          {statusText}
        </div>
      )}
    </div>
  );
}

/** Live conversations are Matrix rooms: the chat composer with formatting, mentions and files. */
function ConversationComposer(props: { source: Source; conversationId: string; placeholder: string; onStop?: () => void }) {
  const client = useMatrixClient();
  const room = props.source.mode === 'live' ? client.getRoom(props.conversationId) : null;
  if (room) return <MatrixComposer room={room} onStop={props.onStop} />;
  return <Composer {...props} />;
}

function Composer({
  source,
  conversationId,
  placeholder,
  onStop,
}: {
  source: Source;
  conversationId: string;
  placeholder: string;
  onStop?: () => void;
}) {
  const [text, setText] = useState('');
  const ref = useRef<HTMLTextAreaElement>(null);

  useEffect(() => ref.current?.focus(), [conversationId]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight + 2, 200)}px`;
  }, [text]);

  const submit = () => {
    const value = text.trim();
    if (!value) return;
    void source.send(conversationId, value);
    setText('');
  };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      submit();
    }
  };

  return (
    <div className="mx-5 mb-4 flex items-end gap-2 rounded-lg border bg-background px-3 py-2 focus-within:ring-1 focus-within:ring-ring">
      <textarea
        ref={ref}
        rows={1}
        value={text}
        placeholder={placeholder}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={onKeyDown}
        className="max-h-[200px] min-h-8 flex-1 resize-none bg-transparent py-1 text-[15px] leading-6 outline-none placeholder:text-muted-foreground"
      />
      <Tooltip>
        <TooltipTrigger asChild>
          {onStop ? (
            <Button size="icon" variant="destructive" className="size-8 rounded-full" onClick={onStop}>
              <Square className="size-3 fill-current" />
            </Button>
          ) : (
            <Button size="icon" className="size-8" disabled={!text.trim()} onClick={submit}>
              <SendHorizontal className="size-4" />
            </Button>
          )}
        </TooltipTrigger>
        <TooltipContent>{onStop ? t('agents.stop') : t('agents.send')}</TooltipContent>
      </Tooltip>
    </div>
  );
}

/** Rail icon of the Agenti page: the first favourite agent (else the first agent), still. */
export function AgentsRailIcon() {
  const { agents, mode } = useAgents();
  const favourites = useAgentsLayout((s) => s[mode].favourites);
  const agent = useMemo(
    () => favourites.map((id) => agents.find((a) => a.id === id)).find((a) => !!a) ?? agents[0],
    [favourites, agents],
  );
  if (!agent) return <Bot className="size-5" />;
  return <AgentAvatar agent={agent} size={30} still />;
}

/** The agent service is running and invited the owner: one click switches the page to live data. */
function ServiceInvite() {
  const inviteId = useLiveAgents((s) => s.controlInviteId);
  const accept = useLiveAgents((s) => s.acceptControlInvite);
  const [busy, setBusy] = useState(false);
  if (!inviteId) return null;
  return (
    <div className="mx-3 mb-3 rounded-lg border bg-background p-3 text-[13px]">
      <p className="font-medium">{t('agents.serviceInviteTitle')}</p>
      <p className="mt-0.5 text-xs text-muted-foreground">{t('agents.serviceInviteHint')}</p>
      <Button
        size="sm"
        className="mt-2 w-full"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          void accept().finally(() => setBusy(false));
        }}
      >
        {busy && <LoaderCircle className="animate-spin" />}
        {t('agents.serviceInviteAccept')}
      </Button>
    </div>
  );
}

/** Agent rooms are encrypted: without crypto Myna can neither read nor write them. */
function CryptoMissing() {
  const client = useMatrixClient();
  if (client.getCrypto()) return null;
  const reason = getCryptoStartError();
  return (
    <div className="mx-3 mb-3 rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-[13px]">
      <p className="font-medium text-destructive">{t('agents.cryptoMissingTitle')}</p>
      <p className="mt-0.5 text-xs text-muted-foreground">{t('agents.cryptoMissingHint')}</p>
      {reason && <p className="selectable mt-1.5 font-mono text-[11px] break-words text-muted-foreground">{reason}</p>}
    </div>
  );
}
