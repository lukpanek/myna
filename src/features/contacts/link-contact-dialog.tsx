import { useMemo, useState } from 'react';
import { toast } from 'sonner';
import { useShallow } from 'zustand/react/shallow';
import { MxAvatar } from '@/components/mx-avatar';
import { CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from '@/components/ui/command';
import { t } from '@/i18n';
import { useMatrixClient } from '@/matrix/context';
import { useRooms } from '@/matrix/rooms-store';
import { NEW_CONTACT, canLink, contactOf, linkRooms, useContacts } from './contacts';

const normalize = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim();

/**
 * Links a DM with another chat, same name first. `NEW_CONTACT` asks for the first chat, then the second.
 * Mount once in the app shell.
 */
export function LinkContactDialog() {
  const client = useMatrixClient();
  const { linking, contacts } = useContacts(useShallow((s) => ({ linking: s.linking, contacts: s.contacts })));
  const rooms = useRooms((s) => s.rooms);
  const [query, setQuery] = useState('');
  const target = linking && linking !== NEW_CONTACT ? rooms[linking] : undefined;
  const open = linking === NEW_CONTACT || !!target;

  const candidates = useMemo(() => {
    const all = Object.values(rooms).filter(canLink);
    if (!target) return all.sort((a, b) => b.lastTs - a.lastTs);
    const own = contactOf(contacts, target.roomId)?.roomIds ?? [target.roomId];
    const name = normalize(target.name);
    return all
      .filter((r) => !own.includes(r.roomId))
      .sort((a, b) => Number(normalize(b.name) === name) - Number(normalize(a.name) === name) || b.lastTs - a.lastTs);
  }, [target, rooms, contacts]);

  const close = () => {
    useContacts.setState({ linking: null });
    setQuery('');
  };
  const pick = (otherId: string, otherName: string) => {
    setQuery('');
    if (!target) {
      useContacts.setState({ linking: otherId });
      return;
    }
    close();
    linkRooms(client, [target.roomId, otherId])
      .then(() => toast.success(t('contacts.linked', { name: otherName })))
      .catch(() => toast.error(t('contacts.linkFailed')));
  };

  return (
    <CommandDialog
      open={open}
      onOpenChange={(value) => !value && close()}
      title={target ? t('contacts.linkTitle', { name: target.name }) : t('contacts.newTitle')}
      description={target ? t('contacts.linkDescription') : t('contacts.newDescription')}
    >
      <CommandInput placeholder={t('contacts.linkPlaceholder')} value={query} onValueChange={setQuery} />
      <CommandList className="max-h-[420px]">
        <CommandEmpty>{t('shell.nothingFound')}</CommandEmpty>
        <CommandGroup heading={target ? t('contacts.linkTitle', { name: target.name }) : t('contacts.newTitle')}>
          {candidates.slice(0, 400).map((r) => (
            <CommandItem
              key={r.roomId}
              value={`${r.name} ${r.bridge?.networkName ?? ''} ${r.roomId}`}
              onSelect={() => pick(r.roomId, r.name)}
              className="gap-2.5"
            >
              <MxAvatar
                mxc={r.avatarMxc}
                name={r.name}
                seed={r.dmUserId ?? r.roomId}
                size={24}
                network={r.bridge ? { id: r.bridge.networkId, avatarMxc: r.bridge.networkAvatar } : null}
                className="[--avatar-ring:var(--popover)]"
              />
              <span className="truncate">{r.name}</span>
              <span className="ml-auto shrink-0 text-xs text-muted-foreground">{r.bridge?.networkName ?? 'Matrix'}</span>
            </CommandItem>
          ))}
        </CommandGroup>
      </CommandList>
    </CommandDialog>
  );
}
