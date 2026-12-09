import { ChevronRight, Handshake } from 'lucide-react';
import { type Room } from 'matrix-js-sdk';
import { type ReactNode, useMemo, useState } from 'react';
import { contactOf, contactRooms, useContacts } from '@/features/contacts/contacts';
import { t } from '@/i18n';
import { cn } from '@/lib/utils';
import { useMatrixClient } from '@/matrix/context';
import { type Promise_, isOpen, readProfile, usePeopleVersion } from '@/matrix/people';
import { useRooms } from '@/matrix/rooms-store';
import { useUi } from '@/store/ui';
import { useLiveAgents } from '@/features/agents/live-store';
import { type PromiseOwner, PromiseRow } from './promise-row';

interface Item {
  promise: Promise_;
  owner: PromiseOwner;
}

/** Open ones: overdue and dated first (soonest first), then the rest, newest first. */
function byUrgency(a: Item, b: Item): number {
  const da = a.promise.due ?? '9999';
  const db = b.promise.due ?? '9999';
  return da !== db ? da.localeCompare(db) : b.promise.at - a.promise.at;
}

/** "Sliby": every promise between the owner and the people they chat with, found by the agent service. */
export function PromisesPage() {
  const client = useMatrixClient();
  const rooms = useRooms((s) => s.rooms);
  const contacts = useContacts((s) => s.contacts);
  const chatsConnected = useLiveAgents((s) => s.chatsConnected);
  const openRoom = useUi((s) => s.openRoom);
  const version = usePeopleVersion(client);
  const [showDone, setShowDone] = useState(false);

  const items = useMemo(() => {
    const out: Item[] = [];
    const seen = new Set<string>();
    for (const summary of Object.values(rooms)) {
      if (!summary.isDm || summary.isBotRoom || summary.membership !== 'join') continue;
      const contact = contactOf(contacts, summary.roomId);
      const key = contact?.id ?? summary.roomId;
      if (seen.has(key)) continue;
      seen.add(key);
      const members = contact ? contactRooms(contact, rooms) : [summary];
      if (members.length === 0) continue;
      const profile = readProfile(members.map((r) => client.getRoom(r.roomId)).filter((r): r is Room => !!r));
      if (!profile?.promises.length) continue;
      const lead = contact ? (rooms[contact.roomIds[0]] ?? members[0]) : summary;
      const owner: PromiseOwner = {
        name: lead.name,
        avatarMxc: lead.avatarMxc,
        seed: lead.dmUserId ?? lead.roomId,
        roomIds: members.map((r) => r.roomId),
        roomId: members[0].roomId,
      };
      for (const promise of profile.promises) if (!promise.dismissed) out.push({ promise, owner });
    }
    return out;
  }, [client, rooms, contacts, version]);

  const mine = items.filter((i) => isOpen(i.promise) && i.promise.by === 'owner').sort(byUrgency);
  const theirs = items.filter((i) => isOpen(i.promise) && i.promise.by === 'them').sort(byUrgency);
  const done = items
    .filter((i) => i.promise.done)
    .sort((a, b) => (b.promise.done_at ?? b.promise.at) - (a.promise.done_at ?? a.promise.at));

  const row = (i: Item) => (
    <PromiseRow
      key={`${i.owner.roomId}:${i.promise.id}`}
      promise={i.promise}
      owner={i.owner}
      onOpen={() => openRoom(i.owner.roomId, { view: { kind: 'all' } })}
    />
  );

  return (
    <div className="flex min-w-0 flex-1 flex-col overflow-y-auto">
      <div className="mx-auto w-full max-w-3xl px-8 pt-10 pb-16">
        <header>
          <h1 className="text-xl font-semibold tracking-tight">{t('people.pageTitle')}</h1>
          <p className="mt-1 text-sm text-muted-foreground">{t('people.pageSubtitle')}</p>
        </header>

        {mine.length === 0 && theirs.length === 0 && done.length === 0 ? (
          <div className="mt-16 flex flex-col items-center text-center">
            <Handshake className="size-10 text-muted-foreground/60" strokeWidth={1.5} />
            <p className="mt-3 text-[15px] font-medium">{t('people.emptyTitle')}</p>
            <p className="mt-1 max-w-sm text-sm text-muted-foreground">
              {chatsConnected ? t('people.emptyHint') : t('people.emptyNotConnected')}
            </p>
          </div>
        ) : (
          <div className="mt-8 grid gap-8">
            <Group title={t('people.mine')} hint={t('people.mineHint')} count={mine.length}>
              {mine.map(row)}
            </Group>
            <Group title={t('people.theirs')} hint={t('people.theirsHint')} count={theirs.length}>
              {theirs.map(row)}
            </Group>
            {done.length > 0 && (
              <section>
                <button
                  type="button"
                  onClick={() => setShowDone((v) => !v)}
                  className="flex items-center gap-1 text-sm font-medium text-muted-foreground hover:text-foreground"
                >
                  <ChevronRight className={cn('size-4 transition-transform', showDone && 'rotate-90')} />
                  {t('people.done', { count: done.length })}
                </button>
                {showDone && <ul className="mt-2 -mx-2">{done.map(row)}</ul>}
              </section>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function Group({ title, hint, count, children }: { title: string; hint: string; count: number; children: ReactNode }) {
  return (
    <section>
      <div className="flex items-baseline gap-2">
        <h2 className="text-[15px] font-semibold">{title}</h2>
        <span className="text-sm text-muted-foreground tabular-nums">{count}</span>
      </div>
      <p className="text-xs text-muted-foreground">{hint}</p>
      {count === 0 ? (
        <p className="mt-3 text-sm text-muted-foreground">{t('people.groupEmpty')}</p>
      ) : (
        <ul className="mt-2 -mx-2">{children}</ul>
      )}
    </section>
  );
}
