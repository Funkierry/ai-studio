// A small Markdown reader for delivered documents: headings, lists, tables, code, quotes, bold, links.
// Everything is escaped first, so whatever a model wrote can only ever become text and these few tags.
import { esc } from './format.js';

import { blocks } from './blocks.mjs';

function inline(s) {
  return esc(s).replace(/\x60([^\x60]+)\x60/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, text, url) => /^https?:\/\//.test(url) ? `<a href="${url}" target="_blank" rel="noopener noreferrer">${text}</a>` : text)
    .replace(/\n|&lt;br\s*\/?&gt;/gi, '<br>');
}
export function markdown(src) {
  return blocks(src).map(b => {
    switch (b.type) {
      case 'code': return `<pre>${esc(b.text)}</pre>`;
      case 'rule': return '<hr>';
      case 'heading': {
        const n = Math.min(b.level + 1, 5);
        return `<h${n}>${inline(b.text)}</h${n}>`;
      }
      case 'table': return `<div class="md-table"><table>${b.rows.map((r, k) => `<tr>${r.map(c => k ? `<td>${inline(c)}</td>` : `<th>${inline(c)}</th>`).join('')}</tr>`).join('')}</table></div>`;
      case 'quote': return `<blockquote>${b.items.map(inline).join('<br>')}</blockquote>`;
      case 'ordered':
      case 'bullet': {
        const tag = b.type === 'ordered' ? 'ol' : 'ul';
        return `<${tag}${tag === 'ol' && b.start !== 1 ? ` start="${b.start}"` : ''}>${b.items.map(x => `<li>${inline(x)}</li>`).join('')}</${tag}>`;
      }
      default: return `<p>${inline(b.text)}</p>`;
    }
  }).join('');
}
