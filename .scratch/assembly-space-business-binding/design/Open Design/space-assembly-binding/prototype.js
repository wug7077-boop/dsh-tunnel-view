'use strict';

const spaces = [
  { ref: 'tunnel:2', kind: 'tunnel', name: '田东隧道', parent: null },
  { ref: 'line:4983', kind: 'line', name: '左线', parent: 'tunnel:2' },
  { ref: 'line:6035', kind: 'line', name: '右线', parent: 'tunnel:2' },
  { ref: 'segment:5117', kind: 'segment', name: '左线 A 段', parent: 'line:4983', mile: 'ZK8+000 ～ ZK8+080' },
  { ref: 'segment:5118', kind: 'segment', name: '左线 B 段', parent: 'line:4983', mile: 'ZK8+080 ～ ZK8+160' },
  { ref: 'segment:6117', kind: 'segment', name: '右线 A 段', parent: 'line:6035', mile: 'YK8+000 ～ YK8+080' },
  { ref: 'segment:6118', kind: 'segment', name: '右线 B 段', parent: 'line:6035', mile: 'YK8+080 ～ YK8+160' },
];

const seed = {
  types: [
    { id: 'fan', name: '风机', source: '元模型' },
    { id: 'cabinet', name: '照明配电箱', source: '元模型' },
    { id: 'exit-sign', name: '疏散指示牌', source: '普通' },
    { id: 'speed-sign', name: '限速标志', source: '普通' },
    { id: 'guard', name: '护栏', source: '普通' },
  ],
  placements: [
    { ref: 'placement:3021', name: '轴流风机 FAN-017', model: '轴流风机', metaType: 'fan', space: 'segment:5117', anchor: '线路桩号' },
    { ref: 'placement:3022', name: '通用标牌 02', model: '通用标牌模型', type: null, space: 'segment:5117', anchor: '隧道坐标' },
    { ref: 'placement:3023', name: '通用标牌 03', model: '通用标牌模型', type: 'speed-sign', space: 'segment:6118', anchor: '隧道坐标' },
    { ref: 'placement:3024', name: '照明箱 LP-03', model: '照明配电箱', metaType: 'cabinet', space: null, anchor: '暂不定位' },
  ],
  bindings: { 'placement:3021': 'FAN-017', 'segment:5117': 'SEG-A-017' },
  records: [
    { id: 'FAN-017', name: '轴流风机 FAN-017', type: 'fan', status: '运行中', updated: '2026-11-29 09:40', docs: [
      { title: '风机设备档案', reference: 'FAN-017 · 设备档案' },
      { title: '2026 年检修记录', reference: 'FAN-017 · 2026 检修' },
    ] },
    { id: 'SEG-A-017', name: '左线 A 段巡检', type: 'segment', status: '待复检', updated: '2026-11-29 08:30', docs: [
      { title: '左线 A 段巡检记录', reference: 'SEG-A-017 · 巡检资料' },
    ] },
    { id: 'EXIT-02', name: '疏散标牌 EXIT-02', type: 'exit-sign', status: '已登记', updated: '2026-11-28 16:15', docs: [] },
    { id: 'LIMIT-03', name: '限速标志 LIMIT-03', type: 'speed-sign', status: '已登记', updated: '2026-11-28 16:35', docs: [] },
    { id: 'LP-03', name: '照明箱 LP-03', type: 'cabinet', status: '待安装', updated: '2026-11-28 16:40', docs: [] },
  ],
};

const typeLabels = { tunnel: '单体', line: '线路', segment: '段', placement: '摆放实例' };
const storageKey = 'dsh-space-assembly-design-demo-v1';
const workspace = document.getElementById('workspace');
const pendingButton = document.getElementById('pending-button');
const modal = document.getElementById('editor');
const notice = document.getElementById('notice');
const assembly = document.body.dataset.view === 'assembly';
const params = new URLSearchParams(location.search);

function readState() {
  try {
    const cached = localStorage.getItem(storageKey);
    if (cached) return JSON.parse(cached);
  } catch {
    // The prototype can run from a local file with storage disabled.
  }
  return structuredClone(seed);
}

let state = readState();
const expanded = new Set(['tunnel:2', 'line:4983', 'line:6035']);
let scope = params.get('space') || 'segment:5117';
if (scope !== 'pending' && !spaces.some((space) => space.ref === scope)) scope = 'segment:5117';
let selectedPlacement = params.get('placement') || (assembly && !params.get('space') ? 'placement:3021' : null);
let range = 'direct';
let treeFolded = true;
let editorAction = null;
let editorRef = null;

const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (character) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[character]);
const bySpace = (ref) => spaces.find((space) => space.ref === ref);
const byPlacement = (ref) => state.placements.find((placement) => placement.ref === ref);
const business = (ref) => state.records.find((record) => record.id === state.bindings[ref]);
const typeOf = (object) => object.metaType || object.type || object.kind;
const typeName = (object) => state.types.find((type) => type.id === typeOf(object))?.name
  || typeLabels[typeOf(object)] || '待定型';

function pathOf(ref) {
  const names = [];
  for (let space = bySpace(ref); space; space = bySpace(space.parent)) names.unshift(space.name);
  return names.join(' / ') || '待归属摆放';
}

function subspaces(ref) {
  const refs = [ref];
  for (const child of spaces.filter((space) => space.parent === ref)) refs.push(...subspaces(child.ref));
  return refs;
}

function scopeFor(object) {
  return object.kind ? object.ref : object.space || 'pending';
}

function pageLink(page, object, text, className = 'binding-link') {
  const query = new URLSearchParams({ space: scopeFor(object) });
  if (!object.kind) query.set('placement', object.ref);
  return `<a class="${className}" href="${page}-management.html?${escapeHtml(query.toString())}">${text}</a>`;
}

function action(text, name, ref, className = 'btn') {
  return `<button type="button" class="${className}" data-action="${name}" data-ref="${escapeHtml(ref || '')}">${text}</button>`;
}

function chip(text, tone) {
  return `<span class="status-chip" data-state="${tone}">${escapeHtml(text)}</span>`;
}

function treeNode(space) {
  const children = spaces.filter((child) => child.parent === space.ref);
  const opened = expanded.has(space.ref);
  return `<li>
    <div class="tree-row">
      ${children.length ? `<button type="button" class="tree-disclosure" data-action="toggle-tree" data-ref="${space.ref}"
        aria-label="${opened ? '收起' : '展开'} ${escapeHtml(space.name)}" aria-expanded="${opened}">${opened ? '⌄' : '›'}</button>` : ''}
      <button type="button" class="tree-link" data-action="select-space" data-ref="${space.ref}" ${scope === space.ref ? 'aria-current="true"' : ''}>
        <span>${escapeHtml(space.name)}</span><small class="tree-kind">${typeLabels[space.kind]}</small>
      </button>
    </div>
    ${children.length && opened ? `<ul class="tree-list">${children.map(treeNode).join('')}</ul>` : ''}
  </li>`;
}

function treeMarkup() {
  return `<aside class="panel binding-space-tree" aria-label="空间对象" data-folded="${treeFolded}">
    <header class="panel-head"><h2>空间对象</h2>
      ${action(treeFolded ? '展开空间树' : '收起空间树', 'fold-tree', '', 'btn binding-tree-fold')}
    </header>
    <ul class="tree-list">${treeNode(spaces[0])}</ul>
  </aside>`;
}

function placementRows() {
  if (scope === 'pending') return state.placements.filter((row) => !row.space);
  const accepted = range === 'recursive' ? subspaces(scope) : [scope];
  return state.placements.filter((row) => accepted.includes(row.space));
}

function memberTable(title, rows) {
  if (!rows.length) return '<p class="empty-message">当前范围没有成员。</p>';
  return `<table class="table binding-table" aria-label="${escapeHtml(title)}">
    <thead><tr><th scope="col">对象</th><th scope="col">装配对象类型</th><th scope="col">业务对象类型</th><th scope="col">业务绑定</th><th scope="col">操作</th></tr></thead>
    <tbody>${rows.map((row) => {
      const occurrence = !row.kind;
      const record = business(row.ref);
      const name = occurrence && assembly
        ? action(escapeHtml(row.name), 'select-placement', row.ref, 'binding-row-button')
        : occurrence
          ? `<strong>${escapeHtml(row.name)}</strong>`
          : action(escapeHtml(row.name), 'select-space', row.ref, 'binding-row-button');
      const link = assembly
        ? pageLink('space', row, occurrence ? '去空间管理' : '查看空间')
        : `${occurrence ? action('调整归属', 'move', row.ref, 'link-button') : ''}
           ${pageLink('assembly', row, '查看装配详情')}`;
      return `<tr data-selected="${row.ref === selectedPlacement}">
        <td data-label="对象"><span class="row-name">${name}<small class="object-ref">${row.ref}</small></span></td>
        <td data-label="装配对象类型"><span>${typeLabels[row.kind || 'placement']}</span></td>
        <td data-label="业务对象类型"><span>${escapeHtml(typeName(row))}</span></td>
        <td data-label="业务绑定">${record ? chip('已绑定', 'linked') : chip('未绑定', 'neutral')}</td>
        <td data-label="操作"><span class="row-actions">${link}</span></td>
      </tr>`;
    }).join('')}</tbody>
  </table>`;
}

function spaceContext() {
  const current = bySpace(scope);
  const places = placementRows();
  const context = current?.name || '待归属摆放';
  const structural = current && current.kind !== 'segment' && range === 'direct';
  const rows = structural ? spaces.filter((space) => space.parent === current.ref) : places;
  const headings = assembly ? ['直属成员', '递归摆放'] : ['子级空间', '递归摆放'];
  const tabs = current && (assembly || current.kind !== 'segment') ? `<div class="tabs" role="group" aria-label="成员范围">
    <button type="button" class="btn" data-action="range" data-ref="direct" aria-pressed="${range === 'direct'}">${assembly || current.kind !== 'segment' ? headings[0] : '摆放实例'}</button>
    <button type="button" class="btn" data-action="range" data-ref="recursive" aria-pressed="${range === 'recursive'}">${headings[1]}</button>
  </div>` : '';
  const record = current && business(current.ref);
  return `<section class="panel" aria-label="空间成员">
    <header class="panel-head">
      <div><p class="binding-path">${escapeHtml(pathOf(scope))}</p><h2>${escapeHtml(context)}</h2></div>
      ${current ? `<span class="object-ref">${current.ref}</span>` : ''}
    </header>
    ${current ? `<dl class="facts">
      <div><dt>装配对象类型</dt><dd>${typeLabels[current.kind]}</dd></div>
      <div><dt>线路桩号</dt><dd>${escapeHtml(current.mile || '—')}</dd></div>
      <div><dt>业务绑定</dt><dd>${record ? escapeHtml(record.name) : '未绑定'}</dd></div>
    </dl>` : '<p class="muted">选择实例后可调整其工程段和定位。</p>'}
    ${!assembly && current ? `<div class="tabs">${pageLink('assembly', current, '查看空间的装配详情')}</div>` : ''}
    ${tabs}
    ${memberTable(structural ? '子级空间' : '摆放实例', rows)}
  </section>`;
}

function documents(record, ref) {
  if (!record.docs.length) return '<p class="empty-message">暂无资料。</p>';
  return `<ul class="doc-list">${record.docs.map((doc, index) => `<li>
    <div class="doc-name"><strong>${escapeHtml(doc.title)}</strong><small>${escapeHtml(doc.reference)}</small></div>
    ${action('查看', 'view-doc', `${ref}|${index}`, 'link-button')}
  </li>`).join('')}</ul>`;
}

function inspector() {
  if (!assembly) return '';
  const row = byPlacement(selectedPlacement) || bySpace(scope);
  if (!row) return '';
  const record = business(row.ref);
  const occurrence = !row.kind;
  const typeKnown = Boolean(typeOf(row));
  const changeType = occurrence && !row.metaType ? action('设置类型', 'classify', row.ref) : '';
  const typeSource = occurrence ? row.metaType ? '元模型' : '普通模型' : '';
  const owner = occurrence ? `<p class="binding-path">${escapeHtml(pathOf(row.space))}</p>` : '';
  const bindingAction = record
    ? action('解除绑定', 'unbind', row.ref, 'link-button')
    : action('绑定业务实例', typeKnown ? 'bind' : 'classify', row.ref, 'btn');
  return `<section class="panel" id="business-inspector" aria-label="对象业务详情">
    <header class="panel-head">
      <div>${owner}<h2>${escapeHtml(row.name)}</h2></div>
      <div class="inline-actions">${changeType}${pageLink('space', row, '去空间管理', 'btn')}</div>
    </header>
    <dl class="facts">
      <div><dt>装配对象类型</dt><dd>${typeLabels[row.kind || 'placement']}</dd></div>
      <div><dt>业务对象类型</dt><dd>${escapeHtml(typeName(row))}${typeSource ? ` <small>${typeSource}</small>` : ''}</dd></div>
      <div><dt>空间引用</dt><dd class="object-ref">${row.ref}</dd></div>
    </dl>
    ${record ? `<div class="workbench-details">
      <section class="detail-block" aria-label="业务状态">
        <div class="panel-head"><h3>业务状态</h3>${action('登记状态', 'status', row.ref, 'link-button')}</div>
        <p><strong>${escapeHtml(record.name)}</strong> <span class="object-ref">${escapeHtml(record.id)}</span></p>
        <p>${chip(record.status || '待登记', record.status === '运行中' ? 'active' : 'neutral')}</p>
        <p class="muted">${record.updated ? '更新于 ' + escapeHtml(record.updated) : '等待状态登记'}</p>
        ${bindingAction}
      </section>
      <section class="detail-block" aria-label="资料">
        <div class="panel-head"><h3>资料 <span class="object-ref">${record.docs.length}</span></h3>${action('添加资料', 'add-doc', row.ref, 'link-button')}</div>
        ${documents(record, row.ref)}
      </section>
    </div>` : `<section class="detail-block" aria-label="业务绑定">
      <div class="panel-head"><h3>业务绑定</h3>${bindingAction}</div>
      <p class="empty-message">${typeKnown ? '选择已有的同类型业务实例，或新建并绑定。' : '先设置业务对象类型，再选择可绑定的实例。'}</p>
    </section>`}
  </section>`;
}

function render(restore) {
  pendingButton.textContent = `待归属摆放（${state.placements.filter((row) => !row.space).length}）`;
  pendingButton.setAttribute('aria-pressed', String(scope === 'pending'));
  workspace.innerHTML = `${treeMarkup()}<div class="binding-body">${spaceContext()}${inspector()}</div>`;
  if (restore) workspace.querySelector(restore)?.focus({ preventScroll: true });
}

function save(message) {
  try { localStorage.setItem(storageKey, JSON.stringify(state)); } catch {}
  notice.textContent = message;
  notice.hidden = false;
  render();
}

function field(name, label, options) {
  return `<div class="editor-field"><label for="editor-${name}">${label}</label>
    <select id="editor-${name}" name="${name}" required>${options}</select></div>`;
}

function option(value, label, selected) {
  return `<option value="${escapeHtml(value)}" ${selected ? 'selected' : ''}>${escapeHtml(label)}</option>`;
}

function showDialog(title, fields, confirm, summary = '') {
  modal.innerHTML = `<form>
    <header><h2 id="editor-title">${title}</h2>${summary ? `<p class="editor-summary">${escapeHtml(summary)}</p>` : ''}</header>
    ${fields}
    <p class="form-error" role="alert" hidden></p>
    <div class="inline-actions">
      ${action('取消', 'close-dialog', '')}
      ${confirm ? `<button class="btn" data-variant="primary" type="submit">${confirm}</button>` : ''}
    </div>
  </form>`;
  if (!modal.open) modal.showModal();
}

function edit(actionName, ref) {
  const row = byPlacement(ref) || bySpace(ref);
  if (!row) return;
  editorAction = actionName;
  editorRef = ref;
  const record = business(ref);
  switch (actionName) {
    case 'move': {
      const destinations = spaces.filter((space) => space.kind === 'segment');
      showDialog('调整归属与定位', field('space', '目标工程段', destinations.map((space) => option(space.ref, space.name, row.space === space.ref)).join(''))
        + field('anchor', '定位方式', ['隧道坐标', '空间参考点', '线路桩号', '暂不定位'].map((mode) => option(mode, mode, mode === row.anchor)).join('')), '保存归属', row.name);
      break;
    }
    case 'classify': {
      if (!byPlacement(ref) || row.metaType) return;
      const options = state.types.filter((type) => type.source === '普通').map((type) => option(type.id, type.name, row.type === type.id)).join('');
      showDialog('设置业务对象类型', field('type', '对象类型', option('', '请选择', !row.type) + options)
        + action('新增对象类型', 'new-type', ref, 'link-button'), '保存类型', row.name);
      break;
    }
    case 'new-type':
      showDialog('新增对象类型', '<label>类型名称<input name="typeName" required maxlength="32" placeholder="例如检修标牌"></label>', '新增并选用', row.name);
      break;
    case 'bind': {
      const occupied = new Set(Object.values(state.bindings));
      const matching = state.records.filter((entry) => entry.type === typeOf(row) && !occupied.has(entry.id));
      const options = matching.map((entry) => option(entry.id, `${entry.name} · ${entry.id}`)).join('');
      showDialog('绑定业务实例', field('businessId', '同类型业务实例', options + option('new', '新建业务实例', !options))
        + `<label id="business-name-field" ${options ? 'hidden' : ''}>实例名称<input name="name" maxlength="48" ${options ? '' : 'required'}></label>`, '确认绑定', `${row.name} · ${typeName(row)}`);
      break;
    }
    case 'unbind':
      showDialog('解除业务绑定', '<p>解除后可在业务实例选择器找回原状态和资料。</p>', '解除绑定', record.name);
      break;
    case 'status':
      showDialog('登记业务状态', `<label>当前状态<input name="status" value="${escapeHtml(record.status)}" maxlength="28" required></label>`, '保存状态', record.name);
      break;
    case 'add-doc':
      showDialog('添加资料', '<label>资料标题<input name="title" maxlength="48" required></label><label>资料链接或文件引用<input name="reference" maxlength="110" required></label>', '保存资料', record.name);
      break;
    default:
  }
}

function submit(event) {
  event.preventDefault();
  const data = new FormData(event.target);
  const row = byPlacement(editorRef) || bySpace(editorRef);
  const record = business(editorRef);
  const message = verifyAndUpdate(data, row, record);
  if (!message.ok) {
    const error = modal.querySelector('.form-error');
    error.textContent = message.text;
    error.hidden = false;
    return;
  }
  modal.close();
  save(message.text);
}

function verifyAndUpdate(data, row, record) {
  switch (editorAction) {
    case 'move':
      row.space = data.get('space');
      row.anchor = data.get('anchor');
      scope = row.space;
      selectedPlacement = row.ref;
      expanded.add(bySpace(scope).parent);
      return { ok: true, text: `${row.name} 已移至 ${bySpace(scope).name}。` };
    case 'classify':
    case 'new-type': {
      const creating = editorAction === 'new-type';
      const proposed = creating ? String(data.get('typeName')).trim() : data.get('type');
      if (!proposed) return { ok: false, text: '请填写对象类型。' };
      if (creating && state.types.some((type) => type.name === proposed)) return { ok: false, text: '已有同名类型，请在目录选择。' };
      if (record && (creating || proposed !== record.type)) return { ok: false, text: '请解除当前业务绑定，再切换到新的类型。' };
      if (creating) {
        row.type = 'type-' + String(Date.now());
        state.types.push({ id: row.type, name: proposed, source: '普通' });
      } else {
        row.type = proposed;
      }
      return { ok: true, text: `${row.name} 的业务对象类型已设为${typeName(row)}。` };
    }
    case 'bind': {
      let id = data.get('businessId');
      if (id === 'new') {
        const name = String(data.get('name')).trim();
        if (!name) return { ok: false, text: '请填写业务实例名称。' };
        id = 'OBJ-' + String(state.records.length + 1).padStart(3, '0');
        state.records.push({ id, name, type: typeOf(row), status: '', updated: '', docs: [] });
      } else {
        const matching = state.records.find((entry) => entry.id === id);
        if (!matching || matching.type !== typeOf(row) || Object.values(state.bindings).includes(id)) {
          return { ok: false, text: '所选实例已绑定或类型不匹配。请重新选择。' };
        }
      }
      state.bindings[row.ref] = id;
      return { ok: true, text: `已绑定业务实例 ${id}。` };
    }
    case 'unbind':
      delete state.bindings[row.ref];
      return { ok: true, text: `已解除与 ${record.id} 的空间绑定。` };
    case 'status': {
      const status = String(data.get('status')).trim();
      if (!status) return { ok: false, text: '请填写状态。' };
      record.status = status;
      record.updated = new Date().toLocaleString('zh-CN');
      return { ok: true, text: '业务状态已保存。' };
    }
    case 'add-doc': {
      const title = String(data.get('title')).trim();
      const reference = String(data.get('reference')).trim();
      if (!title || !reference) return { ok: false, text: '请填写资料标题和引用。' };
      record.docs.push({ title, reference });
      return { ok: true, text: '资料已添加。' };
    }
    default:
      return { ok: false, text: '请选择要操作的业务对象。' };
  }
}

function chooseScope(ref) {
  scope = ref;
  selectedPlacement = null;
  range = 'direct';
}

workspace.addEventListener('click', (event) => {
  const control = event.target.closest('button[data-action]');
  if (!control) return;
  const { action: name, ref } = control.dataset;
  const restore = `button[data-action="${name}"][data-ref="${ref}"]`;
  switch (name) {
    case 'toggle-tree':
      if (expanded.has(ref)) expanded.delete(ref);
      else expanded.add(ref);
      break;
    case 'fold-tree':
      treeFolded = !treeFolded;
      break;
    case 'select-space':
      chooseScope(ref);
      break;
    case 'select-placement':
      selectedPlacement = ref;
      break;
    case 'range':
      range = ref;
      break;
    case 'view-doc': {
      const [owner, index] = ref.split('|');
      const doc = business(owner)?.docs[Number(index)];
      if (doc) showDialog(escapeHtml(doc.title), `<p>${escapeHtml(doc.reference)}</p>`);
      return;
    }
    default:
      edit(name, ref);
      return;
  }
  render(restore);
  if (name === 'select-placement' && matchMedia('(max-width: 767px)').matches) {
    document.getElementById('business-inspector')?.scrollIntoView({ block: 'start' });
  }
});

modal.addEventListener('submit', submit);
modal.addEventListener('click', (event) => {
  const control = event.target.closest('button[data-action]');
  if (control?.dataset.action === 'close-dialog') modal.close();
  if (control?.dataset.action === 'new-type') edit('new-type', control.dataset.ref);
});
modal.addEventListener('change', (event) => {
  if (event.target.name !== 'businessId') return;
  const field = document.getElementById('business-name-field');
  field.hidden = event.target.value !== 'new';
  field.querySelector('input').required = !field.hidden;
});
pendingButton.addEventListener('click', () => { chooseScope('pending'); render(); });
document.getElementById('menu-toggle').addEventListener('click', (event) => {
  const open = document.body.toggleAttribute('data-menu-open');
  event.currentTarget.setAttribute('aria-expanded', String(open));
});
window.addEventListener('storage', (event) => {
  if (event.key !== storageKey) return;
  state = readState();
  if (selectedPlacement && !placementRows().some((placement) => placement.ref === selectedPlacement)) selectedPlacement = null;
  render();
});
render();
