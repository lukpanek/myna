import type { MatrixClient } from 'matrix-js-sdk';
import { useAgentsLayout } from '@/features/agents/layout-store';
import { isMessageRequest, roomsForView } from '@/features/shell/room-filters';
import { useRooms } from '@/matrix/rooms-store';
import { useUi, type View } from '@/store/ui';

/**
 * Opens a notification's chat where it lives: its network in the rail (with the
 * account filter cleared if it hides the chat), the right sidebar tab, and the
 * message itself; thread replies open in the thread panel.
 */
export function openNotificationTarget(client: MatrixClient, roomId: string, eventId?: string): void {
  const ui = useUi.getState();
  const { rooms, networks } = useRooms.getState();
  const summary = rooms[roomId];

  // Agent conversations live on the Agents page, not in the chat list.
  if (summary?.isAgentRoom) {
    if (ui.settingsOpen) ui.closeSettings();
    ui.setPage('agents');
    useAgentsLayout.getState().select(roomId);
    return;
  }

  let view: View = ui.view;
  const networkId = summary?.bridge?.networkId;
  if (networkId && networks.some((n) => n.id === networkId)) {
    view = { kind: 'network', networkId };
    const accountId = ui.accountByNetwork[networkId];
    if (accountId && summary.accountId && accountId !== summary.accountId) ui.setAccount(networkId, null);
  } else if (!roomsForView(rooms, ui.view, null).some((r) => r.roomId === roomId)) {
    view = summary?.bridge ? { kind: 'all' } : { kind: 'matrix' };
  }

  if (summary) ui.setSidebarTab(isMessageRequest(summary) ? 'requests' : 'chats');
  if (ui.settingsOpen) ui.closeSettings();

  const event = eventId ? client.getRoom(roomId)?.findEventById(eventId) : undefined;
  const threadRootId = event?.threadRootId && event.threadRootId !== eventId ? event.threadRootId : undefined;
  ui.openRoom(roomId, { eventId: threadRootId ?? eventId, view });
  if (threadRootId) ui.setRightPanel({ kind: 'thread', rootId: threadRootId });
}
