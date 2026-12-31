<div align="center">

<img src="./icons/logo-light.png" alt="PeerDrop logo" width="84" height="84" />

# PeerDrop

**Direct browser-to-browser file sharing, room chat, and streaming.**

Zero accounts. Zero cloud storage. Zero build step. Flat monochrome design.

[![License: MIT](https://img.shields.io/badge/License-MIT-0A0A0B.svg)](LICENSE)
[![Vanilla ES6+](https://img.shields.io/badge/Vanilla-ES6%2B%20Modules-0A0A0B.svg)](https://developer.mozilla.org/en-US/docs/Web/JavaScript)
[![WebRTC](https://img.shields.io/badge/Powered%20By-WebRTC-0A0A0B.svg)](https://webrtc.org/)
[![PeerJS 1.5.2](https://img.shields.io/badge/Signaling-PeerJS%201.5.2-0A0A0B.svg)](https://peerjs.com/)

</div>

---

## Features

- **Hybrid Star-Mesh P2P** — Host relays lightweight control messages; file transfers, video streams, and screen shares flow directly peer-to-peer over WebRTC.
- **Hardened Direct File Transfers** — Raw DataChannel framing (`[1B type][4B seq][payload]`), single async mutex pump (no `requestAnimationFrame` stall in background tabs), negotiated SCTP chunk size (`16–64 KB`), explicit `file_start` / `eof` / `ack_complete` handshake, 0-byte fast path, incremental CRC32 + SHA-256 verification (≤ 128 MB), cancel / pause / resume / retry, and local `Save Again`.
- **4-Tier Streaming Downloads** — Automatically selects the best disk-backed sink to avoid browser RAM crashes:
  1. File System Access API (`showSaveFilePicker`) on Chrome/Edge desktop
  2. OPFS Dedicated Worker (`createSyncAccessHandle`) on Firefox, Safari, Android Chrome, and iOS
  3. Hardened Service Worker `ReadableStream` with pull-based credit backpressure
  4. Capped in-memory `Blob` fallback (`150 MB` mobile / `500 MB` desktop)
- **Optional End-to-End Encryption (AES-256-GCM)** — Room key lives only in the URL `#ROOMCODE.KEY` fragment and is never sent to the PeerJS signaling broker.
- **Room Resilience & Controls** — Heartbeat presence (`ping`/`pong`), ghost-file eviction on disconnect, deterministic host migration (no forced page reload), optional knock-to-join lobby approval, room lock, mute, kick, and per-peer rate limits.
- **Live Room Chat** — Safe linear-time AST Markdown renderer (zero `innerHTML`, zero ReDoS), replies, emoji reactions, edit/delete, typing indicator throttling, unread badges, and bounded memory history.
- **Video Streaming & Screen Share** — Consented `captureStream()` video streaming and `getDisplayMedia()` screen sharing with clean track teardown and browser fallback messaging.
- **Folder Drops & Store-Mode ZIP** — Recursive folder drag-and-drop (`webkitGetAsEntry`), paste support (ignoring editable inputs), and offline store-mode `.zip` bundling for multiple shared files.
- **Offline Zero-Dependency QR Invites** — On-device ISO-18004 QR SVG generator so private invite links and encryption keys never touch external QR APIs.
- **Flat Monochrome Light & Dark Design** — Zero gradients, crisp `1px` borders, `>= 44×44px` touch targets, full `:focus-visible`, `prefers-reduced-motion`, `forced-colors`, safe-area insets, and WCAG AA/AAA contrast.
- **Configurable Signaling & TURN** — Redundant STUN (`stun.cloudflare.com` + `stun.l.google.com`) plus optional self-hosted PeerServer and TURN credentials in Settings. Vendored `vendor/peerjs.min.js` works offline/LAN without external CDN scripts.

---

## Quick Start

Serve the folder over HTTP(S) (never open `index.html` via `file://`, as WebRTC and ES modules are blocked):

```bash
# Option A: Python
python -m http.server 8080

# Option B: Node
npx serve .
```

Open `http://localhost:8080` in two browser tabs or devices.

> Note: Service Workers, `crypto.subtle`, and the Clipboard API require HTTPS or `localhost`. Plain HTTP LAN URLs still fall back cleanly for copying invite links.

---

## Privacy & Limits (Honest Disclosures)

- **No cloud file storage.** Shared files and chat messages travel directly between browsers and exist only in memory while a room is open.
- **Signaling metadata.** The default public PeerJS broker (`0.peerjs.com`) handles the WebRTC handshake and can observe room IDs, timestamps, and public IP addresses. Self-host PeerServer via **Settings** for full control.
- **NAT traversal & IP visibility.** Peers and STUN/TURN servers can see IP addresses during WebRTC negotiation. Strict symmetric NATs (4G/5G carriers, corporate firewalls) may require a TURN server configured in **Settings**.
- **Client file limits.** Up to `20 GB` is permitted with disk-backed sinks (FS Access / OPFS); the legacy in-memory `Blob` fallback is capped at `150 MB` on mobile / `500 MB` on desktop.
- **Browser support for `captureStream()`.** Chrome, Edge, and Firefox support direct video element streaming; iOS Safari does not — peers can download directly instead.

---

## File Structure

```
PeerDrop/
├── index.html                  # Semantic HTML5 shell, icon sprite & native dialogs
├── style.css                   # Flat zero-gradient monochrome design system
├── sw.js                       # Hardened pull-based streaming SW & offline shell cache
├── manifest.json               # PWA manifest (raster icons, maskable, #create shortcut)
├── _headers                    # Security headers for Cloudflare Pages / Netlify
├── LICENSE                     # MIT License
├── README.md
├── icons/                      # Monochrome PeerDrop droplet-node PNG icon set
├── vendor/peerjs.min.js        # Vendored PeerJS 1.5.2 (zero external script CDN)
├── js/
│   ├── config.js               # Constants, limits, ICE defaults, dangerous extensions
│   ├── main.js                 # Bootstrap, routing, drag-drop, dialogs, theme sync
│   ├── state/{storage,store}.js
│   ├── utils/{dom,format,sanitize}.js
│   ├── p2p/{protocol,peer,room,transfer,sinks}.js
│   ├── workers/{opfs-writer,thumbnail}.js
│   ├── ui/{toasts,notifications,members,feed,chat}.js
│   └── features/{crypto,markdown,qr,zip,stream,audio}.js
└── tests/peerdrop.test.mjs     # Zero-dependency Node unit test suite
```

---

## Running Unit Tests

```bash
node --test tests/peerdrop.test.mjs
```

---

## License

MIT — see [`LICENSE`](LICENSE).
