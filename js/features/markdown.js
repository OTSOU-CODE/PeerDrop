/**
 * PeerDrop v2.0 — Safe Linear-Time Markdown AST Tokenizer & DOM Renderer
 * Zero regex-to-HTML, zero ReDoS, strict URL protocol allowlist, bounded AST node count.
 * Supports: fenced code blocks ```...```, inline `code`, **bold**, *italic*, [label](url), bare https:// URLs.
 */
import { MAX_CHAT_AST_NODES } from '../config.js';
import { safeUrl } from '../utils/sanitize.js';

export function tokenizeMarkdown(input) {
  if (typeof input !== 'string' || !input) return [];
  const blocks = [];
  const lines = input.split('\n');
  let i = 0;

  while (i < lines.length && blocks.length < MAX_CHAT_AST_NODES) {
    const line = lines[i];
    if (line.trimStart().startsWith('```')) {
      const codeLines = [];
      i++;
      while (i < lines.length && !lines[i].trimStart().startsWith('```')) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++; // consume closing fence
      blocks.push({ type: 'codeblock', text: codeLines.join('\n') });
    } else {
      const paraLines = [];
      while (i < lines.length && !lines[i].trimStart().startsWith('```')) {
        paraLines.push(lines[i]);
        i++;
      }
      blocks.push({ type: 'paragraph', lines: paraLines });
    }
  }
  return blocks;
}

export function tokenizeInline(text, budget = { count: 0 }) {
  const nodes = [];
  let buf = '';
  let i = 0;
  const len = text.length;

  const flush = () => {
    if (buf) {
      nodes.push({ type: 'text', text: buf });
      budget.count++;
      buf = '';
    }
  };

  while (i < len && budget.count < MAX_CHAT_AST_NODES) {
    const ch = text[i];

    // Inline code `...`
    if (ch === '`') {
      const end = text.indexOf('`', i + 1);
      if (end > i + 1) {
        flush();
        nodes.push({ type: 'code', text: text.slice(i + 1, end) });
        budget.count++;
        i = end + 1;
        continue;
      }
    }

    // Bold **...**
    if (ch === '*' && text[i + 1] === '*') {
      const end = text.indexOf('**', i + 2);
      if (end > i + 2) {
        flush();
        nodes.push({ type: 'strong', children: tokenizeInline(text.slice(i + 2, end), budget) });
        budget.count++;
        i = end + 2;
        continue;
      }
    }

    // Italic *...*
    if (ch === '*' && text[i + 1] !== ' ') {
      const end = text.indexOf('*', i + 1);
      if (end > i + 1 && text[end - 1] !== ' ') {
        flush();
        nodes.push({ type: 'em', children: tokenizeInline(text.slice(i + 1, end), budget) });
        budget.count++;
        i = end + 1;
        continue;
      }
    }

    // Markdown link [label](url)
    if (ch === '[') {
      const closeBracket = text.indexOf(']', i + 1);
      if (closeBracket > i + 1 && text[closeBracket + 1] === '(') {
        const closeParen = text.indexOf(')', closeBracket + 2);
        if (closeParen > closeBracket + 2) {
          const label = text.slice(i + 1, closeBracket);
          const href = safeUrl(text.slice(closeBracket + 2, closeParen));
          if (href) {
            flush();
            nodes.push({ type: 'link', text: label, href });
            budget.count++;
            i = closeParen + 1;
            continue;
          }
        }
      }
    }

    // Bare https:// or http:// URL
    if ((ch === 'h' || ch === 'H') && /^https?:\/\//i.test(text.slice(i, i + 8))) {
      let end = i;
      while (end < len && !/[\s<>)"']/.test(text[end])) end++;
      let rawUrl = text.slice(i, end);
      while (/[.,;:!?]$/.test(rawUrl) && rawUrl.length > 8) {
        rawUrl = rawUrl.slice(0, -1);
        end--;
      }
      const href = safeUrl(rawUrl);
      if (href) {
        flush();
        nodes.push({ type: 'link', text: rawUrl, href });
        budget.count++;
        i = end;
        continue;
      }
    }

    buf += ch;
    i++;
  }

  if (i < len) buf += text.slice(i);
  flush();
  return nodes;
}

function renderInlineNodes(nodes, parent) {
  for (const node of nodes) {
    if (node.type === 'text') {
      parent.appendChild(document.createTextNode(node.text));
    } else if (node.type === 'code') {
      const code = document.createElement('code');
      code.textContent = node.text;
      parent.appendChild(code);
    } else if (node.type === 'strong') {
      const strong = document.createElement('strong');
      renderInlineNodes(node.children, strong);
      parent.appendChild(strong);
    } else if (node.type === 'em') {
      const em = document.createElement('em');
      renderInlineNodes(node.children, em);
      parent.appendChild(em);
    } else if (node.type === 'link') {
      const a = document.createElement('a');
      a.href = node.href;
      a.target = '_blank';
      a.rel = 'noopener noreferrer nofollow ugc';
      a.textContent = node.text;
      parent.appendChild(a);
    }
  }
}

export function renderMarkdownToFragment(text) {
  const frag = document.createDocumentFragment();
  const blocks = tokenizeMarkdown(text);
  const budget = { count: 0 };

  for (const block of blocks) {
    if (block.type === 'codeblock') {
      const pre = document.createElement('pre');
      const code = document.createElement('code');
      code.textContent = block.text;
      pre.appendChild(code);
      frag.appendChild(pre);
    } else if (block.type === 'paragraph') {
      block.lines.forEach((line, idx) => {
        if (idx > 0) frag.appendChild(document.createElement('br'));
        renderInlineNodes(tokenizeInline(line, budget), frag);
      });
    }
  }
  return frag;
}
