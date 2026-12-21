'use strict';

// Only the studio's full-stack plan assigns these paths. Custom projects and
// two-person tools can have entirely different entry points and layouts.
function isWebTeam(roles) {
  return roles.map(r => r.kind).join(',') === 'prd,backend,frontend,test' &&
    roles[1].output?.includes('server/') && roles[2].output?.includes('web/') && roles[3].output?.includes('README.md');
}

function owner(file) {
  if (file.startsWith('server/') || file === 'docs/API.md' || file === 'package.json') return 'backend';
  if (file.startsWith('web/')) return 'frontend';
  if (file.startsWith('tests/') || file === 'README.md') return 'test';
}

const rules = {
  backend: { paths: 'server/、docs/API.md 和 package.json', entry: 'server/index.js' },
  frontend: { paths: 'web/', entry: 'web/index.html' },
  test: { paths: 'tests/ 和 README.md', entry: 'README.md' },
};

function instructions(kind) {
  const { paths, entry } = rules[kind];
  return `只允许提交 ${paths}。交付后必须有可用的 ${entry}。返工时未修改的文件会保留，请沿用原文件名。` +
    (kind === 'backend' ? 'package.json 的测试脚本用 node --test 自动发现用例，不要把 tests/ 目录当作文件参数。' : '') +
    (kind === 'test' ? '请用实际的启动和测试命令替换初始 README.md，保留原有有效断言。' : '');
}

function checkPaths(role, files) {
  const invalid = Object.keys(files).find(f => owner(f) !== role.kind);
  if (invalid) throw new Error(`「${role.name}」不能提交「${invalid}」。${instructions(role.kind)}`);
}

// Read from the resulting handover, including unchanged files on a revision.
// Looking only at the model response would reject legitimate incremental edits.
function checkEntry(role, read) {
  const { entry } = rules[role.kind];
  const body = read(entry)?.trim();
  if (!body) throw new Error(`「${role.name}」缺少有效的 ${entry}。${instructions(role.kind)}`);
  if (role.kind === 'backend') {
    const manifest = read('package.json');
    if (manifest != null) {
      let pkg;
      try { pkg = JSON.parse(manifest); }
      catch { throw new Error('请修正 package.json 的 JSON 格式'); }
      if (/^\s*node\s+--test\s+["']?(?:\.[\\/])?tests?[\\/]?["']?\s*$/.test(pkg?.scripts?.test))
        throw new Error('npm test 不能直接把测试目录传给 Node，请将 package.json 的 test 脚本改为 node --test');
    }
  }
  if (role.kind === 'test') {
    const start = /\bnode(?:\.exe)?\s+[^\r\n]{0,256}?server[\\/]index\.js\b|\bnpm\s+(?:run\s+)?(?:start|dev|serve)\b/i;
    const test = /\bnode(?:\.exe)?\s+[^\r\n]{0,256}?(?:--test\b|\.test\.[cm]?js\b)|\bnpm\s+(?:run\s+)?test\b/i;
    if (!start.test(body) || !test.test(body))
      throw new Error(`「${role.name}」需要在 README.md 写明可执行的启动和测试命令，例如 node server/index.js 和 node --test。`);
  }
}

module.exports = { isWebTeam, owner, instructions, checkPaths, checkEntry };
