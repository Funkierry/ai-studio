'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const G = require('../lib/git');
const { createCompany } = require('../lib/company');
const { createExecution } = require('../lib/execution');
const team = require('../lib/team-contract');

const settle = () => new Promise(resolve => setImmediate(resolve));
const guide = '# 项目看板（联调版）\n运行 node server/index.js\n测试 node --test\n';
async function fixture(t, deliver) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-contract-'));
  const calls = [];
  const writer = {
    status: () => ({ fake: false }),
    write(args) {
      calls.push(args);
      const meta = { model: 'fixture', input_tokens: 12, output_tokens: 18, ms: 1, cny: 0 };
      const data = args.kind === 'discussion' ? { message: '核对交付', action: 'continue', target_roles: [] }
        : { document: '协作约定', summary: '本轮交付', notes: '联调记录', files: deliver(args.kind) };
      return { ok: true, meta, data };
    },
  };
  const co = createCompany(root, { writer });
  const ex = createExecution(co);
  t.after(() => {
    ex.close(); co.close();
    if (path.dirname(root) === path.resolve(os.tmpdir()) && path.basename(root).startsWith('studio-contract-'))
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const { collaborationRoles } = await import('../public/collaboration-plan.js');
  const roles = collaborationRoles({ planner: 'pm', backend: 'api', frontend: 'ui', tester: 'qa' });
  co.syncEmployees(roles.map(r => ({ id: r.who, name: r.who, model: 'fixture' })));
  const p = co.launchProject({ name: '团队看板', roles });
  return { calls, co, ex, p, dir: path.join(root, 'repos', p.slug) };
}

test('rejects cross-role writes, missing entry points and starter instructions before opening PRs', async t => {
  let reply;
  const { co, p, dir } = await fixture(t, () => reply);
  for (const [idx, files, reason] of [
    [1, { 'web/app.js': 'x' }, /后端开发.*web\/app.js/],
    [2, { 'package.json': '{}' }, /前端开发.*package.json/],
    [3, { 'server/index.js': 'x' }, /集成测试.*server\/index.js/],
    [1, { 'server/db.js': 'x' }, /后端开发.*server\/index.js/],
    [1, { 'server/index.js': 'x', 'package.json': '{' }, /package.json 的 JSON/],
    [1, { 'server/index.js': 'x', 'package.json': '{"scripts":{"test":"node --test tests/"}}' }, /npm test.*测试目录/],
    [2, { 'web/index.html': '  ' }, /前端开发.*web\/index.html/],
    [3, { 'tests/a.test.js': 'x' }, /集成测试.*README.md/],
    [3, { 'README.md': '启动 node server/index.js' }, /集成测试.*启动和测试命令/],
  ]) {
    reply = files;
    await assert.rejects(co.roleDone(p.id, idx, { attempt: 1 }), reason);
  }
  assert.deepEqual(G.branches(dir), ['main']);
  assert.equal(co.git.prs(p.slug).length, 0);
  assert.deepEqual(co.docs.tree().filter(f => f.startsWith('项目/')), ['项目/' + p.slug + '/00-工作单.md']);
});

test('incremental team revisions keep the QA guide and see only current upstream code, including in discussions', async t => {
  let value = 1;
  const { calls, co, ex, p, dir } = await fixture(t, kind => {
    if (kind === 'backend') return {
      ...(value === 1 && { 'server/index.js': "module.exports = require('./version');" }),
      'server/version.js': 'module.exports = "version-' + value + '";',
    };
    if (kind === 'frontend') return { 'web/index.html': '<main>看板入口</main>' };
    if (kind === 'test') return {
      ...(value === 1 && { 'README.md': guide }),
      'tests/board.test.js': "require('node:test')('version', () => require('node:assert/strict').equal(require('../server'), 'version-" + value + "'));",
    };
    return {};
  });
  ex.createJobs(p.id); await settle();
  ex.approve('p:' + p.id + ':0'); await settle();
  assert.equal(ex.snapshot().projects[0].status, 'review');
  value = 2;
  ex.revise('p:' + p.id + ':1', '调整版本值'); await settle();
  assert.equal(ex.snapshot().projects[0].status, 'review');
  const qa = calls.filter(c => c.kind === 'test').at(-1);
  assert.ok(qa.prompt.includes(guide));
  assert.match(qa.prompt, /module.exports = "version-2"/);
  assert.doesNotMatch(qa.prompt, /module.exports = "version-1"/);
  await co.discuss({ project_id: p.id, role_idx: 3, employee: 'qa', purpose: 'triage', id: 1, attempt: 1 });
  assert.match(calls.at(-1).prompt, /module.exports = "version-2"/);
  assert.match(calls.at(-1).prompt, /# 项目看板（联调版）/);
  const accepted = ex.review(p.id, { stars: 3 });
  assert.equal(accepted.artifacts.find(a => a.type === 'test').pass, 1);
  assert.equal(G.show(dir, 'main', 'README.md'), guide.trimEnd());
  assert.equal(G.show(dir, 'main', 'server/version.js'), 'module.exports = "version-2";');
});

test('custom workflows keep their own layouts and Windows instructions are supported', () => {
  assert.equal(team.isWebTeam(['prd', 'backend', 'frontend', 'test'].map(kind => ({ kind, output: '模块' }))), false);
  const qa = { kind: 'test', name: '集成测试' };
  for (const readme of ['npm start\nnpm test', 'node .\\server\\index.js\nnode --test tests/*.test.js'])
    assert.doesNotThrow(() => team.checkEntry(qa, () => readme));
});
