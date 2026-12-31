/**
 * PeerDrop v2.0 — Safe DOM Builder (Zero innerHTML) & Browser Helpers
 */

export const $ = id => document.getElementById(id);

export function show(target) {
  const el = typeof target === 'string' ? $(target) : target;
  if (el) el.hidden = false;
}

export function hide(target) {
  const el = typeof target === 'string' ? $(target) : target;
  if (el) el.hidden = true;
}

/**
 * Create a DOM element safely without innerHTML.
 * @param {string} tag
 * @param {Record<string, any>} [attrs]
 * @param  {...(Node|string|null|undefined|false)} children
 */
export function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  if (attrs && typeof attrs === 'object') {
    for (const [key, val] of Object.entries(attrs)) {
      if (val === null || val === undefined || val === false) continue;
      if (key === 'className' || key === 'class') {
        node.className = String(val);
      } else if (key === 'textContent' || key === 'text') {
        node.textContent = String(val);
      } else if (key === 'dataset' && typeof val === 'object') {
        for (const [dk, dv] of Object.entries(val)) {
          if (dv !== null && dv !== undefined) node.dataset[dk] = String(dv);
        }
      } else if (key === 'on' && typeof val === 'object') {
        for (const [ev, fn] of Object.entries(val)) {
          if (typeof fn === 'function') node.addEventListener(ev, fn);
        }
      } else if (key === 'style' && typeof val === 'object') {
        Object.assign(node.style, val);
      } else if (key === 'value' && (tag === 'input' || tag === 'textarea' || tag === 'select')) {
        node.value = String(val);
      } else if (key === 'checked' || key === 'disabled' || key === 'hidden' || key === 'open' || key === 'required' || key === 'multiple') {
        node[key] = Boolean(val);
      } else {
        node.setAttribute(key, val === true ? '' : String(val));
      }
    }
  }
  appendChildren(node, children);
  return node;
}

function appendChildren(parent, children) {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    if (Array.isArray(child)) {
      appendChildren(parent, child);
    } else if (child instanceof Node) {
      parent.appendChild(child);
    } else {
      parent.appendChild(document.createTextNode(String(child)));
    }
  }
}

/**
 * Create an inline SVG referencing our flat Lucide-style <symbol> sprite.
 */
export function icon(name, size = 18, extraClass = '') {
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.75');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.classList.add('icon');
  if (extraClass) extraClass.split(/\s+/).filter(Boolean).forEach(c => svg.classList.add(c));
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.appendChild(use);
  return svg;
}

export function triggerInputShake(target) {
  if (!target) return;
  target.classList.remove('is-shake');
  void target.offsetWidth;
  target.classList.add('is-shake');
}

/**
 * Safe clipboard copy supporting HTTPS Clipboard API + HTTP LAN fallback.
 */
export async function clipboardCopy(text) {
  if (typeof text !== 'string') return false;
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function' && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // fall through to legacy textarea fallback
    }
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.className = 'sr-only';
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

export function announceSR(message) {
  const node = $('sr-announcer');
  if (!node) return;
  node.textContent = '';
  requestAnimationFrame(() => { node.textContent = String(message || ''); });
}

export function isEditableTarget(target) {
  if (!(target instanceof Element)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (target.isContentEditable) return true;
  return Boolean(target.closest('[contenteditable="true"]'));
}
