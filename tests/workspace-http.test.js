'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { createServer } = require('node:net');
const { spawn } = require('node:child_process');
const { unzipSync } = require('fflate');
const { extractMaterial } = require('../lib/import-material');

async function unusedPort() {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  probe.close(); await once(probe, 'close');
  return port;
}

test('HTTP intake, idempotency, Chinese material, Office exports, restart and data directory lock', { timeout: 90000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-web-test-'));
  const port = await unusedPort(), base = `http://127.0.0.1:${port}/api/`;
  const children = new Set();
  const stop = async proc => {
    if (proc.exitCode != null || proc.signalCode != null) return;
    const exited = once(proc, 'exit'); proc.kill(); await exited;
  };
  t.after(async () => {
    await Promise.all([...children].map(stop));
    if (path.dirname(dir) === path.resolve(os.tmpdir()) && path.basename(dir).startsWith('studio-web-test-'))
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const start = (listen = port) => {
    const proc = spawn(process.execPath, [path.join(__dirname, '../server.js'), '--fake-llm', '--data', dir, '--out', path.join(dir, 'out'), '--port', String(listen)],
      { cwd: dir, windowsHide: true, env: { ...process.env, STUDIO_TEMP: dir } });
    children.add(proc);
    proc.log = '';
    for (const stream of [proc.stdout, proc.stderr]) stream.on('data', chunk => { proc.log += chunk; });
    return proc;
  };
  const request = (url, body) => fetch(base + url, body == null ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const get = async (url, body) => { const res = await request(url, body), obj = await res.json(); assert.equal(res.status, 200, obj.error); return obj; };
  async function ready(child) {
    for (let i = 0; i < 200; i++) {
      assert.equal(child.exitCode, null, child.log);
      if (await get('health').then(r => r.app === 'ai-studio', () => false)) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.fail(child.log);
  }
  const child = start();
  await ready(child);
  const second = start(await unusedPort());
  const [exit] = await once(second, 'exit');
  assert.equal(exit, 1); assert.match(second.log, /已有工作室/);
  assert.equal((await get('models')).fake, true);
  const { id: employee } = await get('workspace/employees', { type:'codex', name:'测试员工', connection:'local' });
  const packet = { requestId: randomUUID(), title: '隔离验收', goal: '按资料整理', refs: '中文内容🎵'.repeat(9000), criteria: ['完整'], employee, kind: 'doc' };
  const { id } = await get('workspace/works', packet);
  assert.equal((await get('workspace/works', packet)).id, id);
  const url = 'workspace/works/' + encodeURIComponent(id);
  assert.equal((await get(url + '/brief')).refs, packet.refs);
  const info = await get(url);
  assert.deepEqual(info.criteria, packet.criteria);
  assert.equal(info.outputs.downloadable, true);
  assert.equal((await get('workspace')).jobs.length, 1);
  assert.equal((await request(url + '/download?format=docx&path=过程记录.md')).status, 409);
  const file = info.outputs.delivery[0];
  const word = await request(url + '/download?format=docx&path=' + encodeURIComponent(file));
  assert.match(word.headers.get('content-type'), /wordprocessingml/);
  assert.match(decodeURIComponent(word.headers.get('content-disposition')), /隔离验收\.docx/);
  const base64 = Buffer.from(await word.arrayBuffer()).toString('base64');
  const material = await get('workspace/material', { name: '原文.docx', base64 });
  assert.match(material.text, /隔离验收/);
  assert.deepEqual(material, extractMaterial({ name: '原文.docx', base64 }));
  await get('workspace/jobs/' + encodeURIComponent(id) + '/approve', {});
  await stop(child);
  const next = start(); await ready(next);
  assert.equal((await get(url)).outputs.final, true);
  assert.equal((await get('workspace/works', packet)).id, id);
  const zip = await request(url + '/download');
  assert.equal(zip.headers.get('content-type'), 'application/zip');
  const archive = unzipSync(new Uint8Array(await zip.arrayBuffer()));
  assert.deepEqual(Object.keys(archive), [file]);
  assert.doesNotMatch(Buffer.from(archive[file]).toString(), /中文内容|输入|订单：/);
  assert.equal((await request('workspace/jobs/' + encodeURIComponent(id) + '/revise', { feedback:'覆盖' })).status, 409);
});
