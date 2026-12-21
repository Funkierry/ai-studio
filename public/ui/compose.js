// Where work starts: say what you want, pick what should come out, press start.
// ctx: { data(), office, person(id), fillAvatars(el), refresh(), hire(then), select(id) }
import { esc, api, pending } from './format.js';
import { templates, FILES, MAX_REFS, staffOptions, readMaterial } from './material.js';
import { defaultTeam, PLANS, planLine } from './model.js';
import { POSTS, postKey } from '../office/roster.js';
import { collaborationRoles, collaborationWorkorder } from '../collaboration-plan.js';

const remembered = () => { try { return localStorage.getItem('studio-kind'); } catch { return null; } };
const remember = kind => { try { localStorage.setItem('studio-kind', kind); } catch { /* private windows may refuse; the choice just is not kept */ } };

const ICONS = {
  doc: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M8 13h8M8 17h5"/></svg>',
  code: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>',
  team: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
};
export function createComposer(ctx) {
  const el = document.createElement('section');
  el.className = 'ws-panel ws-compose'; el.id = 'ws-compose';
  const first = ['doc', 'code', 'team'].includes(remembered()) ? remembered() : 'doc';
  const choice = (value, title, note) => `<label class="ws-choice"><input type="radio" name="kind" value="${value}"${value === first ? ' checked' : ''}><i class="ws-choice-ico">${ICONS[value]}</i><span><b>${title}</b><small>${note}</small></span></label>`;
  el.innerHTML = `<form>
    <div class="ws-compose-head"><h2>新工作</h2><button type="button" class="link" data-clear hidden>清空草稿</button></div>
    <fieldset class="ws-choices kinds"><legend>选择交付形式</legend>
      ${choice('doc', '文档与表格', 'Word · Excel · Markdown')}${choice('code', '小程序', '可运行代码与自动化测试')}${choice('team', '完整项目', '需求、前后端与集成测试')}
    </fieldset>
    <div class="ws-templates"><span>套用模板</span>${templates.map((t, i) => `<button type="button" class="ws-tpl" data-tpl="${i}">${esc(t.label)}</button>`).join('')}</div>
    <div class="ws-goal-wrap">
      <textarea name="goal" required rows="4" maxlength="20000" aria-label="要做什么" placeholder="希望得到什么？写下目标、读者和用途，例如把会议记录整理成能分派的行动清单。"></textarea>
      <span class="ws-goal-count" data-count></span>
    </div>
    <div class="ws-input-tools">
      <button class="btn" data-import type="button">＋ 导入资料</button>
      <input type="file" accept="${FILES}" multiple hidden data-files>
      <button class="btn" type="button" data-toggle="refs" aria-expanded="false">粘贴资料</button>
      <button class="btn" type="button" data-toggle="criteria" aria-expanded="false">验收标准</button>
      <span class="muted">可拖入 Word、Excel、CSV 或文本</span>
    </div>
    <div data-box="refs" hidden>
      <label><span>参考资料 <small data-length></small></span><textarea name="refs" rows="6" maxlength="${MAX_REFS}" placeholder="在这里核对导入内容，或粘贴资料。只保留这项工作需要的信息。"></textarea></label>
      <p class="muted" data-warnings></p>
      <p class="muted">执行后，资料会传给所选模型并保存在本机过程记录中。请先移除密钥和隐私信息。</p>
    </div>
    <div data-box="criteria" hidden>
      <label><span>验收标准 · 每行一条，最多 20 条</span><textarea name="criteria" rows="3" maxlength="10020" placeholder="例如：每项行动都要有负责人和截止日，缺失的信息标为待确认。"></textarea></label>
    </div>
    <div class="ws-plan" data-staff>
      <div class="ws-plan-title"><span data-ready></span><div class="ws-actions"><button type="button" class="link" data-refresh>重新检测</button><button type="button" class="btn" data-swap aria-expanded="false">调整分工 ▾</button></div></div>
      <p data-plan-note></p>
      <div class="ws-flow" data-plan hidden></div>
      <div class="ws-actions" data-assign hidden>
        <button type="button" class="btn" data-local>全部用本机工具</button>
        <button type="button" class="link" data-default>恢复按岗位分工</button>
      </div>
      <p class="muted" data-cost hidden>包含 API 调用，按提供商计费。可在「调整分工」中更换员工。</p>
      <div data-offline></div>
      <button class="link" type="button" data-hire hidden>＋ 添加员工</button>
    </div>
    <details data-settings><summary>更多设置</summary>
      <label><span>标题（留空时用要求的第一行）</span><input name="title" maxlength="80"></label>
      <label class="ws-check" data-team><input type="checkbox" name="autonomous" checked><span>员工自己沟通、返工并验收。关掉后，需求规划做完先给你确认，最后由你验收。</span></label>
    </details>
    <p class="form-error" role="alert"></p>
    <div class="ws-start"><button class="btn primary" type="submit">开始执行</button><span class="muted">Ctrl + Enter</span><span class="muted ws-saveto">成品保存到 <code data-root></code></span></div>
  </form>`;
  const $ = selector => el.querySelector(selector), form = $('form'), fields = form.elements;
  const plan = $('[data-plan]'), swap = $('[data-swap]'), submit = $('[type=submit]'), error = $('.form-error');
  const draftKey = 'studio-brief-v1';
  let picks = null, staff = null, people = [], submitting = false, importing = false, requestId = null;
  const draft = () => ({ kind: fields.kind.value, title: fields.title.value, goal: fields.goal.value, refs: fields.refs.value, criteria: fields.criteria.value,
    autonomous: fields.autonomous.checked, picks, requestId, warnings: $('[data-warnings]').textContent });
  const hasDraft = () => ['title','goal','refs','criteria'].some(k => fields[k].value.trim());
  function syncDraft() {
    const n = fields.goal.value.length, len = fields.refs.value.length;
    $('[data-count]').textContent = n ? `${n} 字` : '';
    $('[data-length]').textContent = `${len.toLocaleString()} / 80,000 字`;
    $('[data-clear]').hidden = !hasDraft();
    $('[data-toggle=refs]').textContent = len ? `资料 · ${len.toLocaleString()} 字` : '粘贴资料';
    const count = criteria().length;
    $('[data-toggle=criteria]').textContent = '验收标准' + (count ? ` · ${count} 条` : '');
    try {
      if (hasDraft()) sessionStorage.setItem(draftKey, JSON.stringify(draft()));
      else sessionStorage.removeItem(draftKey);
    } catch { /* the editor also works without browser storage */ }
  }
  const criteria = () => fields.criteria.value.split('\n').map(s => s.trim()).filter(Boolean);
  const toggle = (name, open) => {
    $(`[data-box="${name}"]`).hidden = !open;
    $(`[data-toggle="${name}"]`).setAttribute('aria-expanded', String(open));
  };
  function fill(d) {
    for (const k of ['title','goal','refs','criteria']) fields[k].value = Array.isArray(d[k]) ? d[k].join('\n') : d[k] || '';
    fields.kind.value = d.kind || first;
    fields.autonomous.checked = d.autonomous !== false;
    $('[data-settings]').open = !!d.title;
    $('[data-warnings]').textContent = d.warnings || '';
    toggle('refs', !!d.refs); toggle('criteria', !!fields.criteria.value);
    picks = d.picks || picks; requestId = d.requestId || null; error.textContent = '';
    syncDraft(); showPlan();
  }
  const canReplace = () => !hasDraft() || window.confirm('要替换当前未提交的草稿吗？');
  function reuse(d) {
    if (submitting || importing || !canReplace()) return false;
    fill(d); return true;
  }
  function showPlan() {
    const kind = fields.kind.value;
    $('[data-team]').hidden = kind !== 'team';
    submit.disabled = !picks || submitting || importing;
    $('[data-assign]').hidden = !picks || plan.hidden || kind === 'doc';
    $('[data-local]').hidden = !people.some(e => e.ready && e.provider?.connection === 'local');
    if (!picks || !staff) { $('[data-cost]').hidden = true; return; }
    const selected = [...new Set(PLANS[kind].flat().map(([field]) => picks[field]))].map(id => people.find(e => e.id === id));
    $('[data-ready]').textContent = selected.map(e => `${e.name} · ${e.connectionLabel}`).join('   /   ');
    $('[data-cost]').hidden = ctx.models().fake || !selected.some(e => e.provider?.connection === 'api');
    $('[data-plan-note]').textContent = planLine(kind, picks, ctx.person, fields.autonomous.checked);
    const options = picked => people.filter(e => e.ready).map(e => `<option value="${esc(e.id)}"${e.id === picked ? ' selected' : ''}>${esc(e.name)} · ${esc(POSTS[postKey(e.profile?.post)].label)} · ${esc(e.connectionLabel)}</option>`).join('');
    plan.innerHTML = PLANS[kind].map((column, i) => `${i ? '<i class="ws-arrow" aria-hidden="true"></i>' : ''}<div class="ws-stage">${column.map(([field, label]) =>
      `<label class="ws-step pick" style="--c:${ctx.office.colourOf(picks[field])}"><span class="ws-avatar" data-fill="${esc(picks[field])}" data-size="28"></span><span class="ws-step-text"><b>${label}</b><select name="${field}" aria-label="${label}由谁负责">${options(picks[field])}</select></span></label>`).join('')}</div>`).join('');
    ctx.fillAvatars(plan);
  }
  function sync() {
    const data = ctx.data(), models = ctx.models();
    const now = JSON.stringify([data.employees.map(e => [e.id, e.name, e.profile]), models]);
    $('[data-root]').textContent = data.outRoot || '';
    if (now === staff) return;
    staff = now; people = staffOptions(data.employees, models);
    const available = people.filter(e => e.ready);
    const next = available.length ? defaultTeam(available) : null;
    if (next && picks) for (const key of Object.keys(next)) if (available.some(e => e.id === picks[key])) next[key] = picks[key];
    picks = next;
    swap.hidden = !picks;
    if (!picks) {
      $('[data-ready]').textContent = people.length ? '暂无可用的员工' : '先添加一位员工';
      $('[data-plan-note]').textContent = '选择已登录的本机工具，或配置可用的 API。';
      plan.replaceChildren();
    }
    const unavailable = people.filter(e => !e.ready);
    $('[data-offline]').innerHTML = unavailable.length ? `<details${!picks ? ' open' : ''}><summary>${unavailable.length} 位员工未就绪</summary>${unavailable.map(e => `<p>${esc(e.name)} · ${esc(e.provider?.hint || '请检查接入')} <button type="button" class="link" data-employee-edit="${esc(e.id)}">修改接入</button></p>`).join('')}</details>` : '';
    $('[data-hire]').hidden = !!picks && plan.hidden;
    showPlan();
  }
  async function importFiles(files) {
    if (importing || submitting || !files.length) return;
    const done = pending($('[data-import]'));
    importing = true; error.textContent = ''; showPlan();
    try {
      let appended = '';
      const notes = [];
      for (const file of files) {
        const { text, warnings } = await readMaterial(file);
        appended += `\n\n【${file.name}】\n${text}`;
        if (fields.refs.value.length + appended.length > MAX_REFS) throw new Error('资料合计超过 80,000 字，请拆分后再导入。');
        if (warnings.length) notes.push(`${file.name} · ${warnings.join(' ')}`);
      }
      fields.refs.value = (fields.refs.value + appended).trim();
      $('[data-warnings]').textContent = [$('[data-warnings]').textContent, ...notes].filter(Boolean).join('\n');
      requestId = null; toggle('refs', true); syncDraft();
    } catch (e) { error.textContent = e.message; }
    finally { importing = false; done(); showPlan(); }
  }
  el.ondragover = ev => { if (ev.dataTransfer.types.includes('Files')) { ev.preventDefault(); el.classList.add('drag-over'); } };
  el.ondragleave = ev => { if (!el.contains(ev.relatedTarget)) el.classList.remove('drag-over'); };
  el.ondrop = ev => { ev.preventDefault(); el.classList.remove('drag-over'); importFiles([...ev.dataTransfer.files]); };
  $('[data-files]').onchange = ev => { importFiles([...ev.target.files]); ev.target.value = ''; };
  $('[data-import]').onclick = () => $('[data-files]').click();
  $('[data-refresh]').onclick = async ev => {
    const done = pending(ev.currentTarget);
    try { await ctx.refreshModels(); sync(); error.textContent = ''; }
    catch (e) { error.textContent = e.message; }
    finally { done(); }
  };
  swap.onclick = () => {
    plan.hidden = !plan.hidden;
    swap.setAttribute('aria-expanded', String(!plan.hidden)); swap.textContent = plan.hidden ? '调整分工 ▾' : '收起 ▴';
    $('[data-hire]').hidden = plan.hidden;
    showPlan();
  };
  for (const mode of ['local','default']) {
    $(`[data-${mode}]`).onclick = () => {
      const pool = people.filter(e => e.ready && (mode !== 'local' || e.provider.connection === 'local'));
      if (!pool.length) return;
      picks = defaultTeam(pool); requestId = null; syncDraft(); showPlan();
    };
  }
  $('[data-hire]').onclick = () => ctx.hire();
  $('[data-clear]').onclick = () => { if (canReplace()) fill({ kind: fields.kind.value }); };
  form.addEventListener('click', ev => {
    const d = ev.target.closest('button')?.dataset;
    if (!d || submitting) return;
    if (d.toggle) toggle(d.toggle, $(`[data-box="${d.toggle}"]`).hidden);
    if (d.tpl != null) {
      if ((fields.goal.value || fields.criteria.value) && !window.confirm('用模板替换目标和验收标准？已导入的参考资料会保留。')) return;
      const t = templates[Number(d.tpl)];
      fields.kind.value = t.kind; fields.goal.value = t.goal; fields.criteria.value = t.criteria;
      remember(t.kind); requestId = null; toggle('criteria', true); if (t.kind === 'doc') toggle('refs', true);
      syncDraft(); showPlan(); fields.goal.focus();
    }
  });
  form.addEventListener('input', ev => {
    if (ev.target.name === 'refs' && !fields.refs.value) $('[data-warnings]').textContent = '';
    requestId = null; syncDraft();
  });
  form.addEventListener('change', ev => {
    const name = ev.target.name;
    if (picks && Object.hasOwn(picks, name)) picks[name] = ev.target.value;
    else if (name === 'kind') remember(ev.target.value);
    else if (name !== 'autonomous') return;
    requestId = null; syncDraft(); showPlan();
  });
  form.onsubmit = async ev => {
    ev.preventDefault();
    if (!picks || submitting || importing) return;
    const goal = fields.goal.value.trim(), title = fields.title.value.trim() || goal.split('\n')[0].slice(0, 60), kind = fields.kind.value;
    if (!goal) { error.textContent = '请写下具体目标'; fields.goal.focus(); return; }
    submitting = true;
    const done = pending(submit);
    error.textContent = '';
    requestId ||= crypto.randomUUID(); syncDraft();
    const packet = { requestId, title, goal, kind, refs: fields.refs.value, criteria: criteria() };
    if (kind === 'team') {
      packet.autonomous = fields.autonomous.checked;
      packet.roles = collaborationRoles({ planner: picks.planner, backend: picks.backend, frontend: picks.frontend, tester: picks.integrator, autonomous: packet.autonomous });
      packet.workorder = collaborationWorkorder(title, goal, packet.roles, ctx.data().employees);
    } else if (kind === 'code') {
      packet.roles = [
        { name: '代码开发', who: picks.developer, deps: [], gate: false, out: '可运行代码与 README', desc: '按目标实现可运行代码，README 写清运行方法。网页工具用 web/index.html 和相对路径，能在浏览器直接打开。核心逻辑与 UI 分离，可在 Node 环境加载验证。' },
        { name: '测试验收', who: picks.tester, deps: [0], gate: false, out: 'tests/ 下的自动化测试与测试报告', desc: '阅读上游实现，用 node:test 测试真实代码和关键流程，不要复制实现充当测试。不适用的后端要求无需添加。' },
      ];
    } else packet.employee = picks.writer;
    try {
      const { id } = await api('/api/workspace/works', packet);
      if (requestId === packet.requestId) fill({ kind });
      ctx.select(id);
    } catch (e) { error.textContent = e.message; }
    finally { submitting = false; done(); showPlan(); }
  };
  try {
    const saved = JSON.parse(sessionStorage.getItem(draftKey));
    if (saved) fill(saved);
  } catch { /* malformed or unavailable session storage */ }
  return { el, sync, reuse, focus: () => fields.goal.focus({ preventScroll: true }) };
}
