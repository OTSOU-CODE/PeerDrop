/**
 * PeerDrop v2.0 — Main Bootstrap & App Coordinator
 * Zero-build vanilla ES6+ module. Zero innerHTML. Flat monochrome design.
 */
import {
  DEFAULT_MAX_FILE_SIZE,
  MAX_THUMB_SOURCE_BYTES,
  STORAGE_KEYS
} from './config.js';
import { playCue } from './features/audio.js';
import { generateRoomKey, importRoomKey, isCryptoAvailable } from './features/crypto.js';
import { renderQrSvg } from './features/qr.js';
import { MediaStreamManager } from './features/stream.js';
import { buildStoreZipBlob } from './features/zip.js';
import { createManagedPeer, watchDuplicateTab } from './p2p/peer.js';
import { RoomController } from './p2p/room.js';
import { triggerAnchorDownload } from './p2p/sinks.js';
import { TransferEngine } from './p2p/transfer.js';
import { loadConnectionSettings, readKey, saveConnectionSettings, writeKey } from './state/storage.js';
import { getDisplayName, hasActiveTransfers, resetRoomState, state } from './state/store.js';
import {
  $,
  clipboardCopy,
  el,
  hide,
  isEditableTarget,
  show,
  triggerInputShake
} from './utils/dom.js';
import {
  fmtRoomCode,
  generateId,
  generateRoomCode,
  getInitials,
  isValidRoomCode,
  normalizeRoomCode,
  parseLocationHash
} from './utils/format.js';
import { sanitizeDisplayName, sanitizeFilename, validateThumbnail } from './utils/sanitize.js';
import {
  appendMessage,
  bindChatControls,
  renderAllMessages,
  renderTypingIndicator,
  resetChat,
  updateMessage,
  updateUnreadUI
} from './ui/chat.js';
import {
  addFileCard,
  removeFileCards,
  resetFileFeed,
  updateFileCardStatus,
  updateUploadCardState
} from './ui/feed.js';
import { renderMembers } from './ui/members.js';
import { clearUnreadTitle, notifyUser, syncNotifButton, toggleNotifications } from './ui/notifications.js';
import { showToast } from './ui/toasts.js';

// ── Global Safety Guards ─────────────────────────────────────────────────────
window.addEventListener('error', e => {
  console.error('[PeerDrop]', e.error || e.message);
});
window.addEventListener('unhandledrejection', e => {
  console.error('[PeerDrop] Unhandled rejection:', e.reason);
});

// ── Service Worker Registration & Update Safety ──────────────────────────────
if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}

// ── Theme Sync (Light / Dark / System — Zero Gradients) ──────────────────────
function applyTheme(choice) {
  const root = document.documentElement;
  if (choice === 'light' || choice === 'dark') {
    root.setAttribute('data-theme', choice);
  } else {
    root.removeAttribute('data-theme');
  }
  const isDark = choice === 'dark' || (!choice && window.matchMedia?.('(prefers-color-scheme: dark)').matches);
  document.querySelectorAll('meta[name="theme-color"]').forEach(meta => {
    if (!meta.media || (isDark && meta.media.includes('dark')) || (!isDark && meta.media.includes('light'))) {
      meta.setAttribute('content', isDark ? '#0A0A0B' : '#F6F6F7');
    }
  });
}

function toggleTheme() {
  const cur = document.documentElement.getAttribute('data-theme');
  const systemDark = window.matchMedia?.('(prefers-color-scheme: dark)').matches;
  const next = cur ? (cur === 'dark' ? 'light' : 'dark') : (systemDark ? 'light' : 'dark');
  writeKey(STORAGE_KEYS.theme, next);
  applyTheme(next);
}

applyTheme(readKey(STORAGE_KEYS.theme, null));
$('btn-theme-home')?.addEventListener('click', toggleTheme);
$('btn-theme-room')?.addEventListener('click', toggleTheme);

// ── Thumbnail Worker ─────────────────────────────────────────────────────────
let thumbWorker = null;
function generateThumbnail(file) {
  if (!file || !['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(file.type)) {
    return Promise.resolve(null);
  }
  if (file.size > MAX_THUMB_SOURCE_BYTES || typeof Worker !== 'function') {
    return Promise.resolve(null);
  }
  return new Promise(resolve => {
    try {
      if (!thumbWorker) {
        thumbWorker = new Worker(new URL('./workers/thumbnail.js', import.meta.url), { type: 'module' });
      }
      const id = generateId('th');
      const timer = setTimeout(() => resolve(null), 5000);
      const onMsg = e => {
        if (e.data?.id !== id) return;
        clearTimeout(timer);
        thumbWorker.removeEventListener('message', onMsg);
        resolve(validateThumbnail(e.data.dataUrl));
      };
      thumbWorker.addEventListener('message', onMsg);
      thumbWorker.postMessage({ id, file, maxWidth: 200 });
    } catch {
      resolve(null);
    }
  });
}

// ── App Controllers ──────────────────────────────────────────────────────────
let managedPeer = null;
let stopDupTabWatch = null;
let pendingDangerMeta = null;
let activeStreamCall = null;

const chatHandlers = {
  onReact: (msgId, emoji) => room.toggleReaction(msgId, emoji),
  onDelete: msgId => room.deleteChat(msgId)
};

const feedHandlers = {
  onDownload: meta => transfers.requestDownload(meta),
  onDangerDownload: meta => {
    pendingDangerMeta = meta;
    const nameEl = $('danger-file-name');
    if (nameEl) nameEl.textContent = meta.name;
    $('danger-file-dialog')?.showModal();
  },
  onCancel: fileId => transfers.cancelTransfer(fileId),
  onTogglePause: fileId => transfers.togglePauseTransfer(fileId),
  onUnshare: fileId => room.unshareFile(fileId),
  onStream: meta => media.requestVideoStream(meta)
};

const memberHandlers = {
  onKick: (peerId, name) => {
    room.kickMember(peerId);
    showToast(`Removed ${name} from the room.`, 'info');
  },
  onMute: peerId => room.toggleMuteMember(peerId)
};

const room = new RoomController({
  onRoomReady: () => {
    setHomeBusy(false);
    hide('home-view');
    show('room-view');
    syncRoomHeader();
    syncSecurityBadge();
    hideBanner();
  },
  onMembersChanged: () => renderMembers(memberHandlers),
  onStatsUpdated: () => renderMembers(memberHandlers),
  onRoomFlagsChanged: () => {
    const lockChk = $('chk-room-lock');
    const knockChk = $('chk-room-knock');
    if (lockChk) lockChk.checked = state.roomLocked;
    if (knockChk) knockChk.checked = state.knockRequired;
  },
  onFeedReset: () => resetFileFeed(),
  onFileAdded: (meta, { silent = false } = {}) => {
    addFileCard(meta, feedHandlers);
    if (!silent && meta.ownerId !== state.myId) notifyUser('file', meta.name);
  },
  onFilesRemoved: ids => removeFileCards(ids),
  onFileUnavailable: fileId => transfers.handleFileUnavailable(fileId),
  onPeerWantsFile: (requesterId, fileId) => transfers.sendFileToPeer(requesterId, fileId),
  onPeerWantsStream: (requesterId, fileId) => media.sendVideoStreamToPeer(requesterId, fileId),
  onMessagesReset: () => renderAllMessages(chatHandlers),
  onMessageAdded: msg => {
    appendMessage(msg, chatHandlers);
    if (msg.kind === 'user' && msg.authorId !== state.myId) {
      notifyUser('chat', msg.text);
      if (state.activeMobileTab !== 'chat') {
        updateUnreadUI();
      }
    }
  },
  onMessageUpdated: msg => updateMessage(msg, chatHandlers),
  onTypingChanged: () => renderTypingIndicator(),
  onKnockWaiting: () => showBanner('Waiting for the room host to approve your request…', { home: true }),
  onKnockRequest: req => renderKnockRequest(req),
  onHostMigrating: newHostName => showBanner(`Host disconnected — reconnecting to ${newHostName}…`),
  onHostPromoted: newCode => {
    syncRoomHeader();
    updateInviteHash(newCode);
    showToast('Previous host disconnected — you are now the room host.', 'info');
  },
  onHostLost: msg => showBanner(msg, { home: true }),
  onJoinFailed: msg => returnToHomeWithError(msg),
  onToast: (msg, type) => showToast(msg, type),
  onSound: kind => playCue(kind)
});

const transfers = new TransferEngine(room, {
  onFileStatusChanged: (fileId, status) => updateFileCardStatus(fileId, status, feedHandlers),
  onUploadStateChanged: fileId => updateUploadCardState(fileId, feedHandlers),
  onToast: (msg, type) => showToast(msg, type),
  onSound: kind => playCue(kind)
});

const media = new MediaStreamManager(room, {
  onToast: (msg, type) => showToast(msg, type),
  onScreenShareState: live => {
    const btn = $('btn-screen-share');
    const bar = $('screen-share-bar');
    if (btn) btn.setAttribute('aria-pressed', live ? 'true' : 'false');
    if (bar) bar.hidden = !live;
  },
  onRemoteStream: (label, stream, call) => {
    activeStreamCall = call;
    const dlg = $('stream-dialog');
    const title = $('stream-dialog-title');
    const video = $('stream-video');
    const msg = $('stream-status-msg');
    if (title) title.textContent = label;
    if (video) video.srcObject = stream;
    if (msg) msg.textContent = 'Streaming live peer-to-peer.';
    dlg?.showModal();
  },
  onRemoteStreamClosed: call => {
    if (activeStreamCall === call) closeStreamDialog();
  }
});

// ── UI Helpers ───────────────────────────────────────────────────────────────
function syncRoomHeader() {
  const codeEl = $('room-code-display');
  if (codeEl) codeEl.textContent = state.roomCode ? fmtRoomCode(state.roomCode) : '---';
}

function syncSecurityBadge() {
  const txt = $('security-status-text');
  if (!txt) return;
  txt.textContent = state.e2eeCryptoKey
    ? `E2EE Verified (${state.e2eeFingerprint})`
    : 'DTLS Transport';
}

function updateInviteHash(code) {
  const hash = state.e2eeKeyB64 ? `#${code}.${state.e2eeKeyB64}` : `#${code}`;
  history.replaceState(null, '', hash);
}

function getInviteUrl() {
  const code = state.roomCode || '';
  const hash = state.e2eeKeyB64 ? `#${code}.${state.e2eeKeyB64}` : `#${code}`;
  return `${location.origin}${location.pathname}${hash}`;
}

function showBanner(text, { reconnect = false, home = false } = {}) {
  const banner = $('room-banner');
  const txt = $('room-banner-text');
  const recBtn = $('btn-banner-reconnect');
  const homeBtn = $('btn-banner-home');
  if (txt) txt.textContent = text;
  if (recBtn) recBtn.hidden = !reconnect;
  if (homeBtn) homeBtn.hidden = !home;
  if (banner) banner.hidden = false;
}

function hideBanner() {
  const banner = $('room-banner');
  if (banner) banner.hidden = true;
}

function renderKnockRequest({ peerId, name }) {
  const q = $('knock-queue');
  if (!q) return;
  q.hidden = false;
  const row = el('div', { className: 'knock-item', dataset: { peerId } },
    el('span', { dir: 'auto', textContent: `${name} wants to join this room` }),
    el('div', { className: 'knock-actions' },
      el('button', {
        type: 'button',
        className: 'btn btn-secondary btn-sm',
        textContent: 'Decline',
        on: { click: () => { room.denyKnock(peerId); row.remove(); if (!q.children.length) q.hidden = true; } }
      }),
      el('button', {
        type: 'button',
        className: 'btn btn-primary btn-sm',
        textContent: 'Approve',
        on: { click: () => { room.approveKnock(peerId); row.remove(); if (!q.children.length) q.hidden = true; } }
      })
    )
  );
  q.appendChild(row);
  showToast(`${name} is knocking to join.`, 'info');
}

function setHomeBusy(busy, which = 'create') {
  const createBtn = $('btn-create-room');
  const joinBtn = $('btn-join-room');
  if (createBtn) {
    createBtn.disabled = busy;
    createBtn.setAttribute('aria-busy', busy && which === 'create' ? 'true' : 'false');
    const lbl = createBtn.querySelector('.btn-label');
    if (lbl) lbl.textContent = busy && which === 'create' ? 'Creating…' : 'Create Room';
  }
  if (joinBtn) {
    joinBtn.disabled = busy;
    joinBtn.setAttribute('aria-busy', busy && which === 'join' ? 'true' : 'false');
    const lbl = joinBtn.querySelector('.btn-label');
    if (lbl) lbl.textContent = busy && which === 'join' ? 'Joining…' : 'Join';
  }
}

function returnToHomeWithError(message) {
  teardownSession();
  show('home-view');
  hide('room-view');
  setHomeBusy(false);
  const errEl = $('join-error');
  if (errEl) {
    errEl.textContent = message;
    errEl.hidden = false;
  }
  const codeInput = $('input-join-code');
  if (codeInput) {
    codeInput.setAttribute('aria-invalid', 'true');
    triggerInputShake(codeInput);
  }
  showToast(message, 'error');
}

function teardownSession() {
  state.leaveInProgress = true;
  media.stopAll();
  room.clearTimers();
  if (stopDupTabWatch) { stopDupTabWatch(); stopDupTabWatch = null; }
  if (managedPeer) { managedPeer.destroy(); managedPeer = null; }
  resetRoomState();
  resetFileFeed();
  resetChat();
  clearUnreadTitle();
  const q = $('knock-queue');
  if (q) { q.replaceChildren(); q.hidden = true; }
  hideBanner();
}

function leaveToHome() {
  room.sendLeaveBestEffort();
  setTimeout(() => {
    teardownSession();
    history.replaceState(null, '', location.pathname);
    show('home-view');
    hide('room-view');
    setHomeBusy(false);
  }, 60);
}

// ── Room Start / Join Flows ──────────────────────────────────────────────────
async function startRoom(isHost, targetCode = null, keyB64 = null) {
  teardownSession();
  state.leaveInProgress = false;
  setHomeBusy(true, isHost ? 'create' : 'join');
  hide('join-error');
  $('input-join-code')?.removeAttribute('aria-invalid');

  // Optional E2EE key setup
  if (isHost && $('chk-e2ee')?.checked && isCryptoAvailable()) {
    const gen = await generateRoomKey();
    state.e2eeCryptoKey = gen.key;
    state.e2eeKeyB64 = gen.b64;
    state.e2eeFingerprint = gen.fingerprint;
  } else if (!isHost && keyB64 && isCryptoAvailable()) {
    const imp = await importRoomKey(keyB64);
    if (imp) {
      state.e2eeCryptoKey = imp.key;
      state.e2eeKeyB64 = imp.b64;
      state.e2eeFingerprint = imp.fingerprint;
    } else {
      returnToHomeWithError('Invalid encryption key in invite link.');
      return;
    }
  }

  const requestedId = isHost ? generateRoomCode() : undefined;
  try {
    managedPeer = createManagedPeer(requestedId, {
      onRetryingId: () => showToast('Room code was taken — generating a new one…', 'info'),
      onOpen: assignedId => {
        const roomCode = isHost ? assignedId : targetCode;
        stopDupTabWatch = watchDuplicateTab(roomCode, () => {
          showToast('Notice: this room is already open in another tab.', 'info');
        });
        updateInviteHash(roomCode);
        if (isHost) {
          room.initAsHost(assignedId);
        } else {
          room.connectToHost(targetCode);
        }
      },
      onReconnected: () => {
        hideBanner();
        showToast('Signaling reconnected.', 'success');
      },
      onDisconnected: () => {
        showBanner('Signaling broker disconnected — reconnecting…', { reconnect: true });
      },
      onReconnectExhausted: () => {
        showBanner('Signaling offline. Existing direct transfers continue, or click Reconnect.', { reconnect: true, home: true });
      },
      onConnection: conn => {
        if (conn.metadata && conn.metadata.transferFileId) {
          transfers.handleIncomingTransfer(conn, conn.metadata);
          return;
        }
        if (state.role === 'host') {
          room.handleHostIncomingConnection(conn);
        }
      },
      onCall: call => media.handleIncomingCall(call),
      onError: info => {
        if (info.returnHome && !state.hydrated) {
          returnToHomeWithError(info.message);
        } else if (info.reconnect) {
          showBanner(info.message, { reconnect: true });
        } else {
          showToast(info.message, 'error');
        }
      },
      onClose: () => {
        if (!state.leaveInProgress) {
          showBanner('Connection closed.', { home: true });
        }
      }
    });
  } catch (err) {
    returnToHomeWithError(err?.message || 'Could not initialize WebRTC.');
  }
}

// ── File Input, Paste & Drag-Drop (Folder-aware, Zero Flicker) ───────────────
async function handleFilesSelected(fileList) {
  if (!state.peer || (!state.hydrated && state.role !== 'host')) {
    showToast('Join or create a room first.', 'error');
    return;
  }
  const files = Array.from(fileList || []);
  for (const file of files) {
    if (file.size > DEFAULT_MAX_FILE_SIZE * 10) {
      showToast(`${file.name} is too large (max 20 GB).`, 'error');
      continue;
    }
    const fileId = generateId('f');
    state.mySharedFiles.set(fileId, file);
    const thumb = await generateThumbnail(file);
    const meta = {
      id: fileId,
      name: sanitizeFilename(file.name),
      size: file.size,
      mime: file.type || 'application/octet-stream',
      ownerId: state.myId,
      thumbnail: thumb,
      createdAt: Date.now()
    };
    room.announceFile(meta);
  }
}

async function traverseDropEntry(entry, out) {
  if (entry.isFile) {
    await new Promise(resolve => {
      entry.file(f => { out.push(f); resolve(); }, () => resolve());
    });
  } else if (entry.isDirectory) {
    const reader = entry.createReader();
    const readAll = async () => {
      const batch = await new Promise(resolve => reader.readEntries(resolve, () => resolve([])));
      if (!batch || batch.length === 0) return;
      for (const child of batch) await traverseDropEntry(child, out);
      await readAll();
    };
    await readAll();
  }
}

let dragCounter = 0;
const overlay = $('drop-overlay');

window.addEventListener('dragenter', e => {
  if ($('room-view')?.hidden) return;
  if (!e.dataTransfer?.types?.includes('Files')) return;
  e.preventDefault();
  dragCounter++;
  if (overlay) show(overlay);
});
window.addEventListener('dragover', e => {
  if ($('room-view')?.hidden) return;
  if (!e.dataTransfer?.types?.includes('Files')) return;
  e.preventDefault();
});
window.addEventListener('dragleave', e => {
  if (dragCounter > 0) dragCounter--;
  if (dragCounter === 0 && overlay) hide(overlay);
});
window.addEventListener('blur', () => {
  dragCounter = 0;
  if (overlay) hide(overlay);
});
window.addEventListener('drop', async e => {
  if ($('room-view')?.hidden) return;
  e.preventDefault();
  dragCounter = 0;
  if (overlay) hide(overlay);

  const items = e.dataTransfer?.items;
  if (items && items.length > 0 && typeof items[0].webkitGetAsEntry === 'function') {
    const collected = [];
    for (const item of items) {
      const entry = item.webkitGetAsEntry();
      if (entry) await traverseDropEntry(entry, collected);
    }
    if (collected.length > 0) handleFilesSelected(collected);
  } else if (e.dataTransfer?.files?.length) {
    handleFilesSelected(e.dataTransfer.files);
  }
});

window.addEventListener('paste', e => {
  if ($('room-view')?.hidden) return;
  // Never hijack normal text pasting inside inputs/composers!
  if (isEditableTarget(e.target) && !e.clipboardData?.files?.length) return;
  if (e.clipboardData?.files?.length > 0) {
    e.preventDefault();
    handleFilesSelected(e.clipboardData.files);
  }
});

// ── Home Inputs & Forms ──────────────────────────────────────────────────────
const nameInput = $('input-display-name');
const avatarPreview = $('home-avatar-preview');
const syncNamePreview = () => {
  const val = sanitizeDisplayName(nameInput?.value || '');
  state.myName = val;
  if (avatarPreview) avatarPreview.textContent = getInitials(val || '?');
};
if (nameInput) {
  nameInput.value = state.myName;
  syncNamePreview();
  nameInput.addEventListener('input', () => {
    syncNamePreview();
    // Only persist non-empty names — clearing removes key instead of writing Guest_XXX!
    writeKey(STORAGE_KEYS.name, state.myName || null);
    hide('name-error');
  });
}

function validateHomeName() {
  const val = sanitizeDisplayName(nameInput?.value || '');
  if (!val) {
    const err = $('name-error');
    if (err) { err.textContent = 'Please enter a display name.'; err.hidden = false; }
    triggerInputShake(nameInput);
    nameInput?.focus();
    return false;
  }
  state.myName = val;
  writeKey(STORAGE_KEYS.name, val);
  return true;
}

$('create-room-form')?.addEventListener('submit', e => {
  e.preventDefault();
  if (!validateHomeName()) return;
  startRoom(true);
});

const joinInput = $('input-join-code');
joinInput?.addEventListener('input', () => {
  const clean = normalizeRoomCode(joinInput.value);
  joinInput.value = clean;
  joinInput.removeAttribute('aria-invalid');
  hide('join-error');
});

$('join-room-form')?.addEventListener('submit', e => {
  e.preventDefault();
  if (!validateHomeName()) return;
  const code = normalizeRoomCode(joinInput?.value || '');
  if (!isValidRoomCode(code)) {
    const err = $('join-error');
    if (err) { err.textContent = 'Enter a valid 6–8 character room code.'; err.hidden = false; }
    joinInput?.setAttribute('aria-invalid', 'true');
    triggerInputShake(joinInput);
    joinInput?.focus();
    return;
  }
  startRoom(false, code, null);
});

// ── Room Controls & Dialogs ──────────────────────────────────────────────────
const fileInput = $('room-file-input');
$('btn-attach')?.addEventListener('click', () => fileInput?.click());
$('btn-chat-attach')?.addEventListener('click', () => fileInput?.click());
fileInput?.addEventListener('change', e => {
  if (e.target.files?.length) handleFilesSelected(e.target.files);
  e.target.value = '';
});

async function copyInviteLink() {
  const ok = await clipboardCopy(getInviteUrl());
  showToast(ok ? 'Invite link copied.' : 'Could not copy — copy the URL from the address bar.', ok ? 'success' : 'error');
}
$('btn-copy-link')?.addEventListener('click', copyInviteLink);
$('btn-empty-copy')?.addEventListener('click', copyInviteLink);
$('btn-qr-copy')?.addEventListener('click', copyInviteLink);
$('btn-copy-code-side')?.addEventListener('click', async () => {
  const ok = await clipboardCopy(state.roomCode || '');
  showToast(ok ? 'Room code copied.' : 'Could not copy room code.', ok ? 'success' : 'error');
});

function openQrDialog() {
  const box = $('qr-container');
  const codeEl = $('qr-room-code');
  const fpEl = $('qr-fingerprint');
  if (box) {
    const svg = renderQrSvg(getInviteUrl());
    box.replaceChildren(...(svg ? [svg] : [el('p', { className: 'dialog-muted', textContent: 'URL too long for compact QR.' })]));
  }
  if (codeEl) codeEl.textContent = fmtRoomCode(state.roomCode || '');
  if (fpEl) {
    if (state.e2eeFingerprint) {
      fpEl.textContent = `E2EE Key: ${state.e2eeFingerprint}`;
      fpEl.hidden = false;
    } else {
      fpEl.hidden = true;
    }
  }
  $('qr-dialog')?.showModal();
}
$('btn-show-qr')?.addEventListener('click', openQrDialog);
$('btn-empty-qr')?.addEventListener('click', openQrDialog);

// Save my shared files as store-mode ZIP
$('btn-download-all-zip')?.addEventListener('click', async () => {
  const entries = Array.from(state.mySharedFiles.entries()).map(([id, file]) => ({
    name: state.files.get(id)?.name || file.name,
    file
  }));
  if (entries.length === 0) return;
  try {
    showToast('Building ZIP archive…', 'info');
    const blob = await buildStoreZipBlob(entries);
    triggerAnchorDownload(blob, `peerdrop-${state.roomCode || 'files'}.zip`);
    showToast('ZIP saved.', 'success');
  } catch {
    showToast('Could not create ZIP archive (files may be too large for memory).', 'error');
  }
});

// Notifications
const notifBtn = $('btn-notif');
if ('Notification' in window && Notification.permission === 'granted') {
  state.notificationsEnabled = true;
}
syncNotifButton(notifBtn);
notifBtn?.addEventListener('click', () => toggleNotifications(notifBtn, showToast));

// Screen Share
$('btn-screen-share')?.addEventListener('click', () => media.toggleScreenShare());
$('btn-stop-screen')?.addEventListener('click', () => media.stopScreenShare());

// Host Room Flags
$('chk-room-lock')?.addEventListener('change', e => room.setRoomLocked(e.target.checked));
$('chk-room-knock')?.addEventListener('change', e => room.setKnockRequired(e.target.checked));

// Banner actions
$('btn-banner-reconnect')?.addEventListener('click', () => managedPeer?.reconnectNow());
$('btn-banner-home')?.addEventListener('click', leaveToHome);

// Leave confirmation (only prompts if active transfers run)
$('btn-leave-room')?.addEventListener('click', () => {
  if (hasActiveTransfers()) {
    $('leave-dialog')?.showModal();
  } else {
    leaveToHome();
  }
});
$('btn-confirm-leave')?.addEventListener('click', () => {
  $('leave-dialog')?.close();
  leaveToHome();
});

// Dangerous file warning confirmation
$('btn-confirm-danger-dl')?.addEventListener('click', () => {
  $('danger-file-dialog')?.close();
  if (pendingDangerMeta) {
    transfers.requestDownload(pendingDangerMeta);
    pendingDangerMeta = null;
  }
});

// Stream dialog close & track cleanup
function closeStreamDialog() {
  const dlg = $('stream-dialog');
  const video = $('stream-video');
  if (video) { video.pause(); video.srcObject = null; }
  if (activeStreamCall) {
    try { activeStreamCall.close(); } catch { /* ignore */ }
    activeStreamCall = null;
  }
  if (dlg?.open) dlg.close();
}
$('btn-close-stream')?.addEventListener('click', closeStreamDialog);
$('stream-dialog')?.addEventListener('close', closeStreamDialog);

// Settings dialog
function openSettings() {
  const s = loadConnectionSettings();
  $('set-sound').checked = state.soundEnabled;
  $('set-notif-preview').checked = state.notifPreview;
  $('set-broker-host').value = s.brokerHost;
  $('set-broker-port').value = s.brokerPort;
  $('set-broker-path').value = s.brokerPath;
  $('set-broker-secure').checked = s.brokerSecure;
  $('set-turn-url').value = s.turnUrl;
  $('set-turn-user').value = s.turnUser;
  $('set-turn-pass').value = s.turnPass;
  $('settings-dialog')?.showModal();
}
$('btn-settings-home')?.addEventListener('click', openSettings);
$('btn-settings-room')?.addEventListener('click', openSettings);
$('settings-form')?.addEventListener('submit', () => {
  state.soundEnabled = $('set-sound').checked;
  state.notifPreview = $('set-notif-preview').checked;
  writeKey(STORAGE_KEYS.sound, state.soundEnabled ? '1' : '0');
  writeKey(STORAGE_KEYS.notifPreview, state.notifPreview ? '1' : '0');
  saveConnectionSettings({
    brokerHost: $('set-broker-host').value.trim(),
    brokerPort: $('set-broker-port').value.trim(),
    brokerPath: $('set-broker-path').value.trim() || '/peerjs',
    brokerKey: 'peerjs',
    brokerSecure: $('set-broker-secure').checked,
    turnUrl: $('set-turn-url').value.trim(),
    turnUser: $('set-turn-user').value.trim(),
    turnPass: $('set-turn-pass').value.trim()
  });
  showToast('Settings saved. Rejoin a room to apply server changes.', 'success');
});

// Close buttons + light-dismiss backdrop clicks on all native dialogs
document.querySelectorAll('[data-close-dialog]').forEach(btn => {
  btn.addEventListener('click', () => btn.closest('dialog')?.close());
});
document.querySelectorAll('dialog').forEach(dlg => {
  dlg.addEventListener('click', e => {
    if (e.target === dlg) dlg.close();
  });
});

// Mobile bottom tabs
const roomGrid = document.querySelector('.room-grid');
document.querySelectorAll('.mobile-tab').forEach(tab => {
  tab.addEventListener('click', () => {
    const target = tab.dataset.tab;
    state.activeMobileTab = target;
    roomGrid?.setAttribute('data-mobile-tab', target);
    document.querySelectorAll('.mobile-tab').forEach(b => {
      const active = b === tab;
      b.classList.toggle('is-active', active);
      b.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
    if (target === 'chat') {
      state.unreadChat = 0;
      updateUnreadUI();
      const box = $('chat-messages');
      if (box) box.scrollTop = box.scrollHeight;
    }
  });
});

// Chat composer bindings
bindChatControls(room);

// Page leave / unload protection
window.addEventListener('beforeunload', e => {
  if (hasActiveTransfers()) {
    e.preventDefault();
    e.returnValue = '';
  }
});
window.addEventListener('pagehide', () => {
  if (state.role) room.sendLeaveBestEffort();
});

// Online / offline signal
window.addEventListener('online', () => {
  if (state.role && managedPeer) managedPeer.reconnectNow();
});
window.addEventListener('offline', () => {
  if (state.role) showBanner('You appear to be offline.', { reconnect: true });
});

// ── Initial Hash Routing (#create vs #ROOMID[.KEY]) ──────────────────────────
const route = parseLocationHash(window.location.hash);
if (route.action === 'create') {
  if (state.myName) {
    startRoom(true);
  } else {
    showToast('Enter your display name to create a room.', 'info');
    nameInput?.focus();
  }
} else if (route.action === 'join') {
  if (joinInput) joinInput.value = route.roomCode;
  if (state.myName) {
    startRoom(false, route.roomCode, route.key);
  } else {
    showToast(`Enter your display name to join room ${fmtRoomCode(route.roomCode)}.`, 'info');
    nameInput?.focus();
  }
}
