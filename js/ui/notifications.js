/**
 * PeerDrop v2.0 — Privacy-Safe Desktop Notifications & Single TitleFlasher Controller
 */
import { state } from '../state/store.js';

const BASE_TITLE = 'PeerDrop — Direct P2P File Sharing';
let unreadBadge = 0;

export function syncNotifButton(btn) {
  if (!btn) return;
  const supported = 'Notification' in window;
  const granted = supported && Notification.permission === 'granted';
  const denied = supported && Notification.permission === 'denied';
  state.notificationsEnabled = granted && state.notificationsEnabled;
  btn.setAttribute('aria-pressed', state.notificationsEnabled ? 'true' : 'false');
  btn.title = denied
    ? 'Notifications blocked in browser settings'
    : state.notificationsEnabled ? 'Notifications on' : 'Enable notifications';
  btn.setAttribute('aria-label', btn.title);
}

export async function toggleNotifications(btn, toast) {
  if (!('Notification' in window)) {
    toast('Desktop notifications are not supported in this browser.', 'info');
    return;
  }
  if (Notification.permission === 'denied') {
    toast('Notifications are blocked — enable them in your browser site settings.', 'error');
    syncNotifButton(btn);
    return;
  }
  if (state.notificationsEnabled) {
    state.notificationsEnabled = false;
    syncNotifButton(btn);
    toast('Desktop notifications muted.', 'info');
    return;
  }
  if (Notification.permission === 'granted') {
    state.notificationsEnabled = true;
    syncNotifButton(btn);
    toast('Desktop notifications enabled.', 'success');
    return;
  }
  const perm = await Notification.requestPermission();
  state.notificationsEnabled = perm === 'granted';
  syncNotifButton(btn);
  toast(perm === 'granted' ? 'Desktop notifications enabled.' : 'Notification permission declined.', perm === 'granted' ? 'success' : 'info');
}

export function notifyUser(kind, rawName = '') {
  if (!document.hidden) return;
  unreadBadge++;
  document.title = `(${unreadBadge}) ${BASE_TITLE}`;

  if (!state.notificationsEnabled || !('Notification' in window) || Notification.permission !== 'granted') return;
  // Privacy default: do NOT leak sensitive filenames on lock screen unless opted in
  const title = kind === 'chat' ? 'New message in PeerDrop' : 'New file in PeerDrop';
  const body = state.notifPreview && rawName
    ? String(rawName).slice(0, 120)
    : kind === 'chat' ? 'Open your room to view the message.' : 'Open your room to view the shared file.';

  try {
    const n = new Notification(title, {
      body,
      tag: `peerdrop-${kind}`,
      icon: './icons/icon-192.png'
    });
    n.onclick = () => { window.focus(); n.close(); };
  } catch {
    // ignore mobile notification ctor errors
  }
}

export function clearUnreadTitle() {
  unreadBadge = 0;
  document.title = BASE_TITLE;
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) clearUnreadTitle();
});
