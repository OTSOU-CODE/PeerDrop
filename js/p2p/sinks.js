/**
 * PeerDrop v2.0 — 4-Tier Streaming Download Sink
 * Tier 1: File System Access API (Chrome/Edge desktop) — zero RAM, 10+ GB
 * Tier 2: OPFS Dedicated Worker (Firefox/Safari/Android/iOS) — zero RAM, no COOP/COEP
 * Tier 3: Hardened Service Worker ReadableStream (pull credits)
 * Tier 4: Capped In-Memory Blob fallback (1 GB mobile / 2 GB desktop, 16 MB Blob parts)
 */
import {
  BLOB_REVOKE_DELAY_MS,
  BLOB_SAFE_CAP_DESKTOP,
  BLOB_SAFE_CAP_MOBILE
} from '../config.js';
import { isLikelyMobile } from '../utils/format.js';
import { sanitizeFilename } from '../utils/sanitize.js';

const BLOB_FLUSH_BYTES = 16 * 1024 * 1024; // coalesce raw chunks into 16 MB Blob parts
const MAX_CACHED_BLOB_BYTES = 100 * 1024 * 1024; // avoid pinning large downloads in RAM for Save Again

export function isIOSSafariStandalone() {
  const ua = navigator.userAgent || '';
  const isIOS = /iP(ad|hone|od)/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  return isIOS && (navigator.standalone === true || window.matchMedia?.('(display-mode: standalone)').matches);
}

export function triggerAnchorDownload(blob, filename) {
  const safeName = sanitizeFilename(filename);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = safeName;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    a.remove();
    URL.revokeObjectURL(url);
  }, BLOB_REVOKE_DELAY_MS);
  return url;
}

/**
 * Handshake with active Service Worker controller.
 */
export async function pingServiceWorker(timeoutMs = 1500) {
  if (!('serviceWorker' in navigator) || !navigator.serviceWorker.controller) return false;
  return new Promise(resolve => {
    const ch = new MessageChannel();
    const timer = setTimeout(() => {
      try { ch.port1.close(); } catch { /* ignore */ }
      resolve(false);
    }, timeoutMs);
    ch.port1.onmessage = e => {
      clearTimeout(timer);
      try { ch.port1.close(); } catch { /* ignore */ }
      resolve(e.data?.type === 'PONG');
    };
    try {
      navigator.serviceWorker.controller.postMessage({ type: 'PING' }, [ch.port2]);
    } catch {
      clearTimeout(timer);
      resolve(false);
    }
  });
}

/**
 * Create a streaming sink for a file download.
 * Returns { tier, write(uint8), finish(filename, mime), abort(), getCachedBlob?() }
 */
export async function createDownloadSink(fileMeta, { preferSavePicker = true } = {}) {
  const safeName = sanitizeFilename(fileMeta.name);
  const isMobile = isLikelyMobile();

  // Tier 1: File System Access API (Chrome/Edge desktop, requires user gesture)
  if (preferSavePicker && !isMobile && typeof window.showSaveFilePicker === 'function') {
    try {
      const handle = await window.showSaveFilePicker({ suggestedName: safeName });
      const writable = await handle.createWritable();
      return {
        tier: 'fs-access',
        async write(chunk) { await writable.write(chunk); },
        async finish() { await writable.close(); return { blob: null, directSaved: true }; },
        async abort() { try { await writable.abort(); } catch { /* ignore */ } }
      };
    } catch (err) {
      if (err?.name === 'AbortError') throw err; // user cancelled save dialog
      // fall through to Tier 2
    }
  }

  // Tier 2: OPFS Dedicated Worker (Firefox 111+, Safari 15.2+, Android Chrome, iOS 15.2+)
  if (typeof Worker === 'function' && navigator.storage?.getDirectory) {
    try {
      if (navigator.storage.estimate) {
        const est = await navigator.storage.estimate();
        if (est.quota && est.usage !== undefined && (est.quota - est.usage) < fileMeta.size + 1024 * 1024) {
          throw new Error('Insufficient browser storage quota for OPFS');
        }
      }
      const worker = new Worker(new URL('../workers/opfs-writer.js', import.meta.url), { type: 'module' });
      const tempName = `pd_${crypto.randomUUID()}`;
      const callWorker = (type, payload = {}, transfer = []) => new Promise((resolve, reject) => {
        const id = Math.random().toString(36).slice(2);
        const onMsg = e => {
          if (e.data?.id !== id) return;
          worker.removeEventListener('message', onMsg);
          if (e.data.ok) resolve(e.data);
          else reject(new Error(e.data.error || 'OPFS error'));
        };
        worker.addEventListener('message', onMsg);
        worker.postMessage({ id, type, ...payload }, transfer);
      });

      await callWorker('init', { fileName: tempName });
      return {
        tier: 'opfs',
        async write(chunk) {
          const copy = chunk.slice();
          await callWorker('write', { chunk: copy }, [copy.buffer]);
        },
        async finish() {
          const res = await callWorker('finish');
          const root = await navigator.storage.getDirectory();
          const fh = await root.getFileHandle(tempName);
          const file = await fh.getFile();
          triggerAnchorDownload(file, safeName);
          // Cleanup temp OPFS file after download window
          setTimeout(async () => {
            try { await root.removeEntry(tempName); } catch { /* ignore */ }
          }, BLOB_REVOKE_DELAY_MS);
          worker.terminate();
          return { blob: res.size <= MAX_CACHED_BLOB_BYTES ? file : null, directSaved: true };
        },
        async abort() {
          try { await callWorker('abort'); } catch { /* ignore */ }
          worker.terminate();
        }
      };
    } catch {
      // fall through to Tier 3
    }
  }

  // Tier 3: Hardened Service Worker ReadableStream (bypass on buggy iOS standalone PWA)
  if (!isIOSSafariStandalone() && await pingServiceWorker()) {
    try {
      const token = crypto.randomUUID();
      const scopeUrl = new URL('./', navigator.serviceWorker.controller.scriptURL);
      const dlUrl = `${scopeUrl.href}--peerdrop-download--/${token}?filename=${encodeURIComponent(safeName)}&size=${fileMeta.size}`;
      const ch = new MessageChannel();
      let pingTimer = null;
      let credits = 4; // matches SW highWaterMark
      let waitCredit = null;
      let swCanceled = false;

      ch.port1.onmessage = e => {
        if (e.data === 'PULL') {
          credits++;
          if (waitCredit) { const fn = waitCredit; waitCredit = null; fn(); }
        } else if (e.data === 'CANCEL') {
          swCanceled = true;
          if (waitCredit) { const fn = waitCredit; waitCredit = null; fn(); }
        }
      };

      navigator.serviceWorker.controller.postMessage({
        type: 'START_DOWNLOAD',
        url: dlUrl,
        port: ch.port2
      }, [ch.port2]);

      // Keep SW warm during active download
      pingTimer = setInterval(() => {
        pingServiceWorker(1000).catch(() => {});
      }, 15000);

      const a = document.createElement('a');
      a.href = dlUrl;
      a.download = safeName;
      a.rel = 'noopener';
      document.body.appendChild(a);
      a.click();
      setTimeout(() => a.remove(), 1000);

      return {
        tier: 'sw-stream',
        async write(chunk) {
          if (swCanceled) throw new Error('Download canceled in browser.');
          if (credits <= 0) {
            await new Promise(resolve => {
              waitCredit = resolve;
              setTimeout(() => { if (waitCredit === resolve) { waitCredit = null; resolve(); } }, 250);
            });
          }
          if (swCanceled) throw new Error('Download canceled in browser.');
          credits = Math.max(0, credits - 1);
          const copy = chunk.slice();
          ch.port1.postMessage(copy, [copy.buffer]);
        },
        async finish() {
          clearInterval(pingTimer);
          ch.port1.postMessage('DONE');
          setTimeout(() => { try { ch.port1.close(); } catch { /* ignore */ } }, 2000);
          return { blob: null, directSaved: true };
        },
        async abort() {
          swCanceled = true;
          clearInterval(pingTimer);
          try { ch.port1.postMessage('ABORT'); ch.port1.close(); } catch { /* ignore */ }
        }
      };
    } catch {
      // fall through to Tier 4
    }
  }

  // Tier 4: Capped In-Memory Blob Fallback (batched into 16 MB Blob parts to avoid JS heap bloat)
  const cap = isMobile ? BLOB_SAFE_CAP_MOBILE : BLOB_SAFE_CAP_DESKTOP;
  if (fileMeta.size > cap) {
    const capLabel = cap >= 1024 * 1024 * 1024
      ? `${(cap / (1024 * 1024 * 1024)).toFixed(cap % (1024 * 1024 * 1024) === 0 ? 0 : 1)} GB`
      : `${Math.round(cap / (1024 * 1024))} MB`;
    const msg = window.isSecureContext
      ? `File exceeds safe in-memory browser limit (${capLabel}). Try Chrome/Edge/Firefox desktop.`
      : `File exceeds safe in-memory limit (${capLabel}) on plain HTTP. Open via localhost or HTTPS to stream larger files to disk.`;
    throw new Error(msg);
  }
  const parts = [];
  const pending = [];
  let pendingBytes = 0;
  const flushPending = () => {
    if (pending.length === 0) return;
    parts.push(new Blob(pending));
    pending.length = 0;
    pendingBytes = 0;
  };
  return {
    tier: 'blob',
    async write(chunk) {
      const copy = chunk.slice();
      pending.push(copy);
      pendingBytes += copy.byteLength;
      if (pendingBytes >= BLOB_FLUSH_BYTES) flushPending();
    },
    async finish() {
      flushPending();
      const blob = new Blob(parts, { type: 'application/octet-stream' });
      parts.length = 0;
      triggerAnchorDownload(blob, safeName);
      return { blob: fileMeta.size <= MAX_CACHED_BLOB_BYTES ? blob : null, directSaved: true };
    },
    async abort() {
      pending.length = 0;
      pendingBytes = 0;
      parts.length = 0;
    }
  };
}
