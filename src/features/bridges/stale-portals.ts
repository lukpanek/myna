import type { MatrixClient, Room } from 'matrix-js-sdk';
import type { NetworkSummary, RoomSummary } from '@/matrix/rooms-store';

/**
 * A portal left behind by an older bridge version. Current bridges tie every portal to a login: in
 * the login's personal space and/or with `fi.mau.receiver` (`RoomSummary.accountId`, the "Account"
 * row in details, which also needs the id to match a current login: old portals carry a receiver in an
 * older format). After an upgrade some old rooms are not migrated, the bridge opens a new room
 * for the same chat and the old one goes quiet. A portal counts as stale only when it belongs to no
 * login and another room of the same bridge bot with a login bridges the same chat.
 */
export interface StalePortal {
  room: RoomSummary;
  /** The room that took over: same remote chat, same puppet or (DMs) the same person's name. */
  replacedBy: RoomSummary;
}

/** Remote id of the bridged chat (`m.bridge` → `channel.id`). */
function channelId(room: Room): string | undefined {
  for (const type of ['m.bridge', 'uk.half-shot.bridge']) {
    const id = room.currentState.getStateEvents(type)[0]?.getContent().channel?.id;
    if (typeof id === 'string' && id) return id;
  }
  return undefined;
}

/** Puppets in a DM portal: joined members other than me and the bridge bot. */
function ghosts(room: Room, me: string, bot: string | undefined): string[] {
  return room
    .getJoinedMembers()
    .map((m) => m.userId)
    .filter((id) => id !== me && id !== bot);
}

const normName = (name: string) => name.normalize('NFC').trim().toLowerCase();

/** The room belongs to one of the current logins (what the "Account" row in details shows). */
function hasLogin(room: RoomSummary, networks: NetworkSummary[]): boolean {
  if (!room.accountId || !room.bridge) return false;
  const network = networks.find((n) => n.id === room.bridge!.networkId);
  return !!network?.accounts.some((a) => a.id === room.accountId);
}

export function findStalePortals(
  client: MatrixClient,
  rooms: Record<string, RoomSummary>,
  networks: NetworkSummary[],
): StalePortal[] {
  const me = client.getUserId() ?? '';
  const joined = Object.values(rooms).filter((r) => r.membership === 'join' && r.bridge?.bridgeBot);
  const modernBots = new Set(joined.filter((r) => hasLogin(r, networks)).map((r) => r.bridge!.bridgeBot!));
  const out: StalePortal[] = [];
  for (const summary of joined) {
    const bot = summary.bridge!.bridgeBot!;
    if (hasLogin(summary, networks) || !modernBots.has(bot)) continue;
    const room = client.getRoom(summary.roomId);
    if (!room) continue;
    const channel = channelId(room);
    const people = summary.isDm ? new Set(ghosts(room, me, bot)) : new Set<string>();
    const name = normName(summary.name);
    let replacedBy: RoomSummary | undefined;
    for (const other of joined) {
      if (other.roomId === summary.roomId || other.bridge?.bridgeBot !== bot || !hasLogin(other, networks)) continue;
      const otherRoom = client.getRoom(other.roomId);
      if (!otherRoom) continue;
      const sameChannel = !!channel && channelId(otherRoom) === channel;
      const samePerson =
        summary.isDm && other.isDm && ghosts(otherRoom, me, bot).some((id) => people.has(id));
      // Old and new bridge versions may name the puppets differently; a DM with the same person's
      // name on the same bridge is the same chat.
      const sameName = summary.isDm && other.isDm && !!name && normName(other.name) === name;
      if ((sameChannel || samePerson || sameName) && (!replacedBy || other.lastTs > replacedBy.lastTs)) replacedBy = other;
    }
    // Only with a newer room for the same chat: a quiet chat without a login alone proves nothing.
    if (replacedBy) out.push({ room: summary, replacedBy });
  }
  return out.sort((a, b) => a.room.lastTs - b.room.lastTs);
}
