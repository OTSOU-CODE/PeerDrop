/**
 * PeerDrop v2.0 — Protocol Validation, Token-Bucket Rate Limiter & Error Classifier
 */
import {
  ALLOWED_REACTIONS,
  MAX_CHAT_UTF8_BYTES,
  MAX_SIGNAL_FRAME_BYTES,
  RATE_LIMITS
} from '../config.js';
import { sanitizeDisplayName, stripControlAndBidi } from '../utils/sanitize.js';
import { utf8ByteLength } from '../utils/format.js';

export const FRAME_CHUNK = 0x01;
export const FRAME_CTRL  = 0x02;

/**
 * Encode a binary data chunk: [1B type=0x01][4B uint32 BE seq][payload]
 */
export function encodeChunkFrame(seq, payloadBytes) {
  const out = new Uint8Array(5 + payloadBytes.byteLength);
  out[0] = FRAME_CHUNK;
  const view = new DataView(out.buffer);
  view.setUint32(1, seq >>> 0, false);
  out.set(payloadBytes, 5);
  return out;
}

/**
 * Encode a JSON control frame: [1B type=0x02][UTF-8 JSON]
 */
export function encodeControlFrame(obj) {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(obj));
  const out = new Uint8Array(1 + jsonBytes.byteLength);
  out[0] = FRAME_CTRL;
  out.set(jsonBytes, 1);
  return out;
}

/**
 * Decode a raw transfer frame into { kind: 'chunk', seq, data } | { kind: 'ctrl', msg } | null
 */
export function decodeTransferFrame(raw) {
  let bytes;
  if (raw instanceof Uint8Array) bytes = raw;
  else if (raw instanceof ArrayBuffer) bytes = new Uint8Array(raw);
  else if (ArrayBuffer.isView(raw)) bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  else return null;

  if (bytes.byteLength < 1) return null;
  const type = bytes[0];
  if (type === FRAME_CHUNK) {
    if (bytes.byteLength < 5) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return { kind: 'chunk', seq: view.getUint32(1, false), data: bytes.subarray(5) };
  }
  if (type === FRAME_CTRL) {
    try {
      const text = new TextDecoder().decode(bytes.subarray(1));
      const msg = JSON.parse(text);
      if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return null;
      return { kind: 'ctrl', msg };
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Validate signaling envelope size and shape.
 */
export function isValidSignalMessage(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
  if (typeof data.type !== 'string' || data.type.length > 32) return false;
  try {
    return utf8ByteLength(JSON.stringify(data)) <= MAX_SIGNAL_FRAME_BYTES;
  } catch {
    return false;
  }
}

export function validateChatText(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = stripControlAndBidi(raw.replace(/\r\n/g, '\n')).trim();
  if (!cleaned) return null;
  if (utf8ByteLength(cleaned) > MAX_CHAT_UTF8_BYTES) return null;
  return cleaned;
}

export function validateReactionEmoji(emoji) {
  return typeof emoji === 'string' && ALLOWED_REACTIONS.includes(emoji);
}

export function validateHelloName(raw) {
  const clean = sanitizeDisplayName(raw);
  return clean.length > 0 ? clean : 'Guest';
}

/**
 * Per-peer sliding token-bucket rate limiter.
 */
export class RateLimiter {
  constructor(limits = RATE_LIMITS) {
    this.limits = limits;
    this.buckets = new Map(); // `${peerId}:${category}` -> { count, resetAt }
  }

  allow(peerId, category = 'default', now = Date.now()) {
    const rule = this.limits[category] || this.limits.default;
    const key = `${peerId}:${category}`;
    let b = this.buckets.get(key);
    if (!b || now >= b.resetAt) {
      b = { count: 0, resetAt: now + rule.windowMs };
      this.buckets.set(key, b);
    }
    if (b.count >= rule.max) return false;
    b.count++;
    return true;
  }

  clearPeer(peerId) {
    const prefix = `${peerId}:`;
    for (const k of this.buckets.keys()) {
      if (k.startsWith(prefix)) this.buckets.delete(k);
    }
  }

  clear() {
    this.buckets.clear();
  }
}

/**
 * Classify PeerJS errors into user-friendly copy and recoverability.
 */
export function classifyPeerError(err) {
  const type = err?.type || 'unknown';
  switch (type) {
    case 'peer-unavailable':
      return { code: type, recoverable: false, returnHome: true, message: 'Room not found or host is offline. Check the code and try again.' };
    case 'unavailable-id':
      return { code: type, recoverable: true, retryId: true, message: 'Room code already in use — generating a fresh code…' };
    case 'network':
      return { code: type, recoverable: true, reconnect: true, message: 'Signaling connection lost. Attempting to reconnect…' };
    case 'server-error':
    case 'socket-error':
    case 'socket-closed':
      return { code: type, recoverable: true, reconnect: true, message: 'Signaling broker unreachable. Retrying…' };
    case 'ssl-unavailable':
      return { code: type, recoverable: false, returnHome: true, message: 'Secure WebRTC requires HTTPS or localhost.' };
    case 'browser-incompatible':
      return { code: type, recoverable: false, returnHome: true, message: 'Your browser does not support WebRTC data channels.' };
    case 'invalid-id':
      return { code: type, recoverable: false, returnHome: true, message: 'Invalid room code format.' };
    case 'invalid-key':
      return { code: type, recoverable: false, returnHome: true, message: 'Invalid signaling server API key (check Settings).' };
    case 'webrtc':
      return { code: type, recoverable: true, message: 'Direct WebRTC connection blocked by NAT/firewall. Try adding a TURN server in Settings.' };
    default:
      return { code: type, recoverable: true, message: err?.message || 'Connection error. Please try again.' };
  }
}
