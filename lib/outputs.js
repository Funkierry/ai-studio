'use strict';
// Finished work as ordinary files: one folder per piece of work under the outputs folder, holding the program,
// the documents, and a readable record of how it was made. The folder is rewritten when the work moves on;
// once the work is accepted, only the record is touched again, so files edited there afterwards are left alone.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const G = require('./git');
const { safe } = require('./company');

const CODE = '程序', DOCS_DIR = '文档';
const J = (s, fallback) => { try { return JSON.parse(s) ?? fallback; } catch { return fallback; } };
const utc = s => s ? new Date(`${String(s).replace(' ', 'T')}Z`).toISOString() : null;
const fail = (message, status = 404) => { throw Object.assign(new Error(message), { status }); };
const record = rel => rel === '过程记录.md' || rel.startsWith('过程记录/');
const broken = a => ['fallback', 'conflict', 'db_error'].includes(a.type) ||
  (a.type === 'test' && (a.fail || !a.pass || (a.code != null && a.code !== 0)));
function leaf(text) {
  const value = safe(text).replace(/[. ]+$/, '') || '未命名';
  return /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value) ? '_' + value : value;
}
// Every component is checked. A link in a user-editable output folder must never redirect
// a file read, a new delivery, or removal of a superseded file outside that folder.
function checked(base, rel, folder = false) {
  const parts = rel.split('/');
  let file = base;
  for (const [i, part] of parts.entries()) {
    if (!part || /[\\:\x00-\x1f]|[. ]$/.test(part)) fail('成品路径无效', 409);
    file = path.join(file, part);
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    const isDir = folder || i < parts.length - 1;
    if (st && (isDir ? !st.isDirectory() : !st.isFile() || st.nlink > 1))
      fail('成品路径包含链接或类型不符，请检查成品文件夹', 409);
  }
  return file;
}
function openFolder(dir) {
  const [cmd, args] = process.platform === 'win32' ? ['explorer.exe', [dir]] : process.platform === 'darwin' ? ['open', [dir]] : ['xdg-open', [dir]];
  const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
  child.on('error', () => {}); child.unref();
}

function createOutputs(co, root, { trail, opener = openFolder, legacyRoot } = {}) {
  root = path.resolve(root);
  const previousRoot = legacyRoot ? path.resolve(legacyRoot) : null;
  const db = co.executionStore, { docs: DOCS, repos: REPOS } = co.paths;
  const mtime = f => { try { return Math.round(fs.statSync(f).mtimeMs); } catch { return 0; } };
  const count = (sql, ...args) => db.prepare(sql).get(...args).n;

  // what a piece of work has produced so far, and two fingerprints: one of the files, one of the record
  function load(id) {
    const m = /^([po]):(.+)$/.exec(String(id || ''));
    if (!m || (m[1] === 'p' && !/^[1-9]\d*$/.test(m[2]))) fail('没有这项工作');
    if (m[1] === 'p') {
      const p = db.prepare('SELECT * FROM projects WHERE id=?').get(Number(m[2]));
      if (!p) fail('没有这项工作');
      const roles = db.prepare('SELECT * FROM roles WHERE project_id=? ORDER BY idx').all(p.id).map(r => ({ ...r, artifacts: J(r.artifacts, []) }));
      const repo = p.slug && checked(REPOS, p.slug, true), refs = [], testRefs = new Set();
      if (p.slug && G.isRepo(repo)) {
        refs.push('main');
        // before acceptance the shares still sit on their own branches: lay them over main in the order of the shares
        if (p.status !== 'done') for (const r of roles) {
          const branch = r.artifacts.find(a => a.type === 'commit' && a.branch && a.branch !== 'main')?.branch;
          if (branch && !refs.includes(branch)) refs.push(branch);
          if (branch && r.kind === 'test') testRefs.add(branch);
        }
      }
      const docDir = p.slug && checked(DOCS, `项目/${p.slug}`, true);
      const docs = docDir && fs.existsSync(docDir) ? fs.readdirSync(docDir).filter(f => f.endsWith('.md')).sort().map(f => [`${DOCS_DIR}/${f}`, checked(docDir, f)]) : [];
      const artifacts = roles.flatMap(r => r.artifacts);
      const tests = {};
      for (const r of roles) {
        const t = r.artifacts.find(a => a.type === 'test');
        const doc = r.artifacts.find(a => a.type === 'doc');
        if (t && doc) tests[`${DOCS_DIR}/${path.basename(doc.path)}`] = { pass: t.pass, fail: t.fail, skipped: t.skipped || 0 };
      }
      return { id, folder: p.slug, final: p.status === 'done', has: roles.some(r => r.artifacts.length), repo: refs.length ? repo : null, refs, docs, testRefs,
        ready: p.status === 'done' && !artifacts.some(broken) && roles.every(r => r.status === 'done'),
        deliveryDocs: artifacts.filter(a => a.type === 'doc').map(a => `${DOCS_DIR}/${path.basename(a.path)}`),
        code: artifacts.some(a => a.type === 'commit'), tests,
        content: JSON.stringify([p.status, p.tag, roles.map(r => [r.status, r.artifacts.filter(a => a.hash).map(a => a.hash)]), docs.map(d => mtime(d[1]))]),
        record: JSON.stringify([count('SELECT COALESCE(MAX(id),0) n FROM project_messages WHERE project_id=?', p.id), count("SELECT COUNT(*) n FROM calls WHERE work=? AND status<>'running'", id)]) };
    }
    const o = db.prepare('SELECT * FROM orders WHERE id=?').get(m[2]);
    if (!o) fail('没有这项工作');
    const job = db.prepare('SELECT * FROM jobs WHERE order_id=?').get(o.id), artifacts = J(job?.result, {}).artifacts || [];
    const commit = artifacts.find(a => a.type === 'commit');
    const repo = commit ? checked(REPOS, commit.repo, true) : null, doc = o.doc_path && checked(DOCS, o.doc_path);
    const title = leaf(o.title), name = title === '过程记录' ? '过程记录-正文.md' : `${title}.md`;
    const docs = doc && fs.existsSync(doc) ? [[name, doc]] : [];
    return { id, folder: `${title}-${leaf(String(o.id).slice(0, 8))}`, final: o.status === 'done', has: docs.length > 0,
      ready: ['review', 'done'].includes(job?.status || o.status) && !['failed', 'interrupted'].includes(o.status) && !artifacts.some(broken),
      deliveryDocs: [name], code: !!commit || J(o.spec, {}).deliverable?.kind === 'code',
      repo: repo && G.isRepo(repo) ? repo : null, refs: ['main'], docs,
      content: JSON.stringify([o.status, job?.status, job?.attempt, commit?.hash, docs.map(d => mtime(d[1]))]),
      record: JSON.stringify([count("SELECT COUNT(*) n FROM calls WHERE work=? AND status<>'running'", id), count('SELECT COUNT(*) n FROM reviews WHERE subject=?', o.id), o.status]) };
  }

  const row = id => db.prepare('SELECT * FROM exports WHERE work=?').get(id);
  // Only an existing, registered direct child of the explicitly allowed legacy root
  // stays in place. Never create a new folder there, including during recovery.
  function registeredDir(r) {
    if (!r || r.dir !== path.resolve(r.dir)) return null;
    const parent = path.dirname(r.dir);
    if (parent !== root && (parent !== previousRoot || !fs.existsSync(r.dir))) return null;
    return checked(parent, path.basename(r.dir), true);
  }
  function directory(w, prev) {
    // Keep a work's existing name. Separate orders can share both a title and the first
    // eight characters of an ID, and a new export must not take over an unrelated folder.
    const existing = registeredDir(prev);
    if (existing && !db.prepare('SELECT 1 FROM exports WHERE dir=? COLLATE NOCASE AND work<>?').get(existing, w.id))
      return existing;
    for (let i = 1; ; i++) {
      const dir = checked(root, i === 1 ? w.folder : `${w.folder}-${i}`, true);
      if (!fs.existsSync(dir) && !db.prepare('SELECT 1 FROM exports WHERE dir=? COLLATE NOCASE').get(dir)) return dir;
    }
  }
  // Git's forced checkout is only allowed in an empty staging folder. Copy the checked
  // files individually, never an entire directory which may also hold the owner's files.
  function program(w, put) {
    for (const ref of w.refs) {
      if (ref !== 'main' && !G.branchExists(w.repo, ref)) continue;
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-export-'));
      try {
        const files = G.exportTree(w.repo, ref, tmp);
        const changed = ref === 'main' ? null : new Set(G.git(w.repo, ['diff', '--name-only', '-z', `main...${ref}`]).split('\0'));
        for (const f of files) {
          // A previous test branch may still contain an older copy of a revised implementation.
          if (w.testRefs?.has(ref) && f !== 'README.md' && !f.startsWith('tests/')) continue;
          if (!changed || changed.has(f)) put(`${CODE}/${f}`, fs.readFileSync(checked(tmp, f)));
        }
      } finally {
        if (path.dirname(tmp) === path.resolve(os.tmpdir()) && path.basename(tmp).startsWith('studio-export-'))
          fs.rmSync(tmp, { recursive: true, force: true });
      }
    }
  }
  function prune(dir, from) {
    for (let d = path.dirname(from); d.startsWith(dir + path.sep); d = path.dirname(d)) { try { fs.rmdirSync(d); } catch { return; } }
  }
  // bring the folder up to date; returns the export row, or null when there is nothing to save yet
  function sync(id, w = load(id)) {
    const prev = row(id);
    if (!w.has) return registeredDir(prev) && fs.existsSync(prev.dir) ? prev : null;
    const dir = directory(w, prev), signature = JSON.stringify([w.content, w.record]);
    if (prev && prev.signature === signature && prev.dir === dir && fs.existsSync(dir)) return prev;
    const before = prev && prev.dir === dir && fs.existsSync(dir) ? J(prev.signature, []) : [];
    const old = new Set(before.length ? J(prev.files, []) : []), written = new Set();
    // Check all destinations before replacing anything. In a preview several branches may
    // contribute to the same path, but only the newest version needs to hit the disk.
    const pending = new Map();
    const put = (rel, data) => {
      const file = checked(dir, rel);
      if (fs.existsSync(file) && !old.has(rel)) fail(`请先移走同名文件「${rel}」，再重新导出`, 409);
      pending.set(file, data);
      written.add(rel);
    };
    if (before[0] === w.content || (before.length && ((prev.final && w.final) || (id.startsWith('o:') && !w.ready)))) {
      // A new source mtime must not overwrite an accepted edit. Failed revisions also
      // leave the last successful program in place, even if job.result lost its commit.
      for (const rel of old) if (!record(rel)) written.add(rel);
    } else {
      if (w.repo) program(w, put);
      for (const [rel, source] of w.docs) put(rel, fs.readFileSync(source));
    }
    for (const [rel, text] of trail ? trail.record(id) : []) put(rel, text);
    const stale = [...old].filter(rel => !written.has(rel)).map(rel => checked(dir, rel));
    for (const [file, data] of pending) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const temp = path.join(path.dirname(file), `.${randomUUID()}.tmp`);
      try {
        fs.writeFileSync(temp, data, { flag: 'wx' });
        fs.renameSync(temp, file);
      } finally { fs.rmSync(temp, { force: true }); }
    }
    for (const file of stale) { fs.rmSync(file, { force: true }); prune(dir, file); }
    db.prepare(`INSERT INTO exports(work,dir,signature,files,final,at) VALUES(?,?,?,?,?,datetime('now'))
      ON CONFLICT(work) DO UPDATE SET dir=excluded.dir,signature=excluded.signature,files=excluded.files,final=excluded.final,at=excluded.at`)
      .run(id, dir, signature, JSON.stringify([...written].sort()), w.final ? 1 : 0);
    return row(id);
  }

  const PAGES = [`${CODE}/web/index.html`, `${CODE}/index.html`, `${CODE}/public/index.html`];
  function list(id) {
    const w = load(id), r = sync(id, w);
    if (!r) return { root, dir: null, final: false, files: [], page: null, downloadable: false, delivery: [] };
    const exported = J(r.files, []);
    const files = exported.map(rel => {
      try {
        const { size, mtimeMs } = fs.statSync(checked(r.dir, rel));
        return { path: rel, size, mtimeMs };
      } catch { return null; }
    }).filter(Boolean);
    const names = files.map(f => f.path);
    const delivery = [...w.deliveryDocs, ...(w.code ? exported.filter(f => f.startsWith(`${CODE}/`)) : [])];
    const namesOnDisk = new Set(names);
    const downloadable = w.ready && delivery.length > 0 && delivery.every(f => namesOnDisk.has(f)) && (!w.code || delivery.length > w.deliveryDocs.length);
    return { root, dir: r.dir, final: !!r.final, at: utc(r.at), files, downloadable, delivery, tests: w.tests,
      page: PAGES.find(p => names.includes(p)) || names.find(p => p.startsWith(`${CODE}/`) && p.endsWith('.html')) || null };
  }
  // the file on disk for a path this studio exported; anything else in the folder is not served
  function resolve(id, rel) {
    const r = row(id);
    const dir = registeredDir(r);
    if (!dir || !J(r.files, []).includes(rel)) fail('没有这个文件');
    const file = checked(dir, rel);
    if (!fs.existsSync(file)) fail('成品文件已移动或删除');
    return file;
  }
  function read(id, rel) {
    const file = resolve(id, rel), size = fs.statSync(file).size;
    if (size > 600000) return { path: rel, size, large: true };
    const data = fs.readFileSync(file);
    return data.includes(0) ? { path: rel, size, binary: true } : { path: rel, size, content: data.toString('utf8') };
  }
  function open(id) {
    fs.mkdirSync(root, { recursive: true });
    const dir = id ? sync(id)?.dir : root;
    if (!dir) fail('这项工作还没有成品', 409);
    opener(dir);
    return { ok: true, dir };
  }
  // every piece of real work, oldest first; one that cannot be exported never stops the others
  function syncAll() {
    const ids = [...db.prepare('SELECT id FROM projects ORDER BY id').all().map(p => `p:${p.id}`),
      ...db.prepare("SELECT id FROM orders WHERE source NOT IN ('incoming','preset') AND doc_path IS NOT NULL ORDER BY created_at").all().map(o => `o:${o.id}`)];
    let saved = 0;
    for (const id of ids) { try { if (sync(id)) saved++; } catch (error) { console.error(`成品导出失败 ${id}：${error.message}`); } }
    return saved;
  }
  return { root, sync, list, read, resolve, open, syncAll };
}
module.exports = { createOutputs };
