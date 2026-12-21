'use strict';
// Zip the registered delivery only. No walking the output folder or copying model transcripts.
const fs = require('node:fs');
const path = require('node:path');
const { zipSync } = require('fflate');

const MAX_BYTES = 32 * 1024 * 1024, MAX_FILES = 1024;
function fail(message, status = 409) { throw Object.assign(new Error(message), { status }); }

// Older reports have a generated cover sheet, internal decisions and an optional test log.
// Match the studio's own envelope: plain customer documents and program files stay byte-exact.
function documentBody(data, tests) {
  if (!Buffer.isBuffer(data)) data = Buffer.from(data);
  const text = data.toString('utf8').replace(/\r\n/g, '\n');
  const header = /^(# [^\n]+)\n\n> (?:订单：[^\n]+　负责人：[^\n]+　方式：[^\n]+|项目：[^\n]+　分工：[^\n]+　负责人：[^\n]+)　日期：[^\n]+\n/.exec(text);
  if (!header) return data;
  const rest = text.slice(header[0].length);
  if (/^> (?:模型没写成（|正文由模板生成；)/.test(rest)) fail('这份交付只有模板，请重新生成');
  const metadata = /^> 由 [^\n]+ 撰写：输入 [^\n]+ token[^\n]*，用时 \d+ 秒\n\n\*\*摘要\*\*：[\s\S]*?\n\n/.exec(rest);
  if (!metadata) return data;
  const body = rest.slice(metadata[0].length)
    .replace(/^\*\*依据\*\*：\n\n(?:- [^\n]*\n)+\n/, '')
    .split(/(?:^|\n)## (?:(?:交付位置|代码位置)\n\n- 代码库：|(?:待老板确认|过程中老板的决定)\n\n- |订单的验收标准\n\n1\. )/, 1)[0]
    .trimEnd();
  // Model notes are drafted before the tests run. Include measured counts, without raw logs or local paths.
  const result = tests ? [
    '## 工作室实际测试结果', '',
    `通过 ${tests.pass} 项，失败 ${tests.fail} 项，跳过 ${tests.skipped} 项。`,
    '以上数据来自测试分工交付时的运行记录。下方说明写于运行之前，验收后自行修改的代码需要重新测试。', '',
  ].join('\n') : '';
  return body || result ? Buffer.from([header[1], result, body].filter(Boolean).join('\n\n') + '\n') : null;
}

function readPart(file, remaining) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink > 1) fail('请检查成品文件夹里的链接');
    if (st.size > remaining) fail('成品超过 32 MB，请打开成品文件夹取用', 413);
    const data = Buffer.alloc(st.size);
    for (let i = 0; i < data.length;) {
      const n = fs.readSync(fd, data, i, data.length - i);
      if (!n) fail('文件正在修改，请稍后重试');
      i += n;
    }
    return { data, mtime: st.mtime };
  } finally { fs.closeSync(fd); }
}

function downloadZip(outputs, id) {
  const out = outputs.list(id);
  if (!out.downloadable) fail('请先完成生成和检查，确认成品文件完整。多人项目需先验收');
  if (out.delivery.length > MAX_FILES) fail('文件超过 1024 个，请打开成品文件夹取用', 413);
  const entries = Object.create(null), seen = new Set();
  let remaining = MAX_BYTES;
  for (const rel of out.delivery) {
    const parts = rel.split('/');
    if (Buffer.byteLength(rel) > 4096 || parts.some(s => !s || /[\\:<>"|?*\x00-\x1f]|[. ]$/.test(s) || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(s)))
      fail('成品路径无效，请检查文件名');
    if (parts.some(s => /^(\.git|\.env(?:\..*)?|\.npmrc|\.netrc|\.pypirc|.*\.(pem|key))$/i.test(s))) continue;
    if (/^(?:过程记录(?:\.md|\/)|文档\/(?:00-工作单|99-项目总结)\.md$)/.test(rel)) continue;
    const key = rel.normalize('NFC').toLowerCase();
    if (seen.has(key)) fail('成品中存在同名文件，请检查后再下载');
    seen.add(key);
    const part = readPart(outputs.resolve(id, rel), remaining);
    remaining -= part.data.length;
    // The initial project README is an internal work assignment, not a user manual.
    if (rel === '程序/README.md' && id.startsWith('p:') &&
        /\n## 分工\r?\n\r?\n\| # \| 分工 \| 负责人 \| 交付物 \|[\s\S]*\n后端完成后：/.test(part.data.toString('utf8'))) continue;
    const data = parts[0] === '程序' ? part.data : documentBody(part.data, out.tests?.[rel]);
    if (data) {
      const year = part.mtime.getFullYear();
      entries[rel] = [data, { mtime: year >= 1980 && year <= 2099 ? part.mtime : new Date() }];
    }
  }
  if (!Object.keys(entries).length) fail('还没有可打包的交付文件');
  return { filename: path.basename(out.dir) + '.zip', data: Buffer.from(zipSync(entries, { level: 1 })) };
}

module.exports = { downloadZip, documentBody };
