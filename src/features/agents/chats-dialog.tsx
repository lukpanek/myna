import { KeyRound, LoaderCircle, Search, Unplug } from 'lucide-react';
import { type FormEvent, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { t } from '@/i18n';
import { isAgentRoom, isControlRoom } from '@/matrix/agents';
import { getBridgeInfo } from '@/matrix/bridge';
import { useMatrixClient } from '@/matrix/context';
import type { Source } from './agents-page';
import type { Agent } from './model';

/** `chat_rooms` value for "every chat, also future ones". */
export const ALL_CHATS = '*';

/**
 * Which of the owner's chats an agent may read (and, with approval, write to). The first time it
 * also signs the agent service in to the owner's account.
 */
export function ChatsDialog({
  source,
  agent,
  open,
  onOpenChange,
}: {
  source: Source;
  agent: Agent;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('agents.chatsTitle', { name: agent.name })}</DialogTitle>
          <DialogDescription>{t('agents.chatsIntro')}</DialogDescription>
        </DialogHeader>
        {open && (source.chatsConnected ? <RoomPicker source={source} agent={agent} onDone={() => onOpenChange(false)} /> : <ConnectForm source={source} />)}
      </DialogContent>
    </Dialog>
  );
}

function ConnectForm({ source }: { source: Source }) {
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!password || busy) return;
    setBusy(true);
    try {
      const { keysShared } = await source.connectChats(password);
      if (!keysShared) toast.warning(t('agents.chatsNoKeys'));
    } catch (error) {
      toast.error(t('agents.chatsFailed', { error: error instanceof Error ? error.message : String(error) }));
    } finally {
      setBusy(false);
      setPassword('');
    }
  };

  return (
    <form onSubmit={(e) => void submit(e)} className="grid gap-3">
      <div className="flex gap-3 rounded-lg border bg-muted/40 p-3 text-[13px] leading-5">
        <KeyRound className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <p>{t('agents.chatsConnectHint')}</p>
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor="chats-password">{t('agents.chatsPassword')}</Label>
        <Input
          id="chats-password"
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          autoFocus
        />
      </div>
      <DialogFooter>
        <Button type="submit" disabled={!password || busy}>
          {busy && <LoaderCircle className="animate-spin" />}
          {t('agents.chatsConnectButton')}
        </Button>
      </DialogFooter>
    </form>
  );
}

function RoomPicker({ source, agent, onDone }: { source: Source; agent: Agent; onDone: () => void }) {
  const client = useMatrixClient();
  const [all, setAll] = useState(agent.chatRooms.includes(ALL_CHATS));
  const [selected, setSelected] = useState(() => new Set(agent.chatRooms.filter((r) => r !== ALL_CHATS)));
  const [query, setQuery] = useState('');
  const [disconnecting, setDisconnecting] = useState(false);

  const rooms = useMemo(
    () =>
      client
        .getRooms()
        .filter((r) => r.getMyMembership() === 'join' && !r.isSpaceRoom() && !isAgentRoom(r) && !isControlRoom(r))
        .sort((a, b) => b.getLastActiveTimestamp() - a.getLastActiveTimestamp())
        .map((r) => ({ id: r.roomId, name: r.name, network: getBridgeInfo(r)?.networkName })),
    [client],
  );
  const q = query.trim().toLowerCase();
  const shown = q ? rooms.filter((r) => r.name.toLowerCase().includes(q) || r.network?.toLowerCase().includes(q)) : rooms;

  const toggle = (id: string, on: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });

  const save = () => {
    source.updateAgent(agent.id, { chatRooms: all ? [ALL_CHATS] : [...selected] });
    onDone();
  };

  const disconnect = async () => {
    setDisconnecting(true);
    try {
      await source.disconnectChats();
      onDone();
    } catch (error) {
      toast.error(t('agents.chatsFailed', { error: error instanceof Error ? error.message : String(error) }));
    } finally {
      setDisconnecting(false);
    }
  };

  return (
    <div className="grid gap-3">
      <label className="flex cursor-pointer items-center justify-between gap-3 rounded-lg border px-3 py-2.5">
        <span className="text-[13px] font-medium">{t('agents.chatsAll')}</span>
        <Switch checked={all} onCheckedChange={setAll} />
      </label>
      {!all && (
        <>
          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input className="pl-8" value={query} placeholder={t('agents.chatsSearch')} onChange={(e) => setQuery(e.target.value)} />
          </div>
          <div className="max-h-72 divide-y overflow-y-auto rounded-lg border">
            {shown.map((room) => (
              <label key={room.id} className="flex cursor-pointer items-center gap-3 px-3 py-2">
                <input
                  type="checkbox"
                  className="size-4 accent-primary"
                  checked={selected.has(room.id)}
                  onChange={(e) => toggle(room.id, e.target.checked)}
                />
                <span className="min-w-0 flex-1 truncate text-[13px]">{room.name}</span>
                {room.network && <span className="shrink-0 text-xs text-muted-foreground">{room.network}</span>}
              </label>
            ))}
          </div>
          <p className="text-xs text-muted-foreground">{t('agents.chatsSelected', { count: selected.size })}</p>
        </>
      )}
      <DialogFooter className="sm:justify-between">
        <Button variant="ghost" className="text-muted-foreground" onClick={() => void disconnect()} disabled={disconnecting}>
          {disconnecting ? <LoaderCircle className="animate-spin" /> : <Unplug />}
          {t('agents.chatsDisconnectAccount')}
        </Button>
        <Button onClick={save}>{t('agents.chatsSave')}</Button>
      </DialogFooter>
    </div>
  );
}
