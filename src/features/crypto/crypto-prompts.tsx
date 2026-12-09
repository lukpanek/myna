import { CryptoEvent, type VerificationRequest, VerificationPhase } from 'matrix-js-sdk/lib/crypto-api';
import type { MatrixClient } from 'matrix-js-sdk';
import { useEffect } from 'react';
import { toast } from 'sonner';
import { t } from '@/i18n';
import { isWindowFocused, showNotification } from '@/lib/native';
import { useEmitterEvent, useMatrixClient } from '@/matrix/context';
import { setSecretStorageKeyPrompt } from '@/matrix/secret-storage';
import { useSettings } from '@/store/settings';
import { useCryptoUi } from './crypto-store';
import { RecoveryKeyDialog } from './recovery-key-dialog';
import { VerificationDialog } from './verification-dialog';
import { sessionNeedsVerification, VERIFY_TOAST_ID, verifyThisSession } from './verify-session';

/**
 * App-wide encryption UI: the recovery key prompt the SDK calls into, the
 * "verify this session" reminder and incoming emoji verification requests.
 * Mounted once in the shell.
 */
export function CryptoPrompts() {
  const client = useMatrixClient();

  useEffect(() => {
    setSecretStorageKeyPrompt((req) => {
      // A newer request supersedes an unanswered one; the old caller gets null.
      useCryptoUi.getState().keyRequest?.resolve(null);
      useCryptoUi.setState({ keyRequest: req });
    });
    return () => {
      setSecretStorageKeyPrompt(null);
      useCryptoUi.getState().keyRequest?.resolve(null);
      useCryptoUi.setState({ keyRequest: null, verification: null });
    };
  }, []);

  // Reminder toast while this session is unverified; re-checked whenever trust changes.
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const check = () => {
      sessionNeedsVerification(client)
        .then((needed) => {
          if (!alive) return;
          if (!needed) {
            toast.dismiss(VERIFY_TOAST_ID);
            return;
          }
          if (useCryptoUi.getState().verifying) return;
          toast(t('crypto.verifyReminder'), {
            id: VERIFY_TOAST_ID,
            duration: Infinity,
            action: {
              label: t('crypto.verifyAction'),
              onClick: () => {
                void verifyThisSession(client).finally(() => schedule(500));
              },
            },
          });
        })
        .catch(() => undefined);
    };
    const schedule = (ms: number) => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(check, ms);
    };
    // Give the first /keys/query a moment so the toast does not flash for verified sessions.
    schedule(2000);

    const onChange = () => schedule(300);
    client.on(CryptoEvent.KeysChanged, onChange);
    client.on(CryptoEvent.UserTrustStatusChanged, onChange);
    client.on(CryptoEvent.DevicesUpdated, onChange);
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
      client.off(CryptoEvent.KeysChanged, onChange);
      client.off(CryptoEvent.UserTrustStatusChanged, onChange);
      client.off(CryptoEvent.DevicesUpdated, onChange);
      toast.dismiss(VERIFY_TOAST_ID);
    };
  }, [client]);

  useEmitterEvent(client, CryptoEvent.VerificationRequestReceived, (request: VerificationRequest) => {
    const current = useCryptoUi.getState().verification;
    const busy =
      current && current.phase !== VerificationPhase.Done && current.phase !== VerificationPhase.Cancelled;
    if (busy) return;
    useCryptoUi.setState({ verification: request });
    notifyVerificationRequest(client, request);
  });

  return (
    <>
      <RecoveryKeyDialog />
      <VerificationDialog />
    </>
  );
}

/** The request dialog waits in the app; a system notification brings the user to it. */
function notifyVerificationRequest(client: MatrixClient, request: VerificationRequest) {
  if (isWindowFocused() || request.initiatedByMe) return;
  const settings = useSettings.getState().notifications;
  if (!settings.enabled) return;
  const user = client.getUser(request.otherUserId)?.displayName || request.otherUserId;
  const title = request.isSelfVerification
    ? t('crypto.incomingSelfTitle', { device: t('crypto.otherDevice') })
    : t('crypto.incomingUserTitle', { user });
  const body = request.isSelfVerification ? t('crypto.incomingSelf') : t('crypto.incomingUser');
  showNotification({ title, body, sound: settings.sound }).catch((err) =>
    console.warn('Notifikaci se nepodařilo zobrazit', err),
  );
}
