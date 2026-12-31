/**
 * PeerDrop v2.0 — Optional Web Crypto AES-256-GCM E2EE (Key lives ONLY in URL #fragment)
 */

const BASE64URL_RE = /^[A-Za-z0-9_-]{43,44}$/;

function bytesToBase64Url(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(str) {
  const pad = '='.repeat((4 - (str.length % 4)) % 4);
  const bin = atob(str.replace(/-/g, '+').replace(/_/g, '/') + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function isCryptoAvailable() {
  return Boolean(globalThis.crypto && globalThis.crypto.subtle);
}

export async function generateRoomKey() {
  const raw = new Uint8Array(32);
  crypto.getRandomValues(raw);
  const key = await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const b64 = bytesToBase64Url(raw);
  const fingerprint = await computeKeyFingerprint(raw);
  return { key, b64, fingerprint };
}

export async function importRoomKey(b64) {
  if (!b64 || !BASE64URL_RE.test(b64)) return null;
  try {
    const raw = base64UrlToBytes(b64);
    if (raw.byteLength !== 32) return null;
    const key = await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const fingerprint = await computeKeyFingerprint(raw);
    return { key, b64, fingerprint };
  } catch {
    return null;
  }
}

export async function computeKeyFingerprint(rawBytes) {
  const digest = await crypto.subtle.digest('SHA-256', rawBytes);
  const hex = Array.from(new Uint8Array(digest).slice(0, 4), b => b.toString(16).padStart(2, '0')).join('');
  return hex.toUpperCase().match(/.{2}/g).join(':');
}

export async function encryptBytes(key, plaintextBytes) {
  const iv = new Uint8Array(12);
  crypto.getRandomValues(iv);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintextBytes);
  const out = new Uint8Array(12 + ct.byteLength);
  out.set(iv, 0);
  out.set(new Uint8Array(ct), 12);
  return out;
}

export async function decryptBytes(key, payloadBytes) {
  if (payloadBytes.byteLength < 28) throw new Error('Ciphertext too short');
  const iv = payloadBytes.subarray(0, 12);
  const ct = payloadBytes.subarray(12);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
  return new Uint8Array(pt);
}

export async function encryptJson(key, obj) {
  const bytes = new TextEncoder().encode(JSON.stringify(obj));
  const encrypted = await encryptBytes(key, bytes);
  return { __e2ee: true, p: bytesToBase64Url(encrypted) };
}

export async function decryptJson(key, envelope) {
  if (!envelope || envelope.__e2ee !== true || typeof envelope.p !== 'string') {
    throw new Error('Invalid E2EE envelope');
  }
  const bytes = base64UrlToBytes(envelope.p);
  const pt = await decryptBytes(key, bytes);
  return JSON.parse(new TextDecoder().decode(pt));
}

/**
 * Pure-JS incremental CRC32 for streaming ZIP & fast checks (also used in tests).
 */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

export function crc32Update(crc, bytes) {
  let c = (crc ^ 0xFFFFFFFF) >>> 0;
  for (let i = 0; i < bytes.length; i++) {
    c = (CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8)) >>> 0;
  }
  return (c ^ 0xFFFFFFFF) >>> 0;
}

export async function sha256Hex(blobOrBytes) {
  const buf = blobOrBytes instanceof Blob ? await blobOrBytes.arrayBuffer() : blobOrBytes;
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

export const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
