<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./icons/logo-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="./icons/logo-light.png" />
  <img alt="PeerDrop" src="./icons/logo-light.png" width="88" height="88" />
</picture>

# PeerDrop

**Drop files directly. No accounts. No cloud.**

A simple, private peer-to-peer workspace in your browser for sharing files, chatting, and streaming—with zero build step and a calm monochrome interface.

<p>
  <a href="https://otsou-code.github.io/PeerDrop"><strong>Launch App</strong></a>
  ·
  <a href="https://github.com/OTSOU-CODE/PeerDrop/issues">Report a Bug</a>
  ·
  <a href="LICENSE">MIT License</a>
</p>

![Vanilla ES6+](https://img.shields.io/badge/Vanilla-ES6%2B-0A0A0B?style=flat-square)
![WebRTC](https://img.shields.io/badge/WebRTC-Direct%20P2P-0A0A0B?style=flat-square)
![Zero Build](https://img.shields.io/badge/Build%20Step-None-0A0A0B?style=flat-square)
![Zero Frameworks](https://img.shields.io/badge/Frameworks-Zero-0A0A0B?style=flat-square)

</div>

---

## How It Works

1. **Create** a room and get a short code, invite link, or offline QR code.
2. **Share** the link—friends join right from their browser, no sign-up needed.
3. **Send** files, drop folders, paste images, chat, or share your screen directly peer-to-peer.

> The host relays lightweight room messages; files and streams travel **directly between browsers**.

---

## Highlights

| | |
|---|---|
| **Direct Transfers** | Raw WebRTC DataChannel streaming with pause, resume, cancel, retry, and integrity checks (`CRC32` + `SHA-256` up to 128 MB). |
| **Streaming to Disk** | 4-tier sink avoids tab crashes: File System Access API → OPFS Worker → Service Worker stream → capped Blob fallback. |
| **Optional E2EE** | `AES-256-GCM` encryption whose key lives only inside the URL `#ROOM.KEY` fragment—never sent to the signaling server. |
| **Room Chat** | Safe Markdown (no `innerHTML`), replies, emoji reactions, edit/delete, typing indicators, and unread badges. |
| **Media & Bundles** | Consented video streaming (`captureStream`), screen sharing, recursive folder drops, and in-browser store-mode `.zip` bundling. |
| **Offline QR Invites** | Built-in ISO-18004 QR generator keeps private room links and keys on your device. |
| **Resilient Rooms** | Heartbeats, ghost-file cleanup, automatic host migration, knock-to-join approval, room lock, mute, and kick controls. |
| **Clean Design** | Flat light & dark monochrome UI, zero gradients, full keyboard focus, and mobile bottom-tab navigation. |

---

## Run Locally

Serve the folder over HTTP(S)—opening `index.html` directly via `file://` blocks WebRTC and ES modules.

```bash
git clone https://github.com/OTSOU-CODE/PeerDrop.git
cd PeerDrop

# Python
python -m http.server 8080

# or Node
npx serve .
```

Open `http://localhost:8080` in two browser tabs or devices.

---

## Testing

No installs required—runs on Node's built-in test runner:

```bash
node --test tests/peerdrop.test.mjs
```

---

## Privacy & Limits

- **No cloud storage:** Files and messages stay in memory or stream straight to disk while a room is open.
- **Signaling metadata:** By default, PeerDrop uses the public PeerJS broker (`0.peerjs.com`) only to establish connections; it can see room IDs, timestamps, and public IPs. You can plug in your own PeerServer in **Settings**.
- **NAT & IP visibility:** Direct WebRTC peers and STUN/TURN servers can observe IP addresses. Strict cellular or corporate networks may need a custom TURN relay configured in **Settings**.
- **File size limits:** Up to **20 GB** with disk-backed sinks (FS Access / OPFS). The in-memory Blob fallback is capped at **150 MB** on mobile and **500 MB** on desktop.

---

## Structure

```text
PeerDrop/
├── index.html             # Semantic shell, SVG sprite & native dialogs
├── style.css              # Flat monochrome light/dark design system
├── sw.js                  # Streaming download SW & offline app-shell cache
├── manifest.json          # PWA manifest & shortcuts
├── vendor/peerjs.min.js   # Vendored PeerJS 1.5.2 (no external JS CDN)
├── icons/                 # Monochrome light/dark logo & PWA icon set
├── js/                    # Zero-build ES6+ modules (p2p, ui, state, features, workers)
└── tests/                 # Zero-dependency unit tests
```

---

## License

Released under the [MIT License](LICENSE).

<div align="center">
  <br />
  <sub>Simple by design. Direct by default.</sub>
</div>
