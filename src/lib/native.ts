import { invoke } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import type { MatrixClient } from 'matrix-js-sdk';
import { useEffect } from 'react';
import {
  type CustomSoundId,
  isCustomSound,
  playNotificationSound,
  renderNotificationSound,
} from '@/features/notifications/sounds';
import { unreadTotals } from '@/features/shell/room-filters';
import { t } from '@/i18n';
import { useMatrixClient } from '@/matrix/context';
import { thumbnailPath } from '@/matrix/media';
import { useRooms } from '@/matrix/rooms-store';
import { useSettings } from '@/store/settings';
import { useUi } from '@/store/ui';
import { isMac, isTauri, isWindows } from './platform';

/**
 * Desktop integration: media protocol session, dock badge, focus tracking,
 * notifications and external links. Every export degrades gracefully in a
 * plain browser (dev).
 */

const NOTIFICATION_CLICK_WINDOW = 10_000;
const BADGE_THROTTLE = 500;

let focused = typeof document === 'undefined' ? true : document.hasFocus();
let lastNotification: { roomId: string; eventId?: string; at: number } | null = null;
/** macOS .app: notifications go through UNUserNotificationCenter (see notifications.rs). */
let nativeNotifications = false;
let notificationClickHandler = (roomId: string, eventId?: string) => useUi.getState().openRoom(roomId, { eventId });

/** What a click on a message notification opens; set once the Matrix client is around. */
export function setNotificationClickHandler(handler: (roomId: string, eventId?: string) => void): () => void {
  notificationClickHandler = handler;
  return () => {
    if (notificationClickHandler === handler) {
      notificationClickHandler = (roomId, eventId) => useUi.getState().openRoom(roomId, { eventId });
    }
  };
}

/** macOS reports the click itself (`notification-click` from notifications.rs). */
export function listenNotificationClicks(): () => void {
  if (!isTauri) return () => {};
  let unlisten: (() => void) | undefined;
  let disposed = false;
  void import('@tauri-apps/api/event').then(({ listen }) =>
    listen<{ roomId: string; eventId?: string }>('notification-click', ({ payload }) => {
      lastNotification = null;
      notificationClickHandler(payload.roomId, payload.eventId ?? undefined);
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    }),
  );
  return () => {
    disposed = true;
    unlisten?.();
  };
}
let mediaSessionClient: MatrixClient | null = null;

export function isWindowFocused(): boolean {
  return isTauri ? focused : document.hasFocus();
}

function setMediaSession(client: MatrixClient) {
  const accessToken = client.getAccessToken();
  if (!accessToken) return;
  mediaSessionClient = client;
  invoke('set_media_session', { baseUrl: client.baseUrl, accessToken }).catch((err) =>
    console.warn('Nepodařilo se nastavit relaci médií', err),
  );
}

/** The desktop plugin (Windows, Linux, unbundled macOS) has no click callback: focusing the app shortly after a notification counts as a click. */
function onFocusGained() {
  const n = lastNotification;
  lastNotification = null;
  if (n && Date.now() - n.at < NOTIFICATION_CLICK_WINDOW) notificationClickHandler(n.roomId, n.eventId);
}

function externalHref(target: EventTarget | null): string | null {
  // Duck-typed: elements of a chat pop-out come from that window's realm, so `instanceof` fails.
  const el = target as Element | null;
  const anchor = typeof el?.closest === 'function' ? (el.closest('a[href]') as HTMLAnchorElement | null) : null;
  if (!anchor) return null;
  const url = anchor.href;
  if (!/^(https?:|mailto:)/i.test(url)) return null;
  if (url.startsWith(window.location.origin + '/')) return null;
  return url;
}

/** Opens web links clicked inside `doc` (a chat pop-out) in the browser, like in the main window. */
export function interceptExternalLinks(doc: Document): void {
  if (!isTauri) return;
  doc.addEventListener('click', onLinkClick);
  doc.addEventListener('auxclick', onLinkClick);
}

function onLinkClick(e: MouseEvent) {
  // Bubble phase on purpose: components that handle a link themselves (matrix.to
  // permalinks, mentions) call preventDefault first. Rust blocks navigation as a backstop.
  if (e.defaultPrevented || (e.type === 'auxclick' && e.button !== 1)) return;
  const url = externalHref(e.target);
  if (!url) return;
  e.preventDefault();
  void openExternal(url);
}

let badgeTimer: ReturnType<typeof setTimeout> | null = null;
let lastBadge: number | undefined | null = null;
let lastTray = '';
let trayCount = 0;

function unreadCount(): number {
  const rooms = Object.values(useRooms.getState().rooms).filter((r) => !r.isBotRoom);
  return unreadTotals(rooms).highlight;
}

function scheduleBadgeUpdate() {
  if (badgeTimer) return;
  badgeTimer = setTimeout(() => {
    badgeTimer = null;
    const count = unreadCount();
    syncTray(count);
    // The dock badge is macOS/Linux only; Windows would need an overlay icon.
    if (isWindows || (count || undefined) === lastBadge) return;
    lastBadge = count || undefined;
    getCurrentWindow()
      .setBadgeCount(lastBadge)
      .catch(() => {});
  }, BADGE_THROTTLE);
}

function clearBadge() {
  if (badgeTimer) clearTimeout(badgeTimer);
  badgeTimer = null;
  lastBadge = null;
  syncTray(0);
  if (isWindows) return;
  getCurrentWindow()
    .setBadgeCount(undefined)
    .catch(() => {});
}

/** Pushes the tray icon state (on/off, labels, count) to the native side when it changed. */
function syncTray(count = trayCount) {
  trayCount = count;
  const update = {
    enabled: useSettings.getState().trayIcon,
    openLabel: t('app.trayOpen'),
    quitLabel: t('app.trayQuit'),
    tooltip: count > 0 ? t('app.trayTooltipUnread', { count }) : 'Myna',
    count,
  };
  const key = JSON.stringify(update);
  if (key === lastTray) return;
  lastTray = key;
  invoke('update_tray', { update }).catch((err) => console.warn('Tray update failed', err));
}

/** Keeps the tray icon in line with settings (on/off, menu language); call once at the app root. */
export function useTraySync(): void {
  useEffect(() => {
    if (!isTauri) return;
    syncTray();
    return useSettings.subscribe((s, prev) => {
      if (s.trayIcon !== prev.trayIcon || s.language !== prev.language) syncTray();
    });
  }, []);
}

/** Applies the web inspector setting to the main window; call once at the app root. */
export function useWebInspectorSync(): void {
  useEffect(() => {
    if (!isTauri || import.meta.env.DEV) return;
    const apply = (enabled: boolean) =>
      invoke('set_web_inspector', { enabled }).catch((err) => console.warn('Web inspector toggle failed', err));
    apply(useSettings.getState().webInspector);
    return useSettings.subscribe((s, prev) => {
      if (s.webInspector !== prev.webInspector) apply(s.webInspector);
    });
  }, []);
}

/** Launch at login (OS login item). Desktop app only. */
export async function getAutostart(): Promise<boolean> {
  if (!isTauri) return false;
  const { isEnabled } = await import('@tauri-apps/plugin-autostart');
  return isEnabled();
}

export async function setAutostart(enabled: boolean): Promise<void> {
  const { enable, disable } = await import('@tauri-apps/plugin-autostart');
  await (enabled ? enable() : disable());
}

/** Call once inside the logged-in app shell. */
export function useNativeIntegration(): void {
  const client = useMatrixClient();

  // Media URLs render immediately, so hand over the session during render rather
  // than after the first commit (the Rust side also waits a few seconds).
  if (isTauri && mediaSessionClient !== client) setMediaSession(client);

  useEffect(() => {
    if (!isTauri) return;
    if (mediaSessionClient !== client) setMediaSession(client);
    return () => {
      mediaSessionClient = null;
      invoke('clear_media_session').catch(() => {});
    };
  }, [client]);

  useEffect(() => {
    if (!isTauri) {
      const onFocus = () => onFocusGained();
      window.addEventListener('focus', onFocus);
      return () => window.removeEventListener('focus', onFocus);
    }
    const win = getCurrentWindow();
    let disposed = false;
    let unlisten: (() => void) | undefined;
    win
      .isFocused()
      .then((value) => {
        if (!disposed) focused = value;
      })
      .catch(() => {});
    win
      .onFocusChanged(({ payload }) => {
        const gained = payload && !focused;
        focused = payload;
        if (gained) onFocusGained();
      })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    if (!isTauri) return;
    scheduleBadgeUpdate();
    const unsubscribe = useRooms.subscribe((s, prev) => {
      if (s.rooms !== prev.rooms) scheduleBadgeUpdate();
    });
    return () => {
      unsubscribe();
      clearBadge();
    };
  }, []);

  useEffect(() => {
    if (!isTauri) return;
    document.addEventListener('click', onLinkClick);
    document.addEventListener('auxclick', onLinkClick);
    return () => {
      document.removeEventListener('click', onLinkClick);
      document.removeEventListener('auxclick', onLinkClick);
    };
  }, []);
}

let permission: Promise<boolean> | null = null;

/** Asks the OS (or browser) for notification permission; cached after the first answer. */
export function requestNotificationPermission(): Promise<boolean> {
  if (!permission) {
    permission = (async () => {
      if (isTauri) {
        // macOS .app: UNUserNotificationCenter (shows the system prompt). null = plugin path.
        const native = await invoke<boolean | null>('notification_permission');
        nativeNotifications = native !== null;
        if (native !== null) return native;
        const { isPermissionGranted, requestPermission } = await import('@tauri-apps/plugin-notification');
        if (await isPermissionGranted()) return true;
        return (await requestPermission()) === 'granted';
      }
      if (typeof Notification === 'undefined') return false;
      if (Notification.permission === 'granted') return true;
      if (Notification.permission === 'denied') return false;
      return (await Notification.requestPermission()) === 'granted';
    })().catch(() => false);
    // A refusal may be reversed in system settings; ask again next time.
    void permission.then((granted) => {
      if (!granted) permission = null;
    });
  }
  return permission;
}

function soundName(): string {
  if (isMac) return 'NSUserNotificationDefaultSoundName';
  if (isWindows) return 'Default';
  return 'message-new-instant';
}

const installedSounds = new Map<string, Promise<boolean>>();

/** Renders the custom sound for macOS to play with the notification; `null` = play it in the app. */
async function notificationSoundFile(id: CustomSoundId, volume: number): Promise<string | null> {
  if (!nativeNotifications) return null;
  const name = `myna-${id}-${Math.round(volume)}.wav`;
  let installed = installedSounds.get(name);
  if (!installed) {
    installed = (async () => {
      const wav = await renderNotificationSound(id, volume);
      if (!wav) return false;
      return invoke<boolean>('install_notification_sound', wav, { headers: { 'x-name': name } });
    })().catch((err) => {
      console.warn('Zvuk notifikace se nepodařilo připravit', err);
      return false;
    });
    installedSounds.set(name, installed);
  }
  return (await installed) ? name : null;
}

/** `media://` path of the chat avatar; the native side reads it from the media cache. */
function notificationImage(mxc: string | undefined): string | undefined {
  const thumb = mxc ? thumbnailPath(mxc, 80) : null;
  if (!thumb) return undefined;
  return `${thumb.path}?${new URLSearchParams(Object.entries(thumb.query).map(([k, v]) => [k, String(v)]))}`;
}

/** Message author; on macOS their avatar replaces the app icon (communication notification). */
export interface NotificationSender {
  id: string;
  name: string;
  avatarMxc?: string;
  /** Group chat name; `undefined` in DMs. */
  conversation?: string;
}

export async function showNotification(o: {
  title: string;
  body: string;
  /** Chat to open on click; `undefined` = just bring the app forward. */
  roomId?: string;
  /** Event to jump to when the notification is clicked. */
  eventId?: string;
  sound: boolean;
  /** Chat picture shown beside the text (macOS desktop app). */
  avatarMxc?: string;
  sender?: NotificationSender;
}): Promise<void> {
  if (!(await requestNotificationPermission())) return;
  // Custom sounds ride along with the macOS notification, so Focus mutes them. Elsewhere
  // they play in the app and the OS notification itself stays silent.
  const { soundId, soundVolume } = useSettings.getState().notifications;
  const custom = o.sound && isCustomSound(soundId);
  const soundFile = custom ? await notificationSoundFile(soundId, soundVolume) : null;
  const systemSound = o.sound && (!custom || !!soundFile);
  if (custom && !soundFile) void playNotificationSound(soundId, soundVolume).catch(() => undefined);
  if (isTauri) {
    const sent = await invoke<boolean>('native_notify', {
      title: o.title,
      body: o.body,
      sound: systemSound,
      soundFile,
      group: o.roomId,
      eventId: o.eventId,
      image: notificationImage(o.avatarMxc),
      sender: o.sender && {
        id: o.sender.id,
        name: o.sender.name,
        image: notificationImage(o.sender.avatarMxc),
        conversation: o.sender.conversation,
      },
    }).catch(() => false);
    if (!sent) {
      const { sendNotification } = await import('@tauri-apps/plugin-notification');
      sendNotification({ title: o.title, body: o.body, sound: systemSound ? soundName() : undefined });
    }
    const { roomId } = o;
    lastNotification =
      sent || isWindowFocused() || !roomId ? null : { roomId, eventId: o.eventId, at: Date.now() };
    return;
  }
  const n = new Notification(o.title, { body: o.body, silent: !systemSound, tag: o.roomId });
  n.onclick = () => {
    window.focus();
    if (o.roomId) notificationClickHandler(o.roomId, o.eventId);
    n.close();
  };
}

export async function openExternal(url: string): Promise<void> {
  if (isTauri) {
    const { openUrl } = await import('@tauri-apps/plugin-opener');
    await openUrl(url);
    return;
  }
  window.open(url, '_blank', 'noopener');
}

/** Voice message transcripts run on-device through the macOS Speech framework. */
export const transcriptionSupported = isTauri && isMac;

/**
 * Transcribes an audio file on-device (macOS 26+). Rejects with a code:
 * `unsupported-os`, `unsupported-locale` or `failed: <reason>`.
 */
export function transcribeAudio(bytes: ArrayBuffer, mimetype: string | undefined, locale: string): Promise<string> {
  return invoke('transcribe_audio', new Uint8Array(bytes), {
    headers: { 'x-mimetype': mimetype ?? '', 'x-locale': locale },
  });
}

/**
 * Opens the network's login page in a separate window and resolves with the
 * requested cookies once they all exist and `extractJs` (the bridge's page script,
 * if any) has resolved with its values. `null` = the user closed the window.
 */
export async function cookieLogin(o: {
  url: string;
  userAgent?: string;
  cookies: { name: string; domain?: string }[];
  extractJs?: string;
  title: string;
}): Promise<{ cookies: Record<string, string>; extracted: Record<string, string> } | null> {
  if (!isTauri) return null;
  return invoke('open_cookie_login', {
    url: o.url,
    userAgent: o.userAgent ?? null,
    cookies: o.cookies,
    extractJs: o.extractJs ?? null,
    title: o.title,
  });
}

export type McpSignIn =
  | { kind: 'none' }
  | {
      kind: 'oauth';
      access_token: string;
      refresh_token?: string | null;
      expires_in?: number | null;
      token_endpoint: string;
      client_id: string;
      client_secret?: string | null;
      resource: string;
    };

/** OAuth sign-in to a remote MCP server needs the desktop app (loopback redirect). */
export const mcpSignInSupported = isTauri;

/**
 * Signs in to an MCP server in the browser (OAuth with a loopback redirect). Resolves with
 * `{ kind: 'none' }` when the server needs no sign-in. Rejects with `code: detail`, codes:
 * `bad_url`, `network`, `not_mcp`, `no_oauth`, `no_registration`, `browser`, `cancelled`,
 * `timeout`, `denied`, `token`.
 */
export function mcpSignIn(serverUrl: string, page: { title: string; text: string }): Promise<McpSignIn> {
  return invoke('mcp_oauth', { serverUrl, pageTitle: page.title, pageText: page.text });
}

export function cancelMcpSignIn() {
  if (isTauri) void invoke('mcp_oauth_cancel').catch(() => {});
}

/**
 * Google / Microsoft / Slack sign-in for the agent service (src-tauri/src/account_oauth.rs): starts
 * the loopback listener and returns its redirect URI. `host` is the one the provider has
 * registered; `port` the one port it accepts (Slack), else a free one.
 */
export function accountSignInListen(host: '127.0.0.1' | 'localhost', port?: number): Promise<string> {
  return invoke('account_oauth_listen', { host, port: port ?? null });
}

/**
 * Opens the service's authorization URL in the browser and resolves with the code from the
 * redirect. Rejects with `code: detail` like `mcpSignIn` (`bad_url`, `browser`, `cancelled`,
 * `timeout`, `denied`, `network`).
 */
export function accountSignInWait(authUrl: string, state: string, page: { title: string; text: string }): Promise<string> {
  return invoke('account_oauth_wait', { authUrl, state, pageTitle: page.title, pageText: page.text });
}

export function cancelAccountSignIn() {
  if (isTauri) void invoke('account_oauth_cancel').catch(() => {});
}

let summaryStatus: Promise<boolean> | null = null;

/**
 * Whether this Mac can summarize on-device (macOS 26+); checked once per launch. Apple
 * Intelligence may still be off: `summarizeMessages` then rejects with `unavailable`.
 */
export function summariesSupported(): Promise<boolean> {
  if (!isTauri || !isMac) return Promise.resolve(false);
  summaryStatus ??= invoke<string>('summary_status')
    .then((status) => status !== 'unsupported-os')
    .catch(() => false);
  return summaryStatus;
}

/**
 * Summarizes chat lines on-device. Rejects with a code: `unsupported-os`,
 * `unavailable`, `unsupported-locale` or `failed: <reason>`.
 */
export function summarizeMessages(instructions: string, transcript: string): Promise<string> {
  return invoke('summarize_messages', { instructions, transcript });
}
