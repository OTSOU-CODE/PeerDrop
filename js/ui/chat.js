/**
 * PeerDrop v2.0 — Room Chat UI (Linear-AST Markdown, Replies, Reactions, Edit/Delete, Typing)
 */
import { ALLOWED_REACTIONS, TYPING_IDLE_STOP_MS, TYPING_THROTTLE_MS } from '../config.js';
import { renderMarkdownToFragment } from '../features/markdown.js';
import { state } from '../state/store.js';
import { $, el, icon } from '../utils/dom.js';
import { fmtTime, getInitials } from '../utils/format.js';

const msgNodes = new Map(); // msgId -> Element
let lastTypingSentAt = 0;
let typingIdleTimer = null;
let editingMsgId = null;

function isNearBottom(container) {
  return (container.scrollHeight - container.scrollTop - container.clientHeight) < 80;
}

export function resetChat() {
  msgNodes.clear();
  editingMsgId = null;
  const container = $('chat-messages');
  const empty = $('chat-empty');
  if (container) {
    container.replaceChildren(...(empty ? [empty] : []));
    if (empty) empty.hidden = state.messages.length > 0;
  }
  updateUnreadUI();
}

export function renderAllMessages(handlers) {
  resetChat();
  const prevHydrated = state.hydrated;
  for (const m of state.messages) {
    appendMessage(m, handlers, { suppressScroll: true, silent: !prevHydrated });
  }
  const container = $('chat-messages');
  if (container) container.scrollTop = container.scrollHeight;
}

export function appendMessage(msg, handlers, { suppressScroll = false } = {}) {
  if (msgNodes.has(msg.msgId)) {
    updateMessage(msg, handlers);
    return;
  }
  const container = $('chat-messages');
  if (!container) return;

  const empty = $('chat-empty');
  if (empty) empty.hidden = true;

  const stick = isNearBottom(container);
  const node = buildMessageNode(msg, handlers);
  msgNodes.set(msg.msgId, node);
  container.appendChild(node);

  if (stick || suppressScroll || msg.authorId === state.myId) {
    container.scrollTop = container.scrollHeight;
  } else {
    state.unreadChat++;
    updateUnreadUI();
  }
}

export function updateMessage(msg, handlers) {
  const existing = msgNodes.get(msg.msgId);
  if (!existing) return;
  const fresh = buildMessageNode(msg, handlers);
  existing.replaceWith(fresh);
  msgNodes.set(msg.msgId, fresh);
}

function buildMessageNode(msg, handlers) {
  if (msg.kind === 'system') {
    return el('div', { className: 'chat-system', dataset: { msgId: msg.msgId } }, msg.text);
  }

  const isMine = msg.authorId === state.myId;
  const body = el('div', { className: 'chat-msg-body' });

  const head = el('div', { className: 'chat-msg-head' },
    el('span', { className: 'chat-author', dir: 'auto', textContent: msg.authorName }),
    el('span', { className: 'chat-time tabular', textContent: fmtTime(msg.ts) }),
    msg.edited && !msg.deleted ? el('span', { className: 'chat-edited', textContent: '(edited)' }) : null,
    msg.pending ? el('span', { className: 'chat-edited', textContent: 'sending…' }) : null
  );
  body.appendChild(head);

  if (msg.replyTo && !msg.deleted) {
    body.appendChild(el('div', { className: 'chat-reply-quote truncate', dir: 'auto' },
      `${msg.replyTo.authorName}: ${msg.replyTo.snippet}`));
  }

  const textEl = el('div', { className: `chat-text${msg.deleted ? ' is-deleted' : ''}`, dir: 'auto' });
  if (msg.deleted) {
    textEl.textContent = 'Message deleted';
  } else {
    textEl.appendChild(renderMarkdownToFragment(msg.text));
  }
  body.appendChild(textEl);

  // Reactions row
  if (!msg.deleted && msg.reactions && typeof msg.reactions === 'object') {
    const entries = Object.entries(msg.reactions).filter(([, arr]) => Array.isArray(arr) && arr.length > 0);
    if (entries.length > 0) {
      const reactRow = el('div', { className: 'chat-reactions' });
      for (const [emoji, peers] of entries) {
        const mine = peers.includes(state.myId);
        reactRow.appendChild(el('button', {
          type: 'button',
          className: `react-pill${mine ? ' is-mine' : ''}`,
          'aria-label': `Toggle ${emoji} reaction (${peers.length})`,
          on: { click: () => handlers.onReact?.(msg.msgId, emoji) }
        }, `${emoji} ${peers.length}`));
      }
      body.appendChild(reactRow);
    }
  }

  // Hover/focus tools
  if (!msg.deleted) {
    let picker = null;
    const togglePicker = () => {
      if (picker) { picker.remove(); picker = null; return; }
      picker = el('div', { className: 'react-picker', role: 'group', 'aria-label': 'Add reaction' },
        ...ALLOWED_REACTIONS.map(em => el('button', {
          type: 'button',
          textContent: em,
          'aria-label': `React with ${em}`,
          on: {
            click: () => {
              handlers.onReact?.(msg.msgId, em);
              picker?.remove();
              picker = null;
            }
          }
        }))
      );
      body.appendChild(picker);
    };

    const tools = el('div', { className: 'chat-msg-tools' },
      el('button', {
        type: 'button',
        className: 'icon-btn icon-btn-inline',
        title: 'Reply',
        'aria-label': 'Reply to message',
        on: { click: () => startReply(msg) }
      }, icon('reply', 14)),
      el('button', {
        type: 'button',
        className: 'icon-btn icon-btn-inline',
        title: 'Add reaction',
        'aria-label': 'Add reaction',
        on: { click: togglePicker }
      }, icon('smile', 14))
    );

    if (isMine) {
      tools.appendChild(el('button', {
        type: 'button',
        className: 'icon-btn icon-btn-inline',
        title: 'Edit message',
        'aria-label': 'Edit message',
        on: { click: () => startEdit(msg) }
      }, icon('edit', 14)));
      tools.appendChild(el('button', {
        type: 'button',
        className: 'icon-btn icon-btn-inline',
        title: 'Delete message',
        'aria-label': 'Delete message',
        on: { click: () => handlers.onDelete?.(msg.msgId) }
      }, icon('trash', 14)));
    }
    body.appendChild(tools);
  }

  return el('div', { className: 'chat-msg', dataset: { msgId: msg.msgId } },
    el('span', { className: 'avatar avatar-sm', 'aria-hidden': 'true', textContent: getInitials(msg.authorName) }),
    body
  );
}

function startReply(msg) {
  editingMsgId = null;
  state.replyingTo = msg.msgId;
  const bar = $('chat-reply-bar');
  const txt = $('chat-reply-text');
  if (bar && txt) {
    txt.textContent = `Replying to ${msg.authorName}: ${msg.text.slice(0, 60)}`;
    bar.hidden = false;
  }
  $('chat-input')?.focus();
}

function startEdit(msg) {
  state.replyingTo = null;
  editingMsgId = msg.msgId;
  const bar = $('chat-reply-bar');
  const txt = $('chat-reply-text');
  const input = $('chat-input');
  if (bar && txt) {
    txt.textContent = 'Editing message…';
    bar.hidden = false;
  }
  if (input) {
    input.value = msg.text;
    input.focus();
  }
}

export function clearComposerMode() {
  state.replyingTo = null;
  editingMsgId = null;
  const bar = $('chat-reply-bar');
  if (bar) bar.hidden = true;
}

export function renderTypingIndicator() {
  const elNode = $('typing-indicator');
  if (!elNode) return;
  const names = [];
  for (const peerId of state.typingPeers.keys()) {
    const m = state.members.get(peerId);
    if (m) names.push(m.name);
  }
  if (names.length === 0) {
    elNode.hidden = true;
    elNode.textContent = '';
  } else if (names.length === 1) {
    elNode.textContent = `${names[0]} is typing…`;
    elNode.hidden = false;
  } else {
    elNode.textContent = `${names.slice(0, 2).join(', ')} are typing…`;
    elNode.hidden = false;
  }
}

export function updateUnreadUI() {
  const scrollBtn = $('btn-chat-scroll');
  const scrollCount = $('chat-scroll-count');
  const mobileBadge = $('mobile-chat-badge');
  const n = state.unreadChat;
  if (scrollBtn && scrollCount) {
    scrollCount.textContent = String(n);
    scrollBtn.hidden = n <= 0;
  }
  if (mobileBadge) {
    mobileBadge.textContent = String(n > 99 ? '99+' : n);
    mobileBadge.hidden = n <= 0 || state.activeMobileTab === 'chat';
  }
}

export function bindChatControls(roomController) {
  const form = $('chat-form');
  const input = $('chat-input');
  const container = $('chat-messages');
  const scrollBtn = $('btn-chat-scroll');
  const cancelReply = $('btn-cancel-reply');

  const autoSize = () => {
    if (!input) return;
    input.style.height = 'auto';
    input.style.height = `${Math.min(120, input.scrollHeight)}px`;
  };

  input?.addEventListener('input', () => {
    autoSize();
    const now = Date.now();
    if (now - lastTypingSentAt >= TYPING_THROTTLE_MS && input.value.trim().length > 0) {
      lastTypingSentAt = now;
      roomController.sendTyping(true);
    }
    if (typingIdleTimer) clearTimeout(typingIdleTimer);
    typingIdleTimer = setTimeout(() => {
      roomController.sendTyping(false);
    }, TYPING_IDLE_STOP_MS);
  });

  input?.addEventListener('blur', () => {
    if (typingIdleTimer) clearTimeout(typingIdleTimer);
    roomController.sendTyping(false);
  });

  input?.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      form?.requestSubmit();
    }
  });

  form?.addEventListener('submit', e => {
    e.preventDefault();
    const raw = input?.value || '';
    if (!raw.trim()) return;
    if (typingIdleTimer) clearTimeout(typingIdleTimer);
    roomController.sendTyping(false);

    let ok = false;
    if (editingMsgId) {
      ok = roomController.editChat(editingMsgId, raw);
    } else {
      ok = roomController.sendChat(raw, state.replyingTo);
    }
    if (ok && input) {
      input.value = '';
      autoSize();
      clearComposerMode();
    }
  });

  cancelReply?.addEventListener('click', () => {
    clearComposerMode();
    if (input) input.value = '';
    autoSize();
  });

  container?.addEventListener('scroll', () => {
    if (isNearBottom(container) && state.unreadChat > 0) {
      state.unreadChat = 0;
      updateUnreadUI();
    }
  });

  scrollBtn?.addEventListener('click', () => {
    if (container) container.scrollTop = container.scrollHeight;
    state.unreadChat = 0;
    updateUnreadUI();
  });
}
