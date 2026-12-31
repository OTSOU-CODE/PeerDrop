/**
 * PeerDrop v2.0 — Members Sidebar & Live Participant Status (Zero innerHTML)
 */
import { state } from '../state/store.js';
import { $, el, icon } from '../utils/dom.js';
import { getInitials } from '../utils/format.js';

export function renderMembers({ onKick, onMute } = {}) {
  const list = $('user-list');
  const countEl = $('member-count-num');
  const pillText = $('peer-count-display');
  const pillDot = $('peer-status-dot');
  const hostControls = $('host-controls');

  const count = state.members.size;
  if (countEl) countEl.textContent = String(count);

  if (pillText && pillDot) {
    if (count === 0) {
      pillText.textContent = 'Connecting…';
      pillDot.className = 'dot dot-warn';
    } else {
      let anyRelayed = false;
      for (const [, st] of state.peerStats) {
        if (st.relayed) { anyRelayed = true; break; }
      }
      const modeLabel = count > 1 ? (anyRelayed ? ' · Relayed' : ' · Direct') : '';
      pillText.textContent = `${count} member${count === 1 ? '' : 's'}${modeLabel}`;
      pillDot.className = 'dot dot-ok';
    }
  }

  if (hostControls) {
    hostControls.hidden = state.role !== 'host';
  }

  if (!list) return;
  const frag = document.createDocumentFragment();
  const sorted = Array.from(state.members.values()).sort((a, b) => {
    if (a.isHost !== b.isHost) return a.isHost ? -1 : 1;
    if (a.id === state.myId) return -1;
    if (b.id === state.myId) return 1;
    return a.joinedAt - b.joinedAt;
  });

  for (const m of sorted) {
    const isMe = m.id === state.myId;
    const stats = state.peerStats.get(m.id);
    const metaParts = [];
    if (isMe) metaParts.push('You');
    if (m.muted) metaParts.push('Muted');
    if (!isMe && stats) {
      const linkType = stats.relayed ? 'Relayed' : 'Direct';
      metaParts.push(stats.rttMs !== null ? `${linkType} · ${stats.rttMs}ms` : linkType);
    }

    const actions = [];
    if (state.role === 'host' && !isMe) {
      actions.push(
        el('button', {
          type: 'button',
          className: 'icon-btn icon-btn-inline',
          title: m.muted ? 'Unmute member' : 'Mute member',
          'aria-label': `${m.muted ? 'Unmute' : 'Mute'} ${m.name}`,
          on: { click: () => onMute?.(m.id) }
        }, icon('volume-off', 14))
      );
      actions.push(
        el('button', {
          type: 'button',
          className: 'icon-btn icon-btn-inline',
          title: 'Remove from room',
          'aria-label': `Remove ${m.name} from room`,
          on: { click: () => onKick?.(m.id, m.name) }
        }, icon('user-x', 14))
      );
    }

    const row = el('div', { className: 'member-row', role: 'listitem' },
      el('span', { className: 'avatar avatar-sm', 'aria-hidden': 'true', textContent: getInitials(m.name) }),
      el('div', { className: 'member-info' },
        el('div', { className: 'member-name-line' },
          el('span', { className: 'truncate', dir: 'auto', textContent: m.name }),
          m.isHost ? el('span', { className: 'member-tag', textContent: 'Host' }) : null
        ),
        el('div', { className: 'member-meta tabular' },
          el('span', { className: 'dot dot-ok', 'aria-hidden': 'true' }),
          el('span', { textContent: metaParts.join(' · ') || 'Connected' })
        )
      ),
      actions.length ? el('div', { className: 'member-actions' }, ...actions) : null
    );
    frag.appendChild(row);
  }

  list.replaceChildren(frag);
}
