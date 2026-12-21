'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createCompatible } = require('../lib/providers/compatible');

async function fixture(t, responses) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    calls.push(JSON.parse(body));
    const [content, finish_reason = 'stop'] = responses[calls.length - 1] || ['invalid'];
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ model: 'example', choices: [{ message: { content }, finish_reason }],
      usage: { prompt_tokens: 100, prompt_cache_hit_tokens: 20, completion_tokens: 10 } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const provider = createCompatible({ name: 'Test', baseURL: 'http://127.0.0.1:' + server.address().port, noKey: true,
    model: 'example', retryMalformedJson: true, prices: { input: 1, cachedInput: 0.5, output: 2 } });
  return { calls, run: () => provider.generate({ system: '讨论', example: '{}', prompt: '确认接口' }) };
}

test('a malformed discussion gets one clean retry, preserving both token and cost totals', async t => {
  const { calls, run } = await fixture(t, [['{"message":"没有转义"的引号"}'], ['```json\n{"message":"收到"}\n```']]);
  const r = await run();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].messages[1].content, '确认接口');
  assert.match(calls[1].messages[0].content, /合法的 JSON/);
  assert.equal(JSON.parse(r.text).message, '收到');
  assert.equal(r.input_tokens, 200);
  assert.equal(r.output_tokens, 20);
  assert.equal(r.usd, 220 / 1e6);
});

test('invalid structured replies stop at two responses and truncation never retries', async t => {
  const { calls, run } = await fixture(t, [[''], ['bad'], ['{', 'length']]);
  await assert.rejects(run(), /合法 JSON/);
  assert.equal(calls.length, 2);
  await assert.rejects(run(), /截断/);
  assert.equal(calls.length, 3);
});
