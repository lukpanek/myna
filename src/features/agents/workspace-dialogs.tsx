import { Check, LoaderCircle, Trash2 } from 'lucide-react';
import { type FormEvent, type ReactNode, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { t } from '@/i18n';
import { cn } from '@/lib/utils';
import { AgentAvatar } from './agent-avatar';
import type { Source } from './agents-page';
import { useAgentsLayout, useLayout } from './layout-store';
import type { Agent } from './model';
import type { AgentsMode } from './use-agents';

/** Room names stay simple: lower case, dashes, like Slack channels. */
function roomName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, '-');
}

export function NewWorkspaceDialog({
  source,
  open,
  onOpenChange,
}: {
  source: Source;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const select = useAgentsLayout((s) => s.select);
  const [name, setName] = useState('');
  const [brief, setBrief] = useState('');
  const [room, setRoom] = useState('');
  const [agentIds, setAgentIds] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setName('');
    setBrief('');
    setRoom(t('agents.defaultRoomName'));
    setAgentIds([]);
  }, [open]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !room.trim()) return;
    setBusy(true);
    try {
      const roomId = await source.createWorkspace({ name: name.trim(), brief: brief.trim(), room: { name: roomName(room), agentIds } });
      select(roomId);
      toast.success(t('agents.workspaceCreated', { name: name.trim() }));
      onOpenChange(false);
    } catch {
      toast.error(t('agents.createFailed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('agents.newWorkspace')}</DialogTitle>
          <DialogDescription>{t('agents.newWorkspaceDescription')}</DialogDescription>
        </DialogHeader>
        <form id="new-workspace" className="grid gap-3" onSubmit={(e) => void submit(e)}>
          <Field label={t('agents.workspaceName')} htmlFor="ws-name">
            <Input
              id="ws-name"
              value={name}
              placeholder={t('agents.workspaceNamePlaceholder')}
              onChange={(e) => setName(e.target.value)}
              autoFocus
            />
          </Field>
          <Field label={t('agents.workspaceBrief')} hint={t('agents.workspaceBriefHint')} htmlFor="ws-brief">
            <Textarea
              id="ws-brief"
              rows={3}
              value={brief}
              placeholder={t('agents.workspaceBriefPlaceholder')}
              onChange={(e) => setBrief(e.target.value)}
            />
          </Field>
          <Field label={t('agents.firstRoom')} htmlFor="ws-room">
            <RoomNameInput id="ws-room" value={room} onChange={setRoom} />
          </Field>
          <Field label={t('agents.pickAgents')}>
            <AgentPicker agents={source.agents} value={agentIds} onChange={setAgentIds} />
          </Field>
        </form>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            {t('agents.cancel')}
          </Button>
          <Button type="submit" form="new-workspace" disabled={busy || !name.trim() || !room.trim()}>
            {busy && <LoaderCircle className="animate-spin" />}
            {t('agents.create')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function NewRoomDialog({
  source,
  workspaceId,
  onOpenChange,
}: {
  source: Source;
  workspaceId: string | null;
  onOpenChange: (open: boolean) => void;
}) {
  const select = useAgentsLayout((s) => s.select);
  const workspace = source.workspaces.find((w) => w.id === workspaceId);
  const [name, setName] = useState('');
  const [agentIds, setAgentIds] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!workspaceId) return;
    setName('');
    setAgentIds([]);
  }, [workspaceId]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!workspaceId || !name.trim()) return;
    setBusy(true);
    try {
      const roomId = await source.createRoom(workspaceId, { name: roomName(name), agentIds });
      select(roomId);
      onOpenChange(false);
    } catch {
      toast.error(t('agents.createFailed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={!!workspaceId} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t('agents.newRoom')}</DialogTitle>
          <DialogDescription>{t('agents.newRoomDescription', { name: workspace?.name ?? '' })}</DialogDescription>
        </DialogHeader>
        <form id="new-room" className="grid gap-3" onSubmit={(e) => void submit(e)}>
          <Field label={t('agents.roomName')} htmlFor="room-name">
            <RoomNameInput id="room-name" value={name} onChange={setName} autoFocus />
          </Field>
          <Field label={t('agents.pickAgents')}>
            <AgentPicker agents={source.agents} value={agentIds} onChange={setAgentIds} />
          </Field>
        </form>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            {t('agents.cancel')}
          </Button>
          <Button type="submit" form="new-room" disabled={busy || !name.trim()}>
            {busy && <LoaderCircle className="animate-spin" />}
            {t('agents.create')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Renames a workspace (live: the space's name, seen by everyone in it). */
export function RenameWorkspaceDialog({
  source,
  workspaceId,
  onOpenChange,
}: {
  source: Source;
  workspaceId: string | null;
  onOpenChange: (open: boolean) => void;
}) {
  const workspace = source.workspaces.find((w) => w.id === workspaceId);
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (workspaceId) setName(workspace?.name ?? '');
    // Only when the dialog opens: a sync must not overwrite what is being typed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [workspaceId]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const value = name.trim();
    if (!workspaceId || !value) return;
    if (value === workspace?.name) return onOpenChange(false);
    setBusy(true);
    try {
      await source.renameWorkspace(workspaceId, value);
      onOpenChange(false);
    } catch {
      toast.error(t('agents.renameFailed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={!!workspaceId} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>{t('agents.renameWorkspace')}</DialogTitle>
          <DialogDescription>{t('agents.renameWorkspaceDescription')}</DialogDescription>
        </DialogHeader>
        <form id="rename-workspace" onSubmit={(e) => void submit(e)}>
          <Input
            value={name}
            placeholder={t('agents.workspaceNamePlaceholder')}
            onChange={(e) => setName(e.target.value)}
            aria-label={t('agents.workspaceName')}
            autoFocus
          />
        </form>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            {t('agents.cancel')}
          </Button>
          <Button type="submit" form="rename-workspace" disabled={busy || !name.trim()}>
            {busy && <LoaderCircle className="animate-spin" />}
            {t('agents.save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** New category (optionally moving an agent into it) or renaming one. */
export function CategoryNameDialog({
  mode,
  target,
  onOpenChange,
}: {
  mode: AgentsMode;
  target: { categoryId?: string; moveAgentId?: string } | null;
  onOpenChange: (open: boolean) => void;
}) {
  const { categories, addCategory, renameCategory } = useLayout(mode);
  const existing = target?.categoryId ? categories.find((c) => c.id === target.categoryId) : undefined;
  const [name, setName] = useState('');

  useEffect(() => {
    if (target) setName(existing?.name ?? '');
  }, [target, existing?.name]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const value = name.trim();
    if (!value || !target) return;
    if (existing) renameCategory(existing.id, value);
    else addCategory(value, target.moveAgentId);
    onOpenChange(false);
  };

  return (
    <Dialog open={!!target} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>{existing ? t('agents.renameCategory') : t('agents.newCategory')}</DialogTitle>
          <DialogDescription>{t('agents.categoryDescription')}</DialogDescription>
        </DialogHeader>
        <form id="category-name" onSubmit={submit}>
          <Input
            value={name}
            placeholder={t('agents.categoryPlaceholder')}
            onChange={(e) => setName(e.target.value)}
            aria-label={t('agents.categoryName')}
            autoFocus
          />
        </form>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            {t('agents.cancel')}
          </Button>
          <Button type="submit" form="category-name" disabled={!name.trim()}>
            {existing ? t('agents.save') : t('agents.create')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Confirms deleting an agent: its account, room, soul and memory go away. */
export function DeleteAgentDialog({
  source,
  agent,
  onOpenChange,
}: {
  source: Source;
  agent: Agent | null;
  onOpenChange: (open: boolean) => void;
}) {
  const [busy, setBusy] = useState(false);
  const remove = async () => {
    if (!agent) return;
    setBusy(true);
    try {
      await source.deleteAgent(agent.id);
      toast.success(t('agents.deleted', { name: agent.name }));
      onOpenChange(false);
    } catch (error) {
      toast.error(error instanceof Error && error.message ? error.message : t('agents.deleteFailed'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={!!agent} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t('agents.deleteTitle', { name: agent?.name ?? '' })}</DialogTitle>
          <DialogDescription>{t('agents.deleteDescription')}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>
            {t('agents.cancel')}
          </Button>
          <Button variant="destructive" onClick={() => void remove()} disabled={busy}>
            {busy ? <LoaderCircle className="animate-spin" /> : <Trash2 />}
            {t('agents.deleteAgent')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function RoomNameInput({
  id,
  value,
  onChange,
  autoFocus,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  autoFocus?: boolean;
}) {
  return (
    <div className="relative">
      <span className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted-foreground">#</span>
      <Input
        id={id}
        value={value}
        className="pl-7"
        placeholder={t('agents.roomNamePlaceholder')}
        onChange={(e) => onChange(e.target.value)}
        autoFocus={autoFocus}
      />
    </div>
  );
}

function AgentPicker({ agents, value, onChange }: { agents: Agent[]; value: string[]; onChange: (ids: string[]) => void }) {
  if (agents.length === 0) return <p className="text-[13px] text-muted-foreground">{t('agents.noAgents')}</p>;
  const toggle = (id: string) => onChange(value.includes(id) ? value.filter((x) => x !== id) : [...value, id]);
  return (
    <div className="flex flex-wrap gap-2">
      {agents.map((agent) => {
        const on = value.includes(agent.id);
        return (
          <button
            key={agent.id}
            type="button"
            aria-pressed={on}
            onClick={() => toggle(agent.id)}
            className={cn(
              'flex items-center gap-2 rounded-full border py-1 pr-3 pl-1 text-[13px] transition-colors hover:bg-muted',
              on && 'border-primary bg-primary/5 ring-1 ring-primary',
            )}
          >
            <AgentAvatar agent={agent} size={24} still />
            {agent.name}
            {on && <Check className="size-3.5 text-primary" />}
          </button>
        );
      })}
    </div>
  );
}

function Field({ label, hint, htmlFor, children }: { label: string; hint?: string; htmlFor?: string; children: ReactNode }) {
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={htmlFor} className="text-[13px]">
        {label}
      </Label>
      {children}
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}
