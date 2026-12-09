import type { MatrixClient } from 'matrix-js-sdk';
import { create } from 'zustand';
import { withRateLimit } from '@/matrix/room-actions';
import type { RoomSummary } from '@/matrix/rooms-store';
import { type Contact, canLink, contactOf, suggestionKey } from './contacts';

/** Why chats look like the same person; the strongest match wins. */
export type SuggestionReason = 'phone' | 'email' | 'name';

export interface Suggestion {
  key: string;
  rooms: RoomSummary[];
  reason: SuggestionReason;
}

/**
 * mautrix bridgev2 publishes a ghost's phone numbers and e-mails (`tel:…`, `mailto:…`) as
 * `com.beeper.bridge.identifiers` in its profile — on Beeper servers, or elsewhere with
 * `ghost_extra_profile_info` and profile fields support. Missing everywhere else.
 */
const IDENTIFIERS_FIELD = 'com.beeper.bridge.identifiers';
const CONCURRENCY = 4;

interface IdentifiersState {
  /** User id → match keys (`tel:+420…`, `email:…`); fetched once per session. */
  byUser: Record<string, string[]>;
  done: number;
  total: number;
}

export const useIdentifiers = create<IdentifiersState>(() => ({ byUser: {}, done: 0, total: 0 }));

let loading = false;

function phoneKey(value: string): string | null {
  const digits = value.replace(/[^\d+]/g, '');
  return digits.replace(/\D/g, '').length >= 7 ? `tel:${digits}` : null;
}

function identifierKeys(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((id) => {
    if (typeof id !== 'string') return [];
    if (id.startsWith('tel:')) return phoneKey(id.slice(4)) ?? [];
    if (id.startsWith('mailto:')) return `email:${id.slice(7).toLowerCase()}`;
    if (id.startsWith('email:')) return `email:${id.slice(6).toLowerCase()}`;
    return [];
  });
}

/** Fetches profile identifiers of the bridged people in these DMs, a few at a time. */
export async function loadIdentifiers(client: MatrixClient, rooms: RoomSummary[]) {
  if (loading) return;
  const known = useIdentifiers.getState().byUser;
  const users = [...new Set(rooms.filter((r) => r.bridge && r.dmUserId).map((r) => r.dmUserId!))].filter(
    (u) => !(u in known),
  );
  if (users.length === 0) return;
  loading = true;
  useIdentifiers.setState({ done: 0, total: users.length });
  const queue = [...users];
  const worker = async () => {
    for (let user = queue.shift(); user; user = queue.shift()) {
      let keys: string[] = [];
      try {
        const profile = (await withRateLimit(() => client.getProfileInfo(user!))) as Record<string, unknown>;
        keys = identifierKeys(profile[IDENTIFIERS_FIELD]);
      } catch {
        // No profile (left ghost, federation error): no identifiers.
      }
      useIdentifiers.setState((s) => ({ byUser: { ...s.byUser, [user!]: keys }, done: s.done + 1 }));
    }
  };
  try {
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  } finally {
    loading = false;
  }
}

/** Display name as a match key: no diacritics, case, extra spaces or a trailing "(WhatsApp)". */
function nameKey(name: string): string | null {
  const phone = /^\+?[\d\s().-]{7,}$/.test(name.trim()) ? phoneKey(name) : null;
  if (phone) return phone;
  const clean = name
    .replace(/\s*\([^)]*\)\s*$/, '')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length >= 3 && /\p{L}/u.test(clean) ? `name:${clean}` : null;
}

const reasonOf = (key: string): SuggestionReason =>
  key.startsWith('tel:') ? 'phone' : key.startsWith('email:') ? 'email' : 'name';
const STRENGTH: Record<SuggestionReason, number> = { phone: 2, email: 2, name: 1 };

/**
 * DMs that probably reach the same person: same phone, e-mail or name on at least two
 * networks (or accounts). Skips chats already linked together and hidden suggestions.
 */
export function buildSuggestions(
  rooms: Record<string, RoomSummary>,
  contacts: Contact[],
  dismissed: string[],
  identifiers: Record<string, string[]>,
): Suggestion[] {
  const candidates = Object.values(rooms).filter(canLink);
  const parent = new Map<string, string>();
  const find = (id: string): string => {
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root)!;
    parent.set(id, root);
    return root;
  };
  const owner = new Map<string, string>();
  const reasons = new Map<string, SuggestionReason>();

  for (const r of candidates) parent.set(r.roomId, r.roomId);
  for (const r of candidates) {
    const keys = [nameKey(r.name), ...(r.dmUserId ? (identifiers[r.dmUserId] ?? []) : [])];
    for (const key of keys) {
      if (!key) continue;
      const other = owner.get(key);
      if (!other) {
        owner.set(key, r.roomId);
        continue;
      }
      const a = find(other);
      const b = find(r.roomId);
      const reason = reasonOf(key);
      const best = [reasons.get(a), reasons.get(b), reason]
        .filter((x): x is SuggestionReason => !!x)
        .reduce((x, y) => (STRENGTH[y] > STRENGTH[x] ? y : x));
      if (a !== b) parent.set(b, a);
      reasons.set(a, best);
    }
  }

  const groups = new Map<string, RoomSummary[]>();
  for (const r of candidates) {
    const root = find(r.roomId);
    groups.set(root, [...(groups.get(root) ?? []), r]);
  }

  const hidden = new Set(dismissed);
  const out: Suggestion[] = [];
  for (const [root, members] of groups) {
    if (members.length < 2) continue;
    const sources = new Set(members.map((r) => `${r.bridge?.networkId ?? 'matrix'}:${r.accountId ?? ''}`));
    if (sources.size < 2) continue;
    const linkedTo = new Set(members.map((r) => contactOf(contacts, r.roomId)?.id ?? r.roomId));
    if (linkedTo.size < 2) continue;
    const key = suggestionKey(members.map((r) => r.roomId));
    if (hidden.has(key)) continue;
    out.push({ key, rooms: members.sort((a, b) => b.lastTs - a.lastTs), reason: reasons.get(root) ?? 'name' });
  }
  return out.sort((a, b) => STRENGTH[b.reason] - STRENGTH[a.reason] || b.rooms[0].lastTs - a.rooms[0].lastTs);
}
