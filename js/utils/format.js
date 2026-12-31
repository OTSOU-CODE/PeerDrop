/**
 * PeerDrop v2.0 — Formatting, CSPRNG IDs & Hash Routing Helpers
 */
import { ROOM_CODE_ALPHABET, ROOM_CODE_LENGTH, ROOM_CODE_REGEX } from '../config.js';

const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];

export function fmtBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const k = 1024;
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(k)), BYTE_UNITS.length - 1);
  if (i === 0) return `${Math.round(bytes)} B`;
  return `${(bytes / Math.pow(k, i)).toFixed(i >= 3 ? 2 : 1)} ${BYTE_UNITS[i]}`;
}

export function fmtSpeed(bps) {
  if (!Number.isFinite(bps) || bps <= 0) return '0 B/s';
  if (bps >= 1024 * 1024) return `${(bps / (1024 * 1024)).toFixed(1)} MB/s`;
  if (bps >= 1024) return `${Math.round(bps / 1024)} KB/s`;
  return `${Math.round(bps)} B/s`;
}

export function fmtEta(secs) {
  if (!Number.isFinite(secs) || secs < 0) return '';
  if (secs < 1) return '<1s left';
  const total = Math.round(secs);
  if (total >= 3600) {
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    return `${h}h ${m}m left`;
  }
  if (total >= 60) {
    return `${Math.floor(total / 60)}m ${total % 60}s left`;
  }
  return `${total}s left`;
}

export function fmtTime(ts) {
  try {
    return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

export function fmtRoomCode(code) {
  const clean = normalizeRoomCode(code);
  if (clean.length === 6) return `${clean.slice(0, 3)}-${clean.slice(3)}`;
  if (clean.length === 8) return `${clean.slice(0, 4)}-${clean.slice(4)}`;
  return clean;
}

export function normalizeRoomCode(raw) {
  if (typeof raw !== 'string') return '';
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function isValidRoomCode(code) {
  return ROOM_CODE_REGEX.test(normalizeRoomCode(code));
}

export function generateRoomCode(length = ROOM_CODE_LENGTH) {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = '';
  for (let i = 0; i < length; i++) {
    out += ROOM_CODE_ALPHABET[bytes[i] % ROOM_CODE_ALPHABET.length];
  }
  return out;
}

export function generateId(prefix = 'id') {
  if (typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return `${prefix}_${Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')}`;
}

export function parseLocationHash(hash) {
  const raw = (hash || '').replace(/^#/, '').trim();
  if (!raw) return { action: 'home' };

  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return { action: 'home' };
  }

  if (decoded.toLowerCase() === 'create') {
    return { action: 'create' };
  }

  const [codePart, keyPart] = decoded.split('.');
  const roomCode = normalizeRoomCode(codePart || '');
  if (isValidRoomCode(roomCode)) {
    const key = keyPart && /^[A-Za-z0-9_-]{43,44}$/.test(keyPart) ? keyPart : null;
    return { action: 'join', roomCode, key };
  }

  return { action: 'invalid', raw: decoded };
}

export function getInitials(name) {
  if (typeof name !== 'string') return '?';
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return Array.from(parts[0]).slice(0, 2).join('').toUpperCase();
  return (Array.from(parts[0])[0] + Array.from(parts[parts.length - 1])[0]).toUpperCase();
}

export function utf8ByteLength(str) {
  return new TextEncoder().encode(str).byteLength;
}

export function isLikelyMobile() {
  if (typeof navigator === 'undefined') return false;
  return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '');
}
