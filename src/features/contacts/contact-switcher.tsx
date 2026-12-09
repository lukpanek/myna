import { useMemo } from 'react';
import { NetworkIcon } from '@/components/mx-avatar';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';
import { useRooms } from '@/matrix/rooms-store';
import { useUi } from '@/store/ui';
import { contactOf, contactRooms, useContacts } from './contacts';

/** Room header: one network logo per chat of the open DM's contact; click switches to that chat. */
export function ContactSwitcher({ roomId }: { roomId: string }) {
  const contact = useContacts((s) => contactOf(s.contacts, roomId));
  const rooms = useRooms((s) => s.rooms);
  const openRoom = useUi((s) => s.openRoom);
  const members = useMemo(() => (contact ? contactRooms(contact, rooms) : []), [contact, rooms]);
  if (members.length < 2 || !members.some((r) => r.roomId === roomId)) return null;

  return (
    <div className="flex shrink-0 items-center gap-0.5 rounded-lg bg-muted p-0.5">
      {members.map((r) => {
        const label = r.bridge?.networkName ?? 'Matrix';
        const active = r.roomId === roomId;
        return (
          <Tooltip key={r.roomId}>
            <TooltipTrigger asChild>
              <button
                type="button"
                aria-label={label}
                aria-pressed={active}
                onClick={() => !active && openRoom(r.roomId)}
                className={cn(
                  'relative flex size-7 items-center justify-center rounded-md transition-colors',
                  active ? 'bg-background shadow-sm' : 'opacity-60 hover:opacity-100',
                )}
              >
                <NetworkIcon networkId={r.bridge?.networkId ?? 'matrix'} avatarMxc={r.bridge?.networkAvatar} name={label} size={18} />
                {!active && r.isUnread && r.notifyLevel !== 'mute' && (
                  <span className="absolute top-0.5 right-0.5 size-1.5 rounded-full bg-primary" />
                )}
              </button>
            </TooltipTrigger>
            <TooltipContent>{label}</TooltipContent>
          </Tooltip>
        );
      })}
    </div>
  );
}
