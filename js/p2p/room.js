/**
 * PeerDrop v2.0 — Hybrid Star-Mesh Room Controller
 * Handles host relay, validation, heartbeat, ghost-file eviction, knock-to-join,
 * moderation (kick/mute/lock), chat/typing/reactions, and deterministic host migration.
 */
import {
  CONNECT_TIMEOUT_MS,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_TIMEOUT_MS,
  MAX_PEER_WARN,
  MAX_ROOM_PEERS,
  PROTOCOL_VERSION,
  TYPING_EXPIRE_MS
} from '../config.js';
import {
  getDisplayName,
  pushBoundedMessage,
  setBoundedFile,
  state
} from '../state/store.js';
import {
  generateId
} from '../utils/format.js';
import {
  sanitizeDisplayName,
  validateFileMeta
} from '../utils/sanitize.js';
import {
  decryptJson,
  encryptJson
} from '../features/crypto.js';
import { attachIceMonitor } from './peer.js';
import {
  isValidSignalMessage,
  RateLimiter,
  validateChatText,
  validateHelloName,
  validateReactionEmoji
} from './protocol.js';

export class RoomController {
  constructor(callbacks) {
    this.cb = callbacks; // UI / transfer hooks
    this.limiter = new RateLimiter();
    this.connectTimer = null;
    this.heartbeatTimer = null;
    this.stopIceMonitor = null;
    this.hostIceCleanups = new Map();
    this.hostLastSeen = Date.now();
    this.reconnectingToHost = false;
  }

  clearTimers() {
    if (this.connectTimer) { clearTimeout(this.connectTimer); this.connectTimer = null; }
    if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = null; }
    if (this.stopIceMonitor) { this.stopIceMonitor(); this.stopIceMonitor = null; }
    for (const [, fn] of this.hostIceCleanups) fn();
    this.hostIceCleanups.clear();
    this.limiter.clear();
  }

  async pack(msg) {
    if (state.e2eeCryptoKey) {
      return encryptJson(state.e2eeCryptoKey, msg);
    }
    return msg;
  }

  async unpack(raw) {
    if (state.e2eeCryptoKey) {
      return decryptJson(state.e2eeCryptoKey, raw);
    }
    if (raw && raw.__e2ee === true) {
      throw new Error('Room is encrypted — missing key in invite link.');
    }
    return raw;
  }

  async sendTo(conn, msg) {
    if (!conn || !conn.open) return false;
    try {
      const payload = await this.pack(msg);
      conn.send(payload);
      return true;
    } catch {
      return false;
    }
  }

  async broadcast(msg, excludePeerId = null) {
    const payload = await this.pack(msg);
    for (const [peerId, entry] of state.guestConns) {
      if (peerId === excludePeerId || !entry.greeted || !entry.conn.open) continue;
      try { entry.conn.send(payload); } catch { /* isolate broken peer */ }
    }
  }

  sendToHostOrBroadcast(msg) {
    if (state.role === 'host') {
      this.broadcast(msg);
    } else if (state.hostConn?.open) {
      this.sendTo(state.hostConn, msg);
    } else if (msg.type === 'chat' && state.outbox.length < 20) {
      state.outbox.push(msg);
    }
  }

  // ── Host Setup ─────────────────────────────────────────────────────────────
  initAsHost(roomCode) {
    this.clearTimers();
    state.role = 'host';
    state.roomCode = roomCode;
    state.hostId = state.myId;
    state.epoch = Math.max(state.epoch + 1, 1);
    state.hydrated = true;

    const myEntry = {
      id: state.myId,
      name: getDisplayName(),
      isHost: true,
      joinedAt: Date.now(),
      muted: false
    };
    state.members.set(state.myId, myEntry);

    this.startHostHeartbeat();
    this.cb.onRoomReady?.();
    this.cb.onMembersChanged?.();
  }

  startHostHeartbeat() {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = setInterval(() => {
      const now = Date.now();
      for (const [peerId, entry] of state.guestConns) {
        if (!entry.conn.open || now - entry.lastSeen > HEARTBEAT_TIMEOUT_MS) {
          this.evictGuest(peerId, 'timeout');
          continue;
        }
        this.sendTo(entry.conn, { type: 'ping', ts: now });
      }
    }, HEARTBEAT_INTERVAL_MS);
  }

  handleHostIncomingConnection(conn) {
    if (state.guestConns.size >= MAX_ROOM_PEERS) {
      this.sendTo(conn, { type: 'rejected', reason: 'Room is full.' });
      setTimeout(() => { try { conn.close(); } catch { /* ignore */ } }, 100);
      return;
    }

    const entry = {
      conn,
      greeted: false,
      joinedAt: Date.now(),
      lastSeen: Date.now(),
      muted: false
    };

    const cleanupIce = attachIceMonitor(conn, conn.peer, {
      onStats: (pid, stats) => this.cb.onStatsUpdated?.(pid, stats)
    });
    this.hostIceCleanups.set(conn.peer, cleanupIce);

    conn.on('data', async raw => {
      entry.lastSeen = Date.now();
      let data;
      try {
        data = await this.unpack(raw);
      } catch (err) {
        if (!entry.greeted) {
          try { conn.close(); } catch { /* ignore */ }
        }
        return;
      }
      if (!isValidSignalMessage(data)) return;
      await this.handleHostMessage(conn, entry, data);
    });

    conn.on('error', () => {
      this.evictGuest(conn.peer, 'error');
    });

    conn.on('close', () => {
      this.evictGuest(conn.peer, 'left');
    });
  }

  dedupeName(rawName, peerId) {
    const base = validateHelloName(rawName);
    const taken = new Set();
    for (const [id, m] of state.members) {
      if (id !== peerId) taken.add(m.name.toLowerCase());
    }
    if (!taken.has(base.toLowerCase())) return base;
    let n = 2;
    while (taken.has(`${base} (${n})`.toLowerCase())) n++;
    return `${base} (${n})`;
  }

  async acceptGuestHello(conn, entry, rawName) {
    const name = this.dedupeName(rawName, conn.peer);
    entry.greeted = true;
    entry.lastSeen = Date.now();
    state.guestConns.set(conn.peer, entry);

    const member = { id: conn.peer, name, isHost: false, joinedAt: entry.joinedAt, muted: false };
    state.members.set(conn.peer, member);
    state.epoch++;

    await this.sendRoomState(conn);
    await this.broadcast({ type: 'member_joined', member, epoch: state.epoch }, conn.peer);

    this.pushSystemMessage(`${name} joined the room.`, 'member_joined');
    this.cb.onMembersChanged?.();
    this.cb.onToast?.(`${name} joined the room.`, 'info');
    this.cb.onSound?.('join');

    if (state.members.size > MAX_PEER_WARN) {
      this.cb.onToast?.(`Large room (${state.members.size} members) — host relay may slow down.`, 'info');
    }
  }

  async sendRoomState(conn) {
    // Strip heavy thumbnails from initial sync to stay safely inside SCTP limits
    const lightFiles = Array.from(state.files.values()).map(f => ({
      ...f,
      thumbnail: f.thumbnail && f.thumbnail.length <= 16384 ? f.thumbnail : null
    }));
    await this.sendTo(conn, {
      type: 'room_state',
      v: PROTOCOL_VERSION,
      hostId: state.hostId,
      epoch: state.epoch,
      roomLocked: state.roomLocked,
      members: Array.from(state.members.values()),
      files: lightFiles.slice(-50),
      messages: state.messages.slice(-50)
    });
  }

  async handleHostMessage(conn, entry, data) {
    const peerId = conn.peer;

    if (data.type === 'pong') return;
    if (data.type === 'ping') {
      this.sendTo(conn, { type: 'pong', ts: data.ts });
      return;
    }

    if (data.type === 'hello') {
      if (entry.greeted) return; // prevent hello spam!
      if (state.roomLocked) {
        await this.sendTo(conn, { type: 'rejected', reason: 'This room is locked by the host.' });
        setTimeout(() => { try { conn.close(); } catch { /* ignore */ } }, 100);
        return;
      }
      if (state.knockRequired) {
        const cleanName = validateHelloName(data.name);
        if (state.pendingKnocks.has(peerId)) return;
        const timer = setTimeout(() => {
          this.denyKnock(peerId, 'Approval timed out.');
        }, 60000);
        state.pendingKnocks.set(peerId, { conn, entry, name: cleanName, timer });
        await this.sendTo(conn, { type: 'knock_pending' });
        this.cb.onKnockRequest?.({ peerId, name: cleanName });
        return;
      }
      await this.acceptGuestHello(conn, entry, data.name);
      return;
    }

    if (!entry.greeted) return; // drop all pre-hello messages

    if (data.type === 'leave') {
      this.evictGuest(peerId, 'left');
      return;
    }

    if (data.type === 'announce') {
      if (!this.limiter.allow(peerId, 'announce')) return;
      const meta = validateFileMeta(data.file, peerId); // FORCE ownerId = conn.peer!
      if (!meta || state.files.has(meta.id)) return;
      setBoundedFile(meta);
      state.epoch++;
      this.cb.onFileAdded?.(meta);
      await this.broadcast({ type: 'announce', file: meta, epoch: state.epoch }, peerId);
      this.cb.onSound?.('file');
      return;
    }

    if (data.type === 'unshare') {
      const f = state.files.get(data.fileId);
      if (!f || f.ownerId !== peerId) return;
      state.files.delete(f.id);
      state.epoch++;
      this.cb.onFilesRemoved?.([f.id]);
      await this.broadcast({ type: 'files_removed', fileIds: [f.id], epoch: state.epoch }, peerId);
      return;
    }

    if (data.type === 'request_download') {
      if (!this.limiter.allow(peerId, 'download')) return;
      const file = state.files.get(data.fileId);
      if (!file) {
        await this.sendTo(conn, { type: 'file_unavailable', fileId: data.fileId });
        return;
      }
      // FORCE requesterId = conn.peer (block spoofed amplification!)
      if (file.ownerId === state.myId) {
        this.cb.onPeerWantsFile?.(peerId, file.id);
      } else {
        const ownerEntry = state.guestConns.get(file.ownerId);
        if (!ownerEntry?.conn?.open) {
          await this.sendTo(conn, { type: 'file_unavailable', fileId: file.id });
          return;
        }
        await this.sendTo(ownerEntry.conn, {
          type: 'peer_wants_file',
          fileId: file.id,
          requesterId: peerId
        });
      }
      return;
    }

    if (data.type === 'request_stream') {
      if (!this.limiter.allow(peerId, 'stream')) return;
      const file = state.files.get(data.fileId);
      if (!file) return;
      if (file.ownerId === state.myId) {
        this.cb.onPeerWantsStream?.(peerId, file.id);
      } else {
        const ownerEntry = state.guestConns.get(file.ownerId);
        if (ownerEntry?.conn?.open) {
          await this.sendTo(ownerEntry.conn, {
            type: 'peer_wants_stream',
            fileId: file.id,
            requesterId: peerId
          });
        }
      }
      return;
    }

    if (data.type === 'chat') {
      if (entry.muted || !this.limiter.allow(peerId, 'chat')) return;
      const text = validateChatText(data.text);
      if (!text || typeof data.msgId !== 'string' || data.msgId.length > 64) return;
      const member = state.members.get(peerId);
      const msg = {
        kind: 'user',
        msgId: data.msgId,
        seq: ++state.msgSeq,
        authorId: peerId,
        authorName: member?.name || 'Guest',
        text,
        ts: Date.now(),
        replyTo: this.sanitizeReplyRef(data.replyTo),
        reactions: {},
        edited: false,
        deleted: false
      };
      if (pushBoundedMessage(msg)) {
        this.cb.onMessageAdded?.(msg);
        await this.sendTo(conn, { type: 'chat_ack', msgId: msg.msgId, seq: msg.seq });
        await this.broadcast({ type: 'chat', msg }, peerId);
        this.cb.onSound?.('chat');
      }
      return;
    }

    if (data.type === 'chat_edit') {
      const target = state.messages.find(m => m.msgId === data.msgId && m.kind === 'user');
      if (!target || target.authorId !== peerId || target.deleted) return;
      const text = validateChatText(data.text);
      if (!text) return;
      target.text = text;
      target.edited = true;
      this.cb.onMessageUpdated?.(target);
      await this.broadcast({ type: 'chat_edit', msgId: target.msgId, text }, peerId);
      return;
    }

    if (data.type === 'chat_delete') {
      const target = state.messages.find(m => m.msgId === data.msgId && m.kind === 'user');
      if (!target || target.authorId !== peerId || target.deleted) return;
      target.text = '';
      target.deleted = true;
      this.cb.onMessageUpdated?.(target);
      await this.broadcast({ type: 'chat_delete', msgId: target.msgId }, peerId);
      return;
    }

    if (data.type === 'chat_react') {
      if (!this.limiter.allow(peerId, 'reaction')) return;
      if (!validateReactionEmoji(data.emoji)) return;
      const target = state.messages.find(m => m.msgId === data.msgId && m.kind === 'user' && !m.deleted);
      if (!target) return;
      this.toggleReactionLocal(target, data.emoji, peerId);
      this.cb.onMessageUpdated?.(target);
      await this.broadcast({ type: 'chat_react', msgId: target.msgId, emoji: data.emoji, peerId }, peerId);
      return;
    }

    if (data.type === 'typing') {
      if (!this.limiter.allow(peerId, 'typing')) return;
      const active = Boolean(data.active);
      this.setPeerTyping(peerId, active);
      await this.broadcast({ type: 'typing', peerId, active }, peerId);
    }
  }

  approveKnock(peerId) {
    const k = state.pendingKnocks.get(peerId);
    if (!k) return;
    clearTimeout(k.timer);
    state.pendingKnocks.delete(peerId);
    this.acceptGuestHello(k.conn, k.entry, k.name);
  }

  denyKnock(peerId, reason = 'Join request declined by host.') {
    const k = state.pendingKnocks.get(peerId);
    if (!k) return;
    clearTimeout(k.timer);
    state.pendingKnocks.delete(peerId);
    this.sendTo(k.conn, { type: 'rejected', reason });
    setTimeout(() => { try { k.conn.close(); } catch { /* ignore */ } }, 100);
  }

  kickMember(peerId) {
    if (state.role !== 'host' || peerId === state.myId) return;
    const entry = state.guestConns.get(peerId);
    if (!entry) return;
    this.sendTo(entry.conn, { type: 'kicked', reason: 'Removed by room host.' });
    setTimeout(() => this.evictGuest(peerId, 'kicked'), 120);
  }

  toggleMuteMember(peerId) {
    if (state.role !== 'host' || peerId === state.myId) return;
    const entry = state.guestConns.get(peerId);
    const member = state.members.get(peerId);
    if (!entry || !member) return;
    entry.muted = !entry.muted;
    member.muted = entry.muted;
    this.broadcast({ type: 'member_muted', peerId, muted: entry.muted });
    this.cb.onMembersChanged?.();
  }

  setRoomLocked(locked) {
    if (state.role !== 'host') return;
    state.roomLocked = Boolean(locked);
    this.broadcast({ type: 'room_locked', locked: state.roomLocked });
    this.cb.onRoomFlagsChanged?.();
  }

  setKnockRequired(req) {
    if (state.role !== 'host') return;
    state.knockRequired = Boolean(req);
    this.cb.onRoomFlagsChanged?.();
  }

  evictGuest(peerId, reason = 'left') {
    const pending = state.pendingKnocks.get(peerId);
    if (pending) {
      clearTimeout(pending.timer);
      state.pendingKnocks.delete(peerId);
    }

    const cleanupIce = this.hostIceCleanups.get(peerId);
    if (cleanupIce) { cleanupIce(); this.hostIceCleanups.delete(peerId); }

    const entry = state.guestConns.get(peerId);
    if (entry) {
      state.guestConns.delete(peerId);
      try { entry.conn.close(); } catch { /* ignore */ }
    }

    this.limiter.clearPeer(peerId);
    state.peerStats.delete(peerId);
    this.setPeerTyping(peerId, false);

    const member = state.members.get(peerId);
    if (!member) return;

    state.members.delete(peerId);
    state.epoch++;

    // Remove ghost files owned by departed peer
    const removedIds = [];
    for (const [fid, meta] of state.files) {
      if (meta.ownerId === peerId) {
        state.files.delete(fid);
        removedIds.push(fid);
      }
    }

    if (removedIds.length > 0) {
      this.cb.onFilesRemoved?.(removedIds);
      this.broadcast({ type: 'files_removed', fileIds: removedIds, epoch: state.epoch });
    }

    this.broadcast({ type: 'member_left', id: peerId, epoch: state.epoch });
    const verb = reason === 'kicked' ? 'was removed from' : reason === 'timeout' ? 'timed out from' : 'left';
    this.pushSystemMessage(`${member.name} ${verb} the room.`, 'member_left');
    this.cb.onMembersChanged?.();
    this.cb.onToast?.(`${member.name} ${verb} the room.`, 'info');
  }

  // ── Guest Setup ────────────────────────────────────────────────────────────
  connectToHost(targetHostId, { isMigration = false } = {}) {
    if (this.connectTimer) clearTimeout(this.connectTimer);
    if (this.stopIceMonitor) { this.stopIceMonitor(); this.stopIceMonitor = null; }

    state.role = 'guest';
    state.roomCode = targetHostId;
    state.hostId = targetHostId;

    const conn = state.peer.connect(targetHostId, { reliable: true, serialization: 'json' });
    if (!conn) {
      this.cb.onJoinFailed?.('Failed to create signaling connection.');
      return;
    }
    state.hostConn = conn;

    this.stopIceMonitor = attachIceMonitor(conn, targetHostId, {
      onStats: (pid, stats) => this.cb.onStatsUpdated?.(pid, stats)
    });

    this.connectTimer = setTimeout(() => {
      if (state.hostConn === conn && !conn.open) {
        try { conn.close(); } catch { /* ignore */ }
        this.cb.onJoinFailed?.('Connection timed out. Check the room code or add a TURN server in Settings.');
      }
    }, CONNECT_TIMEOUT_MS);

    conn.on('open', async () => {
      if (this.connectTimer) { clearTimeout(this.connectTimer); this.connectTimer = null; }
      this.hostLastSeen = Date.now();
      this.reconnectingToHost = false;
      this.cb.onRoomReady?.();
      await this.sendTo(conn, { type: 'hello', v: PROTOCOL_VERSION, name: getDisplayName() });
      // Flush any queued offline chat messages
      if (!isMigration && state.outbox.length > 0) {
        const queued = state.outbox.splice(0, state.outbox.length);
        for (const q of queued) await this.sendTo(conn, q);
      }
    });

    conn.on('data', async raw => {
      this.hostLastSeen = Date.now();
      let data;
      try {
        data = await this.unpack(raw);
      } catch (err) {
        this.cb.onJoinFailed?.(err.message || 'Unable to decrypt room messages. Check the invite link.');
        try { conn.close(); } catch { /* ignore */ }
        return;
      }
      if (!isValidSignalMessage(data)) return;
      await this.handleGuestMessage(conn, data);
    });

    conn.on('error', () => {
      if (this.connectTimer) { clearTimeout(this.connectTimer); this.connectTimer = null; }
      if (!state.hydrated) {
        this.cb.onJoinFailed?.('Could not connect to room host.');
      }
    });

    conn.on('close', () => {
      if (this.connectTimer) { clearTimeout(this.connectTimer); this.connectTimer = null; }
      if (state.leaveInProgress) return;
      if (!state.hydrated) {
        this.cb.onJoinFailed?.('Host closed connection before joining.');
        return;
      }
      this.handleHostDisconnected();
    });
  }

  async handleGuestMessage(conn, data) {
    if (data.type === 'ping') {
      this.sendTo(conn, { type: 'pong', ts: data.ts });
      return;
    }

    if (data.type === 'knock_pending') {
      this.cb.onKnockWaiting?.();
      return;
    }

    if (data.type === 'rejected' || data.type === 'kicked') {
      state.leaveInProgress = true;
      this.cb.onJoinFailed?.(data.reason || 'Disconnected by host.');
      return;
    }

    if (data.type === 'room_state') {
      state.hostId = data.hostId || state.hostId;
      state.epoch = Number.isInteger(data.epoch) ? data.epoch : 0;
      state.roomLocked = Boolean(data.roomLocked);
      state.members.clear();
      if (Array.isArray(data.members)) {
        for (const m of data.members) {
          if (m && typeof m.id === 'string') {
            state.members.set(m.id, {
              id: m.id,
              name: sanitizeDisplayName(m.name) || 'Guest',
              isHost: m.id === state.hostId,
              joinedAt: Number.isFinite(m.joinedAt) ? m.joinedAt : Date.now(),
              muted: Boolean(m.muted)
            });
          }
        }
      }
      // Clear stale file list before hydrating fresh room_state
      state.files.clear();
      this.cb.onFeedReset?.();
      if (Array.isArray(data.files)) {
        for (const rawFile of data.files) {
          const meta = validateFileMeta(rawFile);
          if (meta) {
            setBoundedFile(meta);
            this.cb.onFileAdded?.(meta, { silent: true });
          }
        }
      }
      state.messages.length = 0;
      state.seenMsgIds.clear();
      if (Array.isArray(data.messages)) {
        for (const m of data.messages) {
          if (m && typeof m.msgId === 'string') {
            pushBoundedMessage(m);
            if (Number.isInteger(m.seq) && m.seq > state.msgSeq) state.msgSeq = m.seq;
          }
        }
      }
      state.hydrated = true;
      this.cb.onMessagesReset?.();
      this.cb.onMembersChanged?.();
      this.cb.onRoomFlagsChanged?.();
      this.cb.onToast?.('Joined room.', 'success');
      this.cb.onSound?.('join');
      return;
    }

    if (data.type === 'member_joined' && data.member && typeof data.member.id === 'string') {
      const name = sanitizeDisplayName(data.member.name) || 'Guest';
      state.members.set(data.member.id, {
        id: data.member.id,
        name,
        isHost: data.member.id === state.hostId,
        joinedAt: Number.isFinite(data.member.joinedAt) ? data.member.joinedAt : Date.now(),
        muted: false
      });
      this.pushSystemMessage(`${name} joined the room.`, 'member_joined');
      this.cb.onMembersChanged?.();
      if (data.member.id !== state.myId) {
        this.cb.onToast?.(`${name} joined.`, 'info');
        this.cb.onSound?.('join');
      }
      return;
    }

    if (data.type === 'member_left' && typeof data.id === 'string') {
      const mem = state.members.get(data.id);
      state.members.delete(data.id);
      this.setPeerTyping(data.id, false);
      if (mem) {
        this.pushSystemMessage(`${mem.name} left the room.`, 'member_left');
        this.cb.onToast?.(`${mem.name} left.`, 'info');
      }
      this.cb.onMembersChanged?.();
      return;
    }

    if (data.type === 'member_muted' && typeof data.peerId === 'string') {
      const mem = state.members.get(data.peerId);
      if (mem) {
        mem.muted = Boolean(data.muted);
        this.cb.onMembersChanged?.();
      }
      return;
    }

    if (data.type === 'room_locked') {
      state.roomLocked = Boolean(data.locked);
      this.cb.onRoomFlagsChanged?.();
      return;
    }

    if (data.type === 'announce') {
      const meta = validateFileMeta(data.file);
      if (meta && setBoundedFile(meta)) {
        this.cb.onFileAdded?.(meta, { silent: false });
        this.cb.onSound?.('file');
      }
      return;
    }

    if (data.type === 'files_removed' && Array.isArray(data.fileIds)) {
      const removed = [];
      for (const id of data.fileIds) {
        if (typeof id === 'string' && state.files.delete(id)) removed.push(id);
      }
      if (removed.length > 0) this.cb.onFilesRemoved?.(removed);
      return;
    }

    if (data.type === 'file_unavailable' && typeof data.fileId === 'string') {
      this.cb.onFileUnavailable?.(data.fileId);
      return;
    }

    if (data.type === 'peer_wants_file' && typeof data.fileId === 'string' && typeof data.requesterId === 'string') {
      if (!state.members.has(data.requesterId)) return;
      this.cb.onPeerWantsFile?.(data.requesterId, data.fileId);
      return;
    }

    if (data.type === 'peer_wants_stream' && typeof data.fileId === 'string' && typeof data.requesterId === 'string') {
      if (!state.members.has(data.requesterId)) return;
      this.cb.onPeerWantsStream?.(data.requesterId, data.fileId);
      return;
    }

    if (data.type === 'chat' && data.msg && typeof data.msg.msgId === 'string') {
      if (pushBoundedMessage(data.msg)) {
        if (Number.isInteger(data.msg.seq) && data.msg.seq > state.msgSeq) state.msgSeq = data.msg.seq;
        this.cb.onMessageAdded?.(data.msg);
        this.cb.onSound?.('chat');
      }
      return;
    }

    if (data.type === 'chat_ack' && typeof data.msgId === 'string') {
      const m = state.messages.find(x => x.msgId === data.msgId);
      if (m) {
        m.pending = false;
        m.seq = data.seq;
        this.cb.onMessageUpdated?.(m);
      }
      return;
    }

    if (data.type === 'chat_edit' && typeof data.msgId === 'string') {
      const m = state.messages.find(x => x.msgId === data.msgId && x.kind === 'user');
      const text = validateChatText(data.text);
      if (m && text && !m.deleted) {
        m.text = text;
        m.edited = true;
        this.cb.onMessageUpdated?.(m);
      }
      return;
    }

    if (data.type === 'chat_delete' && typeof data.msgId === 'string') {
      const m = state.messages.find(x => x.msgId === data.msgId && x.kind === 'user');
      if (m && !m.deleted) {
        m.text = '';
        m.deleted = true;
        this.cb.onMessageUpdated?.(m);
      }
      return;
    }

    if (data.type === 'chat_react' && typeof data.msgId === 'string' && validateReactionEmoji(data.emoji)) {
      const m = state.messages.find(x => x.msgId === data.msgId && x.kind === 'user' && !x.deleted);
      if (m && typeof data.peerId === 'string') {
        this.toggleReactionLocal(m, data.emoji, data.peerId);
        this.cb.onMessageUpdated?.(m);
      }
      return;
    }

    if (data.type === 'typing' && typeof data.peerId === 'string') {
      this.setPeerTyping(data.peerId, Boolean(data.active));
    }
  }

  /**
   * Deterministic Host Migration — keeps active direct transfers alive, NO forced 2s reload!
   */
  handleHostDisconnected() {
    if (this.reconnectingToHost) return;
    this.reconnectingToHost = true;

    const oldHostId = state.hostId;
    if (oldHostId) state.members.delete(oldHostId);

    const survivors = Array.from(state.members.values())
      .sort((a, b) => (a.joinedAt - b.joinedAt) || a.id.localeCompare(b.id));

    if (survivors.length <= 1) {
      this.cb.onHostLost?.('Room host disconnected. You can start a new room or return home.');
      this.cb.onMembersChanged?.();
      return;
    }

    const nextHost = survivors[0];
    this.pushSystemMessage(`Host disconnected. ${nextHost.id === state.myId ? 'You are' : nextHost.name + ' is'} taking over as host.`, 'host_migrated');

    if (nextHost.id === state.myId) {
      state.role = 'host';
      state.hostId = state.myId;
      state.roomCode = state.myId;
      state.epoch++;
      const me = state.members.get(state.myId);
      if (me) me.isHost = true;
      this.startHostHeartbeat();
      this.cb.onHostPromoted?.(state.myId);
      this.cb.onMembersChanged?.();
      this.reconnectingToHost = false;
    } else {
      this.cb.onHostMigrating?.(nextHost.name);
      setTimeout(() => {
        if (state.leaveInProgress) return;
        this.connectToHost(nextHost.id, { isMigration: true });
      }, 1200);
    }
  }

  // ── Shared Actions ─────────────────────────────────────────────────────────
  sendChat(rawText, replyToId = null) {
    const text = validateChatText(rawText);
    if (!text) return false;
    const msg = {
      kind: 'user',
      msgId: generateId('m'),
      seq: state.role === 'host' ? ++state.msgSeq : state.msgSeq + 1,
      authorId: state.myId,
      authorName: getDisplayName(),
      text,
      ts: Date.now(),
      replyTo: this.sanitizeReplyRef(replyToId),
      reactions: {},
      edited: false,
      deleted: false,
      pending: state.role !== 'host'
    };
    pushBoundedMessage(msg);
    this.cb.onMessageAdded?.(msg);

    if (state.role === 'host') {
      this.broadcast({ type: 'chat', msg });
    } else {
      this.sendToHostOrBroadcast({ type: 'chat', msgId: msg.msgId, text: msg.text, replyTo: msg.replyTo });
    }
    return true;
  }

  editChat(msgId, rawText) {
    const text = validateChatText(rawText);
    const target = state.messages.find(m => m.msgId === msgId && m.kind === 'user' && m.authorId === state.myId && !m.deleted);
    if (!target || !text) return false;
    target.text = text;
    target.edited = true;
    this.cb.onMessageUpdated?.(target);
    this.sendToHostOrBroadcast({ type: 'chat_edit', msgId, text });
    return true;
  }

  deleteChat(msgId) {
    const target = state.messages.find(m => m.msgId === msgId && m.kind === 'user' && m.authorId === state.myId && !m.deleted);
    if (!target) return false;
    target.text = '';
    target.deleted = true;
    this.cb.onMessageUpdated?.(target);
    this.sendToHostOrBroadcast({ type: 'chat_delete', msgId });
    return true;
  }

  toggleReaction(msgId, emoji) {
    if (!validateReactionEmoji(emoji)) return;
    const target = state.messages.find(m => m.msgId === msgId && m.kind === 'user' && !m.deleted);
    if (!target) return;
    this.toggleReactionLocal(target, emoji, state.myId);
    this.cb.onMessageUpdated?.(target);
    this.sendToHostOrBroadcast({
      type: 'chat_react',
      msgId,
      emoji,
      peerId: state.myId
    });
  }

  toggleReactionLocal(msg, emoji, peerId) {
    if (!msg.reactions || typeof msg.reactions !== 'object') msg.reactions = {};
    const list = Array.isArray(msg.reactions[emoji]) ? msg.reactions[emoji] : [];
    const idx = list.indexOf(peerId);
    if (idx >= 0) list.splice(idx, 1);
    else list.push(peerId);
    if (list.length === 0) delete msg.reactions[emoji];
    else msg.reactions[emoji] = list;
  }

  sendTyping(active) {
    if (state.role === 'host') {
      this.broadcast({ type: 'typing', peerId: state.myId, active: Boolean(active) });
    } else if (state.hostConn?.open) {
      this.sendTo(state.hostConn, { type: 'typing', active: Boolean(active) });
    }
  }

  announceFile(meta) {
    setBoundedFile(meta);
    this.cb.onFileAdded?.(meta, { silent: true });
    this.sendToHostOrBroadcast({ type: 'announce', file: meta });
  }

  unshareFile(fileId) {
    state.mySharedFiles.delete(fileId);
    if (state.files.delete(fileId)) {
      this.cb.onFilesRemoved?.([fileId]);
      this.sendToHostOrBroadcast({ type: 'unshare', fileId });
    }
  }

  sendLeaveBestEffort() {
    if (state.role === 'host') {
      this.broadcast({ type: 'leave' });
    } else if (state.hostConn?.open) {
      this.sendTo(state.hostConn, { type: 'leave' });
    }
  }

  sanitizeReplyRef(replyToId) {
    if (typeof replyToId !== 'string') return null;
    const ref = state.messages.find(m => m.msgId === replyToId && m.kind === 'user');
    if (!ref) return null;
    return {
      msgId: ref.msgId,
      authorName: ref.authorName,
      snippet: ref.deleted ? 'Deleted message' : ref.text.slice(0, 80)
    };
  }

  setPeerTyping(peerId, active) {
    const prev = state.typingPeers.get(peerId);
    if (prev) { clearTimeout(prev); state.typingPeers.delete(peerId); }
    if (active && peerId !== state.myId && state.members.has(peerId)) {
      const timer = setTimeout(() => {
        state.typingPeers.delete(peerId);
        this.cb.onTypingChanged?.();
      }, TYPING_EXPIRE_MS);
      state.typingPeers.set(peerId, timer);
    }
    this.cb.onTypingChanged?.();
  }

  pushSystemMessage(text, eventCode) {
    const msg = {
      kind: 'system',
      msgId: generateId('sys'),
      seq: ++state.msgSeq,
      eventCode,
      text,
      ts: Date.now()
    };
    pushBoundedMessage(msg);
    this.cb.onMessageAdded?.(msg);
  }
}
