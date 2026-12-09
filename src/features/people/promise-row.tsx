import dayjs from 'dayjs';
import { Check, EyeOff, MessageCircle } from 'lucide-react';
import { toast } from 'sonner';
import { MxAvatar } from '@/components/mx-avatar';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { t } from '@/i18n';
import { cn } from '@/lib/utils';
import { useMatrixClient } from '@/matrix/context';
import { type Promise_, updatePromise } from '@/matrix/people';

export interface PromiseOwner {
  name: string;
  avatarMxc?: string;
  seed: string;
  /** Every DM of the person (the profile lives in each). */
  roomIds: string[];
  /** The chat to open. */
  roomId: string;
}

/** `due` relative to today: overdue, today, tomorrow, or a date. */
export function dueLabel(due: string): { text: string; overdue: boolean; soon: boolean } {
  const days = dayjs(due).startOf('day').diff(dayjs().startOf('day'), 'day');
  if (days < 0) return { text: t('people.overdue', { date: dayjs(due).format('D. M.') }), overdue: true, soon: false };
  if (days === 0) return { text: t('people.dueToday'), overdue: false, soon: true };
  if (days === 1) return { text: t('people.dueTomorrow'), overdue: false, soon: true };
  return { text: t('people.dueOn', { date: dayjs(due).format('D. M.') }), overdue: false, soon: false };
}

/** One promise: tick it off, open the chat, or hide it when it is not a promise. */
export function PromiseRow({
  promise,
  owner,
  onOpen,
  showPerson = true,
}: {
  promise: Promise_;
  owner: PromiseOwner;
  onOpen?: () => void;
  showPerson?: boolean;
}) {
  const client = useMatrixClient();
  const done = !!promise.done;
  const due = promise.due && !done ? dueLabel(promise.due) : undefined;

  const update = (patch: Pick<Promise_, 'done' | 'dismissed'>) =>
    void updatePromise(client, owner.roomIds, promise.id, patch).catch(() => toast.error(t('people.saveFailed')));

  return (
    <li className="group flex items-start gap-3 rounded-lg px-2 py-2 hover:bg-muted/50">
      <button
        type="button"
        onClick={() => update({ done: !done })}
        aria-label={done ? t('people.markOpen') : t('people.markDone')}
        className={cn(
          'mt-0.5 flex size-[18px] shrink-0 items-center justify-center rounded-full border transition-colors',
          done ? 'border-primary bg-primary text-primary-foreground' : 'border-muted-foreground/40 hover:border-primary',
        )}
      >
        {done && <Check className="size-3" strokeWidth={3} />}
      </button>
      <div className="min-w-0 flex-1">
        <p className={cn('text-[14px] leading-snug select-text', done && 'text-muted-foreground line-through')}>
          {promise.text}
        </p>
        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
          {showPerson && (
            <span className="inline-flex min-w-0 items-center gap-1.5">
              <MxAvatar mxc={owner.avatarMxc} name={owner.name} seed={owner.seed} size={16} shape="circle" />
              <span className="truncate font-medium text-foreground/80">{owner.name}</span>
            </span>
          )}
          {due && (
            <span className={cn(due.overdue && 'font-medium text-destructive', due.soon && 'font-medium text-foreground')}>
              {due.text}
            </span>
          )}
          {promise.at > 0 && <span>{t('people.promisedOn', { date: dayjs(promise.at).format('D. M.') })}</span>}
        </div>
      </div>
      <div className="flex shrink-0 gap-0.5 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
        {onOpen && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button size="icon-xs" variant="ghost" onClick={onOpen} aria-label={t('people.openChat')}>
                <MessageCircle />
              </Button>
            </TooltipTrigger>
            <TooltipContent>{t('people.openChat')}</TooltipContent>
          </Tooltip>
        )}
        {!done && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button size="icon-xs" variant="ghost" onClick={() => update({ dismissed: true })} aria-label={t('people.dismiss')}>
                <EyeOff />
              </Button>
            </TooltipTrigger>
            <TooltipContent>{t('people.dismiss')}</TooltipContent>
          </Tooltip>
        )}
      </div>
    </li>
  );
}
