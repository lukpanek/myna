import type { MatrixClient } from 'matrix-js-sdk';
import { toast } from 'sonner';
import { create } from 'zustand';
import { useLiveAgents } from '@/features/agents/live-store';
import { getLocale, t } from '@/i18n';
import { ControlError, sendControlRequest } from '@/matrix/agents';

/** Writing a profile reads up to a few hundred messages and asks the model once. */
const REFRESH_TIMEOUT_MS = 180_000;

/**
 * Profiles being written on request, by room id. Kept outside any component: the request runs on
 * in the background when the details panel closes or another chat opens, and a toast says when
 * it is done. (The service finishes the profile either way; this only tracks the answer.)
 */
export const usePeopleJobs = create<{ running: string[] }>(() => ({ running: [] }));

export const canGenerateProfiles = () => {
  const { controlRoomId, chatsConnected } = useLiveAgents.getState();
  return !!controlRoomId && chatsConnected;
};

export async function refreshPerson(client: MatrixClient, roomId: string, name: string) {
  const controlRoomId = useLiveAgents.getState().controlRoomId;
  if (!controlRoomId || usePeopleJobs.getState().running.includes(roomId)) return;
  usePeopleJobs.setState((s) => ({ running: [...s.running, roomId] }));
  try {
    await sendControlRequest(client, controlRoomId, { type: 'people_refresh', room_id: roomId, lang: getLocale() }, REFRESH_TIMEOUT_MS);
    toast.success(t('people.updated', { name }));
  } catch (err) {
    const error =
      err instanceof ControlError && err.code === 'timeout'
        ? t('people.timeout')
        : err instanceof Error
          ? err.message
          : String(err);
    toast.error(t('people.failed', { name, error }));
  } finally {
    usePeopleJobs.setState((s) => ({ running: s.running.filter((id) => id !== roomId) }));
  }
}
