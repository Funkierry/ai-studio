'use strict';
// AI 工作室 local server: serves the office and the company systems, and records everything that happens.
// Run: node server.js  →  http://localhost:5300
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
// API keys and model choices live in .env next to this file (see .env.example); load them before the model clients read them
const ENV_FILE = path.join(__dirname, '.env');
if (fs.existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);
if (process.env.STUDIO_TEMP) {
  const temp = path.resolve(process.env.STUDIO_TEMP);
  fs.mkdirSync(temp, { recursive: true });
  process.env.TMPDIR = process.env.TMP = process.env.TEMP = temp;
}
// --fake-llm: canned model output, for testing the pipeline without spending money
if (process.argv.includes('--fake-llm')) process.env.STUDIO_FAKE_LLM = '1';
const { createCompany } = require('./lib/company');

const arg = name => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : undefined; };
const PORT = +(arg('port') || process.env.PORT) || 5300;
const DATA = path.resolve(arg('data') || process.env.STUDIO_DATA || path.join(__dirname, 'data'));
const PUBLIC = path.join(__dirname, 'public');
// finished work is also saved as plain files here, one folder per piece of work
const ownData = DATA === path.join(__dirname, 'data');
const OUT = path.resolve(arg('out') || (ownData && process.env.STUDIO_OUT) || path.join(ownData ? __dirname : DATA, '成品'));
const legacyRoot = ownData && !arg('out') && process.env.STUDIO_LEGACY_OUT ? path.resolve(process.env.STUDIO_LEGACY_OUT) : undefined;
const { DatabaseSync } = require('node:sqlite');
const cli = require('./lib/providers/cli');
const { downloadZip } = require('./lib/download');
let co, execution, trail, outputs, preview, intake, history;

// Bind the port and hold a per-directory SQLite lock before recovering or scheduling any job.
// The OS releases it even on a crash. A second launcher must never interrupt the first instance.
function initialize(server) {
  fs.mkdirSync(DATA, { recursive: true });
  server.dataLock = new DatabaseSync(path.join(DATA, 'server.lock'));
  try { server.dataLock.exec('BEGIN EXCLUSIVE'); }
  catch { throw new Error('此数据目录已有工作室在运行，请使用原窗口，或指定另一个 --data 目录。'); }
  co = createCompany(DATA);
  trail = require('./lib/trail').createTrail(co);
  outputs = require('./lib/outputs').createOutputs(co, OUT, { trail, legacyRoot });
  const onChange = work => {
    try { outputs.sync(work); }
    catch (error) { console.error(`成品导出失败 ${work}：${error.message}`); }
  };
  execution = require('./lib/execution').createExecution(co, { onChange });
  intake = require('./lib/intake').createIntake(co, execution);
  history = require('./lib/chat-history').createChatHistory(co.executionStore);
  preview = require('./lib/preview').createPreview(co, outputs);
  execution.kick();
}

const routes = [];
const on = (method, pattern, fn) => routes.push({ method, fn, re: new RegExp(`^${pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)')}$`) });
const legacy = () => { throw Object.assign(new Error('执行已迁移到服务端，请刷新页面使用真实工作区'), { status: 409 }); };

on('GET', '/api/health', () => ({ app: 'ai-studio', version: require('./package.json').version }));
on('GET', '/api/state', () => co.state());
on('GET', '/api/summary', () => co.summary());
on('GET', '/api/models', async () => { await cli.warm(); return co.models(); });
on('POST', '/api/models/refresh', async () => { await cli.warm(undefined, { force: true }); return co.models(); });
on('GET', '/api/collaboration/filters', () => history.filters());
on('GET', '/api/collaboration/messages', (b,p,q) => history.search(Object.fromEntries(q)));
on('GET', '/api/collaboration/messages/:id/context', (b,p) => history.context(p.id));
on('GET', '/api/workspace', () => ({ ...execution.snapshot(), previewBase: preview.url(), outRoot: OUT, version: require('./package.json').version }));
// one piece of work in full: the record of how it went, and the files it has produced so far
on('POST', '/api/workspace/works', async b => { await cli.warm(); return intake.submit(b); });
on('POST', '/api/workspace/material', b => require('./lib/import-material').extractMaterial(b));
on('GET', '/api/workspace/works/:id/brief', (b,p) => intake.read(p.id));
on('GET', '/api/workspace/works/:id/download', (b,p,q) => {
  const format = q.get('format') || 'zip';
  if (format === 'zip') return downloadZip(outputs, p.id);
  return require('./lib/office-export').exportDocument(outputs, p.id, q.get('path'), format);
});
on('GET', '/api/workspace/works/:id', (b, p) => {
  const record = { trail: trail.of(p.id), criteria: intake.read(p.id).criteria };
  try { return { ...record, outputs: outputs.list(p.id) }; }
  catch (e) { return { ...record, outputs: { root: OUT, files: [], error: e.message } }; }
});
on('GET', '/api/workspace/works/:id/file', (b, p, q) => outputs.read(p.id, q.get('path')));
on('POST', '/api/workspace/works/:id/open', (b, p) => outputs.open(p.id));
on('POST', '/api/workspace/outputs/open', () => outputs.open());
on('GET', '/api/workspace/calls/:id', (b, p) => trail.call(p.id));
on('GET', '/api/workspace/projects/:id/messages', (b,p,q) => execution.messages(+p.id, {after:Math.max(0,Number(q.get('after'))||0),before:Math.max(0,Number(q.get('before'))||0)}));
on('POST', '/api/workspace/projects/:id/messages', (b,p) => execution.postMessage(+p.id,b));
on('POST', '/api/workspace/discussions/:id/retry', (b,p) => execution.retryDiscussion(+p.id));
on('POST', '/api/workspace/employees', b => execution.addEmployee(b));
on('POST', '/api/workspace/employees/:id', (b,p) => execution.updateEmployee(p.id,b));
on('POST', '/api/workspace/employees/:id/connection', (b,p) => execution.updateEmployeeConnection(p.id,b));
on('POST', '/api/workspace/projects/:id/start', (b, p) => execution.createJobs(+p.id));
on('POST', '/api/workspace/projects/:id/pause', (b, p) => execution.pause(+p.id, !!b.paused));
on('POST', '/api/workspace/orders/:id/start', (b, p) => execution.startOrder(p.id, b.employee));
on('POST', '/api/workspace/jobs/:id/revise', (b, p) => execution.revise(p.id, b.feedback));
on('POST', '/api/workspace/jobs/:id/approve', (b, p) => execution.approve(p.id));
on('POST', '/api/employees/sync', legacy);
on('POST', '/api/orders', b => {
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(b.id || '') || typeof b.title !== 'string' || !b.title.trim())
    throw Object.assign(new Error('请检查订单编号和标题'), { status: 400 });
  if (['incoming','preset'].includes(b.source)) throw Object.assign(new Error('真实工作区不接收演示订单，请刷新页面'), { status: 409 });
  return co.addOrder(b);
});
on('POST', '/api/orders/:id/update', (b, p) => co.updateOrder(p.id, b));
on('POST', '/api/orders/:id/plan', legacy);
on('POST', '/api/orders/:id/deliver', legacy);
on('POST', '/api/orders/:id', legacy);
on('POST', '/api/events', legacy);
on('POST', '/api/approvals', legacy);
on('POST', '/api/reviews', legacy);
on('POST', '/api/deliverables', legacy);
on('POST', '/api/meetings', legacy);
on('POST', '/api/projects', b => { const p = co.launchProject(b); execution.createJobs(p.id); return p; });
on('POST', '/api/projects/:id/roles/:idx/start', legacy);
on('POST', '/api/projects/:id/roles/:idx/done', legacy);
on('POST', '/api/projects/:id/review', (b, p) => execution.review(+p.id, b));

on('GET', '/api/git/repos', () => co.git.repos());
on('GET', '/api/git/log', (b, p, q) => co.git.log(q.get('repo'), q.get('ref') || 'main'));
on('GET', '/api/git/tree', (b, p, q) => co.git.tree(q.get('repo'), q.get('ref') || 'main'));
on('GET', '/api/git/file', (b, p, q) => co.git.file(q.get('repo'), q.get('ref') || 'main', q.get('path')));
on('GET', '/api/git/commit', (b, p, q) => co.git.commit(q.get('repo'), q.get('hash')));
on('GET', '/api/git/prs', (b, p, q) => co.git.prs(q.get('repo')));
on('GET', '/api/docs/tree', () => co.docs.tree());
on('GET', '/api/docs/file', (b, p, q) => co.docs.file(q.get('path')));
on('GET', '/api/docs/version', (b, p, q) => co.docs.version(q.get('path'), q.get('hash')));
on('POST', '/api/docs/file', b => co.docs.save(b));
on('GET', '/api/db/list', () => co.databases());
on('GET', '/api/db/tables', (b, p, q) => co.tables(q.get('db')));
on('GET', '/api/db/query', (b, p, q) => co.query(q.get('db'), q.get('sql')));
on('GET', '/api/records/:type', (b, p) => co.records(p.type));

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };

function readBody(req) {
  return new Promise((resolve, reject) => {
    let s = '';
    req.setEncoding('utf8');
    req.on('error', reject);
    req.on('data', c => {
      if (s.length > 5e6) return;
      s += c;
      if (s.length > 5e6) reject(Object.assign(new Error('请求太大'), { status: 413 }));
    });
    req.on('end', () => { try { resolve(s ? JSON.parse(s) : {}); } catch { reject(Object.assign(new Error('请求不是合法的 JSON'), { status: 400 })); } });
  });
}
const send = (res, code, data) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(data)); };

const server = http.createServer(async (req, res) => {
  let url, pathname;
  try { url = new URL(req.url, `http://localhost:${PORT}`); pathname = decodeURIComponent(url.pathname); }
  catch { return send(res, 400, { error: '请求地址格式不合法' }); }
  if (pathname.startsWith('/api/')) {
    if (![ `localhost:${PORT}`, `127.0.0.1:${PORT}` ].includes(req.headers.host))
      return send(res, 403, { error: '仅允许从本机访问' });
    if (req.method === 'POST') {
      const origin = req.headers.origin;
      if ((origin && ![`http://localhost:${PORT}`, `http://127.0.0.1:${PORT}`].includes(origin)) || !req.headers['content-type']?.startsWith('application/json'))
        return send(res, 403, { error: '拒绝跨站写入' });
    }
    const r = routes.find(x => x.method === req.method && x.re.test(pathname));
    if (!r) return send(res, 404, { error: '没有这个接口' });
    try {
      const body = req.method === 'POST' ? await readBody(req) : {};
      const result = await r.fn(body, pathname.match(r.re).groups || {}, url.searchParams);
      if (Buffer.isBuffer(result?.data) && result.filename) {
        res.writeHead(200, {
          'Content-Type': result.mime || 'application/zip', 'Content-Length': result.data.length,
          'Content-Disposition': `attachment; filename="delivery${path.extname(result.filename)}"; filename*=UTF-8''${encodeURIComponent(result.filename)}`,
          'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store',
        });
        return res.end(result.data);
      }
      return send(res, 200, result);
    } catch (e) {
      if (!e.status) console.error(e);
      return send(res, e.status || 500, { error: e.message });
    }
  }
  const file = path.resolve(PUBLIC, `.${pathname === '/' ? '/index.html' : pathname}`);
  if (!file.startsWith(PUBLIC + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return send(res, 404, { error: 'not found' });
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  fs.createReadStream(file).pipe(res);
});

const url = `http://127.0.0.1:${PORT}`;
const openWindow = () => {
  if (process.platform === 'win32' && process.argv.includes('--open')) {
    const child = require('node:child_process').spawn('explorer.exe', [url], { detached: true, windowsHide: true, stdio: 'ignore' });
    child.on('error', () => console.log(`请在浏览器打开 ${url}`));
    child.unref();
  }
};
server.on('error', async error => {
  if (error.code === 'EADDRINUSE') {
    const other = await fetch(url + '/api/health', { signal: AbortSignal.timeout(2000), redirect: 'error' })
      .then(r => r.json()).catch(() => null);
    if (other?.app === 'ai-studio' && process.argv.includes('--open')) {
      console.log(`工作室已在运行，打开 ${url}`);
      openWindow(); return;
    }
  }
  console.error(`启动失败：${error.code === 'EADDRINUSE' ? '端口已占用，请检查正在运行的服务或修改 --port' : error.message}`);
  process.exitCode = 1;
});
server.listen(PORT, '127.0.0.1', () => {
  try { initialize(server); }
  catch (e) { console.error('启动失败：' + e.message); server.close(); process.exitCode = 1; return; }
  console.log(`AI 工作室已启动：http://localhost:${PORT}`);
  console.log(`公司数据目录：${DATA}`);
  console.log(`成品保存目录：${OUT}`);
  // work finished before this version, or while the studio was closed, gets its folder too
  setImmediate(() => outputs.syncAll());
  cli.warm();
  openWindow();
});
