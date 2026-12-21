// A common interpretation of delivered Markdown for preview, Word and Excel.
export function blocks(src) {
  const lines = String(src || '').replace(/\r\n?/g, '\n').split('\n'), result = [];
  const cells = line => line.trim().replace(/^\||(?<!\\)\|$/g, '').split(/(?<!\\)\|/).map(c => c.trim().replace(/\\\|/g, '|'));
  const tableAt = i => lines[i]?.includes('|') && lines[i + 1]?.includes('|') &&
    cells(lines[i + 1]).every(s => /^:?-{1,}:?$/.test(s));
  const start = /^\s*(?:#{1,6}\s|[`~]{3}|>|[-*+]\s|\d+(?:[.)]\s+|、)|(?:-{3,}|\*{3,})\s*$)/;
  let i = 0;
  while (i < lines.length) {
    const line = lines[i], l = line.trim();
    if (!l) { i++; continue; }
    const fence = /^([`]{3,}|~{3,})/.exec(l);
    if (fence) {
      const content = []; i++;
      while (i < lines.length && !lines[i].trimStart().startsWith(fence[1])) content.push(lines[i++]);
      i++; result.push({ type: 'code', text: content.join('\n') }); continue;
    }
    const h = /^(#{1,6})\s+(.*)/.exec(l);
    if (h) { result.push({ type: 'heading', level: h[1].length, text: h[2] }); i++; continue; }
    if (/^(-{3,}|\*{3,})$/.test(l)) { result.push({ type: 'rule' }); i++; continue; }
    if (tableAt(i)) {
      const rows = [cells(line)]; i += 2;
      while (i < lines.length && lines[i].includes('|')) rows.push(cells(lines[i++]));
      result.push({ type: 'table', rows }); continue;
    }
    const ordered = /^\s*\d+(?:[.)]\s+|、\s*)/, bullet = /^\s*[-*+]\s+/, quote = /^\s*>\s?/;
    const marker = [ordered, bullet, quote].find(re => re.test(line));
    if (marker) {
      const items = [];
      while (i < lines.length && marker.test(lines[i])) items.push(lines[i++].replace(marker, ''));
      result.push({ type: marker === quote ? 'quote' : marker === bullet ? 'bullet' : 'ordered', items, start: parseInt(l, 10) }); continue;
    }
    const content = [lines[i++]];
    while (i < lines.length && lines[i].trim() && !start.test(lines[i]) && !tableAt(i)) content.push(lines[i++]);
    result.push({ type: 'paragraph', text: content.join('\n') });
  }
  return result;
}

export function plain(text) {
  return String(text).replace(/`([^`]+)`/g, '$1').replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '$1 ($2)').replace(/<br\s*\/?>/gi, '\n');
}
