'use strict';
// Word and Excel use the same parsed content as the preview. Nothing is written back to the source.
const path = require('node:path');
const { zipSync, strToU8 } = require('fflate');
const { Document, Packer, Paragraph, TextRun, Table, TableRow, TableCell, WidthType, HeadingLevel,
  BorderStyle, Footer, PageNumber, AlignmentType } = require('docx');
const { blocks, plain } = require('../public/ui/blocks.mjs');
const { documentBody } = require('./download');

const fail = message => { throw Object.assign(new Error(message), { status: 409 }); };
const clean = text => String(text).toWellFormed().replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/g, '');
const columns = rows => rows.reduce((n, row) => Math.max(n, row.length), 0);
const width = text => Array.from(text).reduce((n, c) => n + (c.charCodeAt(0) < 128 ? 1 : 2), 0);
const ink = '20344E', accent = '116C71', font = { ascii: 'Calibri', hAnsi: 'Calibri', eastAsia: 'Microsoft YaHei' };
const border = { style: BorderStyle.SINGLE, size: 4, color: 'D5E2E8' };

function paragraph(text, style = {}, options = {}, literal = false) {
  const children = [];
  for (const [i, line] of clean(text).split(literal ? '\n' : /\n|<br\s*\/?>/i).entries()) {
    if (i) children.push(new TextRun({ break: 1 }));
    for (const part of literal ? [line] : line.split(/(\*\*[^*]+\*\*|`[^`]+`)/).filter(Boolean)) {
      children.push(new TextRun({ font, color: ink, size: 22, ...style,
        bold: style.bold || (!literal && part.startsWith('**')), text: literal ? part : plain(part) }));
    }
  }
  return new Paragraph({ spacing: { after: 125, line: 340 }, ...options, children });
}

function table(rows) {
  const n = columns(rows);
  if (n > 63) fail('表格超过 Word 的 63 列限制，请导出 Excel');
  const weights = Array.from({ length: n }, (_, j) => Math.min(42, Math.max(10, ...rows.slice(0, 100).map(r => width(r[j] || '') + 2))));
  const total = weights.reduce((a,b) => a + b, 0);
  const columnWidths = weights.map(w => Math.round(9600 * w / total));
  return new Table({
    width: { size: 9600, type: WidthType.DXA }, columnWidths,
    margins: { top: 85, bottom: 85, left: 106, right: 106 },
    borders: { top: border, bottom: border, left: border, right: border, insideHorizontal: border, insideVertical: border },
    rows: rows.map((r, i) => new TableRow({ tableHeader: i === 0, cantSplit: true,
      children: columnWidths.map((size, j) => new TableCell({ width: { size, type: WidthType.DXA },
        shading: { fill: i === 0 ? ink : i % 2 ? 'FFFFFF' : 'EFF6F7' },
        children: [paragraph(r[j] || '', { color: i ? ink : 'FFFFFF', bold: !i, size: 20 }, { spacing: { after: 0, line: 285 } })] })) })),
  });
}

function word(body, title) {
  const children = [];
  for (const b of body) {
    if (b.type === 'heading') {
      const top = b.level === 1;
      children.push(paragraph(b.text, { size: top ? 37 : b.level === 2 ? 28 : 24, bold: true, color: top ? ink : accent },
        { heading: top ? HeadingLevel.TITLE : b.level === 2 ? HeadingLevel.HEADING_1 : HeadingLevel.HEADING_2,
          keepNext: true, spacing: { before: top ? 0 : 200, after: 160, line: top ? 510 : 390 }, ...(top ? { border: { bottom: { ...border, color: accent, size: 12, space: 8 } } } : {}) }));
    } else if (b.type === 'table') children.push(table(b.rows), new Paragraph({ spacing: { after: 0, line: 90 } }));
    else if (b.type === 'code') children.push(paragraph(b.text, { font: 'Consolas', size: 19 }, { shading: { fill: 'F1F5F8' } }, true));
    else if (b.type === 'rule') children.push(new Paragraph({ border: { bottom: border } }));
    else if (b.items) b.items.forEach((t, i) => children.push(paragraph(
      b.type === 'ordered' ? `${b.start + i}. ${t}` : t, b.type === 'quote' ? { color: accent } : {},
      b.type === 'bullet' ? { bullet: { level: 0 } } : { indent: { left: 240 } })));
    else children.push(paragraph(b.text));
  }
  const footer = new Footer({ children: [new Paragraph({ alignment: AlignmentType.RIGHT,
    children: [new TextRun({ color: '60768A', size: 18, children: [PageNumber.CURRENT] })] })] });
  return Packer.toBuffer(new Document({ title, creator: 'AI 工作室', sections: [{
    properties: { page: { size: { width: 11906, height: 16838 }, margin: { left: 1153, right: 1153, top: 1120, bottom: 1120 } } },
    children, footers: { default: footer },
  }] }));
}

// Inline strings preserve identifiers, leading zeros and literal formula-like text. No macros or external links.
const xml = s => clean(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
function col(i) {
  let name = '';
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + (n - 1) % 26) + name;
  return name;
}
function worksheet(rows) {
  const count = columns(rows);
  if (count > 16384) fail('表格列数超出 Excel 限制');
  const widths = Array(count).fill(12);
  for (const row of rows) row.forEach((cell, j) => { widths[j] = Math.min(50, Math.max(widths[j], width(cell) + 4)); });
  const cols = widths.map((w,j) => `<col min="${j+1}" max="${j+1}" width="${w}" customWidth="1"/>`).join('');
  const data = rows.map((row, i) => {
    let lines = 1;
    const cells = row.map((value, j) => {
      if (value.length > 32767) fail('单元格内容过长，请拆分后导出 Excel');
      const ref = col(j) + (i + 1);
      lines = Math.max(lines, value.split('\n').reduce((n, s) => n + Math.max(1, Math.ceil(width(s) / (widths[j] - 3))), 0));
      const numeric = i && /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value) && value.replace(/\D/g, '').length <= 15;
      return numeric ? `<c r="${ref}" s="2"><v>${value}</v></c>`
        : `<c r="${ref}" t="inlineStr" s="${i ? 2 : 1}"><is><t xml:space="preserve">${xml(value)}</t></is></c>`;
    }).join('');
    return `<row r="${i+1}" ht="${Math.min(406, 11 + 18 * lines)}" customHeight="1">${cells}</row>`;
  }).join('');
  return `<worksheet xmlns="${NS}"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" state="frozen"/></sheetView></sheetViews><cols>${cols}</cols><sheetData>${data}</sheetData><autoFilter ref="A1:${col(count-1)}${rows.length}"/></worksheet>`;
}
function excel(body) {
  const tables = body.filter(b => b.type === 'table');
  if (!tables.length || tables.length > 100) fail('请使用含 1 到 100 张 Markdown 表格的文档');
  const files = {};
  const add = (name, data) => { files[name] = strToU8(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>${data}`); };
  const rels = items => `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items.map(([type, target], i) => `<Relationship Id="rId${i+1}" Type="${REL}/${type}" Target="${target}"/>`).join('')}</Relationships>`;
  const parts = tables.map((b, i) => {
    const name = `worksheets/sheet${i+1}.xml`;
    add('xl/' + name, worksheet(b.rows.map(row => row.map(plain))));
    return ['worksheet', name];
  });
  add('_rels/.rels', rels([['officeDocument','xl/workbook.xml']]));
  add('xl/_rels/workbook.xml.rels', rels([...parts, ['styles','styles.xml']]));
  add('xl/workbook.xml', `<workbook xmlns="${NS}" xmlns:r="${REL}"><sheets>${tables.map((b,i) => `<sheet name="表${i+1}" sheetId="${i+1}" r:id="rId${i+1}"/>`).join('')}</sheets></workbook>`);
  add('xl/styles.xml', `<styleSheet xmlns="${NS}">
    <fonts count="2"><font><sz val="11"/><name val="Microsoft YaHei"/></font><font><b/><color rgb="FFFFFFFF"/><sz val="11"/><name val="Microsoft YaHei"/></font></fonts>
    <fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FF20344E"/></patternFill></fill></fills>
    <borders count="1"><border/></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
    <cellXfs count="3"><xf xfId="0"/><xf xfId="0" fontId="1" fillId="2" applyFont="1" applyFill="1" applyAlignment="1"><alignment wrapText="1" vertical="center"/></xf><xf xfId="0" applyAlignment="1"><alignment wrapText="1" vertical="center"/></xf></cellXfs>
    <cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`);
  add('[Content_Types].xml', `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${[...parts,['sheet.main','workbook.xml'],['styles','styles.xml']].map(([k,f])=>`<Override PartName="/xl/${f}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.${k}+xml"/>`).join('')}</Types>`);
  return Buffer.from(zipSync(files, { level: 6 }));
}

async function exportDocument(outputs, id, file, format) {
  const out = outputs.list(id);
  if (!['docx','xlsx'].includes(format) || !out.downloadable || !out.delivery.includes(file) || file.startsWith('程序/') || !/\.md$/i.test(file))
    fail('请先选择可以交付的 Markdown 文档');
  const item = outputs.read(id, file);
  if (!item.content) fail('文件为空或过大，请在成品文件夹查看');
  const text = documentBody(Buffer.from(item.content), out.tests?.[file])?.toString('utf8');
  if (!text?.trim()) fail('没有可以导出的正文');
  const body = blocks(text), title = path.parse(file).name;
  const data = format === 'docx' ? await word(body, title) : excel(body);
  const mime = 'application/vnd.openxmlformats-officedocument.' + (format === 'docx' ? 'wordprocessingml.document' : 'spreadsheetml.sheet');
  return { filename: title + '.' + format, mime, data };
}
module.exports = { exportDocument };
