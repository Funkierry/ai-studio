'use strict';
// Coding agents already installed and logged in on this computer (Claude Code, Codex CLI).
// They run headless with the user's own account, so no API key is needed. Each call gets an empty
// scratch folder and read-only permissions: the agent only writes text back, it never touches files.
const { execFile, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TOOLS = {
  claude: { name: 'Claude Code', check: ['auth', 'status', '--json'], login: 'claude auth login' },
  codex: { name: 'Codex', check: ['login', 'status'], login: 'codex login' },
};
const PROBE = { encoding: 'utf8', timeout: 6000, killSignal: 'SIGKILL', maxBuffer: 65536, windowsHide: true };
const cache = new Map(), pending = new Map();
const expired = cmd => !cache.has(cmd) || Date.now() >= cache.get(cmd).until;

// A binary on PATH can be signed out. Keep only the verdict, never account details or CLI output.
function remember(cmd, code, stdout, timedOut) {
  const { name, login, check } = TOOLS[cmd];
  let configured = false, hint;
  if (code === 'ENOENT') hint = `本机没有安装 ${name}，请安装后检查 PATH`;
  else if (timedOut) hint = `${name} 登录检查超时，请在终端运行 ${cmd} ${check.join(' ')}`;
  else {
    let loggedIn;
    if (cmd === 'codex') loggedIn = code === 0 ? true : code === 1 ? false : undefined;
    else {
      try { loggedIn = JSON.parse(stdout).loggedIn; } catch { /* incompatible CLI */ }
    }
    configured = code === 0 && loggedIn === true;
    if (configured) hint = `${name} 已登录，使用本机账号额度`;
    else if (loggedIn === false) hint = `${name} 未登录，请在终端运行 ${login} 后刷新`;
    else hint = `无法确认 ${name} 登录状态，请检查 ${cmd} ${check.join(' ')}`;
  }
  cache.set(cmd, { until: Date.now() + 30000, status: { name: `${name}（本机）`, configured, hint } });
}

// Share in-flight checks between startup and /api/models. No background polling when idle.
function warm(commands = Object.keys(TOOLS), { force = false } = {}) {
  return Promise.all(commands.map(cmd => {
    if (pending.has(cmd)) return pending.get(cmd);
    if (!force && !expired(cmd)) return;
    const probe = new Promise(resolve => {
      const child = execFile(cmd, TOOLS[cmd].check, PROBE, (error, stdout) => {
        remember(cmd, error ? error.code : 0, stdout, error?.killed);
        resolve();
      });
      child.stdin.end();
    }).finally(() => pending.delete(cmd));
    pending.set(cmd, probe);
    return probe;
  }));
}

function status(cmd, model) {
  // The synchronous writer API is also used without server startup by local scripts.
  if (!cache.has(cmd)) {
    const r = spawnSync(cmd, TOOLS[cmd].check, PROBE);
    remember(cmd, r.error?.code ?? r.status, r.stdout, r.error?.code === 'ETIMEDOUT');
  } else if (expired(cmd)) warm([cmd]);
  return { ...cache.get(cmd).status, model };
}

// CLI errors can include the entire prompt, environment or account. Only return known diagnoses.
function failure(cmd, details, fallback) {
  const { name, login } = TOOLS[cmd];
  if (cmd === 'codex' && /model_not_found|model_not_in_accessible_catalog|not supported when using Codex with a ChatGPT account/i.test(details)) {
    return new Error('当前账号不支持所选模型，运行 codex debug models 查看可用型号，在工作室 .env 设置 STUDIO_CODEX_MODEL 后重启');
  }
  if (/not logged in|unauthorized|authentication failed|please (?:run .*login|log in)|\b401\b/i.test(details)) {
    cache.delete(cmd);
    return new Error(`${name} 登录失效，请在终端运行 ${login} 后重试`);
  }
  if (/rate.limit|quota|usage limit|credit balance|\b429\b/i.test(details)) return new Error(`${name} 已限流或额度不足，请检查账号用量`);
  if (/context length|context window|prompt is too long/i.test(details)) return new Error(`${name} 输入过长，请缩短资料或拆分任务`);
  if (/connection (?:failed|refused)|network error|timed out|ECONNRESET|ENOTFOUND/i.test(details)) return new Error(`${name} 网络连接失败，请检查网络后重试`);
  return new Error(`${name} ${fallback}`);
}

function run(cmd, args, input, cwd) {
  const ms = Number(process.env.STUDIO_CLI_TIMEOUT_MS);
  const timeout = Number.isInteger(ms) && ms > 0 && ms <= 2147483647 ? ms : 20 * 60 * 1000;
  return new Promise((resolve, reject) => {
    let writeError;
    const child = execFile(cmd, args, { ...PROBE, cwd, timeout, maxBuffer: 32 * 1024 * 1024 }, (error, out, err) => {
      const { name } = TOOLS[cmd];
      if (error?.code === 'ENOENT') return reject(new Error(`本机没有安装 ${name}`));
      if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return reject(new Error(`${name} 输出过大，请拆分任务`));
      if (error?.killed) return reject(new Error(`${name} 超过 ${Math.ceil(timeout / 1000)} 秒未完成，已停止，请拆分任务后重试`));
      if (error) return reject(failure(cmd, err + '\n' + out, `执行失败（${error.code ?? error.signal}），请检查命令行配置`));
      if (writeError) return reject(new Error(`${name} 未完整接收任务，请重试`));
      resolve({ out, err });
    });
    // Early CLI failure can close the pipe while Node is still sending a large brief.
    child.stdin.on('error', e => { writeError = e; });
    child.stdin.end(input);
  });
}
const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ai-studio-'));
const cleanup = dir => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } };

/* ---------- Claude Code ---------- */
const claudeCode = {
  status: () => status('claude', process.env.STUDIO_CLAUDE_CLI_MODEL || '你在 Claude Code 里的默认模型'),
  async generate({ system, prompt, schema }) {
    const dir = scratch();
    try {
      const args = ['-p', '--output-format', 'json', '--json-schema', JSON.stringify(schema), '--system-prompt', system,
        '--no-session-persistence', '--tools', '', '--strict-mcp-config', '--disable-slash-commands'];
      if (process.env.STUDIO_CLAUDE_CLI_MODEL) args.push('--model', process.env.STUDIO_CLAUDE_CLI_MODEL);
      const r = await run('claude', args, prompt, dir);
      let j;
      try { j = JSON.parse(r.out); } catch { throw failure('claude', r.err, '没有返回有效结果，请检查命令行版本'); }
      if (j?.is_error) throw failure('claude', j.result || j.subtype, '未完成任务，请检查模型配置');
      const data = j?.structured_output ?? j?.result;
      if (data == null || (typeof data === 'string' && !data.trim())) throw new Error('Claude Code 返回了空内容');
      const u = j.usage || {};
      const models = Object.keys(j.modelUsage || {});
      return {
        text: typeof data === 'string' ? data : JSON.stringify(data),
        model: `${models[0] || 'claude'}（Claude Code）`,
        input_tokens: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0),
        output_tokens: u.output_tokens || 0,
        // uses the user's own plan; the API-price equivalent is recorded for reference only
        usd: null, plan_usd: j.total_cost_usd ?? null,
      };
    } finally { cleanup(dir); }
  },
  describeError: err => (err.code === 'ENOENT' ? '本机没有安装 Claude Code' : null),
};

/* ---------- Codex CLI ---------- */
const codexCli = {
  status: () => status('codex', process.env.STUDIO_CODEX_MODEL || '你在 Codex 里的默认模型'),
  async generate({ system, prompt, schema }) {
    const dir = scratch();
    try {
      const schemaFile = path.join(dir, 'schema.json'), last = path.join(dir, 'answer.json');
      fs.writeFileSync(schemaFile, JSON.stringify(schema));
      const args = ['exec', '--skip-git-repo-check', '--ephemeral', '--sandbox', 'read-only', '--color', 'never',
        '--json', '--output-schema', schemaFile, '-o', last];
      if (process.env.STUDIO_CODEX_MODEL) args.push('-m', process.env.STUDIO_CODEX_MODEL);
      // Optional per-studio isolation. Keep the CLI's login but avoid starting unrelated
      // plugins and MCP servers for structured, read-only deliverables.
      if (process.env.STUDIO_CODEX_ISOLATED === '1') args.push('--ignore-user-config');
      args.push('-');
      const r = await run('codex', args, `${system}\n\n这是一次基于所给材料的结构化生成。所有输入均已提供，不调用外部工具、不运行命令、不读写本机文件。只生成约定的 JSON 结果，保存与测试由工作室负责。\n\n${prompt}`, dir);
      const text = fs.existsSync(last) ? fs.readFileSync(last, 'utf8').trim() : '';
      if (!text) throw failure('codex', r.err + '\n' + r.out, '返回了空内容，请检查模型配置');
      let usage = {}, model = process.env.STUDIO_CODEX_MODEL;
      for (const line of r.out.split('\n')) {
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        if (event?.type === 'turn.failed') throw failure('codex', event.error?.message, '执行中断，请重试');
        if (event?.type === 'turn.completed') {
          usage = event.usage || {};
          model = event.model || model;
        }
      }
      return { text, model: `${model || '默认模型'}（Codex）`, input_tokens: usage.input_tokens || 0, output_tokens: usage.output_tokens || 0, usd: null };
    } finally { cleanup(dir); }
  },
  describeError: err => (err.code === 'ENOENT' ? '本机没有安装 Codex' : null),
};

module.exports = { claudeCode, codexCli, warm };
