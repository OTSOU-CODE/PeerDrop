/**
 * PeerDrop v2.0 — Hardened Direct P2P Transfer Engine
 * Fixes: concurrent sendNextChunk race, rAF background stall, blind 500ms close,
 * 0-byte infinite hang, NaN%, BinaryPack overhead, Blob OOM, unsolicited push,
 * multi-downloader contention, missing cancel/pause/resume/retry & integrity checks.
 */
import {
  BUFFER_HIGH_WATERMARK,
  BUFFER_LOW_THRESHOLD,
  DEFAULT_CHUNK_SIZE,
  MAX_CONCURRENT_TRANSFERS,
  MIN_CHUNK_SIZE,
  TRANSFER_IDLE_TIMEOUT_MS,
  TRANSFER_OPEN_TIMEOUT_MS,
  TRANSFER_REQUEST_TIMEOUT_MS
} from '../config.js';
import { crc32Update, decryptBytes, EMPTY_SHA256, encryptBytes, sha256Hex } from '../features/crypto.js';
import { state } from '../state/store.js';
import { generateId } from '../utils/format.js';
import { decodeTransferFrame, encodeChunkFrame, encodeControlFrame } from './protocol.js';
import { createDownloadSink } from './sinks.js';

const MAX_SHA256_BYTES = 128 * 1024 * 1024; // full SHA-256 up to 128 MB + CRC32 always

export function negotiateChunkSize(peerConnection) {
  const maxMsg = peerConnection?.sctp?.maxMessageSize;
  if (!Number.isFinite(maxMsg) || maxMsg <= 0) return MIN_CHUNK_SIZE;
  const overhead = 256; // frame header + AES-GCM tag/IV headroom
  return Math.max(MIN_CHUNK_SIZE, Math.min(DEFAULT_CHUNK_SIZE, maxMsg - overhead));
}

export class TransferEngine {
  constructor(roomController, callbacks) {
    this.room = roomController;
    this.cb = callbacks;
    this.wakeLock = null;
    this.rebindVisibilityWakeLock();
  }

  rebindVisibilityWakeLock() {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && this.countActive() > 0) {
        this.acquireWakeLock();
      }
    });
  }

  countActive() {
    let n = 0;
    for (const [, tr] of state.activeTransfers) {
      if (tr.state === 'active' || tr.state === 'connecting') n++;
    }
    return n;
  }

  async acquireWakeLock() {
    if (this.wakeLock || !('wakeLock' in navigator)) return;
    try {
      this.wakeLock = await navigator.wakeLock.request('screen');
      this.wakeLock.addEventListener('release', () => { this.wakeLock = null; });
    } catch {
      // unsupported or low battery
    }
  }

  releaseWakeLockIfIdle() {
    if (this.countActive() === 0 && this.wakeLock) {
      try { this.wakeLock.release(); } catch { /* ignore */ }
      this.wakeLock = null;
    }
  }

  // ── Requester: Initiate Download ───────────────────────────────────────────
  requestDownload(fileMeta) {
    if (state.pendingDownloads.has(fileMeta.id)) {
      this.cb.onToast?.('Already requesting this file.', 'info');
      return;
    }
    if (this.countActive() >= MAX_CONCURRENT_TRANSFERS) {
      this.cb.onToast?.(`Maximum ${MAX_CONCURRENT_TRANSFERS} simultaneous transfers reached.`, 'info');
      return;
    }

    const transferId = generateId('tr');
    const timer = setTimeout(() => {
      state.pendingDownloads.delete(fileMeta.id);
      this.setFileStatus(fileMeta.id, { state: 'error', error: 'Timed out waiting for peer.', transferId });
      this.cb.onToast?.(`Transfer timed out for ${fileMeta.name}.`, 'error');
    }, TRANSFER_REQUEST_TIMEOUT_MS);

    state.pendingDownloads.set(fileMeta.id, { timer, transferId });
    this.setFileStatus(fileMeta.id, { state: 'requesting', progress: 0, speed: 0, eta: Infinity, transferId });

    if (state.role === 'host') {
      const ownerEntry = state.guestConns.get(fileMeta.ownerId);
      if (!ownerEntry?.conn?.open) {
        clearTimeout(timer);
        state.pendingDownloads.delete(fileMeta.id);
        this.setFileStatus(fileMeta.id, { state: 'error', error: 'Owner is offline.', transferId });
        this.cb.onToast?.('File owner is no longer connected.', 'error');
        return;
      }
      this.room.sendTo(ownerEntry.conn, {
        type: 'peer_wants_file',
        fileId: fileMeta.id,
        requesterId: state.myId
      });
    } else if (state.hostConn?.open) {
      this.room.sendTo(state.hostConn, {
        type: 'request_download',
        fileId: fileMeta.id
      });
    } else {
      clearTimeout(timer);
      state.pendingDownloads.delete(fileMeta.id);
      this.setFileStatus(fileMeta.id, { state: 'error', error: 'Not connected to room.', transferId });
    }
  }

  handleFileUnavailable(fileId) {
    const pending = state.pendingDownloads.get(fileId);
    if (pending) {
      clearTimeout(pending.timer);
      state.pendingDownloads.delete(fileId);
    }
    this.setFileStatus(fileId, { state: 'error', error: 'File no longer available.' });
    this.cb.onToast?.('That file is no longer available from its owner.', 'error');
  }

  cancelTransfer(fileId) {
    const pending = state.pendingDownloads.get(fileId);
    if (pending) {
      clearTimeout(pending.timer);
      state.pendingDownloads.delete(fileId);
    }
    for (const [tid, tr] of state.activeTransfers) {
      if (tr.fileId === fileId) {
        tr.canceled = true;
        tr.abort?.abort();
        try { tr.conn?.send(encodeControlFrame({ type: 'cancel', transferId: tid })); } catch { /* ignore */ }
        try { tr.conn?.close(); } catch { /* ignore */ }
        state.activeTransfers.delete(tid);
      }
    }
    this.setFileStatus(fileId, { state: 'canceled', progress: 0, speed: 0, eta: Infinity });
    this.releaseWakeLockIfIdle();
  }

  togglePauseTransfer(fileId) {
    for (const [tid, tr] of state.activeTransfers) {
      if (tr.fileId === fileId && tr.direction === 'download') {
        tr.paused = !tr.paused;
        try {
          tr.conn?.send(encodeControlFrame({ type: tr.paused ? 'pause' : 'resume', transferId: tid }));
        } catch { /* ignore */ }
        this.setFileStatus(fileId, {
          state: tr.paused ? 'paused' : 'active',
          progress: tr.lastPct || 0,
          speed: 0,
          eta: Infinity,
          transferId: tid
        });
      }
    }
  }

  // ── Sender: Direct Raw DataChannel Pump (NO rAF, NO Race!) ─────────────────
  async sendFileToPeer(targetPeerId, fileId) {
    const file = state.mySharedFiles.get(fileId);
    if (!file || !state.peer || !state.members.has(targetPeerId)) return;

    // Prevent duplicate simultaneous upload of same file to same peer
    for (const [, tr] of state.activeTransfers) {
      if (tr.direction === 'upload' && tr.fileId === fileId && tr.peerId === targetPeerId) return;
    }

    const transferId = generateId('up');
    const abort = new AbortController();
    let conn;

    try {
      conn = state.peer.connect(targetPeerId, {
        reliable: true,
        serialization: 'raw',
        metadata: { transferFileId: fileId, transferId }
      });
    } catch {
      this.cb.onToast?.('Failed to open direct transfer channel.', 'error');
      return;
    }

    const tr = {
      transferId, fileId, peerId: targetPeerId, direction: 'upload',
      conn, abort, state: 'connecting', offset: 0, total: file.size,
      paused: false, canceled: false, pumping: false, ackReceived: false,
      lastPct: 0
    };
    state.activeTransfers.set(transferId, tr);
    this.acquireWakeLock();
    this.cb.onUploadStateChanged?.(fileId);

    const openTimer = setTimeout(() => {
      if (!conn.open) {
        tr.canceled = true;
        try { conn.close(); } catch { /* ignore */ }
        state.activeTransfers.delete(transferId);
        this.cb.onUploadStateChanged?.(fileId);
        this.releaseWakeLockIfIdle();
      }
    }, TRANSFER_OPEN_TIMEOUT_MS);

    let ackResolve = null;
    const waitForAck = new Promise(resolve => { ackResolve = resolve; });

    conn.on('data', raw => {
      const frame = decodeTransferFrame(raw);
      if (!frame || frame.kind !== 'ctrl') return;
      const msg = frame.msg;
      if (msg.type === 'pause') {
        tr.paused = true;
        this.cb.onUploadStateChanged?.(fileId);
      } else if (msg.type === 'resume') {
        tr.paused = false;
        tr.onResume?.();
        this.cb.onUploadStateChanged?.(fileId);
      } else if (msg.type === 'cancel') {
        tr.canceled = true;
        abort.abort();
        ackResolve?.(false);
        try { conn.close(); } catch { /* ignore */ }
      } else if (msg.type === 'ack_complete') {
        tr.ackReceived = true;
        ackResolve?.(true);
      }
    });

    conn.on('error', () => {
      tr.canceled = true;
      abort.abort();
      ackResolve?.(false);
    });

    conn.on('close', () => {
      clearTimeout(openTimer);
      ackResolve?.(tr.ackReceived);
      state.activeTransfers.delete(transferId);
      this.cb.onUploadStateChanged?.(fileId);
      this.releaseWakeLockIfIdle();
    });

    conn.on('open', async () => {
      clearTimeout(openTimer);
      if (tr.canceled || tr.pumping) return; // single mutex guard!
      tr.pumping = true;
      tr.state = 'active';
      this.cb.onUploadStateChanged?.(fileId);

      const dc = conn.dataChannel;
      if (dc) {
        dc.bufferedAmountLowThreshold = BUFFER_LOW_THRESHOLD;
      }
      const chunkSize = negotiateChunkSize(conn.peerConnection);

      const waitDrain = () => new Promise(resolve => {
        if (!dc || dc.bufferedAmount <= BUFFER_HIGH_WATERMARK || tr.canceled || !conn.open) {
          resolve();
          return;
        }
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(safety);
          dc.removeEventListener('bufferedamountlow', finish);
          resolve();
        };
        dc.addEventListener('bufferedamountlow', finish, { once: true });
        const safety = setTimeout(finish, 80); // Safari fallback
      });

      const waitWhilePaused = () => new Promise(resolve => {
        if (!tr.paused || tr.canceled || !conn.open) { resolve(); return; }
        tr.onResume = resolve;
      });

      try {
        const computeSha = file.size <= MAX_SHA256_BYTES && crypto?.subtle;
        const expectedSha = computeSha && file.size === 0 ? EMPTY_SHA256 : null;

        conn.send(encodeControlFrame({
          type: 'file_start',
          transferId,
          fileId,
          size: file.size,
          chunkSize
        }));

        // 0-byte fast path
        if (file.size === 0) {
          conn.send(encodeControlFrame({
            type: 'eof',
            transferId,
            totalBytes: 0,
            crc32: 0,
            sha256: EMPTY_SHA256
          }));
        } else {
          let seq = 0;
          let crc = 0;
          let lastUiEmit = 0;
          while (tr.offset < file.size && !tr.canceled && conn.open) {
            if (tr.paused) await waitWhilePaused();
            if (tr.canceled || !conn.open) break;

            await waitDrain();
            if (tr.canceled || !conn.open) break;

            const end = Math.min(file.size, tr.offset + chunkSize);
            const buf = await file.slice(tr.offset, end).arrayBuffer();
            const plain = new Uint8Array(buf);
            crc = crc32Update(crc, plain);

            const wirePayload = state.e2eeCryptoKey
              ? await encryptBytes(state.e2eeCryptoKey, plain)
              : plain;

            conn.send(encodeChunkFrame(seq++, wirePayload));
            tr.offset = end;
            tr.lastPct = Math.round((tr.offset / file.size) * 100);

            const now = performance.now();
            if (now - lastUiEmit >= 120 || tr.offset >= file.size) {
              lastUiEmit = now;
              this.cb.onUploadStateChanged?.(fileId);
            }
          }

          if (!tr.canceled && conn.open) {
            const sha256 = expectedSha ?? (computeSha ? await sha256Hex(file) : null);
            conn.send(encodeControlFrame({
              type: 'eof',
              transferId,
              totalBytes: file.size,
              crc32: crc >>> 0,
              sha256
            }));
          }
        }

        // Wait cleanly for receiver ACK instead of blind 500ms close!
        if (!tr.canceled && conn.open) {
          await Promise.race([
            waitForAck,
            new Promise(resolve => setTimeout(resolve, TRANSFER_IDLE_TIMEOUT_MS))
          ]);
        }
      } catch {
        this.cb.onToast?.(`Upload failed for ${file.name}.`, 'error');
      } finally {
        tr.pumping = false;
        try { conn.close(); } catch { /* ignore */ }
        state.activeTransfers.delete(transferId);
        this.cb.onUploadStateChanged?.(fileId);
        this.releaseWakeLockIfIdle();
      }
    });
  }

  // ── Receiver: Auth-Gated, Streaming Sink + Integrity Verification ──────────
  async handleIncomingTransfer(conn, meta) {
    const fileId = meta?.transferFileId;
    const fileMeta = fileId ? state.files.get(fileId) : null;
    const pending = fileId ? state.pendingDownloads.get(fileId) : null;

    // STRICT TRUST GATE: reject unsolicited push & owner impersonation!
    if (!fileMeta || !pending || conn.peer !== fileMeta.ownerId) {
      try { conn.close(); } catch { /* ignore */ }
      return;
    }

    clearTimeout(pending.timer);
    state.pendingDownloads.delete(fileId);

    const transferId = meta.transferId || pending.transferId;
    const abort = new AbortController();
    let sink = null;

    try {
      sink = await createDownloadSink(fileMeta);
    } catch (err) {
      try { conn.send(encodeControlFrame({ type: 'cancel', transferId })); conn.close(); } catch { /* ignore */ }
      if (err?.name === 'AbortError') {
        this.setFileStatus(fileId, { state: 'canceled', progress: 0, speed: 0, eta: Infinity });
      } else {
        this.setFileStatus(fileId, { state: 'error', error: err?.message || 'Storage error.' });
        this.cb.onToast?.(err?.message || 'Unable to start download.', 'error');
      }
      return;
    }

    const tr = {
      transferId, fileId, peerId: conn.peer, direction: 'download',
      conn, abort, state: 'active', offset: 0, total: fileMeta.size,
      paused: false, canceled: false, lastPct: 0, tier: sink.tier
    };
    state.activeTransfers.set(transferId, tr);
    this.acquireWakeLock();
    this.setFileStatus(fileId, { state: 'active', progress: 0, speed: 0, eta: Infinity, transferId, tier: sink.tier });

    let receivedBytes = 0;
    let crc = 0;
    let expectedSeq = 0;
    let completed = false;
    let failed = false;
    const queue = [];
    let processing = false;
    let lastUiEmit = 0;
    const startTime = performance.now();
    let idleTimer = null;

    const resetIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (!completed && !failed && !tr.paused) {
          failTransfer('Transfer stalled (idle timeout).');
        }
      }, TRANSFER_IDLE_TIMEOUT_MS);
    };

    const failTransfer = async msg => {
      if (completed || failed) return;
      failed = true;
      if (idleTimer) clearTimeout(idleTimer);
      queue.length = 0;
      await sink.abort();
      try { conn.send(encodeControlFrame({ type: 'cancel', transferId })); conn.close(); } catch { /* ignore */ }
      state.activeTransfers.delete(transferId);
      if (!tr.canceled) {
        this.setFileStatus(fileId, { state: 'error', error: msg });
        this.cb.onToast?.(msg, 'error');
      }
      this.releaseWakeLockIfIdle();
    };

    const finalize = async eofMsg => {
      if (completed || failed) return;
      if (receivedBytes !== fileMeta.size || receivedBytes !== eofMsg.totalBytes) {
        await failTransfer('File size mismatch — transfer incomplete.');
        return;
      }
      if (Number.isInteger(eofMsg.crc32) && (crc >>> 0) !== (eofMsg.crc32 >>> 0)) {
        await failTransfer('Integrity check failed (CRC32 mismatch).');
        return;
      }

      completed = true;
      if (idleTimer) clearTimeout(idleTimer);

      let result;
      try {
        result = await sink.finish();
      } catch (err) {
        completed = false;
        await failTransfer(err?.message || 'Failed to save file.');
        return;
      }

      if (result.blob && eofMsg.sha256 && fileMeta.size <= MAX_SHA256_BYTES && crypto?.subtle) {
        const actualSha = await sha256Hex(result.blob);
        if (actualSha !== eofMsg.sha256) {
          this.setFileStatus(fileId, { state: 'error', error: 'SHA-256 checksum mismatch.' });
          this.cb.onToast?.(`SHA-256 mismatch for ${fileMeta.name}!`, 'error');
          try { conn.close(); } catch { /* ignore */ }
          state.activeTransfers.delete(transferId);
          this.releaseWakeLockIfIdle();
          return;
        }
      }

      if (result.blob) {
        state.savedBlobs.set(fileId, { blob: result.blob, name: fileMeta.name });
      }

      try { conn.send(encodeControlFrame({ type: 'ack_complete', transferId })); } catch { /* ignore */ }
      setTimeout(() => { try { conn.close(); } catch { /* ignore */ } }, 150);

      state.activeTransfers.delete(transferId);
      const elapsed = Math.max(0.001, (performance.now() - startTime) / 1000);
      this.setFileStatus(fileId, {
        state: 'done',
        progress: 100,
        speed: receivedBytes / elapsed,
        eta: 0,
        canResave: Boolean(result.blob),
        verified: Boolean(eofMsg.sha256 || Number.isInteger(eofMsg.crc32)),
        tier: sink.tier
      });
      this.cb.onToast?.(`Saved ${fileMeta.name}`, 'success');
      this.cb.onSound?.('done');
      this.releaseWakeLockIfIdle();
    };

    const drainQueue = async () => {
      if (processing) return;
      processing = true;
      try {
        while (queue.length > 0 && !completed && !failed) {
          const frame = queue.shift();
          if (frame.kind === 'ctrl') {
            if (frame.msg.type === 'eof') {
              await finalize(frame.msg);
            } else if (frame.msg.type === 'cancel') {
              tr.canceled = true;
              await failTransfer('Sender canceled the transfer.');
            }
          } else if (frame.kind === 'chunk') {
            if (frame.seq !== expectedSeq) {
              await failTransfer(`Packet sequence error (expected ${expectedSeq}, got ${frame.seq}).`);
              return;
            }
            expectedSeq++;
            const plain = state.e2eeCryptoKey
              ? await decryptBytes(state.e2eeCryptoKey, frame.data)
              : frame.data;

            // HARD OVERFLOW GUARD
            if (receivedBytes + plain.byteLength > fileMeta.size) {
              await failTransfer('Sender exceeded declared file size.');
              return;
            }

            crc = crc32Update(crc, plain);
            await sink.write(plain);
            receivedBytes += plain.byteLength;
            tr.offset = receivedBytes;
            tr.lastPct = fileMeta.size > 0 ? Math.round((receivedBytes / fileMeta.size) * 100) : 100;

            const now = performance.now();
            if (now - lastUiEmit >= 120 || receivedBytes === fileMeta.size) {
              lastUiEmit = now;
              const elapsed = Math.max(0.001, (now - startTime) / 1000);
              const speed = receivedBytes / elapsed;
              const eta = speed > 0 ? (fileMeta.size - receivedBytes) / speed : Infinity;
              this.setFileStatus(fileId, {
                state: tr.paused ? 'paused' : 'active',
                progress: tr.lastPct,
                speed,
                eta,
                transferId,
                tier: sink.tier
              });
            }
          }
        }
      } catch (err) {
        await failTransfer(err?.message || 'Transfer processing error.');
      } finally {
        processing = false;
      }
    };

    resetIdle();

    conn.on('data', raw => {
      if (completed || failed) return;
      resetIdle();
      const frame = decodeTransferFrame(raw);
      if (!frame) return;
      queue.push(frame);
      drainQueue();
    });

    conn.on('error', () => {
      if (!completed) failTransfer('Transfer connection error.');
    });

    conn.on('close', () => {
      if (idleTimer) clearTimeout(idleTimer);
      if (!completed && !failed) {
        if (tr.canceled) {
          this.setFileStatus(fileId, { state: 'canceled', progress: 0, speed: 0, eta: Infinity });
        } else {
          failTransfer('Download interrupted: peer disconnected.');
        }
      }
    });
  }

  setFileStatus(fileId, status) {
    state.filePeerStatus.set(fileId, status);
    this.cb.onFileStatusChanged?.(fileId, status);
  }
}
