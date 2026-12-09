import { Bell, BellOff, BellRing, Clock, Pencil, Plus, Trash2, X } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { t } from '@/i18n';
import { useUi } from '@/store/ui';
import { AgentAvatar } from './agent-avatar';
import type { Source } from './agents-page';
import { AvatarEditorDialog } from './avatar-editor';
import { useAgentsLayout, useLayout } from './layout-store';
import { DocCard } from './markdown-editor';
import { TaskDialog } from './task-dialog';
import { ToolsTab } from './tools-tab';
import { DeleteAgentDialog } from './workspace-dialogs';
import {
  type Agent,
  type AgentNotifyLevel,
  type AgentPatch,
  type Conversation,
  NOTIFY_LEVELS,
  type Task,
  providerOf,
  describeSchedule,
} from './model';

/** Right panel: agent settings in an agent DM, room info in a workspace room. */
export function AgentPanel({ source, conversation }: { source: Source; conversation: Conversation }) {
  const width = useUi((s) => s.rightPanelWidth);
  const togglePanel = useAgentsLayout((s) => s.togglePanel);
  const agent = conversation.kind === 'agent' ? source.agents.find((a) => a.id === conversation.agentIds[0]) : undefined;

  return (
    <aside style={{ width }} className="flex shrink-0 flex-col border-l bg-background">
      <header className="flex h-14 shrink-0 items-center justify-between border-b pr-2 pl-4">
        <h2 className="text-[15px] font-semibold">{agent ? t('agents.settings') : t('agents.roomInfo')}</h2>
        <Button variant="ghost" size="icon" aria-label={t('agents.close')} onClick={togglePanel}>
          <X />
        </Button>
      </header>
      {agent ? (
        <AgentSettings key={agent.id} source={source} agent={agent} />
      ) : (
        <RoomInfo source={source} conversation={conversation} />
      )}
    </aside>
  );
}

function AgentSettings({ source, agent }: { source: Source; agent: Agent }) {
  const set = (patch: AgentPatch) => source.updateAgent(agent.id, patch);
  const [avatarOpen, setAvatarOpen] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  /** The task in the editor: an id, `'new'`, or closed. */
  const [editing, setEditing] = useState<string | null>(null);
  const editedTask = agent.tasks.find((x) => x.id === editing);
  const saveTask = (task: Task) =>
    set({ tasks: agent.tasks.some((x) => x.id === task.id) ? agent.tasks.map((x) => (x.id === task.id ? task : x)) : [...agent.tasks, task] });
  const removeTask = (id: string) => set({ tasks: agent.tasks.filter((x) => x.id !== id) });
  const provider = providerOf(source.providers, agent);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-3 px-4 pt-4 pb-3">
        <button
          type="button"
          aria-label={t('agents.avatarEdit')}
          onClick={() => setAvatarOpen(true)}
          className="group relative shrink-0 rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <AgentAvatar agent={agent} size={52} />
          <span className="absolute -right-1 -bottom-1 flex size-5 items-center justify-center rounded-full border bg-background text-muted-foreground shadow-sm group-hover:text-foreground">
            <Pencil className="size-3" />
          </span>
        </button>
        <AvatarEditorDialog open={avatarOpen} onOpenChange={setAvatarOpen} value={agent.avatar} onChange={(avatar) => set({ avatar })} />
        <div className="min-w-0">
          <p className="truncate font-semibold">{agent.name}</p>
          <p className="truncate text-[13px] text-muted-foreground">{agent.role}</p>
        </div>
      </div>
      <div className="px-4 pb-3">
        <NotifySelect source={source} conversationId={agent.roomId} />
      </div>
      <Tabs defaultValue="persona" className="min-h-0 flex-1 gap-0">
        <TabsList variant="line" className="w-full justify-start overflow-x-auto border-b px-2 [scrollbar-width:none]">
          <TabsTrigger value="persona" className="flex-none text-[13px]">
            {t('agents.tabPersona')}
          </TabsTrigger>
          <TabsTrigger value="tools" className="flex-none text-[13px]">
            {t('agents.tabTools')}
          </TabsTrigger>
          <TabsTrigger value="tasks" className="flex-none text-[13px]">
            {t('agents.tabTasks')}
          </TabsTrigger>
          <TabsTrigger value="memory" className="flex-none text-[13px]">
            {t('agents.tabMemory')}
          </TabsTrigger>
        </TabsList>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <TabsContent value="persona" className="grid grid-cols-1 gap-4 p-4">
            <Field label={t('agents.fieldName')}>
              <Input value={agent.name} onChange={(e) => set({ name: e.target.value })} />
            </Field>
            <Field label={t('agents.fieldRole')}>
              <Input value={agent.role} onChange={(e) => set({ role: e.target.value })} />
            </Field>
            <Field label={t('agents.fieldModel')} hint={t('agents.providerNote', { provider: `${provider.name} · ${provider.host}` })}>
              <ModelSelect source={source} agent={agent} onChange={(provider, model) => set({ provider, model })} />
            </Field>
            <DocCard
              file="soul.md"
              hint={t('agents.soulHint')}
              empty={t('agents.soulEmpty')}
              markdown={agent.soul}
              onSave={(soul) => set({ soul })}
            />
            <div className="mt-2 border-t pt-4">
              <Button variant="outline" size="sm" className="text-destructive hover:text-destructive" onClick={() => setDeleteOpen(true)}>
                <Trash2 />
                {t('agents.deleteAgent')}
              </Button>
              <DeleteAgentDialog source={source} agent={deleteOpen ? agent : null} onOpenChange={setDeleteOpen} />
            </div>
          </TabsContent>

          <TabsContent value="tools" className="p-4">
            <ToolsTab source={source} agent={agent} />
          </TabsContent>

          <TabsContent value="tasks" className="p-4">
            <Hint>{t('agents.tasksHint')}</Hint>
            <div className="mt-3 grid grid-cols-1 gap-2">
              {agent.tasks.length === 0 && <p className="py-4 text-center text-[13px] text-muted-foreground">{t('agents.noTasks')}</p>}
              {agent.tasks.map((task) => (
                <div key={task.id} className="flex items-start gap-3 rounded-lg border px-3 py-2.5 transition-colors hover:bg-accent/50">
                  <Clock className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                  <button type="button" className="min-w-0 flex-1 text-left outline-none" onClick={() => setEditing(task.id)}>
                    <span className="block truncate text-[13px] font-medium">{task.title}</span>
                    <span className="block text-xs text-muted-foreground">{describeSchedule(task)}</span>
                    {task.prompt && task.prompt !== task.title && (
                      <span className="mt-1 line-clamp-2 block text-xs whitespace-pre-line text-muted-foreground/80">{task.prompt}</span>
                    )}
                  </button>
                  <Switch
                    checked={task.enabled}
                    aria-label={task.title}
                    onCheckedChange={(enabled) => saveTask({ ...task, enabled })}
                  />
                </div>
              ))}
              <Button variant="outline" size="sm" className="justify-self-start" onClick={() => setEditing('new')}>
                <Plus />
                {t('agents.addTask')}
              </Button>
            </div>
            <TaskDialog
              task={editedTask}
              open={editing !== null && (editing === 'new' || !!editedTask)}
              onOpenChange={(open) => !open && setEditing(null)}
              onSave={saveTask}
              onDelete={editedTask ? () => removeTask(editedTask.id) : undefined}
            />
          </TabsContent>

          <TabsContent value="memory" className="p-4">
            <DocCard
              file="memory.md"
              hint={t('agents.memoryHint')}
              empty={t('agents.noMemory')}
              markdown={agent.memory}
              onSave={(memory) => set({ memory })}
            />
          </TabsContent>
        </div>
      </Tabs>
    </div>
  );
}

function RoomInfo({ source, conversation }: { source: Source; conversation: Conversation }) {
  const select = useAgentsLayout((s) => s.select);
  const workspace = source.workspaces.find((w) => w.id === conversation.workspaceId);
  const members = conversation.agentIds.map((id) => source.agents.find((a) => a.id === id)).filter((a): a is Agent => !!a);

  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-4">
      <h3 className="text-lg font-semibold">#{conversation.name}</h3>
      {workspace && <p className="text-[13px] text-muted-foreground">{workspace.name}</p>}
      <div className="mt-4">
        <NotifySelect source={source} conversationId={conversation.id} />
      </div>
      {workspace?.brief && (
        <div className="mt-5">
          <p className="text-xs font-medium text-muted-foreground">{t('agents.workspaceBrief')}</p>
          <p className="mt-1.5 rounded-md bg-muted/50 px-3 py-2 text-[13px] whitespace-pre-wrap">{workspace.brief}</p>
          <p className="mt-1.5 text-xs text-muted-foreground">{t('agents.workspaceBriefHint')}</p>
        </div>
      )}
      <p className="mt-5 mb-1.5 text-xs font-medium text-muted-foreground">{t('agents.workspaceAgents')}</p>
      {members.length === 0 && <p className="text-[13px] text-muted-foreground">{t('agents.noRoomAgents')}</p>}
      <div className="grid gap-0.5">
        {members.map((a) => (
          <button
            key={a.id}
            type="button"
            onClick={() => select(a.roomId)}
            className="flex items-center gap-2.5 rounded-md px-2 py-1.5 text-left hover:bg-muted"
          >
            <AgentAvatar agent={a} size={28} />
            <span className="min-w-0">
              <span className="block truncate text-[13px] font-medium">{a.name}</span>
              <span className="block truncate text-xs text-muted-foreground">{a.role}</span>
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="grid gap-1.5">
      <Label className="text-[13px]">{label}</Label>
      {children}
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

function Hint({ children }: { children: ReactNode }) {
  return <p className="text-xs text-muted-foreground">{children}</p>;
}

const NOTIFY_ICONS: Record<AgentNotifyLevel, ReactNode> = {
  all: <BellRing className="size-4" />,
  important: <Bell className="size-4" />,
  mute: <BellOff className="size-4" />,
};

/** Desktop notifications of one agent DM or workspace room (synced with the layout). */
function NotifySelect({ source, conversationId }: { source: Source; conversationId: string }) {
  const layout = useLayout(source.mode);
  const level = layout.notify[conversationId] ?? 'all';
  return (
    <Select value={level} onValueChange={(value) => layout.setNotify(conversationId, value as AgentNotifyLevel)}>
      <SelectTrigger className="w-full" aria-label={t('agents.notifications')}>
        <span className="flex min-w-0 items-center gap-2">
          <span className="text-muted-foreground">{NOTIFY_ICONS[level]}</span>
          <span className="text-muted-foreground">{t('agents.notifications')}:</span>
          <SelectValue>{t(NOTIFY_LEVELS.find((o) => o.value === level)!.label)}</SelectValue>
        </span>
      </SelectTrigger>
      <SelectContent>
        {NOTIFY_LEVELS.map((option) => (
          <SelectItem key={option.value} value={option.value}>
            <span className="flex flex-col">
              <span>{t(option.label)}</span>
              <span className="text-xs text-muted-foreground">{t(option.hint)}</span>
            </span>
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/** Models grouped by provider; picking one also picks where the agent's data goes. */
function ModelSelect({
  source,
  agent,
  onChange,
}: {
  source: Source;
  agent: Agent;
  onChange: (provider: string, model: string) => void;
}) {
  const current = providerOf(source.providers, agent);
  const known = source.providers.some((p) => p.models.includes(agent.model));
  const value = agent.model ? `${current.id}\n${agent.model}` : undefined;
  return (
    <Select
      value={value}
      onValueChange={(v) => {
        const [provider, model] = v.split('\n');
        onChange(provider, model);
      }}
    >
      <SelectTrigger className="w-full">
        <SelectValue placeholder={t('agents.modelDefault')}>{agent.model || undefined}</SelectValue>
      </SelectTrigger>
      <SelectContent>
        {source.providers.map((p) => (
          <SelectGroup key={p.id}>
            <SelectLabel>
              {p.name} · {p.host}
            </SelectLabel>
            {(p.id === current.id && agent.model && !known ? [agent.model, ...p.models] : p.models).map((m) => (
              <SelectItem key={m} value={`${p.id}\n${m}`}>
                {m}
              </SelectItem>
            ))}
          </SelectGroup>
        ))}
      </SelectContent>
    </Select>
  );
}
