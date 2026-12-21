'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { unzipSync } = require('fflate');
const { exportDocument } = require('../lib/office-export');
const { extractMaterial } = require('../lib/import-material');

const id = 'p:17', file = '文档/03-月度复盘.md';
const report = [
  '# 十二月复盘', '', '## 下一步', '',
  '**本期**目标 & [操作手册](https://example.org/guide)', '',
  '- 联系客户', '- 补充材料', '', '3. 预审', '4. 交付', '',
  '| 成本 | 负责人 |', '| :--- | ---: |', '| 物料 | 李 |', '| - | - |', '| 运营 | 王 |', '',
  '~~~html', '<div>一<br>二</div>', '~~~', '',
  '|编号|项目|备注|数量|', '|---|---|---|---|',
  '|001|研发 \\| 测试||-12.5|', '|123456789012345678|=1+2|第一行<br>第二行|0|',
].join('\r\n');

function output(content) {
  return {
    list(key) { assert.equal(key, id); return { downloadable: true, delivery: [file] }; },
    read(key, path) { assert.equal(key, id); assert.equal(path, file); return { content }; },
  };
}

async function roundTrip(source, format) {
  const result = await exportDocument(output(source), id, file, format);
  assert.equal(result.filename, '03-月度复盘.' + format);
  assert.ok(Buffer.isBuffer(result.data));
  assert.match(result.mime, format === 'docx' ? /wordprocessingml\.document$/ : /spreadsheetml\.sheet$/);
  const parts = unzipSync(result.data);
  const xml = path => Buffer.from(parts[path]).toString('utf8');
  const { text } = extractMaterial({ name: result.filename, base64: result.data.toString('base64') });
  return { text, xml };
}

test('Word round trip retains headings, lists, links, dashed rows, literal HTML code and tables', async () => {
  const { text, xml } = await roundTrip(report, 'docx');
  assert.match(text, /^十二月复盘\n下一步\n本期目标 & 操作手册 \(https:\/\/example\.org\/guide\)/);
  assert.match(text, /联系客户\n补充材料\n3\. 预审\n4\. 交付/);
  assert.ok(text.includes('成本\t负责人\n物料\t李\n-\t-\n运营\t王'));
  assert.ok(text.includes('<div>一<br>二</div>'));
  assert.ok(text.includes('001\t研发 | 测试\t\t-12.5'));
  assert.ok(text.includes('123456789012345678\t=1+2\t第一行\n第二行\t0'));
  const doc = xml('word/document.xml');
  assert.equal(doc.match(/<w:tbl>/g)?.length, 2);
  assert.match(doc, /<w:pStyle w:val="Heading1"/);
  assert.match(doc, /<w:b\/>/);
});

test('long Word documents retain every row and include repeating table headers and dynamic page numbers', async () => {
  const rows = Array.from({ length: 155 }, (_, i) => '项目 ' + (i + 1) + ' | 记录 ' + (i + 1));
  const { text, xml } = await roundTrip(['# 清单', '', '项目 | 状态', '--- | ---', ...rows].join('\n'), 'docx');
  assert.deepEqual(text.trimEnd().split('\n').slice(2), rows.map(r => r.replace(' | ', '\t')));
  assert.match(xml('word/document.xml'), /<w:tblHeader\/>/);
  assert.match(xml('word/document.xml'), /<w:footerReference /);
  assert.match(xml('word/footer1.xml'), /<w:instrText[^>]*>PAGE<\/w:instrText>/);
});

test('Excel round trip keeps one sheet per table, numbers, literal formulas, long IDs, blanks and line breaks', async () => {
  const { text, xml } = await roundTrip(report, 'xlsx');
  assert.equal(text, '【工作表：表1】\n成本\t负责人\n物料\t李\n-\t-\n运营\t王\n\n' +
    '【工作表：表2】\n编号\t项目\t备注\t数量\n001\t研发 | 测试\t\t-12.5\n123456789012345678\t=1+2\t"第一行\n第二行"\t0');
  const sheet = xml('xl/worksheets/sheet2.xml');
  assert.match(sheet, /<c r="D2"[^>]*><v>-12\.5<\/v>/);
  assert.match(sheet, /<c r="B3"[^>]*t="inlineStr"/);
  assert.doesNotMatch(sheet, /<f[ >]/);
  assert.match(sheet, /<autoFilter ref="A1:D3"/);
  assert.match(sheet, /state="frozen"/);
});

test('Office exports omit the old studio envelope and internal review notes', async () => {
  const header = '# 周报\n\n> 订单：周报　负责人：甲（模型）　方式：单人　日期：2026-12-20\n' +
    '> 由 模型 撰写：输入 10 / 输出 20 token，约 ¥0.01，用时 2 秒\n\n**摘要**：不对外的摘要\n\n';
  const source = header + '| 项目 | 状态 |\n| --- | --- |\n| 工单 | 已关闭 |\n\n' +
    '## 订单的验收标准\n\n1. 内部要求\n\n| 私有 | 表 |\n| --- | --- |\n| 预算 | 20 |';
  for (const format of ['docx', 'xlsx']) {
    const { text } = await roundTrip(source, format);
    assert.ok(text.includes('工单\t已关闭'));
    assert.doesNotMatch(text, /模型|摘要|token|验收标准|内部|预算/);
  }
});

test('Excel rejects missing tables, code fragments posing as tables and unsupported dimensions', async () => {
  const reject = (source, format, error) => assert.rejects(exportDocument(output(source), id, file, format),
    e => e.status === 409 && error.test(e.message));
  await reject('## 纯文字\n只适合导出 Word。', 'xlsx', /表格/);
  await reject('~~~\na|b\n---|---\n1|2\n~~~', 'xlsx', /表格/);
  await reject(('a|b\n---|---\n1|2\n\n').repeat(101), 'xlsx', /100/);
  await reject('a|b\n---|---\n1|' + '字'.repeat(32768), 'xlsx', /单元格/);
  const wide = ['列', '---', '值'].map(x => Array(64).fill(x).join('|')).join('\n');
  await reject(wide, 'docx', /63/);
  assert.match((await roundTrip(wide, 'xlsx')).xml('xl/worksheets/sheet1.xml'), /<c r="BL2"/);
  await reject('', 'docx', /为空/);
  await reject('  \t\n', 'docx', /正文/);
});

test('unreleased work, unknown paths, program files and unsupported formats are refused before reading', async () => {
  const out = {
    list: () => ({ downloadable: true, delivery: [file, '程序/README.md', '说明.txt'] }),
    read() { assert.fail('attempted to read a file outside the eligible delivery'); },
  };
  const reject = (name, format) => assert.rejects(exportDocument(out, id, name, format), { status: 409 });
  for (const name of [null, '', '../秘密.md', '过程记录.md', '文档/00-工作单.md', '说明.txt', '程序/README.md']) {
    await reject(name, 'docx');
  }
  await reject(file, 'html');
  out.list = () => ({ downloadable: false, delivery: [file] });
  await reject(file, 'docx');
});
