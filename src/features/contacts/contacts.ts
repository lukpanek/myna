import { ClientEvent, type MatrixClient, type MatrixEvent } from 'matrix-js-sdk';
import { create } from 'zustand';
import type { RoomSummary } from '@/matrix/rooms-store';

/** Account data: linked chats follow the account to every device running Myna. */
const CONTACTS_TYPE = 'cz.myna.contacts';

/** One person across networks: DMs the user linked together. The first room gives the name and avatar. */
export interface Contact {
  id: string;
  roomIds: string[];
}

interface ContactsState {
  contacts: Contact[];
  /** Hidden suggestions, by `suggestionKey`. */
  dismissed: string[];
  /** Room of the "link with another chat" dialog; `new` picks the first chat too. */
  linking: string | null;
}

export const useContacts = create<ContactsState>(() => ({ contacts: [], dismissed: [], linking: null }));

export const NEW_CONTACT = 'new';

export function pickLink(roomId: string | typeof NEW_CONTACT) {
  useContacts.setState({ linking: roomId });
}

/** Stable id of a suggested group of chats. */
export function suggestionKey(roomIds: string[]): string {
  return [...roomIds].sort().join('|');
}

function isContact(value: unknown): value is Contact {
  const c = value as Contact;
  return !!c && typeof c.id === 'string' && Array.isArray(c.roomIds) && c.roomIds.every((id) => typeof id === 'string');
}

function read(client: MatrixClient): Pick<ContactsState, 'contacts' | 'dismissed'> {
  const content = client.getAccountData(CONTACTS_TYPE as never)?.getContent();
  const list = content?.contacts;
  const dismissed = content?.dismissed;
  return {
    contacts: Array.isArray(list) ? list.filter(isContact) : [],
    dismissed: Array.isArray(dismissed) ? dismissed.filter((k): k is string => typeof k === 'string') : [],
  };
}

/** The store is updated first: the account data echo arrives only with the next sync. */
async function write(client: MatrixClient, patch: Partial<Pick<ContactsState, 'contacts' | 'dismissed'>>) {
  useContacts.setState(patch);
  const { contacts, dismissed } = useContacts.getState();
  await client.setAccountData(CONTACTS_TYPE as never, { contacts, dismissed } as never);
}

export function contactOf(contacts: Contact[], roomId: string): Contact | undefined {
  return contacts.find((c) => c.roomIds.includes(roomId));
}

/** Puts the chats in one contact, merging the contacts they already belong to. The first chat leads. */
export function linkRooms(client: MatrixClient, roomIds: string[]) {
  const { contacts } = useContacts.getState();
  const touched = new Set(roomIds.map((id) => contactOf(contacts, id)).filter((c): c is Contact => !!c));
  const lead = contactOf(contacts, roomIds[0]);
  const contact: Contact = {
    id: lead?.id ?? [...touched][0]?.id ?? crypto.randomUUID(),
    roomIds: [...new Set(roomIds.flatMap((id) => contactOf(contacts, id)?.roomIds ?? [id]))],
  };
  return write(client, { contacts: [...contacts.filter((c) => !touched.has(c)), contact] });
}

export function unlinkContact(client: MatrixClient, contactId: string) {
  return write(client, { contacts: useContacts.getState().contacts.filter((c) => c.id !== contactId) });
}

/** Takes one chat out of its contact; a contact left with one chat is dropped. */
export function removeFromContact(client: MatrixClient, roomId: string) {
  const contacts = useContacts
    .getState()
    .contacts.map((c) => ({ ...c, roomIds: c.roomIds.filter((id) => id !== roomId) }))
    .filter((c) => c.roomIds.length > 1);
  return write(client, { contacts });
}

export function dismissSuggestion(client: MatrixClient, key: string) {
  return write(client, { dismissed: [...useContacts.getState().dismissed, key] });
}

/** Only joined DMs merge; requests and invites stay separate rows. */
export function canLink(r: RoomSummary): boolean {
  return r.isDm && !r.isBotRoom && r.membership === 'join' && !r.bridge?.messageRequest;
}

/** Joined chats of the contact, newest first. */
export function contactRooms(contact: Contact, rooms: Record<string, RoomSummary>): RoomSummary[] {
  return contact.roomIds
    .map((id) => rooms[id])
    .filter((r): r is RoomSummary => !!r && canLink(r))
    .sort((a, b) => b.lastTs - a.lastTs);
}

/**
 * Collapses linked DMs into one summary per contact: name and avatar of the contact's first chat,
 * preview, time and id of the newest one, counts summed. `linked` maps that id to the merged chats.
 */
export function mergeContacts(
  rooms: RoomSummary[],
  contacts: Contact[],
): { rooms: RoomSummary[]; linked: Map<string, RoomSummary[]> } {
  const linked = new Map<string, RoomSummary[]>();
  if (contacts.length === 0) return { rooms, linked };
  const byId = new Map(rooms.map((r) => [r.roomId, r]));
  const replaced = new Map<string, RoomSummary | null>();
  for (const contact of contacts) {
    const members = contact.roomIds.map((id) => byId.get(id)).filter((r): r is RoomSummary => !!r && canLink(r));
    if (members.length < 2) continue;
    const [primary] = members;
    const newest = members.reduce((a, b) => (b.lastTs > a.lastTs ? b : a));
    const loud = members.filter((r) => r.notifyLevel !== 'mute');
    const merged: RoomSummary = {
      ...newest,
      name: primary.name,
      avatarMxc: primary.avatarMxc ?? members.find((r) => r.avatarMxc)?.avatarMxc,
      dmUserId: primary.dmUserId,
      unreadCount: loud.reduce((n, r) => n + r.unreadCount, 0),
      highlightCount: loud.reduce((n, r) => n + r.highlightCount, 0),
      isUnread: loud.some((r) => r.isUnread),
      notifyLevel: loud.length === 0 ? 'mute' : newest.notifyLevel,
      favourite: members.some((r) => r.favourite),
      lowPriority: members.every((r) => r.lowPriority),
    };
    for (const r of members) replaced.set(r.roomId, null);
    replaced.set(newest.roomId, merged);
    linked.set(newest.roomId, [...members].sort((a, b) => b.lastTs - a.lastTs));
  }
  const out: RoomSummary[] = [];
  for (const r of rooms) {
    const swap = replaced.get(r.roomId);
    if (swap === undefined) out.push(r);
    else if (swap) out.push(swap);
  }
  return { rooms: out, linked };
}

/** Keeps `useContacts` in sync with account data. Returns a cleanup function. */
export function attachContacts(client: MatrixClient): () => void {
  const onAccountData = (event: MatrixEvent) => {
    if (event.getType() === CONTACTS_TYPE) useContacts.setState(read(client));
  };
  useContacts.setState(read(client));
  client.on(ClientEvent.AccountData, onAccountData);
  return () => {
    client.off(ClientEvent.AccountData, onAccountData);
    useContacts.setState({ contacts: [], dismissed: [], linking: null });
  };
}
