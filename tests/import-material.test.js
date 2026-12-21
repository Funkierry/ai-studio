'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { zipSync, strToU8 } = require('fflate');
const { Document, Packer, Paragraph, Table, TableRow, TableCell } = require('docx');
const { extractMaterial } = require('../lib/import-material');

function pack(files) {
  return Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([name, text]) => [name, strToU8(text)]))));
}
const read = (bytes, name = '资料.docx') => extractMaterial({ name, base64: bytes.toString('base64') });
const doc = value => pack({ 'word/document.xml': '<w:document><w:body><w:p><w:r><w:t>' + value + '</w:t></w:r></w:p></w:body></w:document>' });
const check = (fn, pattern) => assert.throws(fn, err => err.status === 400 && pattern.test(err.message));

function spreadsheet(rows, overrides = {}) {
  return pack({
    'xl/workbook.xml': '<workbook><sheets>' +
      '<sheet name="任务" r:id="third"/><sheet name="保密" state="hidden" r:id="first"/>' +
      '<sheet name="内部" state="veryHidden" r:id="private"/><sheet name="统计" r:id="second"/>' +
      '</sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships>' +
      '<Relationship Id="first" Target="worksheets/sheet1.xml"/>' +
      '<Relationship Id="second" Target="/xl/worksheets/sheet2.xml"/>' +
      '<Relationship Id="third" Target="worksheets/sheet3.xml"/>' +
      '<Relationship Id="private" Target="worksheets/sheet4.xml"/></Relationships>',
    'xl/sharedStrings.xml': '<sst><si><r><t>项</t></r><rPh><t>注音</t></rPh><r><t>目</t></r></si><si><t>内部专用</t></si></sst>',
    'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row><c t="s"><v>1</v></c></row></sheetData></worksheet>',
    'xl/worksheets/sheet2.xml': '<worksheet><sheetData><row><c r="B3" t="b"><v>1</v></c><c r="C3" t="b"><v>0</v></c></row></sheetData></worksheet>',
    'xl/worksheets/sheet3.xml': '<worksheet><cols><col min="2" max="2" hidden="1"/></cols><sheetData>' + rows + '</sheetData></worksheet>',
    'xl/worksheets/sheet4.xml': 'this hidden sheet is never parsed',
    ...overrides,
  });
}

test('a Word-generated package preserves paragraphs, escapes, tables and blank cells', async () => {
  const cell = s => new TableCell({ children: [new Paragraph(s)] });
  const rows = [['负责人', '', '期限'], ['林 & 李', '预审', '周三']].map(row => new TableRow({ children: row.map(cell) }));
  const file = new Document({ sections: [{ children: [new Paragraph('纪要'), new Table({ rows }), new Paragraph('复盘')] }] });
  const { text, warnings } = read(await Packer.toBuffer(file), '纪要.DOCX');
  assert.equal(text, '纪要\n负责人\t\t期限\n林 & 李\t预审\t周三\n复盘');
  assert.deepEqual(warnings, []);
});

test('Word skips deleted content and hidden runs, keeps manual breaks and tabs', () => {
  const file = pack({ 'word/document.xml': '<w:document><w:body><w:p><w:del><w:r><w:t>旧</w:t></w:r></w:del>' +
    '<w:r><w:rPr><w:vanish/></w:rPr><w:t>不可见</w:t></w:r>' +
    '<w:r><w:t>标题</w:t><w:br/><w:t>正文</w:t><w:tab/><w:t>行尾</w:t></w:r></w:p></w:body></w:document>' });
  assert.equal(read(file).text, '标题\n正文\t行尾');
});

test('Excel respects workbook ordering, visible cells, rich strings, gaps, TSV quoting and cached results', () => {
  const file = spreadsheet(
    '<row><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c>' +
    '<c r="D1" t="inlineStr"><is><t>换行\n测试</t></is></c><c r="E1" s="2"><v>45300</v></c></row>' +
    '<row hidden="true"><c t="s"><v>1</v></c></row>' +
    '<row><c r="A3"><f>2+2</f><v>4</v></c><c r="C3"><f>保密!B1</f><v/></c></row>');
  const { text, warnings } = read(file, '统计.XLSX');
  assert.equal(text, '【工作表：任务】\n项目\t\t\t"换行\n测试"\t45300\n4\t\t[公式无缓存]\n\n【工作表：统计】\n\tTRUE\tFALSE');
  assert.doesNotMatch(JSON.stringify({ text, warnings }), /保密|内部|注音|2\+2/);
  for (const word of ['日期', '公式', '隐藏工作表', '隐藏行']) assert.match(warnings.join(''), new RegExp(word));
});

test('Excel cannot read external references, missing shared strings or beyond the column limit', () => {
  const outside = spreadsheet('', {
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="third" TargetMode="External" Target="https://example.org/"/></Relationships>',
  });
  check(() => read(outside, '统计.xlsx'), /工作表/);
  for (const malformed of ['<c t="s"><v>42</v></c>', '<c r="XFE2"><v>1</v></c>']) {
    check(() => read(spreadsheet('<row>' + malformed + '</row>'), '统计.xlsx'), /文件/);
  }
});

test('size limits apply before and after decompression and after shared-string expansion, never truncate', () => {
  assert.equal(read(doc('字'.repeat(80000))).text.length, 80000);
  check(() => read(doc('字'.repeat(80001))), /80000/);
  check(() => read(Buffer.alloc(3 * 1024 * 1024 + 1)), /3 MiB/);
  const bomb = doc('x'.repeat(12 * 1024 * 1024));
  check(() => read(bomb), /12 MiB/);
  // An understated directory size must also be rejected during inflation.
  bomb.writeUInt32LE(32, bomb.readUInt32LE(bomb.length - 6) + 24);
  check(() => read(bomb), /文件/);
  const repeated = spreadsheet('<row><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>0</v></c></row>', {
    'xl/sharedStrings.xml': '<sst><si><t>' + 'a'.repeat(40000) + '</t></si></sst>',
  });
  check(() => read(repeated, '统计.xlsx'), /80000/);
});

test('invalid encodings, unrecognized packages, XML entities and malformed XML are actionable 400 errors', () => {
  check(() => extractMaterial(null), /docx/);
  check(() => extractMaterial({ name: '旧表.xls', base64: 'AA==' }), /xlsx/);
  check(() => extractMaterial({ name: '合同.docx', base64: '!!!' }), /编码/);
  check(() => read(doc('')), /正文/);
  check(() => read(doc('文本'), '错名.xlsx'), /文件/);
  check(() => read(doc('</broken>')), /损坏/);
  check(() => read(pack({ 'word/document.xml': '<!DOCTYPE d [<!ENTITY x "hello">]><document><body><p><t>&x;</t></p></body></document>' })), /实体/);
  const corrupt = doc('被修改');
  corrupt.writeUInt32LE(0, corrupt.readUInt32LE(corrupt.length - 6) + 16);
  check(() => read(corrupt), /损坏/);
});
