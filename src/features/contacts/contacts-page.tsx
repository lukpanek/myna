import { LoaderCircle, Plus, X } from 'lucide-react';
import { type ReactNode, useEffect, useMemo } from 'react';
import { toast } from 'sonner';
import { useShallow } from 'zustand/react/shallow';
import { MxAvatar, NetworkIcon } from '@/components/mx-avatar';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { t } from '@/i18n';
import { useMatrixClient } from '@/matrix/context';
import { type RoomSummary, useRooms } from '@/matrix/rooms-store';
import { useUi } from '@/store/ui';
import {
  type Contact,
  NEW_CONTACT,
  canLink,
  contactRooms,
  dismissSuggestion,
  linkRooms,
  pickLink,
  removeFromContact,
  unlinkContact,
  useContacts,
} from './contacts';
import { type Suggestion, type SuggestionReason, buildSuggestions, loadIdentifiers, useIdentifiers } from './suggestions';

const REASON_LABEL: Record<SuggestionReason, () => string> = {
  phone: () => t('contacts.reasonPhone'),
  email: () => t('contacts.reasonEmail'),
  name: () => t('contacts.reasonName'),
};

/** "Kontakty": suggested and linked contacts (DMs with one person on several networks). */
export function ContactsPage() {
  const client = useMatrixClient();
  const rooms = useRooms((s) => s.rooms);
  const { contacts, dismissed } = useContacts(useShallow((s) => ({ contacts: s.contacts, dismissed: s.dismissed })));
  const { byUser, done, total } = useIdentifiers();

  useEffect(() => {
    void loadIdentifiers(client, Object.values(useRooms.getState().rooms).filter(canLink));
  }, [client]);

  const suggestions = useMemo(
    () => buildSuggestions(rooms, contacts, dismissed, byUser),
    [rooms, contacts, dismissed, byUser],
  );
  const linked = useMemo(
    () =>
      contacts
        .map((c) => ({ contact: c, rooms: contactRooms(c, rooms) }))
        .filter((c) => c.rooms.length > 0)
        .sort((a, b) => b.rooms[0].lastTs - a.rooms[0].lastTs),
    [contacts, rooms],
  );
  const sure = suggestions.filter((s) => s.reason !== 'name');

  const run = (fn: () => Promise<unknown>) => void fn().catch(() => toast.error(t('contacts.linkFailed')));
  const linkAll = () =>
    run(async () => {
      for (const s of sure) await linkRooms(client, s.rooms.map((r) => r.roomId));
    });

  return (
    <div className="flex min-w-0 flex-1 flex-col overflow-y-auto">
      <div className="mx-auto w-full max-w-3xl px-8 pt-10 pb-16">
        <header className="flex items-start gap-4">
          <div className="min-w-0 flex-1">
            <h1 className="text-xl font-semibold tracking-tight">{t('contacts.pageTitle')}</h1>
            <p className="mt-1 text-sm text-muted-foreground">{t('contacts.pageSubtitle')}</p>
          </div>
          <Button variant="outline" size="sm" className="shrink-0" onClick={() => pickLink(NEW_CONTACT)}>
            <Plus />
            {t('contacts.newContact')}
          </Button>
        </header>

        <div className="mt-8 grid gap-6">
          <Block
            title={t('contacts.suggestions')}
            count={suggestions.length}
            action={
              sure.length > 1 && (
                <Button size="sm" onClick={linkAll}>
                  {t('contacts.linkAllSure', { count: sure.length })}
                </Button>
              )
            }
            note={
              total > 0 &&
              done < total && (
                <span className="flex items-center gap-1.5">
                  <LoaderCircle className="size-3 animate-spin" />
                  {t('contacts.loadingIdentifiers', { done, total })}
                </span>
              )
            }
          >
            {suggestions.length === 0 ? (
              <Empty>{t('contacts.noSuggestions')}</Empty>
            ) : (
              suggestions.map((s) => (
                <SuggestionRow
                  key={s.key}
                  suggestion={s}
                  onLink={() =>
                    run(() =>
                      linkRooms(client, s.rooms.map((r) => r.roomId)).then(() =>
                        toast.success(t('contacts.linked', { name: s.rooms[0].name })),
                      ),
                    )
                  }
                  onDismiss={() => run(() => dismissSuggestion(client, s.key))}
                />
              ))
            )}
          </Block>

          <Block title={t('contacts.contactsTitle')} count={linked.length}>
            {linked.length === 0 ? (
              <Empty>{t('contacts.noContacts')}</Empty>
            ) : (
              linked.map(({ contact, rooms: members }) => (
                <ContactRow
                  key={contact.id}
                  contact={contact}
                  rooms={members}
                  onRemove={(roomId) => run(() => removeFromContact(client, roomId))}
                  onUnlink={() => run(() => unlinkContact(client, contact.id))}
                />
              ))
            )}
          </Block>
        </div>
      </div>
    </div>
  );
}

function SuggestionRow({ suggestion, onLink, onDismiss }: { suggestion: Suggestion; onLink: () => void; onDismiss: () => void }) {
  const [first] = suggestion.rooms;
  return (
    <div className="flex items-center gap-3 px-4 py-3">
      <PersonAvatar room={first} />
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium">{first.name}</p>
        <div className="mt-1 flex flex-wrap items-center gap-1.5">
          {suggestion.rooms.map((r) => (
            <ChatChip key={r.roomId} room={r} showName={r.name !== first.name} />
          ))}
          <span className="text-xs text-muted-foreground">· {REASON_LABEL[suggestion.reason]()}</span>
        </div>
      </div>
      <Button variant="ghost" size="sm" onClick={onDismiss}>
        {t('contacts.dismiss')}
      </Button>
      <Button size="sm" onClick={onLink}>
        {t('contacts.linkSuggestion')}
      </Button>
    </div>
  );
}

function ContactRow({
  contact,
  rooms,
  onRemove,
  onUnlink,
}: {
  contact: Contact;
  rooms: RoomSummary[];
  onRemove: (roomId: string) => void;
  onUnlink: () => void;
}) {
  const openRoom = useUi((s) => s.openRoom);
  // Name and avatar come from the contact's first chat, like the merged sidebar row.
  const primary = contact.roomIds.map((id) => rooms.find((r) => r.roomId === id)).find((r) => !!r) ?? rooms[0];
  return (
    <div className="flex items-center gap-3 px-4 py-3">
      <PersonAvatar room={primary} />
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm font-medium">{primary.name}</p>
        <div className="mt-1 flex flex-wrap items-center gap-1.5">
          {rooms.map((r) => (
            <ChatChip
              key={r.roomId}
              room={r}
              showName={r.name !== primary.name}
              onOpen={() => openRoom(r.roomId, { view: { kind: 'all' } })}
              onRemove={() => onRemove(r.roomId)}
            />
          ))}
          <button
            type="button"
            onClick={() => pickLink(primary.roomId)}
            className="flex h-6 items-center gap-1 rounded-full border border-dashed px-2 text-xs text-muted-foreground hover:border-solid hover:text-foreground"
          >
            <Plus className="size-3" />
            {t('contacts.addChat')}
          </button>
        </div>
      </div>
      <Button variant="ghost" size="sm" onClick={onUnlink}>
        {t('contacts.unlink')}
      </Button>
    </div>
  );
}

function PersonAvatar({ room }: { room: RoomSummary }) {
  return <MxAvatar mxc={room.avatarMxc} name={room.name} seed={room.dmUserId ?? room.roomId} size={36} />;
}

/** One chat of a contact: network logo, network name (and chat name when it differs). */
function ChatChip({
  room,
  showName,
  onOpen,
  onRemove,
}: {
  room: RoomSummary;
  showName: boolean;
  onOpen?: () => void;
  onRemove?: () => void;
}) {
  const network = room.bridge?.networkName ?? 'Matrix';
  const label = (
    <>
      <NetworkIcon networkId={room.bridge?.networkId ?? 'matrix'} avatarMxc={room.bridge?.networkAvatar} name={network} size={14} />
      <span className="max-w-48 truncate">{showName ? `${network} · ${room.name}` : network}</span>
    </>
  );
  return (
    <span className="flex h-6 items-center rounded-full bg-muted text-xs">
      {onOpen ? (
        <button type="button" onClick={onOpen} className="flex h-full items-center gap-1.5 rounded-full pr-1 pl-1.5 hover:underline">
          {label}
        </button>
      ) : (
        <span className="flex items-center gap-1.5 pr-2 pl-1.5">{label}</span>
      )}
      {onRemove && (
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              aria-label={t('contacts.removeChat')}
              onClick={onRemove}
              className="mr-1 flex size-4 items-center justify-center rounded-full text-muted-foreground hover:bg-background hover:text-foreground"
            >
              <X className="size-3" />
            </button>
          </TooltipTrigger>
          <TooltipContent>{t('contacts.removeChat')}</TooltipContent>
        </Tooltip>
      )}
    </span>
  );
}

function Block({
  title,
  count,
  action,
  note,
  children,
}: {
  title: string;
  count: number;
  action?: ReactNode;
  note?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="rounded-xl border bg-muted/60 dark:bg-black/20">
      <div className="flex items-center gap-3 px-4 py-3">
        <div className="min-w-0 flex-1">
          <h2 className="text-[15px] font-semibold">
            {title}
            {count > 0 && <span className="ml-1.5 font-normal text-muted-foreground">{count}</span>}
          </h2>
          {note && <div className="mt-0.5 text-xs text-muted-foreground">{note}</div>}
        </div>
        {action}
      </div>
      <div className="-mx-px -mb-px divide-y rounded-xl border bg-card">{children}</div>
    </section>
  );
}

function Empty({ children }: { children: ReactNode }) {
  return <p className="px-4 py-4 text-sm text-muted-foreground">{children}</p>;
}
