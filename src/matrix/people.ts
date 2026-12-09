import { ClientEvent, type MatrixClient, type Room, RoomEvent } from 'matrix-js-sdk';
import { useEffect, useMemo, useState } from 'react';

/**
 * Profile of the person behind a DM (room account data, written to every DM of a linked contact):
 * who they are, facts, plus the promises between the owner and them. The agent service writes it
 * nightly for active people and on request (`people_refresh`); the owner can edit it and tick
 * promises off. See services/agent/src/people.rs.
 */
export const PERSON = 'app.myna.person';
/** Global account data `{ locale }`: the service writes nightly profiles in Myna's language. */
export const LOCALE = 'app.myna.locale';

/** Keeps `app.myna.locale` in step with the app's language (written only when it differs). */
export function syncLocale(client: MatrixClient, locale: string) {
  const current = client.getAccountData(LOCALE as never)?.getContent()?.locale;
  if (current === locale) return;
  client.setAccountData(LOCALE as never, { locale } as never).catch(() => {
    // Retried on the next start or language change.
  });
}

export interface Promise_ {
  id: string;
  text: string;
  /** Who promised. */
  by: 'owner' | 'them';
  /** YYYY-MM-DD */
  due?: string;
  /** When it was promised (ms). */
  at: number;
  done?: boolean;
  done_at?: number;
  /** The owner said it is not a promise: hidden, and the model won't add it again. */
  dismissed?: boolean;
}

export interface PersonProfile {
  markdown: string;
  /** ms */
  updatedAt: number;
  /** ts of the newest message the profile covers (ms). */
  until: number;
  promises: Promise_[];
}

export const isOpen = (p: Promise_) => !p.done && !p.dismissed;

function parsePromise(value: unknown): Promise_ | null {
  const p = value as Promise_;
  if (!p || typeof p.id !== 'string' || typeof p.text !== 'string' || (p.by !== 'owner' && p.by !== 'them')) return null;
  return {
    id: p.id,
    text: p.text,
    by: p.by,
    due: typeof p.due === 'string' ? p.due : undefined,
    at: typeof p.at === 'number' ? p.at : 0,
    done: p.done === true,
    done_at: typeof p.done_at === 'number' ? p.done_at : undefined,
    dismissed: p.dismissed === true,
  };
}

/** The newest profile among the rooms. */
export function readProfile(rooms: Room[]): PersonProfile | null {
  let best: PersonProfile | null = null;
  for (const room of rooms) {
    const c = room.getAccountData(PERSON)?.getContent();
    if (!c || typeof c !== 'object' || (typeof c.markdown !== 'string' && !Array.isArray(c.promises))) continue;
    const updatedAt = typeof c.updated_at === 'number' ? c.updated_at : 0;
    if (best && updatedAt <= best.updatedAt) continue;
    best = {
      markdown: typeof c.markdown === 'string' ? c.markdown : '',
      updatedAt,
      until: typeof c.until === 'number' ? c.until : 0,
      promises: Array.isArray(c.promises) ? c.promises.map(parsePromise).filter((p): p is Promise_ => !!p) : [],
    };
  }
  return best;
}

export async function writeProfile(client: MatrixClient, roomIds: string[], profile: Omit<PersonProfile, 'updatedAt'>) {
  const content = {
    markdown: profile.markdown,
    updated_at: Date.now(),
    until: profile.until,
    promises: profile.promises,
  };
  await Promise.all(roomIds.map((id) => client.setRoomAccountData(id, PERSON as never, content as never)));
}

/** Ticks a promise off (or hides it as "not a promise") in every DM of the person. */
export async function updatePromise(
  client: MatrixClient,
  roomIds: string[],
  id: string,
  patch: Pick<Promise_, 'done' | 'dismissed'>,
) {
  const rooms = roomIds.map((r) => client.getRoom(r)).filter((r): r is Room => !!r);
  const profile = readProfile(rooms);
  if (!profile) return;
  const promises = profile.promises.map((p) =>
    p.id === id ? { ...p, ...patch, done_at: patch.done ? Date.now() : p.done_at } : p,
  );
  await writeProfile(client, roomIds, { ...profile, promises });
}

/** Re-renders on any change of a person profile. */
export function usePeopleVersion(client: MatrixClient): number {
  const [version, setVersion] = useState(0);
  useEffect(() => {
    const onAccountData = (event: { getType(): string }) => {
      if (event.getType() === PERSON) setVersion((v) => v + 1);
    };
    const onSync = () => setVersion((v) => v + 1);
    client.on(RoomEvent.AccountData, onAccountData);
    client.on(ClientEvent.Room, onSync);
    return () => {
      client.off(RoomEvent.AccountData, onAccountData);
      client.off(ClientEvent.Room, onSync);
    };
  }, [client]);
  return version;
}

/** Profile of the person behind these DMs, live. */
export function usePersonProfile(client: MatrixClient, roomIds: string[]): PersonProfile | null {
  const version = usePeopleVersion(client);
  const key = roomIds.join('|');
  return useMemo(
    () => readProfile(roomIds.map((id) => client.getRoom(id)).filter((r): r is Room => !!r)),
    // `key` stands for roomIds; `version` bumps on every profile change.
    [client, key, version],
  );
}
