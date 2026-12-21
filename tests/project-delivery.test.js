'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createCompany } = require('../lib/company');
const { createExecution } = require('../lib/execution');
const G = require('../lib/git');

const meta = { model: 'fixture', input_tokens: 1, output_tokens: 2, cny: 0.01, ms: 10 };
const result = files => ({ ok: true, data: { files, summary: '交付', notes: '运行说明', document: '正文' }, meta });
const role = (name, who = 'dev', deps = []) => ({ name, out: name, who, deps });
const settle = () => new Promise(resolve => setImmediate(resolve));

function fixture(t, write, onChange) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-project-delivery-'));
  const co = createCompany(root, { writer: { status: () => ({ fake:true }), write } });
  co.syncEmployees(['dev', 'qa'].map(id => ({ id, name: id, model: 'fixture', profile: { type: 'codex' } })));
  const ex = createExecution(co, { onChange });
  t.after(() => {
    ex.close(); co.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const launch = (roles = [role('代码开发')], autonomous = false) => {
    const p = co.launchProject({ name: '修订交付', roles, autonomous });
    return { ...p, dir: path.join(root, 'repos', p.slug) };
  };
  return { co, ex, launch };
}

test('failed generation creates no sample app or docs, and failed revisions preserve the actual handover', async t => {
  const fail = { ok: false, reason: '模型暂不可用' };
  const queue = [fail, result({ 'server/logic.js': 'exports.value = 42;' }), fail, result({ 'README.md': '运行说明' })];
  const prompts = [];
  const { co, ex, launch } = fixture(t, args => { prompts.push(args.prompt); return { ...queue.shift() }; });
  const p = launch([role('后端开发')]), id = `p:${p.id}:0`;
  ex.createJobs(p.id); await settle();
  assert.equal(ex.snapshot().jobs[0].status, 'failed');
  assert.deepEqual(G.branches(p.dir), ['main']);
  assert.equal(co.git.prs(p.slug).length, 0);
  assert.equal(co.databases().length, 1);
  assert.equal(co.docs.tree().filter(f => f.startsWith('项目/')).length, 1);
  ex.revise(id, '重新生成'); await settle();
  const before = ex.snapshot().projects[0].roles[0].artifacts;
  const doc = before.find(a => a.type === 'doc').path;
  const history = co.docs.file(doc).history;
  ex.revise(id, '补充说明'); await settle();
  assert.match(ex.snapshot().jobs[0].error, /模型暂不可用/);
  assert.deepEqual(ex.snapshot().projects[0].roles[0].artifacts, before);
  assert.deepEqual(co.docs.file(doc).history, history);
  assert.equal(co.git.prs(p.slug).length, 1);
  assert.throws(() => ex.review(p.id, { stars: 3 }), /生成失败/);
  ex.revise(id, '补充运行说明'); await settle();
  assert.match(prompts.at(-1), /exports.value = 42/);
  assert.equal(G.show(p.dir, 'feat/role-1-r4', 'server/logic.js'), 'exports.value = 42;');
});

test('an invalid database revision keeps the old preview; a seed-only fix reuses the branch schema', async t => {
  const queue = [
    { 'server/schema.sql': 'CREATE TABLE samples (v INTEGER);', 'server/seed.sql': 'INSERT INTO samples VALUES (3);' },
    { 'server/seed.sql': 'INSERT INTO missing VALUES (7);' },
    { 'server/seed.sql': 'INSERT INTO samples VALUES (9);' },
  ];
  const { co, ex, launch } = fixture(t, () => result(queue.shift()));
  const p = launch([role('后端开发')]), id = `p:${p.id}:0`;
  const value = () => co.query(`${p.slug}.db`, 'SELECT v FROM samples').rows[0].v;
  ex.createJobs(p.id); await settle();
  assert.equal(value(), 3);
  ex.revise(id, '更改初始值'); await settle();
  assert.match(ex.snapshot().jobs[0].error, /业务库初始化失败/);
  assert.equal(value(), 3);
  ex.revise(id, '修复表名'); await settle();
  assert.equal(value(), 9);
  assert.equal(ex.snapshot().projects[0].status, 'review');
});

test('an empty or unregistered test file cannot release a build', async t => {
  const { co, launch } = fixture(t, () => result({ 'tests/placeholder.test.js': '// TODO' }));
  const p = launch();
  await co.roleDone(p.id, 0, { attempt: 1 });
  assert.throws(() => co.projectReview(p.id, { stars: 3 }), /集成测试未通过/);
  assert.deepEqual(G.tags(p.dir), []);
});

test('each QA file runs against a clean copy with a minimal environment, including on final acceptance', async t => {
  const key = 'STUDIO_QA_PARENT_ONLY';
  process.env[key] = 'fixture';
  t.after(() => { delete process.env[key]; });
  const files = {
    'tests/a.test.cjs': `const test=require('node:test'), fs=require('node:fs'), assert=require('node:assert/strict');
      test('isolated', () => {
        assert.equal(process.env.${key}, undefined);
        assert.equal(fs.existsSync('.git'), false);
        assert.equal(require('../server/value.js').value, 42);
        fs.writeFileSync('server/value.js','exports.value = 0;');
      });`,
    'tests/nested/b.test.mjs': `import test from 'node:test'; import assert from 'node:assert/strict';
      import api from '../../server/value.js';
      test('fresh copy', () => assert.equal(api.value,42));`,
  };
  const { ex, launch } = fixture(t, args => result(args.kind === 'test' ? files : { 'server/value.js': 'exports.value = 42;' }));
  const p = launch([role('代码开发'), role('集成测试', 'qa', [0])]);
  ex.createJobs(p.id); await settle();
  assert.equal(ex.snapshot().projects[0].status, 'review');
  const accepted = ex.review(p.id, { stars: 3 });
  assert.equal(accepted.artifacts.find(a => a.type === 'test').pass, 2);
  assert.equal(G.show(p.dir, 'main', 'server/value.js'), 'exports.value = 42;');
  assert.equal(G.git(p.dir, ['status', '--porcelain']), '');
});

test('QA cannot silently replace an upstream implementation with its own', async t => {
  const { ex, launch } = fixture(t, args => result({ 'web/app.js': args.kind === 'test' ? 'fake()' : 'run()' }));
  const p = launch([role('代码开发'), role('集成测试', 'qa', [0])]);
  ex.createJobs(p.id); await settle();
  assert.match(ex.snapshot().jobs.find(j => j.role_idx === 1).error, /不能改写业务代码/);
  assert.equal(ex.snapshot().projects[0].status, 'blocked');
  assert.deepEqual(G.tags(p.dir), []);
});

test('resuming after the last call publishes the final version through the export callback', async t => {
  const changes = [];
  let release;
  const { ex, launch } = fixture(t, args => args.kind === 'discussion'
    ? { ok: true, data: { action: 'continue', message: '开工', target_roles: [] }, meta }
    : new Promise(resolve => { release = () => resolve(result({})); }),
    work => changes.push([work, ex.snapshot().projects[0].status]));
  const p = launch([role('需求规划')], true);
  ex.createJobs(p.id); await settle();
  ex.pause(p.id, true); release(); await settle();
  ex.createJobs(p.id); await settle(); // a delayed duplicate start must not remove the pause
  assert.equal(ex.snapshot().projects[0].status, 'paused');
  ex.pause(p.id, false); await settle();
  assert.deepEqual(changes.at(-1), [`p:${p.id}`, 'done']);
});

test('an accepted document is never overwritten by a stale revision action', async t => {
  let calls = 0;
  const { co, ex } = fixture(t, () => { calls++; return result({}); });
  co.addOrder({ id: 'accepted', title: '确认件', source: 'custom' });
  ex.startOrder('accepted', 'dev'); await settle();
  ex.approve('o:accepted');
  assert.throws(() => ex.revise('o:accepted', '重新执行'), /已经验收/);
  await settle();
  assert.equal(calls, 1);
  assert.equal(ex.snapshot().jobs[0].status, 'done');
});

test('a failed code order retry retains the last exportable commit without claiming a new delivery', async t => {
  let n = 0;
  const { co, ex } = fixture(t, () => ++n === 1 ? result({ 'index.js': 'run()' }) : { ok: false, reason: '模型超时' });
  co.addOrder({ id: 'tool', title: '工具', source: 'custom', spec: { deliverable: { kind: 'code' } } });
  ex.startOrder('tool', 'dev'); await settle();
  const commit = ex.snapshot().jobs[0].result.artifacts.find(a => a.type === 'commit');
  assert.ok(commit?.hash);
  ex.revise('o:tool', '增加帮助命令'); await settle();
  const job = ex.snapshot().jobs[0];
  assert.equal(job.status, 'failed');
  assert.deepEqual(job.result.artifacts.find(a => a.type === 'commit'), commit);
  assert.match(job.error, /模型超时/);
  assert.throws(() => ex.approve('o:tool'), /尚未达到/);
});

test('context posted during a discussion failure is retained without starting other calls until explicit retry', async t => {
  const calls = [];
  const { ex, launch } = fixture(t, args => {
    calls.push(args);
    if (calls.length === 1) return { ok: false, reason: '暂时离线' };
    return args.kind === 'discussion' ? { ok: true, data: { action: 'continue', message: '确认', target_roles: [] }, meta } : result({});
  });
  const p = launch([role('需求规划'), role('说明文档', 'qa', [0])], true);
  ex.createJobs(p.id); await settle();
  const failed = ex.snapshot().projects[0].discussion.find(turn => turn.status === 'failed');
  ex.postMessage(p.id, { clientId: 'new-info-001', body: '补充材料只用中文。' }); await settle();
  assert.equal(calls.length, 1);
  assert.equal(ex.snapshot().projects[0].status, 'blocked');
  ex.retryDiscussion(failed.id); await settle();
  assert.match(calls[1].prompt, /补充材料只用中文/);
  assert.equal(calls.length, 5);
  assert.equal(ex.snapshot().projects[0].status, 'done');
});
