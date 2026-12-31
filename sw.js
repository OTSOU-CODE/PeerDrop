/**
 * PeerDrop v2.0 — Hardened Service Worker
 * - Scope-anchored UUID streaming downloads with pull-based credit backpressure
 * - HEAD / Range probe safety, double-decode URIError fix, RFC 6266/5987 headers
 * - Sliding activity timeout, guarded skipWaiting(), offline app-shell cache
 */

const CACHE_NAME = 'peerdrop-shell-v2.0.0';
const DOWNLOAD_PREFIX = new URL('./--peerdrop-download--/', self.registration.scope).pathname;
const DOWNLOAD_SESSIONS = new Map();
const MAX_SESSIONS = 16;
const IDLE_TIMEOUT_MS = 2 * 60 * 1000;

const SHELL_ASSETS = [
  './',
  './index.html',
  './style.css',
  './manifest.json',
  './vendor/peerjs.min.js',
  './icons/logo-light.png',
  './icons/logo-dark.png',
  './icons/favicon-32.png',
  './icons/icon-192.png'
];

// eslint-disable-next-line no-control-regex
const CTRL_BIDI_RE = /[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/g;
const WIN_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

function sanitizeDownloadFilename(raw) {
  let name = String(raw || 'download').replace(CTRL_BIDI_RE, '').replace(/[/\\:*?"<>|]/g, '_').replace(/^\.+/, '').trim();
  if (!name) name = 'download';
  if (WIN_RESERVED_RE.test(name)) name = '_' + name;
  return name.slice(0, 255);
}

function encodeRFC5987(str) {
  return encodeURIComponent(str).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

function cleanupSession(urlKey, err = null) {
  const session = DOWNLOAD_SESSIONS.get(urlKey);
  if (!session) return;
  DOWNLOAD_SESSIONS.delete(urlKey);
  if (session.timeout) { clearTimeout(session.timeout); session.timeout = null; }
  if (err && session.controller && !session.closed) {
    session.closed = true;
    try { session.controller.error(err); } catch { /* ignore */ }
  }
  if (session.port) {
    session.port.onmessage = null;
    session.port.onmessageerror = null;
    try { session.port.close(); } catch { /* ignore */ }
    session.port = null;
  }
}

function touchSession(urlKey, session) {
  if (session.timeout) clearTimeout(session.timeout);
  session.timeout = setTimeout(() => {
    cleanupSession(urlKey, new Error('Download session timed out (inactive)'));
  }, IDLE_TIMEOUT_MS);
}

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(SHELL_ASSETS).catch(() => {}))
      .then(() => {
        if (DOWNLOAD_SESSIONS.size === 0) return self.skipWaiting();
      })
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', event => {
  try {
    const sourceUrl = event.source?.url ? new URL(event.source.url) : null;
    if (sourceUrl && sourceUrl.origin !== self.location.origin) return;

    const data = event.data;
    if (!data || typeof data !== 'object') return;

    if (data.type === 'PING') {
      const replyPort = event.ports?.[0];
      if (replyPort) replyPort.postMessage({ type: 'PONG' });
      return;
    }

    if (data.type === 'START_DOWNLOAD') {
      const { url, port } = data;
      if (typeof url !== 'string' || !(port instanceof MessagePort)) return;
      let parsed;
      try { parsed = new URL(url); } catch { return; }
      if (parsed.origin !== self.location.origin || !parsed.pathname.startsWith(DOWNLOAD_PREFIX)) return;

      if (DOWNLOAD_SESSIONS.size >= MAX_SESSIONS) {
        const oldest = DOWNLOAD_SESSIONS.keys().next().value;
        if (oldest) cleanupSession(oldest, new Error('Too many concurrent downloads'));
      }

      if (DOWNLOAD_SESSIONS.has(url)) cleanupSession(url);
      const session = { port, controller: null, closed: false, timeout: null };
      DOWNLOAD_SESSIONS.set(url, session);
      touchSession(url, session);
    }
  } catch {
    // isolate message handler errors
  }
});

self.addEventListener('fetch', event => {
  let url;
  try { url = new URL(event.request.url); } catch { return; }

  // 1. Streaming download route (strict origin + scope prefix!)
  if (url.origin === self.location.origin && url.pathname.startsWith(DOWNLOAD_PREFIX)) {
    const safeName = sanitizeDownloadFilename(url.searchParams.get('filename')); // already decoded once!
    const asciiFallback = safeName.replace(/[^\x20-\x7E]/g, '_').replace(/"/g, '_');
    const sizeParam = url.searchParams.get('size');

    const headers = new Headers({
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeRFC5987(safeName)}`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Accept-Ranges': 'none'
    });
    if (sizeParam && /^\d+$/.test(sizeParam)) {
      headers.set('Content-Length', sizeParam);
    }

    // Never let HEAD or Range probe consume the single-use stream!
    if (event.request.method === 'HEAD') {
      event.respondWith(new Response(null, { status: 200, headers }));
      return;
    }
    if (event.request.method !== 'GET') {
      event.respondWith(new Response('Method Not Allowed', { status: 405 }));
      return;
    }

    const session = DOWNLOAD_SESSIONS.get(event.request.url);
    if (!session?.port) {
      event.respondWith(new Response('Download session not found or expired.', {
        status: 404,
        headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }
      }));
      return;
    }

    const stream = new ReadableStream({
      start(controller) {
        session.controller = controller;
        const { port } = session;

        port.onmessage = e => {
          touchSession(event.request.url, session);
          if (session.closed) return;
          try {
            if (e.data === 'DONE') {
              session.closed = true;
              controller.close();
              cleanupSession(event.request.url);
            } else if (e.data === 'ABORT') {
              cleanupSession(event.request.url, new Error('Aborted by sender'));
            } else if (e.data instanceof ArrayBuffer) {
              controller.enqueue(new Uint8Array(e.data));
            } else if (ArrayBuffer.isView(e.data)) {
              controller.enqueue(new Uint8Array(e.data.buffer, e.data.byteOffset, e.data.byteLength));
            }
          } catch (err) {
            cleanupSession(event.request.url, err instanceof Error ? err : new Error(String(err)));
          }
        };

        port.onmessageerror = () => {
          cleanupSession(event.request.url, new Error('MessagePort error'));
        };
      },
      pull() {
        try { session.port?.postMessage('PULL'); } catch { /* ignore */ }
      },
      cancel() {
        try { session.port?.postMessage('CANCEL'); } catch { /* ignore */ }
        cleanupSession(event.request.url);
      }
    }, { highWaterMark: 4 });

    event.respondWith(new Response(stream, { status: 200, headers }));
    return;
  }

  // 2. Network-first app-shell caching (same-origin GET only)
  if (event.request.method === 'GET' && url.origin === self.location.origin) {
    event.respondWith(
      fetch(event.request)
        .then(resp => {
          if (resp && resp.ok && resp.type === 'basic') {
            const clone = resp.clone();
            caches.open(CACHE_NAME).then(c => c.put(event.request, clone)).catch(() => {});
          }
          return resp;
        })
        .catch(() => caches.match(event.request).then(m => m || caches.match('./index.html')))
    );
  }
});
