// DSH 会话能力工作台：能力目录、用例版本与逐轮回归证据都经同源受保护接口读写。
const API = '/twin/api/dialogue-workbench'
const element = id => document.getElementById(id)
const escapeHtml = value => String(value).replace(/[&<>"']/g, char => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]))
const json = (value, limit = 8000) => {
  const text = value === undefined ? '未记录' : JSON.stringify(value, null, 2)
  return text.length > limit ? text.slice(0, limit) + '\n…（已截断）' : text
}
const kindLabel = kind => ({ trial: '单条试跑', suite: '回归集', failures: '失败项复跑' }[kind] ?? kind)
const actionLabel = action => ({ select: '选中', focus: '聚焦', confirm: '确认候选' }[action] ?? action)
const pageLabel = page => page === 'overview' ? '全线大屏' : page === 'work' ? '作业三屏' : page
const failureLabel = reason => ({
  'runner-error': '运行器错误',
  'missing-round': '缺少本轮结果',
  'arguments-mismatch': '工具参数不符',
  'tool-result-mismatch': '工具结果不符',
  'expected-target-mismatch': '预期对象不符',
  'missing-receipt': '缺少页面回执',
  'receipt-mismatch': '回执不符',
  'browser-state-mismatch': '浏览器状态不符',
  'viewport-changed': '视口意外移动',
  'viewport-not-changed': '视口未聚焦',
  'continuation-mismatch': '续办标识不符',
}[reason] ?? reason)

const state = {
  capabilities: [], cases: [], runs: [], targets: [], runner: null,
  selectedCapability: null, filterCapability: null, selectedRun: null, selectedRunCase: null,
  editing: null, comparison: null, compareBaseline: null, showArchived: false, busy: false,
  suiteJob: null, retryMode: 'original',
}
const refPattern = /^(tunnel|line|segment|placement):[1-9]\d*$/
const defaultAction = capability => capability?.id === 'select' ? 'select' : 'focus'
let noticeTimer = null

async function request(path, options = {}) {
  const init = { method: options.method ?? 'GET', headers: {} }
  if (init.method !== 'GET') {
    init.headers['content-type'] = 'application/json'
    init.body = JSON.stringify(options.body ?? {})
  }
  const response = await fetch(API + path, init)
  const payload = await response.json().catch(() => ({}))
  if (!response.ok || payload.code !== 0) {
    throw Object.assign(new Error(payload.message || `请求失败（HTTP ${response.status}）`),
      { status: response.status, data: payload.data })
  }
  return payload.data
}

function showNotice(text, tone = '', sticky = false) {
  const notice = element('notice')
  notice.textContent = text
  notice.hidden = false
  notice.dataset.tone = tone
  clearTimeout(noticeTimer)
  if (!sticky) noticeTimer = setTimeout(() => { notice.hidden = true }, tone === 'danger' ? 9000 : 4000)
}
function setBusy(busy, text) {
  state.busy = busy
  if (busy) showNotice(text, '', true)
  renderCases()
  renderRuns()
  renderVersionHistory()
  element('case-editor').querySelector('[type="submit"]').disabled = busy
  document.querySelector('[data-action="new-case"]').disabled = busy || !state.capabilities.some(row => row.available)
}
const tone = pass => pass ? 'success' : 'danger'
const statusLabel = status => ({ passed: '通过', failed: '失败', cancelled: '已取消' }[status] ?? status)
const statusTone = status => status === 'cancelled' ? 'warning' : tone(status === 'passed')
const badge = (text, kind = '') => `<span class="db-status" data-tone="${kind}">${escapeHtml(text)}</span>`
const capabilityOf = id => state.capabilities.find(row => row.id === id)
const capabilityTitle = id => capabilityOf(id)?.title ?? id
function viewportsText(capability) {
  return (capability?.viewports ?? []).map(viewport => viewport.slots?.length
    ? `${viewport.title}（${viewport.slots.map(slot => slot.title).join('、')}）`
    : viewport.title).join('；')
}
const workSlots = capability => capability?.viewports?.find(viewport => viewport.page === 'work')?.slots ??
  [{ id: 'screen-a', title: '单体' }, { id: 'screen-b', title: '分段' }, { id: 'screen-c', title: '构件·设备' }]
const formatTime = value => value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : ''

function renderCatalog() {
  const search = element('query').value.trim().toLowerCase()
  const rows = state.capabilities.filter(capability =>
    `${capability.title} ${capability.summary} ${capability.tool} ${viewportsText(capability)}`
      .toLowerCase().includes(search))
  const available = state.capabilities.filter(capability => capability.available).length
  const count = element('mounted-count')
  count.textContent = state.capabilities.length
    ? `${available === state.capabilities.length ? available : `${available} / ${state.capabilities.length}`} 项已装配`
    : '尚未登记能力'
  count.dataset.tone = state.capabilities.length && available === state.capabilities.length ? 'success' : 'warning'
  if (!rows.length) {
    element('capability-list').innerHTML = `<p class="db-empty">${state.capabilities.length
      ? '没有匹配的能力。' : '当前 profile 尚未装配提供会话能力的业务插件。'}</p>`
    element('capability-detail').hidden = true
    return
  }
  if (!rows.some(capability => capability.id === state.selectedCapability)) state.selectedCapability = rows[0].id
  element('capability-list').innerHTML = `<div class="db-list-head" aria-hidden="true">
      <span>能力</span><span class="db-tool">对话工具</span><span>装配状态</span></div>
    ${rows.map(capability => `<button type="button" class="db-capability-row" data-action="capability"
      data-id="${escapeHtml(capability.id)}" aria-pressed="${capability.id === state.selectedCapability}">
      <span><span class="db-row-title">${escapeHtml(capability.title)}</span>
      <span class="db-row-meta">${escapeHtml(capability.summary)}</span></span>
      <code class="db-tool">${escapeHtml(capability.tool)}</code>
      ${capability.available ? badge('已装配', 'success')
        : badge('缺少 ' + (capability.missing.join('、') || '依赖'), 'danger')}
    </button>`).join('')}`
  const capability = rows.find(row => row.id === state.selectedCapability)
  const detail = element('capability-detail')
  detail.hidden = false
  detail.innerHTML = `<header class="panel-head db-panel-head">
      <h2>${escapeHtml(capability.title)}</h2>
      ${capability.available ? badge('已装配', 'success') : badge('未装配', 'danger')}
    </header>
    <div class="db-info">
      <div><dt>提供插件</dt><dd><code>${escapeHtml(capability.scope)}</code></dd></div>
      <div><dt>对话工具</dt><dd><code>${escapeHtml(capability.tool)}</code></dd></div>
      <div><dt>适用视口</dt><dd>${escapeHtml(viewportsText(capability))}</dd></div>
      <div><dt>依赖</dt><dd>${capability.missing.length
        ? escapeHtml(capability.missing.join('、')) + '（缺少）' : escapeHtml(capability.dependencies.join('、'))}</dd></div>
      <div><dt>关联用例</dt><dd>${capability.cases} 条</dd></div>
    </div>
    <div class="db-example"><h3>示例说法</h3>
      ${capability.examples.map(example => `<p>「${escapeHtml(example)}」</p>`).join('')}
    </div>
    <div class="db-button-group" style="margin-top: 12px">
      <button type="button" class="btn" data-control-kind="button" data-action="related-cases"
        data-id="${escapeHtml(capability.id)}">查看关联用例</button>
    </div>`
}

function renderCases() {
  const filtered = (state.filterCapability
    ? state.cases.filter(row => row.capability === state.filterCapability) : state.cases)
    .filter(row => state.showArchived || !row.archived)
  const active = state.cases.filter(row => !row.archived)
  const suite = active.filter(row => row.suiteRevision !== null)
  const suiteReady = suite.every(row => capabilityOf(row.capability)?.available)
  element('suite-summary').textContent = `${state.cases.length} 条用例 · 回归集 ${suite.length} 条` +
    (state.runner?.configured === false ? ' · 未配置隔离运行器' : '') +
    (state.showArchived ? ' · 含已归档' : '') +
    (state.filterCapability ? ` · 已按「${capabilityTitle(state.filterCapability)}」筛选` : '')
  const filterButton = element('case-filter')
  filterButton.hidden = !state.filterCapability
  const archivedToggle = element('case-archived')
  archivedToggle.textContent = state.showArchived ? '隐藏已归档' : '显示已归档'
  archivedToggle.setAttribute('aria-pressed', String(state.showArchived))
  element('case-list').hidden = Boolean(state.editing)
  const editor = element('case-editor')
  editor.hidden = !state.editing
  const runSuite = document.querySelector('[data-action="run-suite"]')
  runSuite.textContent = state.filterCapability ? `运行全部回归集（共 ${suite.length} 条）` : '运行回归集'
  runSuite.disabled = state.busy || !suite.length || !state.runner?.configured || !suiteReady
  runSuite.title = !suite.length ? '回归集为空'
    : !suiteReady ? '回归集中有用例所需的能力当前不可用'
      : state.filterCapability ? '按回归集全量运行，不受当前筛选影响' : ''
  if (state.editing) return
  if (!filtered.length) {
    element('case-rows').innerHTML = `<p class="db-empty">${state.cases.length
      ? '该能力还没有用例。' : '还没有测试用例。点击「新建用例」录入第一轮原话和执行配置。'}</p>`
  } else {
    element('case-rows').innerHTML = filtered.map(row => {
      const last = row.lastRun
      const enrolled = row.suiteRevision !== null
      const publishDisabled = !row.canPublish || row.suiteRevision === row.revision || state.busy
      const publishReason = row.suiteRevision === row.revision
        ? '当前版本已在回归集中'
        : !row.canPublish
          ? `需先试跑 v${row.revision} 通过后方可加入回归集`
          : ''
      const deletable = !enrolled && !row.archived && !last
      const archiveReason = enrolled ? '请先移出回归集后再归档' : ''
      const actions = row.archived
        ? `<button type="button" class="btn" data-control-kind="button" data-action="unarchive-case"
            data-id="${row.id}"${state.busy ? ' disabled' : ''}>取消归档</button>`
        : `<button type="button" class="btn" data-control-kind="button" data-action="edit-case"
            data-id="${row.id}"${state.busy ? ' disabled' : ''}>编辑</button>
          <button type="button" class="btn" data-control-kind="button" data-action="try-case"
            data-id="${row.id}" data-revision="${row.revision}"${state.busy || !state.runner?.configured || !capabilityOf(row.capability)?.available ? ' disabled' : ''}>试跑 v${row.revision}</button>
          <button type="button" class="btn" data-control-kind="button" data-action="publish-case"
            data-id="${row.id}" data-revision="${row.revision}"${publishReason ? ` title="${escapeHtml(publishReason)}"` : ''}${publishDisabled ? ' disabled' : ''}>加入回归集</button>
          ${enrolled ? `<button type="button" class="btn" data-control-kind="button" data-action="unpublish-case"
            data-id="${row.id}"${state.busy ? ' disabled' : ''}>移出回归集</button>` : ''}
          ${deletable ? `<button type="button" class="btn" data-control-kind="button" data-action="delete-case"
            data-id="${row.id}"${state.busy ? ' disabled' : ''}>删除草稿</button>` : ''}
          <button type="button" class="btn" data-control-kind="button" data-action="archive-case"
            data-id="${row.id}"${archiveReason ? ` title="${escapeHtml(archiveReason)}"` : ''}${state.busy || enrolled ? ' disabled' : ''}>归档</button>`
      return `<article class="db-case-row" data-case="${row.id}">
        <div>
          <h3>${escapeHtml(row.name)}${row.archived ? ' ' + badge('已归档', 'warning') : ''}</h3>
          <p class="db-row-meta">${escapeHtml(capabilityTitle(row.capability))} · v${row.revision} ·
            ${row.roundCount} 轮${enrolled ? ` · 已入组 v${row.suiteRevision}` : ' · 未入组'}${
            last ? ` · 最近运行${last.version != null ? ` v${last.version}` : ''} ${badge(last.passed ? '通过' : '失败', tone(last.passed))}` : ''}</p>
          <p class="db-row-meta">${last ? `RUN-${String(last.id).padStart(4, '0')} · ${formatTime(last.createdAt)}` : '还没有运行记录'}</p>
        </div>
        <div class="db-button-group">${actions}</div>
      </article>`
    }).join('')
  }
}

function roundTemplate(round, index) {
  const capability = capabilityOf(state.editing?.capability) ?? capabilityOf(state.selectedCapability)
  const slots = workSlots(capability)
  const option = (value, label, selected) =>
    `<option value="${escapeHtml(value)}"${value === selected ? ' selected' : ''}>${escapeHtml(label)}</option>`
  return `<section class="panel db-round" data-round="${index}">
    <header class="panel-head db-round-head">
      <div class="db-round-heading"><span class="db-round-index">${index + 1}</span><h3>第 ${index + 1} 轮</h3></div>
      <button type="button" class="btn" data-control-kind="button" data-action="remove-round"
        data-index="${index}"${index === 0 && state.editing?.rounds?.length === 1 ? ' disabled' : ''}>删除本轮</button>
    </header>
    <div class="db-round-body">
      <label class="query-field">用户原话
        <textarea data-field="phrase" data-control-kind="input" maxlength="500" rows="2"
          placeholder="照原样录入用户会说的话">${escapeHtml(round.phrase)}</textarea>
      </label>
      <div class="db-fields">
        <label class="query-field">执行动作
          <select data-field="action" data-control-kind="input">
            ${option('focus', '聚焦', round.action)}${option('select', '选中', round.action)}${option('confirm', '确认候选', round.action)}
          </select>
        </label>
        <label class="query-field">执行目标
          <input data-field="target" data-control-kind="input" list="target-options" maxlength="256"
            value="${escapeHtml(round.target)}" placeholder="名称、对象身份或桩号">
        </label>
        <label class="query-field" data-field-wrap="page">适用页面
          <select data-field="page" data-control-kind="input">
            ${option('work', '作业三屏', round.page)}${option('overview', '全线大屏', round.page)}
          </select>
        </label>
        <label class="query-field" data-field-wrap="slot">作业三屏格
          <select data-field="slot" data-control-kind="input">
            ${slots.map(slot => option(slot.id, slot.title, round.slot ?? slots[0].id)).join('')}
          </select>
        </label>
      </div>
      <fieldset class="db-expectation">
        <legend>预期结果（独立保存）</legend>
        <div class="db-fields">
          <label class="query-field" data-field-wrap="outcome">预期类型
            <select data-field="outcome" data-control-kind="input">
              ${option('applied', '已执行', round.expect?.outcome)}${option('ambiguous', '列出候选并等待', round.expect?.outcome)}
            </select>
          </label>
          <label class="query-field" data-field-wrap="expected">预期工程对象
            <input data-field="expected" data-control-kind="input" list="target-options" maxlength="256"
              value="${escapeHtml(round.expect?.target ?? '')}" placeholder="例如 segment:86102">
          </label>
          <label class="query-field" data-field-wrap="candidates">预期候选（顿号或逗号分隔）
            <input data-field="candidates" data-control-kind="input" maxlength="512"
              value="${escapeHtml((round.expect?.candidates ?? []).join('、'))}"
              placeholder="例如 segment:86101、segment:86102">
          </label>
        </div>
        <p class="db-target-hint muted" data-field-wrap="target-hint" hidden></p>
        <p class="muted db-continuation-hint" hidden>确认轮使用本次会话返回的续办标识，并沿用首次操作的视口。</p>
      </fieldset>
    </div>
  </section>`
}

function syncRound(section) {
  const index = Number(section.dataset.round)
  const actionSelect = section.querySelector('[data-field="action"]')
  const previousAction = section.previousElementSibling?.querySelector('[data-field="action"]')?.value
  const confirmOption = actionSelect.querySelector('option[value="confirm"]')
  const confirmAllowed = index > 0 && Boolean(previousAction) && previousAction !== 'confirm'
  confirmOption.disabled = !confirmAllowed
  if (!confirmAllowed && actionSelect.value === 'confirm') actionSelect.value = 'focus'
  const action = actionSelect.value
  const page = section.querySelector('[data-field="page"]').value
  const confirm = action === 'confirm'
  if (confirm) section.querySelector('[data-field="outcome"]').value = 'applied'
  const outcome = section.querySelector('[data-field="outcome"]').value
  section.querySelector('[data-field-wrap="page"]').hidden = confirm
  section.querySelector('[data-field-wrap="slot"]').hidden = confirm || page !== 'work'
  section.querySelector('[data-field-wrap="outcome"]').hidden = confirm
  section.querySelector('[data-field-wrap="expected"]').hidden = !confirm && outcome === 'ambiguous'
  section.querySelector('[data-field-wrap="candidates"]').hidden = confirm || outcome !== 'ambiguous'
  section.querySelector('.db-continuation-hint').hidden = !confirm
  updateCandidateHint(section)
}

function updateCandidateHint(section) {
  const hint = section.querySelector('.db-target-hint')
  if (!hint) return
  const candidates = section.querySelector('[data-field="candidates"]')
  const shown = section.querySelector('[data-field-wrap="candidates"]')
  if (shown.hidden) {
    hint.hidden = true
    return
  }
  const token = candidates.value.split(/[,，、\s]+/).filter(Boolean).at(-1)?.toLowerCase() ?? ''
  const rows = state.targets.filter(target => !token ||
    `${target.ref} ${target.name} ${target.path}`.toLowerCase().includes(token)).slice(0, 6)
  hint.hidden = !rows.length
  hint.innerHTML = rows.length
    ? '匹配对象：' + rows.map(target => `<button type="button" class="db-target-chip" data-action="add-candidate"
        data-ref="${escapeHtml(target.ref)}">${escapeHtml(target.ref)} ${escapeHtml(target.name)}</button>`).join('')
    : ''
}

function renderEditor() {
  const editing = state.editing
  element('editor-title').textContent = editing.id
    ? `编辑用例 · 当前 v${editing.revision}，保存后生成 v${editing.revision + 1}` : '新建用例'
  element('case-name').value = editing.name
  const select = element('case-capability')
  select.innerHTML = state.capabilities.map(row => `<option value="${escapeHtml(row.id)}"
    ${row.id === editing.capability ? ' selected' : ''}${!row.available && !editing.id ? ' disabled' : ''}>${escapeHtml(row.title)}${
    row.available ? '' : '（缺少依赖）'}</option>`).join('')
  select.disabled = Boolean(editing.id) || !state.capabilities.length
  element('editor-environment').textContent = state.runner?.configured
    ? [state.runner.profile, state.runner.seed].filter(Boolean).join(' · ') || '由隔离运行器提供'
    : '未配置隔离运行器'
  element('rounds').innerHTML = editing.rounds.map(roundTemplate).join('')
  for (const section of element('rounds').querySelectorAll('[data-round]')) syncRound(section)
  renderVersionHistory()
  if (!state.capabilities.length) {
    showNotice('当前 profile 没有可用的会话能力，无法新建用例。', 'danger')
  }
}

function passedTrialFor(caseId, revision) {
  return state.runs.some(run => run.kind === 'trial' &&
    run.cases.some(item => item.caseId === caseId && item.version === revision && item.passed))
}

function renderVersionHistory() {
  const panel = element('version-history')
  const editing = state.editing
  if (!editing?.id) {
    panel.hidden = true
    panel.innerHTML = ''
    return
  }
  const row = state.cases.find(item => item.id === editing.id)
  const versions = (editing.versions ?? []).slice().sort((a, b) => b.revision - a.revision)
  // 重绘（如忙碌状态变化）时保留用户已展开的版本。
  const opened = new Set([...panel.querySelectorAll('details[open][data-version]')].map(node => node.dataset.version))
  panel.hidden = false
  panel.innerHTML = `<header class="panel-head db-panel-head">
      <div>
        <h2 id="version-history-title">版本历史</h2>
        <p class="muted">历史版本定义随保存固定；试跑通过后可把回归集切回该版本。</p>
      </div>
      ${badge(`当前 v${editing.revision}`)}
    </header>
    ${versions.map(version => {
      const passed = passedTrialFor(editing.id, version.revision)
      const enrolled = row?.suiteRevision === version.revision
      const runnable = state.runner?.configured && capabilityOf(editing.capability)?.available
      return `<details class="db-version" data-version="${version.revision}"${opened.has(String(version.revision)) ? ' open' : ''}>
        <summary>
          <strong>v${version.revision}</strong>
          ${version.revision === editing.revision ? badge('当前版本') : ''}
          ${enrolled ? badge('回归集', 'success') : ''}
          ${passed ? badge('试跑通过', 'success') : ''}
          <span class="muted">${version.rounds.length} 轮 · ${formatTime(version.createdAt)}</span>
        </summary>
        <ol class="db-version-rounds">${version.rounds.map(round => `<li>
          ${escapeHtml(round.phrase)} · ${escapeHtml(actionLabel(round.action))} ${escapeHtml(round.target)}
          · ${escapeHtml(pageLabel(round.page))}${round.slot ? '·' + escapeHtml(round.slot) : ''}</li>`).join('')}</ol>
        <div class="db-button-group">
          <button type="button" class="btn" data-control-kind="button" data-action="try-version"
            data-id="${editing.id}" data-revision="${version.revision}"${state.busy || !runnable ? ' disabled' : ''}>试跑 v${version.revision}</button>
          ${passed && !enrolled ? `<button type="button" class="btn" data-control-kind="button" data-action="publish-case"
            data-id="${editing.id}" data-revision="${version.revision}"${state.busy ? ' disabled' : ''}>将回归集切回 v${version.revision}</button>` : ''}
        </div>
      </details>`
    }).join('')}`
}

function editorSnapshot() {
  if (!state.editing) return ''
  return JSON.stringify({
    name: element('case-name').value, capability: element('case-capability').value, rounds: readRounds(),
  })
}

function isEditorDirty() {
  return Boolean(state.editing) && state.editing.initial !== editorSnapshot()
}

function canLeaveEditor() {
  if (!isEditorDirty()) return true
  return window.confirm('当前用例有未保存的改动，确定离开编辑器吗？')
}

function defaultRound(capability) {
  return {
    phrase: '', action: defaultAction(capability), target: '', page: 'work',
    slot: workSlots(capability)[0].id,
    expect: { outcome: 'applied', target: '' },
  }
}

async function openEditor(id) {
  const capability = [state.filterCapability, state.selectedCapability]
    .map(capabilityOf).find(row => row?.available) ?? state.capabilities.find(row => row.available)
  if (!id && !capability) {
    showNotice('当前 profile 没有可用的会话能力，无法新建用例。', 'danger')
    return
  }
  let editing
  if (id) {
    const data = await request(`/cases/${id}`)
    const current = data.case.versions.at(-1)
    editing = {
      id: data.case.id, name: data.case.name, capability: data.case.capability,
      revision: current.revision, rounds: structuredClone(current.rounds),
      versions: structuredClone(data.case.versions), suiteRevision: data.case.suiteRevision,
      archived: Boolean(data.case.archived),
    }
  } else {
    editing = { id: null, name: '', capability: capability.id, revision: 0,
      rounds: [defaultRound(capability)], versions: [] }
  }
  state.editing = editing
  state.comparison = null
  showPanel('cases')
  renderCases()
  renderEditor()
  editing.initial = editorSnapshot()
  element('case-name').focus()
}

function readRounds() {
  return [...element('rounds').querySelectorAll('[data-round]')].map(section => {
    const value = field => section.querySelector(`[data-field="${field}"]`).value.trim()
    const action = value('action')
    const round = { phrase: section.querySelector('[data-field="phrase"]').value, action, target: value('target'), page: value('page') }
    if (action !== 'confirm' && round.page === 'work') round.slot = value('slot')
    const outcome = action === 'confirm' ? 'applied' : value('outcome')
    round.expect = outcome === 'ambiguous'
      ? { outcome, candidates: value('candidates').split(/[,，、\s]+/).filter(Boolean) }
      : { outcome, target: value('expected') }
    return round
  })
}

async function saveEditor() {
  const rounds = readRounds()
  const name = element('case-name').value.trim()
  const capability = element('case-capability').value
  if (!name) return showNotice('请填写用例名称。', 'danger')
  if (rounds.some(round => !round.phrase.trim() || !round.target)) {
    return showNotice('每一轮都要填写用户原话和执行目标。', 'danger')
  }
  if (rounds.some(round => round.expect.outcome === 'ambiguous' && !round.expect.candidates.length)) {
    return showNotice('预期列出候选时，请填写至少一个候选身份。', 'danger')
  }
  if (rounds.some(round => round.expect.outcome === 'applied' && !round.expect.target)) {
    return showNotice('预期已执行时，请填写预期工程对象。', 'danger')
  }
  const invalidRef = rounds.flatMap((round, index) => {
    const refs = round.expect.outcome === 'ambiguous' ? round.expect.candidates : [round.expect.target]
    return refs.filter(ref => !refPattern.test(ref)).map(() => index + 1)
  })
  if (invalidRef.length) {
    return showNotice(`第 ${[...new Set(invalidRef)].join('、')} 轮的对象身份须使用 <kind>:<id> 格式，` +
      '例如 segment:86102（kind 可为 tunnel、line、segment、placement）。', 'danger')
  }
  const body = { name, capability, rounds }
  if (state.editing.id) body.expectRevision = state.editing.revision
  const data = state.editing.id
    ? await request(`/cases/${state.editing.id}`, { method: 'PUT', body })
    : await request('/cases', { method: 'POST', body })
  state.editing = null
  await refresh()
  showNotice(state.cases.find(row => row.id === data.case.id)?.revision > 1
    ? `已保存新版本 v${data.case.versions.at(-1).revision}` : '已保存草稿 v1', 'success')
  showPanel('cases')
}

function renderTargets() {
  element('target-options').innerHTML = state.targets.map(target =>
    `<option value="${escapeHtml(target.ref)}">${escapeHtml(target.name)}${target.path ? ' · ' + escapeHtml(target.path) : ''}</option>`).join('')
}

const short = value => value && value.length > 96 ? value.slice(0, 93) + '…' : value
function environmentText(environment) {
  const parts = []
  if (environment?.build) parts.push(`构建 ${short(environment.build)}`)
  if (environment?.profile) parts.push(`profile ${environment.profile}`)
  if (environment?.seed) parts.push(`种子 ${environment.seed}`)
  if (environment?.session) parts.push(`会话 ${environment.session}`)
  return parts.length ? parts.join(' · ') : '运行器未回传构建、profile 与种子'
}

function renderRuns() {
  const runs = state.runs
  const run = state.selectedRun
  element('run-list').innerHTML = runs.length ? runs.map(row => `<button type="button" class="db-run-row"
      data-action="choose-run" data-id="${row.id}" aria-pressed="${row.id === run?.id}"${state.busy ? ' disabled' : ''}>
      <span class="db-run-row-title"><code>RUN-${String(row.id).padStart(4, '0')}</code>
        ${badge(statusLabel(row.status), statusTone(row.status))}</span>
      <span class="db-run-summary">${escapeHtml(kindLabel(row.kind))} · ${row.cases.length} 条用例</span>
      <span class="db-row-meta">${row.cases.filter(item => item.passed).length} 通过 ·
        ${row.cases.filter(item => !item.passed).length} 失败 · ${formatTime(row.createdAt)}</span>
    </button>`).join('') : '<p class="db-empty">还没有运行记录。先在用例页保存草稿并试跑。</p>'
  const detail = element('run-detail')
  if (!run) {
    detail.innerHTML = '<p class="db-empty">选择左侧运行记录查看逐轮证据。</p>'
    return
  }
  const selected = run.cases.find(item => item.caseId === state.selectedRunCase) ?? run.cases[0]
  state.selectedRunCase = selected?.caseId ?? null
  if (!selected) {
    detail.innerHTML = `<header class="panel-head db-panel-head">
        <div class="db-page-title"><h2>RUN-${String(run.id).padStart(4, '0')} · ${escapeHtml(kindLabel(run.kind))}</h2></div>
        ${badge(statusLabel(run.status), statusTone(run.status))}
      </header>
      <p class="db-empty">该批次没有用例记录。</p>`
    return
  }
  const failed = run.cases.filter(item => !item.passed)
  const failedReady = failed.every(item => capabilityOf(item.capability)?.available)
  const latestSuite = state.retryMode === 'latest-suite'
  // latest-suite 按失败用例当前入组的版本复跑；已移出回归集或已归档的用例会被跳过。
  const skipped = latestSuite ? failed.filter(item => {
    const row = state.cases.find(row => row.id === item.caseId)
    return !row || row.archived || row.suiteRevision === null
  }).length : 0
  const retryReason = !failedReady ? '失败项所需能力当前不可用'
    : skipped && skipped === failed.length ? '失败用例都已移出回归集或归档，没有可按当前回归集版本复跑的用例'
      : latestSuite ? `按失败用例当前在回归集中的版本复跑${skipped ? `；${skipped} 条已移出回归集或归档，将被跳过` : ''}`
        : '按原失败批次记录的版本复跑'
  const comparison = state.comparison?.runId === run.id ? state.comparison : null
  const earlier = runs.filter(row => row.id < run.id && row.cases.some(item => item.caseId === selected.caseId))
  const baselineId = earlier.some(row => row.id === state.compareBaseline) ? state.compareBaseline : null
  const hasEarlierRun = earlier.length > 0
  const baselineSelect = hasEarlierRun ? `<select id="compare-baseline" class="select" data-control-kind="input"
      aria-label="对比基线运行"${state.busy ? ' disabled' : ''}>
      <option value="">上一次运行</option>
      ${earlier.map(row => `<option value="${row.id}"${row.id === baselineId ? ' selected' : ''}>
        RUN-${String(row.id).padStart(4, '0')} · v${row.cases.find(item => item.caseId === selected.caseId)?.version ?? '—'} · ${formatTime(row.createdAt)}
      </option>`).join('')}
    </select>` : ''
  detail.innerHTML = `<header class="panel-head db-panel-head">
      <div class="db-page-title"><h2>RUN-${String(run.id).padStart(4, '0')} · ${escapeHtml(kindLabel(run.kind))}</h2>
        <p class="muted">${escapeHtml(environmentText(run.environment))}</p>
        <p class="muted">${formatTime(run.createdAt)}${run.sourceRunId ? ` · 来源批次 RUN-${String(run.sourceRunId).padStart(4, '0')}` : ''}</p></div>
      ${badge(statusLabel(run.status), statusTone(run.status))}
    </header>
    ${run.cases.length > 1 ? `<div class="db-batch-items" aria-label="批次用例">${run.cases.map(item =>
      `<button type="button" class="btn" data-control-kind="button" data-action="run-item"
        data-id="${item.caseId}" aria-pressed="${item.caseId === state.selectedRunCase}">${escapeHtml(item.caseName)}
        v${item.version} · ${item.passed ? '通过' : '失败'}</button>`).join('')}</div>` : ''}
    ${run.error ? `<p class="notice" data-tone="${run.status === 'cancelled' ? 'warning' : 'danger'}">${escapeHtml(run.error)}</p>` : ''}
    <div class="db-page-title">
      <h3>${escapeHtml(selected.caseName)} · v${selected.version}</h3>
      <p class="muted">${escapeHtml(capabilityTitle(selected.capability))}</p>
      ${run.cases.length > 1 ? `<p class="muted">${escapeHtml(environmentText(selected.environment ?? run.environment))}</p>` : ''}
    </div>
    <div class="db-button-group" style="margin: 12px 0">
      ${(() => {
        const caseRow = state.cases.find(item => item.id === selected.caseId)
        const canEnroll = selected.passed && caseRow && caseRow.revision === selected.version && caseRow.canPublish && caseRow.suiteRevision !== selected.version
        return canEnroll
          ? `<button type="button" class="btn" data-variant="primary" data-control-kind="button" data-action="publish-case"
              data-id="${selected.caseId}" data-revision="${selected.version}"${state.busy ? ' disabled' : ''}>将 v${selected.version} 加入回归集</button>`
          : ''
      })()}
      <button type="button" class="btn" data-control-kind="button" data-action="rerun"
        data-id="${run.id}" data-case="${selected.caseId}" data-version="${selected.version}"
        ${state.busy || !state.runner?.configured || !capabilityOf(selected.capability)?.available ? 'disabled' : ''}>复跑当前版本</button>
      <button type="button" class="btn" data-control-kind="button" data-action="retry-failed"
        data-id="${run.id}" title="${escapeHtml(retryReason)}"${state.busy || !state.runner?.configured || !failed.length || !failedReady || skipped === failed.length ? ' disabled' : ''}>仅重跑失败项</button>
      ${failed.length ? `<select id="retry-mode" class="select" data-control-kind="input" aria-label="失败项复跑版本"${state.busy ? ' disabled' : ''}>
        <option value="original"${latestSuite ? '' : ' selected'}>按原失败版本</option>
        <option value="latest-suite"${latestSuite ? ' selected' : ''}>按当前回归集版本</option>
      </select>` : ''}
      ${baselineSelect}
      <button type="button" class="btn" data-control-kind="button" data-action="compare"
        data-id="${run.id}" data-case="${selected.caseId}" data-baseline="${baselineId ?? ''}"
        ${state.busy || !hasEarlierRun ? 'disabled' : ''}>${baselineId ? '比较所选运行' : '与上次比较'}</button>
    </div>
    ${failed.length ? `<p class="muted db-retry-hint">${escapeHtml(retryReason)}</p>` : ''}
    ${comparison ? comparisonBlock(comparison) : ''}
    <div aria-label="逐轮证据">${selected.rounds.map((round, index) => evidenceBlock(round, index, selected.passed)).join('')}</div>`
}

function resultText(result) {
  if (!result || typeof result !== 'object') return '未记录'
  const parts = [result.status]
  if (result.object?.ref) parts.push(`${result.object.ref.kind}:${result.object.ref.id}`)
  if (Array.isArray(result.candidates)) parts.push(`${result.candidates.length} 个候选`)
  if (result.message) parts.push(result.message)
  return parts.filter(Boolean).join(' · ')
}

function viewportText(viewport) {
  if (!viewport) return '未采集'
  const vector = values => '[' + values.map(value => Number(value.toFixed(2))).join(', ') + ']'
  const camera = state => state?.camera
    ? `相机 ${vector(state.camera.position)} → ${vector(state.camera.target)}；选中 ${JSON.stringify(state.selected)}`
    : '未采集'
  return `${viewport.path} · ${viewport.layoutId}/${viewport.slotId}；操作前 ${camera(viewport.before)}；操作后 ${camera(viewport.after)}`
}

function evidenceBlock(round, index, passed) {
  const images = (round.evidence ?? []).filter(item => item.kind === 'screenshot' &&
    typeof item.data === 'string' && /^data:image\/(png|jpeg|webp);base64,/.test(item.data))
  const texts = (round.evidence ?? []).filter(item => item.kind === 'json' && item.text)
  const raw = [
    round.result !== undefined ? `<pre class="db-code" aria-label="工具结果原文">${escapeHtml(json(round.result, 6000))}</pre>` : '',
    round.browserReceipt !== undefined ? `<pre class="db-code" aria-label="浏览器上报的回执">${escapeHtml(json(round.browserReceipt))}</pre>` : '',
    ...texts.map(item => `<pre class="db-code" aria-label="${escapeHtml(item.label)}">${escapeHtml(item.text.slice(0, 4000))}</pre>`),
  ].join('')
  return `<details class="db-evidence"${!round.pass || (passed && index === 0) ? ' open' : ''}>
    <summary><strong>第 ${index + 1} 轮 · ${escapeHtml(round.phrase)}</strong>
      ${badge(round.pass ? '通过' : '失败', tone(round.pass))}</summary>
    <div class="db-evidence-body">
      <dl class="db-result-grid">
        <div><dt>预期</dt><dd>${escapeHtml(round.expected)}</dd></div>
        <div class="${round.pass ? '' : 'db-result-failed'}"><dt>实际</dt><dd>${escapeHtml(round.actual)}</dd></div>
      </dl>
      ${round.failures?.length ? `<ul class="db-failure-list" aria-label="失败原因">${
        round.failures.map(reason => `<li>${escapeHtml(failureLabel(reason))}</li>`).join('')}</ul>` : ''}
      ${round.detail ? `<p class="muted">${escapeHtml(round.detail)}</p>` : ''}
      <dl class="db-info">
        <div><dt>执行配置</dt><dd>${escapeHtml(actionLabel(round.action))} ${escapeHtml(round.target)} ·
          ${escapeHtml(pageLabel(round.page))}${round.slot ? '·' + escapeHtml(round.slot) : ''}</dd></div>
        <div><dt>实际调用</dt><dd><code>${escapeHtml(round.tool ?? '未记录')}</code></dd></div>
        <div><dt>工具结果</dt><dd>${escapeHtml(resultText(round.result))}</dd></div>
        <div><dt>页面回执</dt><dd>${round.receipt
          ? `<code>${escapeHtml(round.receipt.commandId ?? '—')}</code> · ${escapeHtml(round.receipt.viewport?.path ?? '')}
            ${escapeHtml(round.receipt.viewport?.layoutId ?? '')}/${escapeHtml(round.receipt.viewport?.slotId ?? '')}`
          : '未收到页面回执'}</dd></div>
        <div><dt>浏览器视口</dt><dd>${escapeHtml(viewportText(round.viewport))}</dd></div>
      </dl>
      ${round.arguments !== undefined ? `<pre class="db-code" aria-label="工具参数">${escapeHtml(json(round.arguments, 2000))}</pre>` : ''}
      ${images.map(item => `<figure><img src="${escapeHtml(item.data)}" alt="${escapeHtml(item.label)}">
        <figcaption class="muted">${escapeHtml(item.label)}</figcaption></figure>`).join('')}
      ${raw ? `<details class="db-raw-evidence"><summary>查看原始证据</summary>${raw}</details>` : ''}
    </div>
  </details>`
}

function comparisonBlock(data) {
  const describe = row => row
    ? `${row.pass ? '通过' : '失败'} · 「${escapeHtml(row.phrase)}」 · 预期 ${escapeHtml(row.expected)} · 实际 ${escapeHtml(row.actual)}`
    : '无此轮'
  return `<section class="db-comparison" aria-label="同一用例的两次运行">
    <h3>同一用例的两次运行</h3>
    <div class="db-result-grid">
      <div><dt>RUN-${String(data.previous.runId).padStart(4, '0')} · v${data.previous.version}</dt>
        <dd class="muted">${escapeHtml(environmentText(data.previous.environment))}</dd></div>
      <div><dt>RUN-${String(data.current.runId).padStart(4, '0')} · v${data.current.version}</dt>
        <dd class="muted">${escapeHtml(environmentText(data.current.environment))}</dd></div>
    </div>
    ${data.rounds.map(row => `<div class="db-comparison-row" data-changed="${row.changed}">
      <strong>第 ${row.index} 轮 · ${row.changed ? escapeHtml(row.differences.join('、')) : '无变化'}</strong>
      <p>上次 · ${describe(row.previous)}</p><p>本次 · ${describe(row.current)}</p>
    </div>`).join('')}
  </section>`
}

function showPanel(id, focusTab = false) {
  for (const tab of document.querySelectorAll('[role="tab"]')) {
    const current = tab.dataset.tab === id
    tab.setAttribute('aria-selected', String(current))
    tab.tabIndex = current ? 0 : -1
    element(tab.dataset.tab).hidden = !current
    if (current && focusTab) tab.focus()
  }
}

async function refresh() {
  const [catalog, caseList, runList, targets] = await Promise.all([
    request('/catalog'), request('/cases' + (state.showArchived ? '?archived=1' : '')), request('/runs'), request('/targets'),
  ])
  state.capabilities = catalog.capabilities
  state.runner = catalog.runner
  state.cases = caseList.cases
  state.runs = runList.runs
  state.targets = targets.objects
  if (!state.selectedRun && state.runs.length) await readRun(state.runs[0].id)
  renderCatalog()
  renderCases()
  renderRuns()
  renderTargets()
  renderVersionHistory()
}

async function refreshCases() {
  state.cases = (await request('/cases' + (state.showArchived ? '?archived=1' : ''))).cases
  renderCases()
}

async function readRun(id) {
  const data = await request(`/runs/${id}`)
  selectRun(data.run)
}

function selectRun(run) {
  state.selectedRun = run
  state.selectedRunCase = run.cases[0]?.caseId ?? null
  state.comparison = null
  state.compareBaseline = null
}

/** 把一次运行切到前台：载入详情、跳到运行记录页并提示结论。 */
async function presentRun(run, note = '') {
  selectRun(run)
  await refresh()
  showPanel('runs')
  showNotice(`RUN-${String(run.id).padStart(4, '0')} 已完成：${run.status === 'passed' ? '通过' : '失败'}${note}`,
    run.status === 'passed' ? 'success' : 'danger')
}

async function showRun(path) {
  await presentRun((await request(path, { method: 'POST' })).run)
}

let cancelRequested = false

/** 回归集任务进行中：展示进度条、状态文字与取消按钮；结束后隐藏。 */
function renderSuiteProgress(job) {
  const progress = element('suite-progress')
  progress.hidden = job.status !== 'running'
  if (job.status !== 'running') return
  const track = progress.querySelector('.db-progress')
  track.setAttribute('aria-valuemax', String(job.total))
  track.setAttribute('aria-valuenow', String(job.completed))
  element('suite-progress-bar').style.width = `${Math.round(job.completed / job.total * 100)}%`
  const text = `正在运行回归集：${job.completed} / ${job.total}` +
    (job.currentCaseName ? ` · 当前：${job.currentCaseName}` : '') +
    (cancelRequested ? ' · 已请求取消，当前用例执行完后停止' : '')
  if (element('suite-progress-text').textContent !== text) element('suite-progress-text').textContent = text
  const cancel = element('cancel-suite')
  cancel.disabled = cancelRequested
  cancel.textContent = cancelRequested ? '正在取消…' : '取消运行'
}

/** 回归集优先走异步任务：创建后每秒轮询进度，可中途取消；旧后端没有任务接口时回退到同步接口。 */
async function runSuite() {
  let job
  try {
    ({ job } = await request('/suite/jobs', { method: 'POST' }))
  } catch (error) {
    // 已有任务在运行时接回它的进度与取消（例如刷新页面后再点运行）；旧后端没有任务接口时回退到同步接口。
    if (error.status === 409 && error.data?.job) job = error.data.job
    else if (error.status === 404) return showRun('/suite/run')
    else throw error
  }
  cancelRequested = false
  try {
    for (;;) {
      state.suiteJob = job
      renderSuiteProgress(job)
      if (job.status !== 'running') break
      await new Promise(resolve => setTimeout(resolve, 1000))
      job = (await request(`/suite/jobs/${job.jobId}`)).job
    }
  } finally {
    renderSuiteProgress({ status: 'completed' })
  }
  if (job.status === 'completed') return presentRun(job.run)
  await refresh()
  if (job.status === 'failed') throw new Error(job.error || '回归集任务执行失败。')
  showNotice(job.run
    ? `已取消运行回归集：已执行 ${job.completed} / ${job.total} 条，结果记为 RUN-${String(job.run.id).padStart(4, '0')}。`
    : `已取消运行回归集：已执行 ${job.completed} / ${job.total} 条，没有生成运行记录。`, 'warning')
}

function readEditorFields() {
  state.editing.name = element('case-name').value
  state.editing.capability = element('case-capability').value
}

async function perform(text, task) {
  if (state.busy) return
  setBusy(true, text)
  const pending = element('notice').textContent
  try {
    await task()
  } catch (error) {
    showNotice(error.message, 'danger')
  } finally {
    if (element('notice').textContent === pending) element('notice').hidden = true
    setBusy(false)
    renderCatalog()
  }
}

document.addEventListener('click', event => {
  const tab = event.target.closest('[data-tab]')
  if (tab) {
    if (tab.dataset.tab !== 'cases' && !canLeaveEditor()) return
    showPanel(tab.dataset.tab)
    return
  }
  const control = event.target.closest('[data-action]')
  if (!control || control.disabled || state.busy) return
  const { action, id } = control.dataset
  switch (action) {
    case 'capability':
      state.selectedCapability = id
      renderCatalog()
      break
    case 'related-cases':
      if (!canLeaveEditor()) return
      state.filterCapability = id
      state.editing = null
      renderCases()
      showPanel('cases')
      break
    case 'clear-filter':
      state.filterCapability = null
      renderCases()
      break
    case 'toggle-archived':
      perform('正在切换归档显示…', async () => {
        state.showArchived = !state.showArchived
        await refreshCases()
        showNotice(state.showArchived ? '已显示归档用例。' : '已隐藏归档用例。', 'success')
      })
      break
    case 'new-case':
      if (!canLeaveEditor()) return
      perform('正在打开用例编辑器…', () => openEditor(null))
      break
    case 'edit-case':
      if (!canLeaveEditor()) return
      perform('正在读取用例版本…', () => openEditor(Number(id)))
      break
    case 'back-cases':
      if (!canLeaveEditor()) return
      state.editing = null
      renderCases()
      break
    case 'add-round': {
      readEditorFields()
      const rounds = readRounds()
      if (rounds.length >= 12) return showNotice('用例最多包含 12 轮。', 'danger')
      const previous = rounds.at(-1)
      const slots = workSlots(capabilityOf(state.editing.capability))
      const wantConfirm = previous?.expect?.outcome === 'ambiguous' && previous.action !== 'confirm'
      rounds.push({ phrase: '', action: wantConfirm ? 'confirm' : defaultAction(capabilityOf(state.editing.capability)),
        target: '', page: previous?.page ?? 'work',
        slot: slots.some(slot => slot.id === previous?.slot) ? previous.slot : slots[0].id,
        expect: { outcome: 'applied', target: '' } })
      state.editing.rounds = rounds
      renderEditor()
      element('rounds').lastElementChild?.querySelector('textarea')?.focus()
      break
    }
    case 'remove-round': {
      readEditorFields()
      const rounds = readRounds().filter((_, index) => index !== Number(control.dataset.index))
      if (!rounds.length) return showNotice('用例至少保留一轮。', 'danger')
      state.editing.rounds = rounds
      renderEditor()
      break
    }
    case 'add-candidate': {
      const section = control.closest('[data-round]')
      const input = section?.querySelector('[data-field="candidates"]')
      if (!input) break
      const parts = input.value.split(/[,，、\s]+/).filter(Boolean)
      if (parts.length) parts[parts.length - 1] = control.dataset.ref
      else parts.push(control.dataset.ref)
      input.value = parts.join('、')
      input.focus()
      updateCandidateHint(section)
      break
    }
    case 'try-case':
      perform('正在执行单条试跑…', () => showRun(`/cases/${id}/versions/${control.dataset.revision}/run`))
      break
    case 'try-version':
      perform(`正在试跑 v${control.dataset.revision}…`,
        () => showRun(`/cases/${id}/versions/${control.dataset.revision}/run`))
      break
    case 'publish-case':
      perform('正在加入回归集…', async () => {
        await request(`/cases/${id}/versions/${control.dataset.revision}/publish`, { method: 'POST' })
        await refresh()
        showNotice(`已把 v${control.dataset.revision} 加入回归集`, 'success')
      })
      break
    case 'unpublish-case':
      if (!window.confirm('移出回归集不会删除历史版本与运行记录。确定移出吗？')) return
      perform('正在移出回归集…', async () => {
        await request(`/cases/${id}/unpublish`, { method: 'POST' })
        await refresh()
        showNotice('已移出回归集。', 'success')
      })
      break
    case 'archive-case':
      if (!window.confirm('归档后该用例默认隐藏，历史运行证据仍保留。确定归档吗？')) return
      perform('正在归档用例…', async () => {
        await request(`/cases/${id}/archive`, { method: 'POST' })
        await refresh()
        showNotice('已归档该用例。', 'success')
      })
      break
    case 'unarchive-case':
      if (!window.confirm('取消归档后该用例会重新出现在用例列表。确定恢复吗？')) return
      perform('正在取消归档…', async () => {
        await request(`/cases/${id}/unarchive`, { method: 'POST' })
        await refresh()
        showNotice('已取消归档。', 'success')
      })
      break
    case 'delete-case':
      if (!window.confirm('删除后无法恢复；仅未入组且从未运行过的草稿可以删除。确定删除吗？')) return
      perform('正在删除草稿…', async () => {
        await request(`/cases/${id}`, { method: 'DELETE' })
        await refresh()
        showNotice('已删除草稿用例。', 'success')
      })
      break
    case 'run-suite':
      perform('正在运行回归集…', runSuite)
      break
    case 'choose-run':
      perform('正在读取逐轮证据…', () => readRun(Number(id)))
      break
    case 'run-item':
      state.selectedRunCase = Number(id)
      state.comparison = null
      state.compareBaseline = null
      renderRuns()
      break
    case 'rerun':
      perform('正在复跑该版本…',
        () => showRun(`/cases/${control.dataset.case}/versions/${control.dataset.version}/run`))
      break
    case 'retry-failed':
      perform('正在复跑该批次的失败项…', async () => {
        const data = await request(`/runs/${id}/retry-failed`, { method: 'POST', body: { mode: state.retryMode } })
        await presentRun(data.run, data.skippedCaseIds?.length
          ? `，跳过 ${data.skippedCaseIds.length} 条已移出回归集或归档的用例` : '')
      })
      break
    case 'compare':
      perform('正在读取同一用例的上一次运行…', async () => {
        const baseline = control.dataset.baseline
        const data = await request(`/runs/${id}/compare?caseId=${control.dataset.case}` +
          (baseline ? `&baselineRunId=${baseline}` : ''))
        state.comparison = { runId: Number(id), ...data }
        renderRuns()
        showNotice('已显示同一用例的两次运行。', 'success')
      })
      break
  }
})

function applyCapabilityChange() {
  if (!state.editing || state.editing.id) return
  readEditorFields()
  const capability = capabilityOf(state.editing.capability)
  const slots = workSlots(capability)
  const action = defaultAction(capability)
  state.editing.rounds = readRounds().map(round => round.action === 'confirm' ? round : {
    ...round, action, slot: slots.some(slot => slot.id === round.slot) ? round.slot : slots[0].id,
  })
  renderEditor()
}

element('case-editor').addEventListener('change', event => {
  if (event.target.id === 'case-capability') {
    applyCapabilityChange()
    return
  }
  if (!event.target.closest('[data-round]')) return
  // 候选输入的补全提示只随 input 事件更新；失焦时的 change 若重绘提示，会吞掉对补全按钮的同一次点击。
  if (event.target.matches('[data-field="candidates"]')) return
  for (const section of element('rounds').querySelectorAll('[data-round]')) syncRound(section)
})
element('case-editor').addEventListener('input', event => {
  if (event.target.matches('[data-field="candidates"]')) updateCandidateHint(event.target.closest('[data-round]'))
})
document.addEventListener('change', event => {
  if (event.target.id === 'retry-mode') {
    state.retryMode = event.target.value
    renderRuns()
    element('retry-mode')?.focus()
    return
  }
  if (event.target.id !== 'compare-baseline') return
  state.compareBaseline = event.target.value ? Number(event.target.value) : null
  renderRuns()
})
// 取消运行只在任务进行中可用，不受 busy 状态限制，所以单独监听而不走全局的 data-action 分发。
element('cancel-suite').addEventListener('click', () => {
  const button = element('cancel-suite')
  button.disabled = true
  request(`/suite/jobs/${state.suiteJob.jobId}/cancel`, { method: 'POST' }).then(data => {
    cancelRequested = true
    renderSuiteProgress(data.job)
  }, error => {
    button.disabled = false
    showNotice(`取消失败：${error.message}`, 'danger')
  })
})
window.addEventListener('beforeunload', event => {
  if (!isEditorDirty()) return
  event.preventDefault()
  event.returnValue = ''
})
element('case-editor').addEventListener('submit', event => {
  event.preventDefault()
  perform('正在保存用例草稿…', saveEditor)
})
element('query').addEventListener('input', renderCatalog)
const tabList = document.querySelector('[role="tablist"]')
tabList.addEventListener('keydown', event => {
  const tabs = [...tabList.querySelectorAll('[role="tab"]')]
  const index = tabs.indexOf(event.target)
  const next = { ArrowLeft: (index + tabs.length - 1) % tabs.length, ArrowRight: (index + 1) % tabs.length,
    Home: 0, End: tabs.length - 1 }[event.key]
  if (next === undefined) return
  event.preventDefault()
  if (tabs[next].dataset.tab !== 'cases' && !canLeaveEditor()) return
  showPanel(tabs[next].dataset.tab, true)
})

const initial = window.location.hash.slice(1)
if (['catalog', 'cases', 'runs'].includes(initial)) showPanel(initial)
perform('正在读取会话能力与用例…', refresh)
