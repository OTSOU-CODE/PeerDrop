/**
 * PeerDrop v2.0 — Sanitization, Filename Safety & Runtime Validators
 */
import {
  DANGEROUS_EXTENSIONS,
  DEFAULT_MAX_FILE_SIZE,
  FILE_ID_REGEX,
  MAX_FILENAME_LENGTH,
  MAX_MIME_LENGTH,
  MAX_NAME_LENGTH,
  MAX_THUMB_BYTES,
  SAFE_THUMB_REGEX
} from '../config.js';

// Bidirectional overrides (trojan source / spoofed extensions) & ASCII/C1 control chars
// eslint-disable-next-line no-control-regex
const CONTROL_AND_BIDI_RE = /[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/g;
const WIN_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

export function escapeHTML(str) {
  if (str == null) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function stripControlAndBidi(str) {
  if (typeof str !== 'string') return '';
  return str.replace(CONTROL_AND_BIDI_RE, '');
}

export function sanitizeDisplayName(raw) {
  if (typeof raw !== 'string') return '';
  const cleaned = stripControlAndBidi(raw).replace(/\s+/g, ' ').trim();
  return Array.from(cleaned).slice(0, MAX_NAME_LENGTH).join('');
}

export function sanitizeFilename(raw) {
  if (typeof raw !== 'string') return 'download';
  let name = stripControlAndBidi(raw)
    .replace(/[/\\:*?"<>|]/g, '_')
    .replace(/^\.+/, '')
    .trim();

  if (!name) name = 'download';
  if (WIN_RESERVED_RE.test(name)) name = '_' + name;

  if (name.length > MAX_FILENAME_LENGTH) {
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 && name.length - dot <= 16 ? name.slice(dot) : '';
    name = name.slice(0, MAX_FILENAME_LENGTH - ext.length) + ext;
  }
  return name;
}

export function isDangerousFile(filename) {
  const safe = sanitizeFilename(filename).toLowerCase();
  return DANGEROUS_EXTENSIONS.some(ext => safe.endsWith(ext));
}

export function validateThumbnail(raw) {
  if (typeof raw !== 'string') return null;
  if (raw.length === 0 || raw.length > MAX_THUMB_BYTES) return null;
  return SAFE_THUMB_REGEX.test(raw) ? raw : null;
}

export function safeUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:' || parsed.protocol === 'mailto:') {
      return parsed.href;
    }
    return null;
  } catch {
    return null;
  }
}

export function validateFileMeta(raw, forcedOwnerId = null, maxBytes = DEFAULT_MAX_FILE_SIZE * 10) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.id !== 'string' || !FILE_ID_REGEX.test(raw.id)) return null;
  if (!Number.isSafeInteger(raw.size) || raw.size < 0 || raw.size > maxBytes) return null;

  const ownerId = forcedOwnerId ?? (typeof raw.ownerId === 'string' && raw.ownerId.length <= 64 ? raw.ownerId : null);
  if (!ownerId) return null;

  const name = sanitizeFilename(raw.name);
  const mime = typeof raw.mime === 'string'
    ? stripControlAndBidi(raw.mime).slice(0, MAX_MIME_LENGTH)
    : 'application/octet-stream';
  const thumbnail = validateThumbnail(raw.thumbnail);
  const createdAt = Number.isFinite(raw.createdAt) ? raw.createdAt : Date.now();
  const sha256 = typeof raw.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(raw.sha256)
    ? raw.sha256.toLowerCase()
    : null;

  return {
    id: raw.id,
    name,
    size: raw.size,
    mime: mime || 'application/octet-stream',
    ownerId,
    thumbnail,
    createdAt,
    sha256
  };
}

export function validateIceServer(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const rawUrls = Array.isArray(entry.urls) ? entry.urls : [entry.urls];
  const urls = rawUrls.filter(u =>
    typeof u === 'string' && /^(stun|turns?):[a-zA-Z0-9._-]+(:\d{1,5})?(\?transport=(udp|tcp))?$/i.test(u.trim())
  ).map(u => u.trim());
  if (urls.length === 0) return null;

  const result = { urls };
  if (typeof entry.username === 'string' && entry.username.length > 0 && entry.username.length <= 256) {
    result.username = entry.username;
  }
  if (typeof entry.credential === 'string' && entry.credential.length > 0 && entry.credential.length <= 256) {
    result.credential = entry.credential;
  }
  return result;
}
