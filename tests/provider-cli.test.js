'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const childProcess = require('node:child_process');
const { execFile } = childProcess;
const request = { system: '只返回结构化结果', prompt: '第一行\n第二行', schema: { type: 'object' } };

// Exercise real pipes, exit codes and deadlines without calling any installed model.
function fixture(t, script) {
  const calls = [];
  t.mock.method(childProcess, 'execFile', (cmd, args, options, callback) => {
    calls.push({ cmd, args, options });
    const body = `const args = JSON.parse(process.argv[1]);\n${script(cmd, args)}`;
    return execFile(process.execPath, ['-e', body, JSON.stringify(args)], options, callback);
  });
  t.mock.method(childProcess, 'spawnSync', () => { throw new Error('unexpected synchronous probe'); });
  const id = require.resolve('../lib/providers/cli');
  delete require.cache[id];
  t.after(() => { delete require.cache[id]; });
  return { ...require(id), calls };
}

test('CLI readiness uses login status, deduplicates concurrent probes and never displays account data', async t => {
  let loggedIn = false;
  const { warm, claudeCode, codexCli, calls } = fixture(t, cmd => cmd === 'codex'
    ? 'console.error("Logged in using private@example.com")'
    : `console.log(JSON.stringify({ loggedIn: ${loggedIn}, email: 'private@example.com' })); process.exitCode = ${loggedIn ? 0 : 1}`);
  await Promise.all([warm(), warm()]);
  await warm();
  assert.deepEqual(calls.map(c => c.args), [['auth', 'status', '--json'], ['login', 'status']]);
  assert.equal(codexCli.status().configured, true);
  assert.equal(claudeCode.status().configured, false);
  assert.match(claudeCode.status().hint, /claude auth login/);
  loggedIn = true;
  await warm(['claude'], { force: true });
  assert.equal(claudeCode.status().configured, true);
  assert.doesNotMatch(JSON.stringify([claudeCode.status(), codexCli.status()]), /private@example/);
});

test('unrecognized login output is unavailable, signed-out Codex explains how to log in', async t => {
  const { warm, claudeCode, codexCli } = fixture(t, cmd => cmd === 'codex'
    ? 'console.error("Not logged in"); process.exitCode = 1'
    : 'console.log("unexpected")');
  await warm();
  assert.equal(claudeCode.status().configured, false);
  assert.match(claudeCode.status().hint, /无法确认/);
  assert.equal(codexCli.status().configured, false);
  assert.match(codexCli.status().hint, /codex login/);
});

test('Codex keeps the isolated answer, distinct usage counts and the complete brief', async t => {
  const previous = process.env.STUDIO_CODEX_ISOLATED;
  t.after(() => {
    if (previous == null) delete process.env.STUDIO_CODEX_ISOLATED;
    else process.env.STUDIO_CODEX_ISOLATED = previous;
  });
  process.env.STUDIO_CODEX_ISOLATED = '1';
  const { codexCli, calls } = fixture(t, () => `
    let text = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => { text += chunk; });
    process.stdin.on('end', () => {
      require('node:fs').writeFileSync(args[args.indexOf('-o') + 1], JSON.stringify({ text }));
      console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 201, cached_input_tokens: 117, output_tokens: 50 } }));
    });`);
  const result = await codexCli.generate(request);
  const brief = JSON.parse(result.text).text;
  assert.ok(brief.startsWith(request.system + '\n\n'));
  assert.match(brief, /不调用外部工具、不运行命令、不读写本机文件。只生成约定的 JSON 结果/);
  assert.ok(brief.endsWith('\n\n' + request.prompt));
  assert.equal(result.input_tokens, 201);
  assert.equal(result.output_tokens, 50);
  assert.equal(result.usd, null);
  assert.ok(calls[0].args.includes('--json'));
  assert.ok(calls[0].args.includes('read-only'));
  assert.ok(calls[0].args.includes('--ignore-user-config'));
  delete process.env.STUDIO_CODEX_ISOLATED;
  await codexCli.generate(request);
  assert.ok(!calls[1].args.includes('--ignore-user-config'));
  assert.equal(fs.existsSync(calls[0].options.cwd), false);
});

test('Claude preserves Chinese split across output chunks and rejects empty results', async t => {
  let empty = false;
  const { claudeCode } = fixture(t, () => empty ? 'console.log(JSON.stringify({ result: "  " }))' : `
    const data = Buffer.from(JSON.stringify({ structured_output: { document: "简体中文" } }));
    const mid = data.indexOf('简') + 1;
    process.stdout.write(data.subarray(0, mid));
    setTimeout(() => process.stdout.write(data.subarray(mid)), 30);`);
  assert.equal(JSON.parse((await claudeCode.generate(request)).text).document, '简体中文');
  empty = true;
  await assert.rejects(claudeCode.generate(request), /空内容/);
});

test('non-zero exit discards partial output, handles broken stdin and hides raw diagnostic data', async t => {
  const { codexCli, calls } = fixture(t, () => `
    require('node:fs').writeFileSync(args[args.indexOf('-o') + 1], '{"partial":true}');
    console.error('401 Unauthorized private@example.com');
    process.exitCode = 1;`);
  await assert.rejects(codexCli.generate({ ...request, prompt: 'x'.repeat(2000000) }), error => {
    assert.match(error.message, /codex login/);
    assert.doesNotMatch(error.message, /private@example/);
    return true;
  });
  assert.equal(fs.existsSync(calls[0].options.cwd), false);
});

test('a successful process still needs a result and cannot hand over a failed turn', async t => {
  let interrupted = false;
  const { codexCli } = fixture(t, () => interrupted ? `
    require('node:fs').writeFileSync(args[args.indexOf('-o') + 1], '{"partial":true}');
    console.log(JSON.stringify({ type: 'turn.failed', error: { message: 'rate limit' } }));` : '');
  await assert.rejects(codexCli.generate(request), /空内容/);
  interrupted = true;
  await assert.rejects(codexCli.generate(request), /限流/);
});

test('Codex flags unavailable account models with a project-local remedy', async t => {
  let diagnostic;
  const { codexCli } = fixture(t, () => 'console.error(' + JSON.stringify(diagnostic) + '); process.exitCode = 1;');
  for (diagnostic of ['model_not_found', 'model_not_in_accessible_catalog', 'not supported when using Codex with a ChatGPT account']) {
    await assert.rejects(codexCli.generate(request), /当前账号不支持所选模型.*codex debug models.*STUDIO_CODEX_MODEL/);
  }
});

test('a hung CLI is stopped by the configured deadline and its scratch directory is removed', async t => {
  const { claudeCode, calls } = fixture(t, () => 'setTimeout(() => {}, 10000);');
  const prev = process.env.STUDIO_CLI_TIMEOUT_MS;
  t.after(() => {
    if (prev == null) delete process.env.STUDIO_CLI_TIMEOUT_MS;
    else process.env.STUDIO_CLI_TIMEOUT_MS = prev;
  });
  process.env.STUDIO_CLI_TIMEOUT_MS = '200';
  await assert.rejects(claudeCode.generate(request), /已停止/);
  assert.equal(fs.existsSync(calls[0].options.cwd), false);
});
