'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { unzipSync } = require('fflate');
const { open } = require('../lib/store');
const G = require('../lib/git');
const { createOutputs } = require('../lib/outputs');
const { downloadZip, documentBody } = require('../lib/download');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'delivery-'));
  const paths = { docs: path.join(dir, 'docs'), repos: path.join(dir, 'repos') };
  const db = open(':memory:');
  const trail = { record: () => [['过程记录.md', '内部讨论'], ['过程记录/调用-001.md', '完整任务书']] };
  const outputs = createOutputs({ executionStore: db, paths }, path.join(dir, '成品'), { trail });
  function write(rel, text) {
    const file = path.join(paths.docs, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    return file;
  }
  function order(id, title, content) {
    const rel = '交付/' + id + '.md';
    db.prepare('INSERT INTO orders(id,title,doc_path,status,source) VALUES(?,?,?, ?,?)').run(id, title, rel, 'done', 'custom');
    return write(rel, content);
  }
  t.after(() => {
    db.close();
    if (path.dirname(dir) === path.resolve(os.tmpdir()) && path.basename(dir).startsWith('delivery-'))
      fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, paths, db, outputs, write, order };
}

test('ZIP retains user edits, UTF-8 filenames and document content without private records or neighbouring files', t => {
  const { outputs, order } = fixture(t);
  const source = order('abcdef12-1', '过程记录', '正文');
  const a = outputs.list('o:abcdef12-1');
  const mine = '# 我的版本\r\n\r\n## 过程中老板的决定\r\n\r\n- 这段属于新文档正文。\r\n';
  assert.equal(outputs.read('o:abcdef12-1', '过程记录.md').content, '内部讨论');
  assert.equal(outputs.read('o:abcdef12-1', '过程记录-正文.md').content, '正文');
  fs.writeFileSync(path.join(a.dir, '过程记录-正文.md'), mine);
  fs.writeFileSync(path.join(a.dir, '另存的笔记.md'), '不要发出去');
  fs.writeFileSync(source, '归档内容发生变化');
  fs.utimesSync(source, new Date(0), new Date(0));

  order('abcdef12-2', '过程记录', '另一单');
  const b = outputs.list('o:abcdef12-2');
  assert.notEqual(a.dir, b.dir);
  assert.equal(outputs.read('o:abcdef12-2', '过程记录-正文.md').content, '另一单');
  const { filename, data } = downloadZip(outputs, 'o:abcdef12-1');
  assert.equal(filename, '过程记录-abcdef12.zip');
  const files = unzipSync(data);
  assert.deepEqual(Object.keys(files), ['过程记录-正文.md']);
  assert.equal(Buffer.from(files['过程记录-正文.md']).toString(), mine);
  assert.equal(outputs.read('o:abcdef12-1', '过程记录-正文.md').content, mine);
});

test('only the old, generated envelope is stripped; failed placeholder templates are rejected', () => {
  const head = '# 周报\n\n> 订单：周报　负责人：甲（模型）　方式：单人　日期：2026-12-20\n';
  const meta = '> 由 模型 撰写：输入 10 / 输出 20 token，约 ¥0.01，用时 2 秒\n\n**摘要**：发给同事看\n\n';
  const legacy = head + meta + '## 本周\n\n项目上线。\n\n## 订单的验收标准\n\n1. 内部标准\n';
  assert.equal(documentBody(legacy).toString(), '# 周报\n\n## 本周\n\n项目上线。\n');
  assert.equal(documentBody(head + '正文').toString(), head + '正文');
  const report = documentBody(legacy, { pass: 27, fail: 0, skipped: 1, log: 'private run log' }).toString();
  assert.match(report, /通过 27 项，失败 0 项，跳过 1 项。[\s\S]*项目上线/);
  assert.doesNotMatch(report, /private run log|内部标准|token/);
  assert.throws(() => documentBody(head + '> 模型没写成（没有配置）'), { status: 409 });
});

test('changing the output root keeps registered historical edits in place but never creates new work in the legacy root', t => {
  const { dir, paths, db, outputs, order } = fixture(t);
  const co = { executionStore: db, paths }, current = path.join(dir, '新成品');
  order('old', '历史报告', '归档原文');
  const first = outputs.list('o:old');
  assert.equal(path.dirname(first.dir), outputs.root);
  fs.writeFileSync(path.join(first.dir, '历史报告.md'), '手工修订版本');
  const withoutLegacy = createOutputs(co, current);
  assert.throws(() => withoutLegacy.resolve('o:old', '历史报告.md'), { status: 404 });

  const next = createOutputs(co, current, { legacyRoot: outputs.root });
  assert.equal(next.list('o:old').dir, first.dir);
  assert.equal(next.read('o:old', '历史报告.md').content, '手工修订版本');
  const zip = unzipSync(downloadZip(next, 'o:old').data);
  assert.equal(Buffer.from(zip['历史报告.md']).toString(), '手工修订版本');
  assert.equal(fs.existsSync(current), false);
  order('new', '新订单', '最新交付');
  assert.equal(path.dirname(next.list('o:new').dir), current);
  assert.deepEqual(fs.readdirSync(outputs.root), [path.basename(first.dir)]);

  const moved = path.join(dir, '手工另存');
  fs.renameSync(first.dir, moved);
  assert.equal(path.dirname(next.list('o:old').dir), current);
  assert.equal(fs.existsSync(first.dir), false);
  assert.equal(next.read('o:old', '历史报告.md').content, '归档原文');
  db.prepare('UPDATE exports SET dir=? WHERE work=?').run(moved, 'o:old');
  assert.throws(() => next.resolve('o:old', '历史报告.md'), { status: 404 });
  assert.equal(path.dirname(next.list('o:old').dir), current);
  assert.equal(fs.readFileSync(path.join(moved, '历史报告.md'), 'utf8'), '手工修订版本');
});

test('a previous test branch cannot overwrite repaired code in the output preview', t => {
  const { paths, db, outputs } = fixture(t);
  const repo = path.join(paths.repos, 'repair');
  const author = { name: 'dev', email: 'dev@local.test' };
  const commit = (branch, files) => G.commit(repo, { author, message: branch, branch, files });
  G.init(repo);
  commit('main', { 'README.md': 'original' });
  commit('impl', { 'server/index.js': 'first' });
  G.prepareBranch(repo, 'qa', ['impl']);
  const testBranch = commit('qa', { 'README.md': 'instructions', 'tests/http.test.js': 'test' });
  G.prepareBranch(repo, 'repair', ['impl']);
  const fixed = commit('repair', { 'server/index.js': 'fixed' });
  db.exec("INSERT INTO projects(id,slug,status) VALUES(1,'repair','running')");
  const add = db.prepare('INSERT INTO roles(project_id,idx,kind,status,artifacts) VALUES(1,?,?,?,?)');
  add.run(0, 'backend', 'done', JSON.stringify([{ type: 'commit', ...fixed }]));
  add.run(1, 'test', 'wait', JSON.stringify([{ type: 'commit', ...testBranch }]));
  outputs.list('p:1');
  assert.equal(outputs.read('p:1', '程序/server/index.js').content, 'fixed');
  assert.equal(outputs.read('p:1', '程序/README.md').content, 'instructions');
});

test('a released program includes real files and clean role docs only; blocked or failed tests disable export', t => {
  const { paths, db, outputs, write } = fixture(t);
  const repo = path.join(paths.repos, '1-计数器');
  const source = '<h1>计数器</h1>\n';
  G.init(repo);
  const commit = G.commit(repo, { author: { name: 'dev', email: 'dev@local.test' }, message: '交付程序',
    files: { 'web/index.html': source, 'web/中文.js': 'let n=0;', '.env': 'private', 'README.md': '# 运行\n打开 web/index.html。' } });
  db.exec("INSERT INTO projects(id,slug,status) VALUES(1,'1-计数器','review')");
  const doc = '项目/1-计数器/01-前端.md';
  const artifacts = [{ type: 'commit', ...commit }, { type: 'doc', path: doc }, { type: 'test', pass: 4, fail: 0, code: 0 }];
  db.prepare("INSERT INTO roles(project_id,idx,artifacts,status) VALUES(1,0,?,'done')").run(JSON.stringify(artifacts));
  write('项目/1-计数器/00-工作单.md', '内部材料');
  write('项目/1-计数器/99-项目总结.md', '内部总结');
  write('项目/1-计数器/额外的文档.md', '内部材料');
  write(doc, '# 使用说明\n\n> 项目：计数器　分工：前端　负责人：小开（模型）　日期：2026-12-20\n' +
    '> 由 模型 撰写：输入 1 / 输出 3 token，用时 1 秒\n\n**摘要**：内部摘要\n\n' +
    '**依据**：\n\n- 需求（同事）\n\n点击加号。\n\n## 交付位置\n\n- 代码库：内部名\n');
  assert.throws(() => downloadZip(outputs, 'p:1'), { status: 409 });
  db.exec("UPDATE projects SET status='done'");
  const files = unzipSync(downloadZip(outputs, 'p:1').data);
  assert.deepEqual(Object.keys(files).sort(), ['文档/01-前端.md', '程序/README.md', '程序/web/index.html', '程序/web/中文.js'].sort());
  const readme = Buffer.from(files['文档/01-前端.md']).toString();
  assert.match(readme, /^# 使用说明\n\n## 工作室实际测试结果\n\n通过 4 项，失败 0 项，跳过 0 项。\n[^\n]+\n+点击加号。\n$/);
  assert.doesNotMatch(readme, /内部|负责人|token|同事|代码库/);
  assert.equal(Buffer.from(files['程序/web/index.html']).toString(), source);
  assert.equal(Buffer.from(files['程序/web/中文.js']).toString(), 'let n=0;');
  artifacts[2].fail = 1;
  db.prepare('UPDATE roles SET artifacts=?').run(JSON.stringify(artifacts));
  assert.throws(() => downloadZip(outputs, 'p:1'), { status: 409 });
});

test('a failed code revision keeps the previous program on disk and disables packaging', t => {
  const { paths, db, outputs, order } = fixture(t);
  order('one', '小工具', '第一份说明');
  db.exec("UPDATE orders SET status='review'");
  const repo = path.join(paths.repos, 'one');
  G.init(repo);
  const commit = G.commit(repo, { author: { name: 'dev', email: 'dev@local.test' }, message: '程序', files: { 'app.js': 'let x=1;' } });
  db.prepare("INSERT INTO jobs(id,order_id,status,result) VALUES('o:one','one','review',?)")
    .run(JSON.stringify({ artifacts: [{ type: 'commit', repo: 'one', ...commit }] }));
  assert.ok(outputs.list('o:one').downloadable);
  db.exec("UPDATE orders SET status='failed'; UPDATE jobs SET status='failed',result='{}'");
  assert.throws(() => downloadZip(outputs, 'o:one'), { status: 409 });
  assert.equal(outputs.read('o:one', '程序/app.js').content, 'let x=1;');
});

test('preview overlays only branch changes and an untracked destination blocks the whole update', t => {
  const { paths, db, outputs } = fixture(t);
  const repo = path.join(paths.repos, '1-demo'), author = { name: 'dev', email: 'dev@local.test' };
  G.init(repo);
  G.commit(repo, { author, message: 'init', files: { 'README.md': '# draft' } });
  G.commit(repo, { author, branch: 'web', message: 'first', files: { 'README.md': '# run', 'web/a.js': 'v1' } });
  G.commit(repo, { author, branch: 'server', message: 'second', files: { 'server/b.js': 'server' } });
  db.exec("INSERT INTO projects(id,slug,status) VALUES(1,'1-demo','review')");
  for (const [idx, branch] of ['web', 'server'].entries()) {
    db.prepare("INSERT INTO roles(project_id,idx,artifacts,status) VALUES(1,?,?,'done')").run(idx, JSON.stringify([{ type: 'commit', branch }]));
  }
  const first = outputs.list('p:1');
  assert.equal(outputs.read('p:1', '程序/README.md').content, '# run');
  const extra = path.join(first.dir, '程序', 'web', 'extra.js');
  fs.writeFileSync(extra, 'personal');
  G.commit(repo, { author, branch: 'web', message: 'new', files: { 'web/a.js': 'v2', 'web/extra.js': 'studio' } });
  db.exec("UPDATE projects SET status='running'");
  assert.throws(() => outputs.sync('p:1'), { status: 409 });
  assert.equal(outputs.read('p:1', '程序/web/a.js').content, 'v1');
  assert.equal(fs.readFileSync(extra, 'utf8'), 'personal');
  fs.unlinkSync(extra);
  outputs.sync('p:1');
  assert.equal(outputs.read('p:1', '程序/web/a.js').content, 'v2');
});

test('a missing file, hard link, redirected directory, invalid path or oversized file cannot be archived', t => {
  const { dir, outputs, order } = fixture(t);
  order('one', '报告', '报告正文');
  const out = outputs.list('o:one');
  const file = path.join(out.dir, '报告.md');
  const outside = path.join(dir, '私有.md');
  fs.writeFileSync(outside, '内部资料');
  fs.unlinkSync(file);
  assert.throws(() => downloadZip(outputs, 'o:one'), { status: 409 });
  fs.linkSync(outside, file);
  assert.throws(() => outputs.read('o:one', '报告.md'), { status: 409 });
  assert.throws(() => downloadZip(outputs, 'o:one'), { status: 409 });
  fs.unlinkSync(file);
  fs.writeFileSync(file, 'a');
  fs.truncateSync(file, 32 * 1024 * 1024 + 1);
  assert.throws(() => downloadZip(outputs, 'o:one'), { status: 413 });
  const invalid = { list: () => ({ downloadable: true, delivery: ['程序/../文件.txt'] }) };
  assert.throws(() => downloadZip(invalid, 'p:1'), { status: 409 });
  const relocated = path.join(dir, 'relocated');
  fs.renameSync(out.dir, relocated);
  fs.symlinkSync(relocated, out.dir, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => downloadZip(outputs, 'o:one'), { status: 409 });
  assert.throws(() => outputs.resolve('o:one', '报告.md'), { status: 409 });
});
