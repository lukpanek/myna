import {
  type IRoomTimelineData,
  KnownMembership,
  type MatrixClient,
  type MatrixEvent,
  MatrixEventEvent,
  type Room,
  RoomEvent,
  SyncState,
} from 'matrix-js-sdk';
import { useEffect } from 'react';
import { agentNotifyLevel, useAgentsLayout } from '@/features/agents/layout-store';
import { t } from '@/i18n';
import {
  isWindowFocused,
  listenNotificationClicks,
  type NotificationSender,
  requestNotificationPermission,
  setNotificationClickHandler,
  showNotification,
} from '@/lib/native';
import { isPopoutFocused } from '@/lib/popout';
import { isBackfill } from '@/matrix/backfill';
import { isOwnGhost } from '@/matrix/bridge';
import { useMatrixClient } from '@/matrix/context';
import { APPROVAL_KEY, type ApprovalContent, isControlRoom, RUN_KEY, STREAMED_KEY, STREAMING_KEY } from '@/matrix/agents';
import { describeEvent, isMessageEvent } from '@/matrix/event-text';
import { getNotifyLevel } from '@/matrix/push-rules';
import { useRooms } from '@/matrix/rooms-store';
import { useSettings } from '@/store/settings';
import { isFullPage, useUi } from '@/store/ui';
import { openNotificationTarget } from './open-target';

/** Older events are catch-up (laptop wakes up, reconnect) and never notify on their own. */
const MAX_AGE_MS = 2 * 60 * 1000;
/** At most one notification per room in this window; later ones are merged. */
const ROOM_GAP_MS = 3000;
/** Events arriving within this window count as one sync batch. */
const BATCH_MS = 400;
/** More qualifying events than this in one batch collapse into a single summary. */
const BURST_LIMIT = 3;
const BODY_MAX = 140;

interface Candidate {
  roomId: string;
  eventId?: string;
  title: string;
  body: string;
  sound: boolean;
  avatarMxc?: string;
  sender?: NotificationSender;
}

export function newMessagesLabel(n: number): string {
  return t('notifications.newMessages', { count: n });
}

function truncate(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** Decides whether an event should notify and builds the notification text. */
function evaluate(client: MatrixClient, event: MatrixEvent, room: Room): Candidate | null {
  if (event.getSender() === client.getUserId()) return null;
  if (!isMessageEvent(event)) return null;
  // Edits never notify, except the one that finishes an agent's streamed reply.
  const streamedReply = event.isRelation('m.replace') && !!event.getContent()[STREAMED_KEY];
  if (event.isRelation('m.replace') && !streamedReply) return null;
  if (event.getTs() < Date.now() - MAX_AGE_MS) return null;
  // History copied in by a bridge, even when its timestamps are recent.
  if (isBackfill(event, room)) return null;
  if (room.getMyMembership() !== KnownMembership.Join) return null;

  const settings = useSettings.getState().notifications;
  if (!settings.enabled) return null;
  if (settings.pausedUntil && settings.pausedUntil > Date.now()) return null;

  const summary = useRooms.getState().rooms[room.roomId];
  if (summary?.isAgentRoom) return evaluateAgent(client, event, room);
  if (streamedReply) return null;
  if (summary?.isBotRoom) return null;
  const isDm = summary?.isDm ?? false;

  const actions = client.getPushActionsForEvent(event);
  const highlight = !!actions?.tweaks?.highlight;
  let level = getNotifyLevel(client, room.roomId);
  if (level === 'default' && summary?.bridge) {
    level = settings.networks[summary.bridge.networkId]?.[isDm ? 'dm' : 'group'] ?? 'default';
  }
  let notify: boolean;
  switch (level) {
    case 'mute':
      notify = false;
      break;
    case 'mentions':
      notify = highlight;
      break;
    case 'all':
    case 'silent':
      notify = true;
      break;
    default:
      notify = !!actions?.notify;
  }
  if (!notify) return null;

  // The user is looking at this chat already.
  if (isWindowFocused() && !isFullPage(useUi.getState().page) && useUi.getState().roomId === room.roomId) {
    return null;
  }
  if (isPopoutFocused(room.roomId)) return null;

  const senderId = event.getSender() ?? '';
  // Sent from the user's own phone through the bridge.
  if (isOwnGhost(senderId, summary?.bridge?.receiver)) return null;
  const senderName = room.getMember(senderId)?.name || event.sender?.name || senderId;
  const roomName = summary?.name ?? room.name;
  let title = isDm ? senderName : `${senderName} · ${roomName}`;
  if (summary?.bridge) title += ` (${summary.bridge.networkName})`;
  const body = settings.showContent ? truncate(describeEvent(event), BODY_MAX) || t('notifications.newMessage') : t('notifications.newMessage');

  const senderAvatar = room.getMember(senderId)?.getMxcAvatarUrl() ?? undefined;
  // Chats without their own picture fall back to the sender's.
  const avatarMxc = summary?.avatarMxc ?? senderAvatar;
  const sender: NotificationSender = {
    id: senderId,
    name: senderName,
    // Bridged DMs often carry the contact's picture on the room only.
    avatarMxc: senderAvatar ?? (isDm ? avatarMxc : undefined),
    conversation: isDm ? undefined : roomName,
  };

  // Silent chats show without sound; mentions there still sound.
  const sound = settings.sound && (level !== 'silent' || highlight);
  return { roomId: room.roomId, eventId: event.getId(), title, body, sound, avatarMxc, sender };
}

/**
 * Agent conversations and workspace rooms: their own level per conversation
 * (all / approvals and mentions / mute); run progress never notifies.
 */
function evaluateAgent(client: MatrixClient, event: MatrixEvent, room: Room): Candidate | null {
  if (isControlRoom(room)) return null;
  const content = event.getContent();
  if (content[RUN_KEY]) return null;
  // Still being written: the edit that finishes it notifies instead.
  if (content[STREAMING_KEY]) return null;
  const finished = event.isRelation('m.replace')
    ? (content['m.new_content'] as { body?: unknown } | undefined)
    : undefined;
  const approval = content[APPROVAL_KEY] as ApprovalContent | undefined;
  if (approval && approval.status && approval.status !== 'pending') return null;

  const level = agentNotifyLevel(room.roomId);
  if (level === 'mute') return null;
  const highlight = !!client.getPushActionsForEvent(event)?.tweaks?.highlight;
  if (level === 'important' && !approval && !highlight) return null;

  // The user is looking at this conversation already.
  const ui = useUi.getState();
  if (isWindowFocused() && ui.page === 'agents' && useAgentsLayout.getState().selectedId === room.roomId) return null;

  const settings = useSettings.getState().notifications;
  const senderId = event.getSender() ?? '';
  const member = room.getMember(senderId);
  const senderName = member?.name || senderId;
  const summary = useRooms.getState().rooms[room.roomId];
  const roomName = summary?.name ?? room.name;
  const direct = room.getJoinedMemberCount() <= 2;
  const title = direct ? senderName : `${senderName} · #${roomName}`;
  const text = approval
    ? t('agents.notifyApproval', { action: approval.summary || approval.tool || '' })
    : finished
      ? truncate(String(finished.body ?? ''), BODY_MAX)
      : truncate(describeEvent(event), BODY_MAX);
  const body = settings.showContent ? text || t('notifications.newMessage') : t('notifications.newMessage');
  const avatarMxc = member?.getMxcAvatarUrl() ?? undefined;
  return {
    roomId: room.roomId,
    // A finished streamed reply opens the reply itself, not the edit.
    eventId: finished ? (event.relationEventId ?? event.getId()) : event.getId(),
    title,
    body,
    sound: settings.sound,
    avatarMxc,
    sender: { id: senderId, name: senderName, avatarMxc, conversation: direct ? undefined : roomName },
  };
}

function show(c: Candidate) {
  const { title, body, roomId, eventId, sound, avatarMxc, sender } = c;
  showNotification({ title, body, roomId, eventId, sound, avatarMxc, sender }).catch((err) =>
    console.warn('Notifikaci se nepodařilo zobrazit', err),
  );
}

interface RoomThrottle {
  lastAt: number;
  pending: number;
  latest: Candidate | null;
  timer: ReturnType<typeof setTimeout> | null;
}

/** Desktop notifications for new messages. Mount once inside the Matrix context. */
export function useDesktopNotifications(): void {
  const client = useMatrixClient();
  const enabled = useSettings((s) => s.notifications.enabled);

  // Ask up front so the macOS prompt doesn't wait for the first message.
  useEffect(() => {
    if (enabled) void requestNotificationPermission();
  }, [enabled]);

  useEffect(() => {
    const restore = setNotificationClickHandler((roomId, eventId) => openNotificationTarget(client, roomId, eventId));
    const unlisten = listenNotificationClicks();
    return () => {
      restore();
      unlisten();
    };
  }, [client]);

  useEffect(() => {
    const handled = new Set<string>();
    const awaitingDecryption = new Set<string>();
    const throttles = new Map<string, RoomThrottle>();
    let batch: Candidate[] = [];
    let batchTimer: ReturnType<typeof setTimeout> | null = null;

    const remember = (eventId: string) => {
      handled.add(eventId);
      if (handled.size > 1000) handled.delete(handled.values().next().value!);
    };

    const showThrottled = (c: Candidate) => {
      const now = Date.now();
      const th = throttles.get(c.roomId);
      if (!th || now - th.lastAt >= ROOM_GAP_MS) {
        show(c);
        throttles.set(c.roomId, { lastAt: now, pending: 0, latest: null, timer: th?.timer ?? null });
        return;
      }
      th.pending += 1;
      th.latest = c;
      th.timer ??= setTimeout(
        () => {
          th.timer = null;
          const latest = th.latest;
          const count = th.pending;
          th.pending = 0;
          th.latest = null;
          th.lastAt = Date.now();
          // Merged: open the chat at its unread marker, not at the last message.
          if (latest) show(count === 1 ? latest : { ...latest, eventId: undefined, body: newMessagesLabel(count) });
        },
        th.lastAt + ROOM_GAP_MS - now,
      );
    };

    const flushBatch = () => {
      batchTimer = null;
      const items = batch;
      batch = [];
      if (items.length <= BURST_LIMIT) {
        items.forEach(showThrottled);
        return;
      }
      // Catch-up burst: one summary instead of a wall of notifications.
      const latest = items[items.length - 1];
      const roomIds = new Set(items.map((i) => i.roomId));
      const sound = items.some((i) => i.sound);
      if (roomIds.size === 1) {
        show({ ...latest, eventId: undefined, body: newMessagesLabel(items.length), sound });
      } else {
        show({
          roomId: latest.roomId,
          title: 'Myna',
          body: t('notifications.newMessagesInChats', { messages: newMessagesLabel(items.length), count: roomIds.size }),
          sound,
        });
      }
      const now = Date.now();
      for (const roomId of roomIds) {
        const th = throttles.get(roomId);
        if (th) th.lastAt = now;
        else throttles.set(roomId, { lastAt: now, pending: 0, latest: null, timer: null });
      }
    };

    const handle = (event: MatrixEvent, room: Room) => {
      const eventId = event.getId();
      if (!eventId || handled.has(eventId)) return;
      // Encrypted: decide only once the content (and thus push rules / mentions) is known.
      if (client.getCrypto() && (event.isBeingDecrypted() || event.shouldAttemptDecryption())) {
        if (awaitingDecryption.has(eventId)) return;
        awaitingDecryption.add(eventId);
        event.once(MatrixEventEvent.Decrypted, () => {
          awaitingDecryption.delete(eventId);
          handle(event, room);
        });
        return;
      }
      remember(eventId);
      const candidate = evaluate(client, event, room);
      if (!candidate) return;
      batch.push(candidate);
      batchTimer ??= setTimeout(flushBatch, BATCH_MS);
    };

    const onTimeline = (
      event: MatrixEvent,
      room: Room | undefined,
      toStartOfTimeline: boolean | undefined,
      removed: boolean,
      data: IRoomTimelineData,
    ) => {
      if (!room || toStartOfTimeline || removed || !data?.liveEvent) return;
      const state = client.getSyncState();
      if (state !== SyncState.Syncing && state !== SyncState.Prepared) return;
      handle(event, room);
    };

    client.on(RoomEvent.Timeline, onTimeline);
    return () => {
      client.off(RoomEvent.Timeline, onTimeline);
      if (batchTimer) clearTimeout(batchTimer);
      for (const th of throttles.values()) if (th.timer) clearTimeout(th.timer);
    };
  }, [client]);
}
