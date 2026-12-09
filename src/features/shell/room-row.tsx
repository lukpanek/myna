import { AlarmClock, BellOff, Hash, Lock, Star } from 'lucide-react';
import { memo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { toast } from 'sonner';
import { MxAvatar, NetworkIcon } from '@/components/mx-avatar';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuRadioGroup,
  ContextMenuRadioItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from '@/components/ui/context-menu';
import { pickReminder, removeReminder, useReminders } from '@/features/later/reminders';
import { formatWhen } from '@/features/later/when';
import { t } from '@/i18n';
import { openPopout } from '@/lib/popout';
import { formatListTime } from '@/lib/time';
import { cn } from '@/lib/utils';
import { useMatrixClient } from '@/matrix/context';
import { NOTIFY_LEVELS, type NotifyLevel, notifyLevelLabel, setNotifyLevel } from '@/matrix/push-rules';
import { leaveRoom, markRoomRead, markRoomsRead, markRoomUnread, roomPermalink, toggleRoomTag } from '@/matrix/room-actions';
import type { RoomReader, RoomSummary } from '@/matrix/rooms-store';
import { type ListDensity, useSettings } from '@/store/settings';
import { useUi } from '@/store/ui';
import { channelName, isRoomUnread } from './room-filters';

interface RoomRowProps {
  room: RoomSummary;
  selected: boolean;
  density: ListDensity;
  /** Avatar (or channel icon) at the start of the row. */
  showIcon: boolean;
  showNetwork: boolean;
  /** Time of the pending reminder for this chat. */
  reminderAt?: number;
  /** Slack-like channel: `#` (or a lock when private) instead of the avatar. */
  channel?: boolean;
  /** Linked DMs merged into this row (contact), newest first; `room` is their merged summary. */
  linked?: RoomSummary[];
  onOpen: (roomId: string) => void;
}

export const RoomRow = memo(function RoomRow({ room, selected, density, showIcon, showNetwork, reminderAt, channel, linked, onOpen }: RoomRowProps) {
  const showReadReceipts = useSettings((s) => s.showReadReceipts);
  const unread = isRoomUnread(room);
  const muted = room.notifyLevel === 'mute';
  const badge = room.isDm ? room.unreadCount : room.highlightCount;
  const compact = density === 'compact';
  const network = showNetwork && room.bridge && !linked ? { id: room.bridge.networkId, avatarMxc: room.bridge.networkAvatar } : null;
  const channelInfo = channel ? channelName(room) : null;

  return (
    <RoomContextMenu room={room} linked={linked}>
      <button
        onClick={() => onOpen(room.roomId)}
        className={cn(
          'group flex w-full items-center gap-2.5 rounded-md px-2 text-left outline-none',
          'h-full',
          selected
            ? 'bg-sidebar-accent text-sidebar-accent-foreground [--avatar-ring:var(--sidebar-accent)]'
            : 'hover:bg-sidebar-accent/60 [--avatar-ring:var(--sidebar)] hover:[--avatar-ring:var(--sidebar-accent)]',
          muted && !selected && 'opacity-55',
        )}
      >
        {showIcon && channelInfo && <ChannelIcon private={channelInfo.private} compact={compact} />}
        {showIcon && !channelInfo && <MxAvatar
          mxc={room.avatarMxc}
          name={room.name}
          seed={room.dmUserId ?? room.roomId}
          size={compact ? 20 : 36}
          shape={room.isDm ? 'circle' : 'square'}
          network={compact ? null : network}
        />}
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className={cn('truncate', unread && !muted ? 'font-semibold text-foreground' : 'font-normal')}>
              {channelInfo?.name ?? room.name}
            </span>
            {linked && <LinkedNetworks rooms={linked} />}
            {room.favourite && !compact && <Star className="size-3 shrink-0 fill-current opacity-50" />}
            {muted && <BellOff className="size-3 shrink-0 opacity-60" />}
            {reminderAt !== undefined && (
              <span className="shrink-0 opacity-60" title={t('later.reminderAt', { when: formatWhen(reminderAt) })}>
                <AlarmClock className="size-3" />
              </span>
            )}
            {!compact && showReadReceipts && room.preview?.seenBy && <SeenBy readers={room.preview.seenBy} />}
            {!compact && room.lastTs > 0 && (
              <span
                className={cn(
                  !(showReadReceipts && room.preview?.seenBy) && 'ml-auto',
                  'shrink-0 text-[11px] tabular-nums',
                  unread && !muted ? 'text-foreground' : 'text-muted-foreground',
                )}
              >
                {formatListTime(room.lastTs)}
              </span>
            )}
            {compact && badge > 0 && <CountBadge count={badge} />}
          </div>
          {!compact && (
            <div className="flex items-center gap-1.5">
              <span
                className={cn(
                  'truncate text-[0.867em]',
                  unread && !muted ? 'text-foreground/80' : 'text-muted-foreground',
                )}
              >
                {room.membership === 'invite'
                  ? t('shell.invite')
                  : room.preview
                    ? `${room.preview.own ? `${t('common.you')}: ` : !room.isDm ? `${room.preview.senderName}: ` : ''}${room.preview.text}`
                    : ' '}
              </span>
              {badge > 0 ? (
                <CountBadge count={badge} />
              ) : (
                unread && !muted && <span className="ml-auto size-2 shrink-0 rounded-full bg-primary" />
              )}
            </div>
          )}
        </div>
      </button>
    </RoomContextMenu>
  );
});

/** Networks of a contact's chats, one small logo each. */
function LinkedNetworks({ rooms }: { rooms: RoomSummary[] }) {
  const seen = new Set<string>();
  const networks = rooms.flatMap((r) => {
    const id = r.bridge?.networkId ?? 'matrix';
    if (seen.has(id)) return [];
    seen.add(id);
    return [{ id, avatarMxc: r.bridge?.networkAvatar, name: r.bridge?.networkName ?? 'Matrix' }];
  });
  return (
    <span className="flex shrink-0 items-center gap-0.5" title={networks.map((n) => n.name).join(', ')}>
      {networks.map((n) => (
        <NetworkIcon key={n.id} networkId={n.id} avatarMxc={n.avatarMxc} name={n.name} size={13} />
      ))}
    </span>
  );
}

function ChannelIcon({ private: isPrivate, compact }: { private: boolean; compact: boolean }) {
  const Icon = isPrivate ? Lock : Hash;
  return (
    <span
      className={cn(
        'flex shrink-0 items-center justify-center text-muted-foreground',
        compact ? 'size-5' : 'size-9 rounded-lg bg-sidebar-accent',
      )}
    >
      <Icon className={isPrivate ? 'size-3.5' : 'size-4'} />
    </span>
  );
}

/** Messenger-style "seen": the first reader's avatar, then +N for the rest. */
function SeenBy({ readers }: { readers: RoomReader[] }) {
  const [first] = readers;
  const names = readers.map((r) => r.name);
  return (
    <span
      className="ml-auto flex shrink-0 items-center gap-0.5 text-[10px] text-muted-foreground tabular-nums"
      title={t('room.readBy', {
        names: names.slice(0, 15).join(', ') + (names.length > 15 ? ` ${t('room.andMore', { count: names.length - 15 })}` : ''),
      })}
    >
      <MxAvatar mxc={first.avatarMxc} name={first.name} seed={first.userId} size={14} className="rounded-full" />
      {readers.length > 1 && <span>+{readers.length - 1}</span>}
    </span>
  );
}

function CountBadge({ count }: { count: number }) {
  return (
    <span className="ml-auto min-w-[18px] shrink-0 rounded-full bg-mention px-1.5 text-center text-[11px] leading-[18px] font-semibold text-mention-foreground">
      {count > 99 ? '99+' : count}
    </span>
  );
}

function RoomContextMenu({ room, linked, children }: { room: RoomSummary; linked?: RoomSummary[]; children: React.ReactNode }) {
  const client = useMatrixClient();
  const sdkRoom = () => client.getRoom(room.roomId);
  const run = (fn: () => Promise<unknown>, error: string) => fn().catch(() => toast.error(error));
  const markRead = linked
    ? () => markRoomsRead(client, linked.map((r) => r.roomId)).then((failed) => {
        if (failed > 0) throw new Error('mark read');
      })
    : () => markRoomRead(client, sdkRoom()!);

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent className="w-56">
        {isRoomUnread(room) ? (
          <ContextMenuItem onSelect={() => run(markRead, t('shell.markFailed'))}>
            {t('shell.markRead')}
          </ContextMenuItem>
        ) : (
          <ContextMenuItem onSelect={() => run(() => markRoomUnread(client, sdkRoom()!), t('shell.markFailed'))}>
            {t('shell.markUnread')}
          </ContextMenuItem>
        )}
        <ContextMenuItem
          onSelect={() => run(() => toggleRoomTag(client, sdkRoom()!, 'm.favourite'), t('shell.saveFailed'))}
        >
          {room.favourite ? t('shell.removeFavourite') : t('shell.addFavourite')}
        </ContextMenuItem>
        <ContextMenuItem
          onSelect={() => run(() => toggleRoomTag(client, sdkRoom()!, 'm.lowpriority'), t('shell.saveFailed'))}
        >
          {room.lowPriority ? t('shell.removeLowPriority') : t('shell.sectionLowPriority')}
        </ContextMenuItem>
        {room.membership === 'join' && <ReminderItems roomId={room.roomId} />}
        {linked && <LinkedItems linked={linked} />}
        <ContextMenuSub>
          <ContextMenuSubTrigger>{t('shell.notifications')}</ContextMenuSubTrigger>
          <ContextMenuSubContent className="w-48">
            <ContextMenuRadioGroup
              value={room.notifyLevel}
              onValueChange={(v) =>
                run(() => setNotifyLevel(client, room.roomId, v as NotifyLevel), t('shell.settingSaveFailed'))
              }
            >
              {NOTIFY_LEVELS.map((level) => (
                <ContextMenuRadioItem key={level} value={level}>
                  {notifyLevelLabel(level)}
                </ContextMenuRadioItem>
              ))}
            </ContextMenuRadioGroup>
          </ContextMenuSubContent>
        </ContextMenuSub>
        <ContextMenuSeparator />
        {room.membership === 'join' && (
          <ContextMenuItem onSelect={() => openPopout(room.roomId, room.name)}>{t('desktop.openInWindow')}</ContextMenuItem>
        )}
        <ContextMenuItem
          onSelect={() => {
            void navigator.clipboard.writeText(roomPermalink(room.roomId));
            toast.success(t('common.linkCopied'));
          }}
        >
          {t('shell.copyLink')}
        </ContextMenuItem>
        <ContextMenuItem
          variant="destructive"
          onSelect={() => run(() => leaveRoom(client, room.roomId), t('shell.leaveFailed'))}
        >
          {room.membership === 'invite' ? t('shell.declineInvite') : t('shell.leaveChat')}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

/** Rendered only while the menu is open, so rows do not subscribe to reminders. */
function ReminderItems({ roomId }: { roomId: string }) {
  const client = useMatrixClient();
  const reminders = useReminders(useShallow((s) => s.reminders.filter((r) => r.roomId === roomId)));
  return (
    <>
      <ContextMenuItem onSelect={() => pickReminder(roomId)}>{t('later.remindLater')}</ContextMenuItem>
      {reminders.map((r) => (
        <ContextMenuItem
          key={r.id}
          onSelect={() => void removeReminder(client, r.id).catch(() => toast.error(t('later.reminderSaveFailed')))}
        >
          {t('later.cancelReminder', { when: formatWhen(r.at) })}
        </ContextMenuItem>
      ))}
    </>
  );
}

/** Merged row: open one chat of the contact. Linking itself lives on the Kontakty page. */
function LinkedItems({ linked }: { linked: RoomSummary[] }) {
  const openRoom = useUi((s) => s.openRoom);
  return (
    <>
      <ContextMenuSeparator />
      {linked.map((r) => (
        <ContextMenuItem key={r.roomId} onSelect={() => openRoom(r.roomId)}>
          {r.bridge && <NetworkIcon networkId={r.bridge.networkId} avatarMxc={r.bridge.networkAvatar} name={r.bridge.networkName} size={16} />}
          {t('contacts.openOn', { network: r.bridge?.networkName ?? 'Matrix' })}
        </ContextMenuItem>
      ))}
    </>
  );
}
