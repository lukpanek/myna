import dayjs from 'dayjs';
import { ArrowRight, Check, ChevronRight, Eraser, LoaderCircle } from 'lucide-react';
import { useMemo, useState } from 'react';
import { toast } from 'sonner';
import { MxAvatar, NetworkIcon } from '@/components/mx-avatar';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { t } from '@/i18n';
import { cn } from '@/lib/utils';
import { useMatrixClient } from '@/matrix/context';
import { leaveRooms } from '@/matrix/room-actions';
import { useRooms } from '@/matrix/rooms-store';
import { useUi } from '@/store/ui';
import { findStalePortals } from './stale-portals';

/** "Clean up": old portals the bridge replaced with new rooms, to leave in one go. */
export function StalePortalsSection() {
  const client = useMatrixClient();
  const rooms = useRooms((s) => s.rooms);
  const networks = useRooms((s) => s.networks);
  const openRoom = useUi((s) => s.openRoom);
  const stale = useMemo(() => findStalePortals(client, rooms, networks), [client, rooms, networks]);
  // Everything starts checked; unchecked = the owner wants to keep it.
  const [unchecked, setUnchecked] = useState<Set<string>>(new Set());
  const [expanded, setExpanded] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);

  if (stale.length === 0) return null;

  const isChecked = (id: string) => !unchecked.has(id);
  const toggle = (id: string) =>
    setUnchecked((set) => {
      const next = new Set(set);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const selected = stale.filter((s) => isChecked(s.room.roomId)).map((s) => s.room.roomId);
  const visible = expanded ? stale : stale.slice(0, 5);

  const leave = async () => {
    setConfirm(false);
    setProgress({ done: 0, total: selected.length });
    try {
      await leaveRooms(client, selected, (done, total) => setProgress({ done, total }));
      toast.success(t('bridges.staleLeft', { count: selected.length }));
    } catch (err) {
      toast.error(t('bridges.staleLeaveFailed', { error: err instanceof Error ? err.message : String(err) }));
    } finally {
      setProgress(null);
    }
  };

  return (
    <section className="rounded-xl border bg-muted/60 dark:bg-black/20">
      <div className="flex items-start gap-3 px-4 py-3">
        <Eraser className="mt-0.5 size-5 shrink-0 text-muted-foreground" />
        <div className="min-w-0 flex-1">
          <h2 className="text-[15px] font-semibold">{t('bridges.staleTitle', { count: stale.length })}</h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {t('bridges.staleHint')}
          </p>
        </div>
        <Button size="sm" variant="outline" disabled={selected.length === 0 || !!progress} onClick={() => setConfirm(true)}>
          {progress ? <LoaderCircle className="animate-spin" /> : <Eraser />}
          {progress
            ? t('bridges.staleLeaving', { done: progress.done, total: progress.total })
            : t('bridges.staleLeave', { count: selected.length })}
        </Button>
      </div>
      <ul className="-mx-px -mb-px divide-y rounded-xl border bg-card">
        {visible.map(({ room, replacedBy }) => {
          const checked = isChecked(room.roomId);
          return (
            <li key={room.roomId} className="flex items-center gap-3 px-4 py-2.5">
              <button
                type="button"
                role="checkbox"
                aria-checked={checked}
                aria-label={room.name}
                onClick={() => toggle(room.roomId)}
                className={cn(
                  'flex size-[18px] shrink-0 items-center justify-center rounded-[5px] border transition-colors',
                  checked ? 'border-primary bg-primary text-primary-foreground' : 'border-muted-foreground/40 hover:border-primary',
                )}
              >
                {checked && <Check className="size-3" strokeWidth={3} />}
              </button>
              <MxAvatar mxc={room.avatarMxc} name={room.name} seed={room.dmUserId ?? room.roomId} size={28} shape={room.isDm ? 'circle' : 'square'} />
              <div className="min-w-0 flex-1">
                <button type="button" onClick={() => openRoom(room.roomId)} className="block max-w-full truncate text-left text-[14px] font-medium hover:underline">
                  {room.name}
                </button>
                <p className="flex min-w-0 items-center gap-1.5 truncate text-xs text-muted-foreground">
                  <NetworkIcon networkId={room.bridge!.networkId} avatarMxc={room.bridge!.networkAvatar} name={room.bridge!.networkName} size={12} />
                  {room.lastTs > 0 ? t('bridges.staleLast', { date: dayjs(room.lastTs).format('D. M. YYYY') }) : t('bridges.staleNoMessages')}
                  <ArrowRight className="size-3 shrink-0" />
                  <button type="button" onClick={() => openRoom(replacedBy.roomId)} className="truncate hover:underline">
                    {t('bridges.staleReplaced', { date: dayjs(replacedBy.lastTs).format('D. M. YYYY') })}
                  </button>
                </p>
              </div>
            </li>
          );
        })}
        {stale.length > 5 && (
          <li>
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              className="flex w-full items-center gap-1 px-4 py-2 text-xs text-muted-foreground hover:text-foreground"
            >
              <ChevronRight className={cn('size-3.5 transition-transform', expanded && 'rotate-90')} />
              {expanded ? t('bridges.staleShowLess') : t('bridges.staleShowAll', { count: stale.length })}
            </button>
          </li>
        )}
      </ul>

      <Dialog open={confirm} onOpenChange={setConfirm}>
        <DialogContent className="sm:max-w-[420px]">
          <DialogHeader>
            <DialogTitle className="text-base">{t('bridges.staleConfirmTitle', { count: selected.length })}</DialogTitle>
            <DialogDescription className="text-[13px]">{t('bridges.staleConfirmBody')}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirm(false)}>
              {t('common.cancel')}
            </Button>
            <Button variant="destructive" onClick={() => void leave()}>
              {t('bridges.staleLeave', { count: selected.length })}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}
