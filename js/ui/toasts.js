/**
 * PeerDrop v2.0 — Accessible Single-Escape Toasts (Polite vs Assertive, Zero Duplicates)
 */
import { $, el, icon } from '../utils/dom.js';

const MAX_TOASTS = 4;

export function showToast(message, type = 'info') {
  const container = $(type === 'error' ? 'toast-assertive' : 'toast-polite');
  if (!container) return;

  while (container.children.length >= MAX_TOASTS) {
    container.firstElementChild?.remove();
  }

  const iconName = type === 'error' ? 'alert' : type === 'success' ? 'check-circle' : 'info';
  const cls = type === 'error' ? 'toast toast-error' : type === 'success' ? 'toast toast-ok' : 'toast toast-info';
  const node = el('div', { className: cls },
    icon(iconName, 16),
    el('span', { textContent: String(message ?? '') })
  );

  container.appendChild(node);
  requestAnimationFrame(() => node.classList.add('is-visible'));

  setTimeout(() => {
    node.classList.remove('is-visible');
    setTimeout(() => node.remove(), 220);
  }, type === 'error' ? 5500 : 3500);
}
