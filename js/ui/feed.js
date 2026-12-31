/**
 * PeerDrop v2.0 — Shared Files Feed (Zero innerHTML, Dataset Lookups, 8 Button States)
 */
import { triggerAnchorDownload } from '../p2p/sinks.js';
import { state } from '../state/store.js';
import { $, announceSR, el, hide, icon, show } from '../utils/dom.js';
import { fmtBytes, fmtEta, fmtSpeed } from '../utils/format.js';
import { isDangerousFile, validateThumbnail } from '../utils/sanitize.js';

const fileCards = new Map(); // fileId -> { root, actions, progWrap, progFill, progTrack, progLeft, progRight, progErr }

export function resetFileFeed() {
  fileCards.clear();
  const feed = $('file-feed');
  const empty = $('empty-feed-msg');
  if (feed) {
    feed.replaceChildren(...(empty ? [empty] : []));
  }
  if (empty) show(empty);
  syncFileCount();
}

export function syncFileCount() {
  const countEl = $('file-count-num');
  if (countEl) countEl.textContent = String(state.files.size);
  const zipBtn = $('btn-download-all-zip');
  if (zipBtn) zipBtn.hidden = state.mySharedFiles.size < 2;
  const empty = $('empty-feed-msg');
  if (empty) {
    if (state.files.size === 0) show(empty);
    else hide(empty);
  }
}

export function addFileCard(meta, handlers) {
  if (fileCards.has(meta.id)) return;
  const feed = $('file-feed');
  if (!feed) return;

  const isMine = meta.ownerId === state.myId;
  const ownerName = isMine ? 'You' : (state.members.get(meta.ownerId)?.name || 'Peer');
  const isVideo = typeof meta.mime === 'string' && meta.mime.startsWith('video/');
  const dangerous = !isMine && isDangerousFile(meta.name);
  const safeThumb = validateThumbnail(meta.thumbnail);

  const visual = safeThumb
    ? el('img', { className: 'file-thumb', src: safeThumb, alt: '', width: '52', height: '52', loading: 'lazy' })
    : el('div', { className: 'file-icon-box', 'aria-hidden': 'true' },
        icon(isVideo ? 'play' : meta.mime === 'application/zip' ? 'archive' : 'file', 20));

  const actions = el('div', { className: 'file-actions' });
  const progFill = el('div', { className: 'progress-fill' });
  const progTrack = el('div', {
    className: 'progress-track',
    role: 'progressbar',
    'aria-label': `Transfer progress for ${meta.name}`,
    'aria-valuemin': '0',
    'aria-valuemax': '100',
    'aria-valuenow': '0'
  }, progFill);
  const progLeft = el('span', { className: 'tabular', textContent: '0%' });
  const progRight = el('span', { className: 'tabular', textContent: '' });
  const progErr = el('p', { className: 'progress-error', hidden: true });
  const progWrap = el('div', { className: 'progress-wrap', hidden: true },
    progTrack,
    el('div', { className: 'progress-meta' }, progLeft, progRight),
    progErr
  );

  const root = el('article', {
    className: 'file-card',
    role: 'listitem',
    dataset: { fileId: meta.id }
  },
    el('div', { className: 'file-card-main' },
      visual,
      el('div', { className: 'file-info' },
        el('p', { className: 'file-name', dir: 'auto', textContent: meta.name }),
        el('div', { className: 'file-meta tabular' },
          el('span', { textContent: fmtBytes(meta.size) }),
          el('span', { 'aria-hidden': 'true', textContent: '·' }),
          el('span', { dir: 'auto', textContent: `Shared by ${ownerName}` }),
          dangerous ? el('span', { className: 'badge badge-danger' }, icon('alert', 11), el('span', { textContent: 'Executable' })) : null
        )
      ),
      actions
    ),
    progWrap
  );

  const refs = { root, meta, isMine, isVideo, dangerous, actions, progWrap, progFill, progTrack, progLeft, progRight, progErr };
  fileCards.set(meta.id, refs);
  renderCardState(refs, state.filePeerStatus.get(meta.id) || { state: 'idle' }, handlers);

  const empty = $('empty-feed-msg');
  if (empty) hide(empty);
  feed.insertBefore(root, feed.firstChild);
  syncFileCount();
  if (!isMine) announceSR(`New file shared: ${meta.name}`);
}

export function removeFileCards(fileIds) {
  for (const id of fileIds) {
    const refs = fileCards.get(id);
    if (refs) {
      refs.root.remove();
      fileCards.delete(id);
    }
  }
  syncFileCount();
}

export function updateFileCardStatus(fileId, status, handlers) {
  const refs = fileCards.get(fileId);
  if (!refs) return;
  renderCardState(refs, status, handlers);
}

export function updateUploadCardState(fileId, handlers) {
  const refs = fileCards.get(fileId);
  if (!refs || !refs.isMine) return;

  const uploads = [];
  for (const [, tr] of state.activeTransfers) {
    if (tr.direction === 'upload' && tr.fileId === fileId) uploads.push(tr);
  }

  if (uploads.length === 0) {
    refs.progWrap.hidden = true;
    renderCardState(refs, { state: 'idle' }, handlers);
    return;
  }

  const avg = Math.round(uploads.reduce((acc, u) => acc + (u.lastPct || 0), 0) / uploads.length);
  refs.progWrap.hidden = false;
  refs.progFill.style.width = `${avg}%`;
  refs.progTrack.setAttribute('aria-valuenow', String(avg));
  refs.progLeft.textContent = `Sending to ${uploads.length} peer${uploads.length === 1 ? '' : 's'}`;
  refs.progRight.textContent = `${avg}%`;
  refs.progErr.hidden = true;
}

function renderCardState(refs, status, handlers) {
  const { meta, isMine, isVideo, dangerous, actions, progWrap, progFill, progTrack, progLeft, progRight, progErr } = refs;
  const nodes = [];

  if (isMine) {
    nodes.push(el('span', { className: 'badge', role: 'status', textContent: 'Shared' }));
    nodes.push(el('button', {
      type: 'button',
      className: 'icon-btn',
      title: 'Remove shared file',
      'aria-label': `Unshare ${meta.name}`,
      on: { click: () => handlers.onUnshare?.(meta.id) }
    }, icon('trash', 16)));
    actions.replaceChildren(...nodes);
    return;
  }

  const s = status?.state || 'idle';
  progErr.hidden = true;

  if (isVideo && s !== 'requesting' && s !== 'active' && s !== 'paused') {
    nodes.push(el('button', {
      type: 'button',
      className: 'btn btn-secondary btn-sm',
      on: { click: () => handlers.onStream?.(meta) }
    }, icon('play', 14), el('span', { textContent: 'Stream' })));
  }

  if (s === 'idle' || s === 'canceled') {
    progWrap.hidden = true;
    nodes.push(el('button', {
      type: 'button',
      className: 'btn btn-primary btn-sm',
      on: { click: () => (dangerous ? handlers.onDangerDownload?.(meta) : handlers.onDownload?.(meta)) }
    }, icon('download', 14), el('span', { textContent: s === 'canceled' ? 'Download Again' : 'Download' })));
  } else if (s === 'requesting') {
    progWrap.hidden = false;
    progFill.style.width = '0%';
    progTrack.setAttribute('aria-valuenow', '0');
    progLeft.textContent = 'Requesting from owner…';
    progRight.textContent = '';
    nodes.push(el('span', { className: 'btn btn-secondary btn-sm', role: 'status' },
      el('span', { className: 'spinner', 'aria-hidden': 'true' }),
      el('span', { textContent: 'Connecting' })));
    nodes.push(el('button', {
      type: 'button',
      className: 'icon-btn',
      title: 'Cancel download',
      'aria-label': `Cancel ${meta.name}`,
      on: { click: () => handlers.onCancel?.(meta.id) }
    }, icon('x', 16)));
  } else if (s === 'active' || s === 'paused') {
    const pct = Math.max(0, Math.min(100, status.progress || 0));
    progWrap.hidden = false;
    progFill.style.width = `${pct}%`;
    progTrack.setAttribute('aria-valuenow', String(pct));
    progLeft.textContent = s === 'paused' ? `${pct}% · Paused` : `${pct}% · ${fmtSpeed(status.speed || 0)}`;
    const eta = s === 'paused' ? '' : fmtEta(status.eta);
    progRight.textContent = [eta, status.tier].filter(Boolean).join(' · ');

    nodes.push(el('button', {
      type: 'button',
      className: `icon-btn${s === 'paused' ? ' btn-warn-pill' : ''}`,
      title: s === 'paused' ? 'Resume transfer' : 'Pause transfer',
      'aria-label': `${s === 'paused' ? 'Resume' : 'Pause'} ${meta.name}`,
      on: { click: () => handlers.onTogglePause?.(meta.id) }
    }, icon(s === 'paused' ? 'play' : 'pause', 16)));
    nodes.push(el('button', {
      type: 'button',
      className: 'icon-btn',
      title: 'Cancel transfer',
      'aria-label': `Cancel ${meta.name}`,
      on: { click: () => handlers.onCancel?.(meta.id) }
    }, icon('x', 16)));
  } else if (s === 'done') {
    progWrap.hidden = false;
    progFill.style.width = '100%';
    progTrack.setAttribute('aria-valuenow', '100');
    progLeft.textContent = status.verified ? '100% · Verified' : '100% · Saved';
    progRight.textContent = status.speed ? fmtSpeed(status.speed) : '';

    if (status.canResave && state.savedBlobs.has(meta.id)) {
      nodes.push(el('button', {
        type: 'button',
        className: 'btn btn-ok-pill btn-sm',
        on: {
          click: () => {
            const cached = state.savedBlobs.get(meta.id);
            if (cached) triggerAnchorDownload(cached.blob, cached.name);
          }
        }
      }, icon('check', 14), el('span', { textContent: 'Save Again' })));
    } else {
      nodes.push(el('span', { className: 'badge badge-ok', role: 'status' },
        icon('check', 12), el('span', { textContent: 'Saved' })));
      nodes.push(el('button', {
        type: 'button',
        className: 'btn btn-secondary btn-sm',
        on: { click: () => handlers.onDownload?.(meta) }
      }, icon('download', 14), el('span', { textContent: 'Re-fetch' })));
    }
  } else if (s === 'error') {
    progWrap.hidden = false;
    progFill.style.width = '0%';
    progLeft.textContent = 'Transfer failed';
    progRight.textContent = '';
    progErr.textContent = status.error || 'Unable to complete transfer.';
    progErr.hidden = false;
    nodes.push(el('button', {
      type: 'button',
      className: 'btn btn-danger-outline btn-sm',
      on: { click: () => handlers.onDownload?.(meta) }
    }, icon('refresh', 14), el('span', { textContent: 'Retry' })));
  }

  actions.replaceChildren(...nodes);
}
