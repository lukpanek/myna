import { getLocale, t } from '@/i18n';
import type { RoomSummary } from '@/matrix/rooms-store';
import type { ListDensity, NetworkListLayout, Settings } from '@/store/settings';
import type { SidebarTab, View } from '@/store/ui';

/** Rooms belonging to the rail selection, before sectioning. */
export function roomsForView(
  rooms: Record<string, RoomSummary>,
  view: View,
  accountId: string | null | undefined,
): RoomSummary[] {
  const all = Object.values(rooms).filter((r) => !r.isBotRoom);
  switch (view.kind) {
    case 'all':
      return all;
    case 'matrix':
      return all.filter((r) => !r.bridge);
    case 'network':
      return all.filter(
        (r) => r.bridge?.networkId === view.networkId && (!accountId || !r.accountId || r.accountId === accountId),
      );
    case 'space':
      return all.filter((r) => r.spaceIds.includes(view.spaceId));
  }
}

/** Networks whose sidebar follows Slack: channels by name per workspace, every DM in one section. */
// bridgev2 announces its Beeper bridge type as the protocol id (`slackgo`); legacy bridges said `slack`.
const CHANNEL_NETWORKS = new Set(['slack', 'slackgo']);

/**
 * Group DM of a Slack-like network. mautrix bridgev2 marks them `group_dm`, but channels carry no
 * room type and neither do portals whose `m.bridge` predates room types. Slack channel names never
 * contain spaces or commas, while the bridge names group DMs after their members ("Ana, Petr").
 */
function isGroupDm(r: RoomSummary): boolean {
  if (!r.bridge || !CHANNEL_NETWORKS.has(r.bridge.networkId)) return false;
  return r.bridge.roomType === 'group_dm' || (!r.bridge.roomType && /[\s,]/.test(r.name));
}

/** Channel of a Slack-like network: neither a DM nor a group DM. */
export function isChannel(r: RoomSummary): boolean {
  return !!r.bridge && CHANNEL_NETWORKS.has(r.bridge.networkId) && !r.isDm && !isGroupDm(r);
}

export interface ListLayout {
  groupRooms: boolean;
  showRoomIcons: boolean;
  density: ListDensity;
}

/** Network's own default before the global setting: Slack-like networks are sectioned into DMs and channels. */
export function networkLayoutDefaults(networkId: string): NetworkListLayout {
  return CHANNEL_NETWORKS.has(networkId) ? { groupRooms: true } : {};
}

/** Chat list appearance of a rail view: the network's override, its default, then the global setting. */
export function listLayout(s: Settings, view: View): ListLayout {
  const own = view.kind === 'network' ? { ...networkLayoutDefaults(view.networkId), ...s.networkLayouts[view.networkId] } : {};
  return {
    groupRooms: own.groupRooms ?? s.groupRooms,
    showRoomIcons: own.showRoomIcons ?? s.showRoomIcons,
    density: own.density ?? s.density,
  };
}

/** mautrix-slack prefixes public channels with `#`; private ones have a bare name. */
export function channelName(r: RoomSummary): { name: string; private: boolean } {
  return r.name.startsWith('#') ? { name: r.name.slice(1), private: false } : { name: r.name, private: true };
}

const byChannelName = (a: RoomSummary, b: RoomSummary) =>
  channelName(a).name.localeCompare(channelName(b).name, getLocale());

export interface Section {
  key: string;
  title: string;
  rooms: RoomSummary[];
  defaultCollapsed?: boolean;
}

const byRecent = (a: RoomSummary, b: RoomSummary) => b.lastTs - a.lastTs;
const byTitle = (a: Section, b: Section) => a.title.localeCompare(b.title, getLocale());

export function isRoomUnread(r: RoomSummary): boolean {
  return r.isUnread || r.unreadCount > 0 || r.highlightCount > 0 || r.membership === 'invite';
}

export function isMessageRequest(room: RoomSummary): boolean {
  return room.membership === 'invite' || !!room.bridge?.messageRequest;
}

/**
 * Slack-style sections: invites and message requests first, favourites, then
 * per-subgroup sections (Discord servers, Slack workspaces), direct messages,
 * groups, chats with a pending reminder ("Later") and finally low priority.
 * Every section is sorted by recent activity, except channels of Slack-like
 * networks: those follow direct messages, by name, and their group DMs count as DMs.
 */
export function buildSections(
  rooms: RoomSummary[],
  unreadOnly: boolean,
  groupRooms = true,
  tab: SidebarTab = 'chats',
  /** Room id → time of its pending reminder. */
  later: ReadonlyMap<string, number> = new Map(),
): Section[] {
  const list = rooms
    .filter((r) => isMessageRequest(r) === (tab === 'requests'))
    .filter((r) => tab === 'requests' || !unreadOnly || isRoomUnread(r))
    .sort(byRecent);
  const invites: RoomSummary[] = [];
  const requests: RoomSummary[] = [];
  const favourites: RoomSummary[] = [];
  const dms: RoomSummary[] = [];
  const groups: RoomSummary[] = [];
  const chats: RoomSummary[] = [];
  const low: RoomSummary[] = [];
  const snoozed: RoomSummary[] = [];
  const subgroups = new Map<string, Section>();

  for (const r of list) {
    if (r.membership === 'invite') invites.push(r);
    else if (r.bridge?.messageRequest) requests.push(r);
    else if (later.has(r.roomId)) snoozed.push(r);
    else if (r.favourite) favourites.push(r);
    else if (r.lowPriority) low.push(r);
    else if (!groupRooms) chats.push(r);
    else if (r.isDm || isGroupDm(r)) dms.push(r);
    else if (r.bridge?.group || isChannel(r)) {
      const group = r.bridge!.group;
      const key = `group:${r.bridge!.networkId}:${group?.id ?? ''}`;
      let section = subgroups.get(key);
      if (!section) {
        section = { key, title: group?.name ?? t('shell.sectionChannels'), rooms: [] };
        subgroups.set(key, section);
      }
      section.rooms.push(r);
    } else groups.push(r);
  }

  // Slack lists channels alphabetically; a lone workspace's section is just "Channels".
  const channelSections = [...subgroups.values()].filter((sec) => isChannel(sec.rooms[0]));
  for (const sec of channelSections) sec.rooms.sort(byChannelName);
  if (channelSections.length === 1 && subgroups.size === 1) channelSections[0].title = t('shell.sectionChannels');

  const sections: Section[] = [
    { key: 'invites', title: t('shell.sectionInvites'), rooms: invites },
    { key: 'requests', title: t('shell.sectionRequests'), rooms: requests },
    { key: 'favourites', title: t('shell.sectionFavourites'), rooms: favourites },
    { key: 'chats', title: t('shell.chatsTab'), rooms: chats },
    { key: 'dms', title: t('shell.sectionDms'), rooms: dms },
    ...channelSections.sort(byTitle),
    { key: 'groups', title: t('shell.sectionGroups'), rooms: groups },
    ...[...subgroups.values()].filter((sec) => !channelSections.includes(sec)).sort(byTitle),
    { key: 'later', title: t('shell.sectionLater'), rooms: snoozed.sort((a, b) => later.get(a.roomId)! - later.get(b.roomId)!), defaultCollapsed: true },
    { key: 'low', title: t('shell.sectionLowPriority'), rooms: low, defaultCollapsed: true },
  ];
  return sections.filter((s) => s.rooms.length > 0);
}

export function unreadTotals(rooms: RoomSummary[]): { unread: boolean; highlight: number } {
  let unread = false;
  let highlight = 0;
  for (const r of rooms) {
    if (r.notifyLevel === 'mute') continue;
    if (isRoomUnread(r)) unread = true;
    // DMs count fully, like mentions: every DM message is addressed to you.
    highlight += r.isDm ? r.unreadCount : r.highlightCount;
    if (r.membership === 'invite') highlight += 1;
  }
  return { unread, highlight };
}
