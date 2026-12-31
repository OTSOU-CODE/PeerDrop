/**
 * PeerDrop v2.0 — Centralized State Store & Bounded Ring Buffers
 */
import { MAX_FILES, MAX_MESSAGES, STORAGE_KEYS } from '../config.js';
import { readKey } from './storage.js';
import { sanitizeDisplayName } from '../utils/sanitize.js';

export function createInitialName() {
  const saved = sanitizeDisplayName(readKey(STORAGE_KEYS.name, ''));
  return saved || '';
}

export const state = {
  myId: null,
  myName: createInitialName(),
  role: null, // 'host' | 'guest' | null
  roomCode: null,
  hostId: null,
  epoch: 0,
  e2eeKeyB64: null,
  e2eeCryptoKey: null,
  e2eeFingerprint: null,
  roomLocked: false,
  knockRequired: false,
  leaveInProgress: false,
  hydrated: false,

  // Active connections
  peer: null,
  hostConn: null,
  guestConns: new Map(), // peerId -> { conn, greeted, joinedAt, lastSeen, muted }
  peerStats: new Map(),  // peerId -> { rttMs, relayed }
  pendingKnocks: new Map(), // peerId -> { conn, name, timer }

  // Room data (bounded)
  members: new Map(),     // peerId -> { id, name, isHost, joinedAt, muted }
  mySharedFiles: new Map(), // fileId -> File
  files: new Map(),       // fileId -> FileMeta (bounded MAX_FILES)
  messages: [],           // ChatMsg[] (bounded MAX_MESSAGES)
  msgSeq: 0,
  seenMsgIds: new Set(),  // bounded dedupe
  typingPeers: new Map(), // peerId -> expireTimer
  outbox: [],             // pending chat msgs when reconnecting

  // Transfer tracking
  pendingDownloads: new Map(), // fileId -> { timer, transferId }
  activeTransfers: new Map(),  // transferId -> TransferState
  savedBlobs: new Map(),       // fileId -> { blob, name, url? } (local re-save)
  filePeerStatus: new Map(),   // fileId -> { state, progress, speed, eta, error, transferId }

  // UI state
  unreadChat: 0,
  activeMobileTab: 'files', // 'files' | 'chat' | 'members'
  soundEnabled: readKey(STORAGE_KEYS.sound, '0') === '1',
  notifPreview: readKey(STORAGE_KEYS.notifPreview, '0') === '1',
  notificationsEnabled: false,
  replyingTo: null,
  screenStream: null,
  activeVideoStreams: new Map() // peerId -> MediaStream
};

export function setBoundedFile(meta) {
  if (state.files.has(meta.id)) return false;
  if (state.files.size >= MAX_FILES) {
    const oldestKey = state.files.keys().next().value;
    if (oldestKey && !state.mySharedFiles.has(oldestKey)) {
      state.files.delete(oldestKey);
    }
  }
  state.files.set(meta.id, meta);
  return true;
}

export function pushBoundedMessage(msg) {
  if (state.seenMsgIds.has(msg.msgId)) return false;
  state.seenMsgIds.add(msg.msgId);
  if (state.seenMsgIds.size > 1000) {
    const oldest = state.seenMsgIds.values().next().value;
    state.seenMsgIds.delete(oldest);
  }
  state.messages.push(msg);
  if (state.messages.length > MAX_MESSAGES) {
    state.messages.splice(0, state.messages.length - MAX_MESSAGES);
  }
  return true;
}

export function resetRoomState() {
  state.role = null;
  state.roomCode = null;
  state.hostId = null;
  state.epoch = 0;
  state.e2eeKeyB64 = null;
  state.e2eeCryptoKey = null;
  state.e2eeFingerprint = null;
  state.roomLocked = false;
  state.knockRequired = false;
  state.hydrated = false;

  state.members.clear();
  state.mySharedFiles.clear();
  state.files.clear();
  state.messages.length = 0;
  state.msgSeq = 0;
  state.seenMsgIds.clear();
  state.outbox.length = 0;
  state.peerStats.clear();

  for (const [, t] of state.typingPeers) clearTimeout(t);
  state.typingPeers.clear();

  for (const [, p] of state.pendingDownloads) clearTimeout(p.timer);
  state.pendingDownloads.clear();

  for (const [, k] of state.pendingKnocks) {
    clearTimeout(k.timer);
    try { k.conn.close(); } catch { /* ignore */ }
  }
  state.pendingKnocks.clear();

  for (const [, tr] of state.activeTransfers) {
    try { tr.abort?.abort(); } catch { /* ignore */ }
  }
  state.activeTransfers.clear();

  for (const [, saved] of state.savedBlobs) {
    if (saved.url) {
      try { URL.revokeObjectURL(saved.url); } catch { /* ignore */ }
    }
  }
  state.savedBlobs.clear();
  state.filePeerStatus.clear();

  state.unreadChat = 0;
  state.replyingTo = null;

  if (state.screenStream) {
    state.screenStream.getTracks().forEach(t => t.stop());
    state.screenStream = null;
  }
  for (const [, ms] of state.activeVideoStreams) {
    ms.getTracks().forEach(t => t.stop());
  }
  state.activeVideoStreams.clear();
}

export function getDisplayName() {
  return state.myName || 'Guest';
}

export function hasActiveTransfers() {
  for (const [, tr] of state.activeTransfers) {
    if (tr.state === 'active' || tr.state === 'connecting' || tr.state === 'paused') return true;
  }
  return false;
}
