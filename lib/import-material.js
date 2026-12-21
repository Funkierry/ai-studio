'use strict';
// Read only the text-bearing OOXML parts in memory. No external links, macros or formula evaluation.
const { crc32, inflateRawSync } = require('node:zlib');
const { SaxesParser } = require('saxes');
const { MAX_REFS } = require('./intake');
const ZIP_LIMIT = 3 * 1024 * 1024, XML_LIMIT = 12 * 1024 * 1024;
const fail = message => { throw Object.assign(new Error(message), { status: 400 }); };
const invalid = () => fail('文件格式不符、已加密或损坏，请用 Office 另存为未加密的 .docx 或 .xlsx 后重试');
const tooLong = () => fail('提取内容超过 ' + MAX_REFS + ' 字，请拆分文件后导入');

// Restrict extraction to ordinary single-disk ZIPs. The directory sizes are untrusted:
// cap actual inflation, then verify size and CRC before handing bytes to the XML parser.
function archive(bytes) {
  const u16 = n => bytes.readUInt16LE(n), u32 = n => bytes.readUInt32LE(n);
  const end = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
  if (end < 0 || end + 22 + u16(end + 20) !== bytes.length || u32(end + 4)) invalid();
  const count = u16(end + 10), directory = u32(end + 16);
  if (!count || count > 4096 || u16(end + 8) !== count || directory + u32(end + 12) !== end) invalid();
  const files = new Map();
  let total = 0, pos = directory;
  for (let i = 0; i < count; i++) {
    if (u32(pos) !== 0x02014b50 || (u16(pos + 8) & 1)) invalid();
    const nameLen = u16(pos + 28), start = pos + 46;
    const name = bytes.toString('utf8', start, start + nameLen);
    if (files.has(name)) invalid();
    const size = u32(pos + 24);
    if (/\.(xml|rels)$/i.test(name) && (total += size) > XML_LIMIT) fail('文件解压后的 XML 超过 12 MiB，请拆分后导入');
    files.set(name, { size, offset: u32(pos + 42), method: u16(pos + 10), packed: u32(pos + 20), crc: u32(pos + 16) });
    pos = start + nameLen + u16(pos + 30) + u16(pos + 32);
  }
  if (pos !== end) invalid();
  return {
    has: name => files.has(name),
    read(name) {
      if (!files.has(name) || !/\.(xml|rels)$/i.test(name)) invalid();
      const { offset, packed, size, crc, method } = files.get(name);
      files.delete(name); // no repeated expansion through duplicate relationships
      if (u32(offset) !== 0x04034b50 || (u16(offset + 6) & 1) || u16(offset + 8) !== method) invalid();
      const a = offset + 30, b = a + u16(offset + 26), start = b + u16(offset + 28);
      if (bytes.toString('utf8', a, b) !== name || start + packed > directory || ![0, 8].includes(method)) invalid();
      const data = bytes.subarray(start, start + packed);
      const xml = method ? inflateRawSync(data, { maxOutputLength: Math.max(size, 1) }) : data;
      if (xml.length !== size || crc32(xml) !== crc) invalid();
      const encoding = xml[0] === 0xff ? 'utf-16le' : xml[0] === 0xfe ? 'utf-16be' : 'utf-8';
      return new TextDecoder(encoding, { fatal: true }).decode(xml);
    },
  };
}

const local = name => name.slice(name.lastIndexOf(':') + 1);
function parse(xml, root, { open, close, text }) {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) fail('文档包含不支持的 XML 实体声明，请另存后重试');
  const parser = new SaxesParser();
  let depth = 0, attributes = 0;
  parser.on('doctype', invalid);
  parser.on('opentagstart', () => { attributes = 0; });
  parser.on('attribute', () => { if (++attributes > 256) invalid(); });
  parser.on('opentag', tag => {
    const name = local(tag.name);
    if (++depth > 128 || (depth === 1 && name !== root)) invalid();
    open?.(name, tag.attributes);
  });
  parser.on('closetag', tag => { close?.(local(tag.name)); depth--; });
  if (text) { parser.on('text', text); parser.on('cdata', text); }
  parser.write(xml).close();
}

function word(zip, add, warn) {
  let body = false, reading = false, skipped = 0, blocks = 0, hidden = false;
  const rows = [];
  function block() {
    const row = rows.at(-1);
    if (row ? row.paragraphs++ : blocks++) add('\n');
  }
  parse(zip.read('word/document.xml'), 'document', {
    open(name, attrs) {
      if (name === 'body') body = true;
      if (!body) return;
      if (skipped || ['del', 'moveFrom', 'drawing', 'pict', 'object'].includes(name)) {
        if (!skipped) warn('Word 中的图片、嵌入对象或已删除的修订内容未导入。');
        skipped++;
        return;
      }
      if (name === 'vanish' && !['false', '0', 'off'].includes(attrs['w:val'])) hidden = true;
      if (name === 't') reading = !hidden;
      if (name === 'p') block();
      if (name === 'tr') { block(); rows.push({ cells: 0, paragraphs: 0 }); }
      if (name === 'tc') {
        const row = rows.at(-1);
        if (!row) invalid();
        if (row.cells++) add('\t');
        row.paragraphs = 0;
      }
      if (!hidden && name === 'tab') add('\t');
      if (!hidden && (name === 'br' || name === 'cr')) add('\n');
    },
    text(value) { if (reading && !skipped) add(value); },
    close(name) {
      if (skipped) { skipped--; return; }
      if (name === 'r') hidden = false;
      if (name === 't') reading = false;
      if (name === 'tr') rows.pop();
      if (name === 'body') body = false;
    },
  });
}

// OOXML maps sheet names to parts through relationship IDs, not their display order.
function visibleSheets(zip, warn) {
  const refs = new Map(), sheets = [];
  parse(zip.read('xl/_rels/workbook.xml.rels'), 'Relationships', {
    open(name, attrs) {
      if (name !== 'Relationship') return;
      if (attrs.TargetMode === 'External' || (attrs.Type && !attrs.Type.endsWith('/worksheet'))) return;
      const target = attrs.Target?.startsWith('/') ? attrs.Target.slice(1) : 'xl/' + attrs.Target;
      if (!/^xl\/worksheets\/[^/\\]+\.xml$/i.test(target)) return;
      if (!attrs.Id || refs.has(attrs.Id)) invalid();
      refs.set(attrs.Id, target);
    },
  });
  parse(zip.read('xl/workbook.xml'), 'workbook', {
    open(name, attrs) {
      if (name !== 'sheet') return;
      if (attrs.state && attrs.state !== 'visible') { warn('已跳过隐藏工作表。'); return; }
      const id = attrs[Object.keys(attrs).find(key => local(key) === 'id')];
      if (!attrs.name || !refs.has(id)) fail('工作簿包含无法读取的工作表，请将所需工作表单独另存后导入');
      sheets.push({ name: attrs.name, path: refs.get(id) });
    },
  });
  return sheets;
}

function sharedStrings(zip) {
  const strings = [];
  if (!zip.has('xl/sharedStrings.xml')) return strings;
  let current = '', reading = false, phonetic = false;
  parse(zip.read('xl/sharedStrings.xml'), 'sst', {
    open(name) {
      if (name === 'si') current = '';
      if (name === 'rPh') phonetic = true;
      if (name === 't') reading = !phonetic;
    },
    text(value) { if (reading) current += value; },
    close(name) {
      if (name === 'rPh') phonetic = false;
      if (name === 't') reading = false;
      if (name === 'si') strings.push(current);
    },
  });
  return strings;
}

function column(ref, next) {
  if (!ref) return next;
  const match = /^([A-Z]{1,3})[1-9]\d{0,6}$/i.exec(ref);
  if (!match) invalid();
  let n = 0;
  for (const c of match[1].toUpperCase()) n = n * 26 + c.charCodeAt(0) - 64;
  return n - 1;
}

function renderCell({ type, value, formula, styled }, strings, warn) {
  if (formula) {
    warn('公式仅导入上次保存的结果，未重新计算。没有缓存的公式已标记。');
    if (!value) return '[公式无缓存]';
  }
  if (value === '') return '';
  if (type === 's') {
    if (!/^\d+$/.test(value) || strings[+value] == null) invalid();
    return strings[+value];
  }
  if (type === 'b') return value === '1' ? 'TRUE' : 'FALSE';
  if (type === 'e') warn('部分单元格含有 Excel 错误值，请核对原表。');
  if (styled && (!type || type === 'n')) warn('数值按原值读取，日期可能是 Excel 序列号，百分比和货币不保留显示格式。');
  return value;
}

function workbook(zip, add, warn) {
  const sheets = visibleSheets(zip, warn), strings = sharedStrings(zip);
  let written = false;
  for (const sheet of sheets) {
    let row, cell, size, field, phonetic, started = false;
    const hidden = new Uint8Array(16384);
    const skip = () => warn('已跳过隐藏行和隐藏列的内容。');
    parse(zip.read(sheet.path), 'worksheet', {
      open(name, attrs) {
        const hide = attrs.hidden === '1' || attrs.hidden === 'true';
        if (name === 'col' && hide) {
          hidden.fill(1, +attrs.min - 1, +attrs.max);
          skip();
        }
        if (name === 'row') {
          if (hide) skip();
          row = hide ? null : [];
          size = 0;
        }
        if (row && name === 'c') {
          const index = column(attrs.r, row.length);
          if (index < row.length || index >= hidden.length) invalid();
          cell = { index, type: attrs.t, styled: !!attrs.s, value: '', formula: false };
        }
        if (!cell) return;
        if (name === 'rPh') phonetic = true;
        if (name === 'f') cell.formula = true;
        if (name === 'v' || (name === 't' && !phonetic && cell.type === 'inlineStr')) field = name;
      },
      text(value) { if (cell && field && !hidden[cell.index]) cell.value += value; },
      close(name) {
        if (name === 'rPh') phonetic = false;
        if (name === field) field = null;
        if (name === 'c' && cell) {
          let value = hidden[cell.index] ? '' : renderCell(cell, strings, warn);
          if (value.length > MAX_REFS) tooLong();
          if (/[\t\r\n"]/.test(value)) value = '"' + value.replace(/"/g, '""') + '"';
          size += value.length;
          if (size + cell.index > MAX_REFS) tooLong();
          row[cell.index] = value;
          cell = null;
        }
        if (name === 'row' && row) {
          if (size) {
            if (!started) {
              add((written ? '\n\n' : '') + '【工作表：' + sheet.name + '】');
              started = written = true;
            }
            add('\n' + row.join('\t'));
          }
          row = null;
        }
      },
    });
  }
}

function extractMaterial(input) {
  const { name, base64 } = input || {};
  if (typeof name !== 'string' || !/\.(docx|xlsx)$/i.test(name)) fail('请选择 .docx 或 .xlsx 文件');
  if (typeof base64 !== 'string' || !base64) fail('请选择非空文件');
  if (base64.length > ZIP_LIMIT * 4 / 3) fail('文件不能超过 3 MiB，请拆分后导入');
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.toString('base64') !== base64) fail('文件编码无效，请重新选择文件');
  let text = '';
  const warnings = new Set();
  const add = value => {
    if (text.length + value.length > MAX_REFS) tooLong();
    text += value;
  };
  try {
    const extract = /\.docx$/i.test(name) ? word : workbook;
    extract(archive(bytes), add, warning => warnings.add(warning));
  } catch (error) {
    if (error.status === 400) throw error;
    invalid();
  }
  if (!text.trim()) fail('没有可读取的正文或可见单元格，请检查文件内容，扫描图片请先转为文字');
  return { text, warnings: [...warnings] };
}

module.exports = { extractMaterial };
