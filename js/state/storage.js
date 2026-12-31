/**
 * PeerDrop v2.0 — Safe localStorage Wrapper (never crashes startup)
 */
import { STORAGE_KEYS } from '../config.js';
import { validateIceServer } from '../utils/sanitize.js';

function getStorage() {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function readKey(key, fallback = null) {
  const ls = getStorage();
  if (!ls) return fallback;
  try {
    const v = ls.getItem(key);
    return v === null ? fallback : v;
  } catch {
    return fallback;
  }
}

export function writeKey(key, value) {
  const ls = getStorage();
  if (!ls) return false;
  try {
    if (value === null || value === undefined || value === '') {
      ls.removeItem(key);
    } else {
      ls.setItem(key, String(value));
    }
    return true;
  } catch {
    return false;
  }
}

export function removeKey(key) {
  const ls = getStorage();
  if (!ls) return;
  try {
    ls.removeItem(key);
  } catch {
    // ignore storage errors
  }
}

export function loadConnectionSettings() {
  const raw = readKey(STORAGE_KEYS.settings, null);
  const defaults = {
    brokerHost: '',
    brokerPort: '',
    brokerPath: '/peerjs',
    brokerKey: 'peerjs',
    brokerSecure: true,
    turnUrl: '',
    turnUser: '',
    turnPass: ''
  };
  if (!raw) return defaults;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return defaults;
    return {
      brokerHost: typeof parsed.brokerHost === 'string' ? parsed.brokerHost.trim().slice(0, 253) : '',
      brokerPort: typeof parsed.brokerPort === 'string' ? parsed.brokerPort.trim().slice(0, 5) : '',
      brokerPath: typeof parsed.brokerPath === 'string' ? parsed.brokerPath.trim().slice(0, 64) || '/peerjs' : '/peerjs',
      brokerKey: typeof parsed.brokerKey === 'string' ? parsed.brokerKey.trim().slice(0, 64) || 'peerjs' : 'peerjs',
      brokerSecure: parsed.brokerSecure !== false,
      turnUrl: typeof parsed.turnUrl === 'string' ? parsed.turnUrl.trim().slice(0, 256) : '',
      turnUser: typeof parsed.turnUser === 'string' ? parsed.turnUser.trim().slice(0, 256) : '',
      turnPass: typeof parsed.turnPass === 'string' ? parsed.turnPass.trim().slice(0, 256) : ''
    };
  } catch {
    return defaults;
  }
}

export function saveConnectionSettings(settings) {
  return writeKey(STORAGE_KEYS.settings, JSON.stringify(settings));
}

export function getCustomTurnServer(settings) {
  if (!settings?.turnUrl) return null;
  return validateIceServer({
    urls: settings.turnUrl,
    username: settings.turnUser || undefined,
    credential: settings.turnPass || undefined
  });
}
