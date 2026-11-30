const element = (id) => document.getElementById(id)
const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[char]))

const capabilities = {
  focus: { title: '聚焦工程对象', summary: '移动视角，定位到工程对象', example: '在作业三屏的单体格，聚焦 ZK8+009' },
  select: { title: '选中工程对象', summary: '高亮对象及其摆放', example: '选中田东隧道右线' },
}
const objects = {
  'ZK8+009': 'ZK8+009 · 左线重叠桩号',
  'segment:86101': 'ZK8_000-010',
  'segment:86102': 'ZK8_008-022',
  'line:6035': '田东隧道右线',
}
const actions = { focus: '聚焦', select: '选中', confirm: '确认候选' }
const pages = { work: '作业三屏', overview: '全线大屏' }
const slots = { 'screen-a': '单体', 'screen-b': '分段', 'screen-c': '构件·设备' }
const outcomes = { ambiguous: '列出候选并等待', applied: '已执行' }
const candidates = ['segment:86101', 'segment:86102']
const targetChoice = Object.entries(objects)
const objectChoice = targetChoice.filter(([id]) => id !== 'ZK8+009')
const candidateLabels = {
  both: '两个重叠工程段',
  first: objects[candidates[0]],
  second: objects[candidates[1]],
}
const candidateSets = { both: candidates, first: [candidates[0]], second: [candidates[1]] }
const objectName = (id) => id === 'ZK8+009' ? id : `${objects[id]}（${id}）`
const candidateText = (ids) => ids.map((id) => {
  const mileage = id === 'segment:86101' ? '8000–8010 m' : '8008–8022 m'
  return `${objectName(id)} · ${mileage}`
}).join('；')

const round = (draft = {}) => ({
  phrase: '', action: 'focus', target: 'ZK8+009', page: 'work', slot: 'screen-a',
  outcome: 'ambiguous', expected: 'segment:86102', candidates: 'both', ...draft,
})

const overlap = {
  id: 'overlap', name: '重叠桩号聚焦', revision: 2, capability: 'focus',
  rounds: [
    round({ phrase: '帮我看看左线 ZK8+009 附近' }),
    round({ phrase: '用编号 86102 那段', action: 'confirm', target: 'segment:86102', outcome: 'applied' }),
  ],
}
const wrongExpectation = structuredClone(overlap)
wrongExpectation.revision = 1
wrongExpectation.rounds[1].expected = 'segment:86101'
const selection = {
  id: 'selection', name: '选中田东隧道右线', revision: 1, capability: 'select',
  rounds: [round({
    phrase: '标出田东隧道右线', action: 'select', target: 'line:6035',
    page: 'overview', outcome: 'applied', expected: 'line:6035',
  })],
}

const cases = new Map([[overlap.id, overlap], [selection.id, selection]])
const suite = new Map([[selection.id, selection]])
let caseCounter = 0
let runCounter = 143
let capabilityId = 'focus'
let editing = null
let selectedRun = null
let selectedCase = null
let showComparison = false
let noticeTimer = null

function evaluate(version, code) {
  const steps = []
  let original = null
  for (const [index, input] of version.rounds.entries()) {
    const call = { target: input.target }
    let action = input.action
    let viewport = input
    let actualOutcome = 'applied'
    let actualObject = input.target
    const continuationId = `CONT-${code}-${index + 1}`
    if (input.action === 'confirm') {
      call.continuationId = original?.id ?? '无'
      if (!original || !candidates.includes(input.target)) {
        actualOutcome = 'invalid'
        actualObject = null
      } else {
        viewport = original.input
        action = viewport.action
      }
      original = null
    } else {
      call.action = input.action
      call.page = input.page
      if (input.page === 'work') call.slot = input.slot
      if (input.target === 'ZK8+009') {
        actualOutcome = 'ambiguous'
        actualObject = null
        original = { id: continuationId, input }
      }
    }
    const expected = input.outcome === 'ambiguous'
      ? candidateText(candidateSets[input.candidates])
      : objectName(input.expected)
    const actual = actualOutcome === 'ambiguous'
      ? candidateText(candidates)
      : actualObject ? objectName(actualObject) : '无法续办'
    const pass = input.outcome === actualOutcome && expected === actual
    steps.push({
      phrase: input.phrase, action, call, expected, actual, pass,
      viewport: viewport.page === 'work' ? `作业三屏 · ${slots[viewport.slot]}格` : '全线大屏',
      outcome: outcomes[actualOutcome] ?? '无法续办',
      receipt: actualOutcome === 'applied' ? `RC-${code}-${index + 1}` : null,
      unchanged: actualOutcome !== 'applied' || action === 'select',
    })
    if (!pass) break
  }
  return { version, steps, pass: steps.length === version.rounds.length && steps.every((step) => step.pass) }
}

function sampleRun(code, kind, versions) {
  return { code, kind, versions, results: versions.map((version) => evaluate(version, code)) }
}
const history = [
  sampleRun(143, '单条试跑', [overlap]),
  sampleRun(142, '回归集', [wrongExpectation, selection]),
]
selectedRun = history[0].code

const state = (label, className = '') => `<span class="status ${className}">${label}</span>`
const usingVersion = (row) => `v${row.revision}`
const currentRun = () => history.find(({ code }) => code === selectedRun)
const currentResult = () => {
  const run = currentRun()
  return run?.results?.find(({ version }) => version.id === selectedCase) ?? run?.results?.[0]
}
const viewports = '全线大屏、作业三屏'
const boolText = (pass) => state(pass ? '通过' : '失败', pass ? 'success' : 'danger')

function showNotice(text) {
  const notice = element('notice')
  notice.textContent = text
  notice.hidden = false
  clearTimeout(noticeTimer)
  noticeTimer = setTimeout(() => { notice.hidden = true }, 3500)
}

function showPanel(id, focusTab = false) {
  for (const tab of document.querySelectorAll('[role="tab"]')) {
    const isCurrent = tab.dataset.tab === id
    tab.setAttribute('aria-selected', String(isCurrent))
    tab.tabIndex = isCurrent ? 0 : -1
    element(tab.dataset.tab).hidden = !isCurrent
    if (isCurrent && focusTab) tab.focus()
  }
}

function renderCatalog() {
  const search = element('query').value.trim().toLowerCase()
  const rows = Object.entries(capabilities).filter(([, item]) =>
    `${item.title} ${item.summary} tw_assembly_view ${viewports}`.toLowerCase().includes(search))
  if (!rows.some(([id]) => id === capabilityId)) capabilityId = rows[0]?.[0] ?? 'focus'
  element('capability-list').innerHTML = rows.length
    ? `<div class="list-head" aria-hidden="true"><span>能力</span><span class="tool-column">对话工具</span><span>装配状态</span></div>
       ${rows.map(([id, item]) => `<button class="capability-row" data-action="capability" data-id="${id}" aria-pressed="${id === capabilityId}">
         <span><span class="row-title">${item.title}</span><span class="row-meta">${item.summary}</span></span>
         <code class="tool-column">tw_assembly_view</code>${state('已装配', 'success')}
       </button>`).join('')}`
    : '<p class="empty">没有匹配的能力。</p>'
  const item = capabilities[capabilityId]
  const count = [...cases.values()].filter((test) => test.capability === capabilityId).length
  const detail = element('capability-detail')
  detail.hidden = !rows.length
  detail.innerHTML = `<header class="panel-head"><h2>${item.title}</h2></header>
    <div class="panel-body">
      <dl class="info">
        <div><dt>提供插件</dt><dd><code>formal-scene</code></dd></div>
        <div><dt>适用视口</dt><dd>${viewports}</dd></div>
        <div><dt>关联用例</dt><dd>${count} 条</dd></div>
      </dl>
      <div class="example"><h3>示例说法</h3><p>「${item.example}」</p></div>
      <div class="button-group"><button class="button secondary" data-action="related-cases">查看关联用例</button></div>
    </div>`
}

function canPublish(version) {
  return history.some((run) => run.results?.some((result) =>
    result.pass && result.version.id === version.id && result.version.revision === version.revision))
}

function renderCases(filter) {
  const versions = [...cases.values()].filter((version) => !filter || version.capability === filter)
  element('suite-summary').textContent = `${filter ? capabilities[filter].title + ' · ' : ''}${versions.length} 条用例 · 回归集 ${suite.size} 条`
  element('case-rows').innerHTML = versions.length ? versions.map((version) => {
    const published = suite.get(version.id)
    const ready = canPublish(version)
    const publishedCurrent = published?.revision === version.revision
    const status = publishedCurrent
      ? state('已入回归集', 'success')
      : ready ? state('试跑通过', 'success') : state('草稿')
    return `<article class="case-row">
      <div><h3>${escapeHtml(version.name)}</h3><p class="muted">${usingVersion(version)} · ${version.rounds.length} 轮${published && !publishedCurrent ? ' · 回归集使用 ' + usingVersion(published) : ''}</p></div>
      ${status}
      <div class="button-group">
        <button class="button secondary" data-action="edit-case" data-id="${version.id}">编辑</button>
        <button class="button secondary" data-action="try-case" data-id="${version.id}">试跑</button>
        <button class="button secondary" data-action="publish-case" data-id="${version.id}"${!ready || publishedCurrent ? ' disabled' : ''}>加入回归集</button>
      </div>
    </article>`
  }).join('') : '<p class="empty">暂无关联用例。</p>'
}

function showCaseList(filter) {
  element('case-editor').hidden = true
  element('case-list').hidden = false
  renderCases(filter)
  showPanel('cases')
}

function selectField(label, field, options, value, hidden = false) {
  return `<label class="field"${hidden ? ' hidden' : ''}>${label}<select data-field="${field}">
    ${options.map(([id, name]) => `<option value="${id}"${id === value ? ' selected' : ''}>${escapeHtml(name)}</option>`).join('')}
  </select></label>`
}

function renderRounds(rounds) {
  element('rounds').innerHTML = rounds.map((turn, index) => `<section class="panel round" data-round>
    <header class="panel-head round-head">
      <div class="round-heading"><span class="round-index" aria-hidden="true">${index + 1}</span><h3>第 ${index + 1} 轮</h3></div>
      ${rounds.length > 1 ? `<button type="button" class="button destructive" data-action="remove-round" data-index="${index}" aria-label="移除第 ${index + 1} 轮">移除</button>` : ''}
    </header>
    <div class="round-body">
      <label class="field">用户原话<textarea data-field="phrase" required maxlength="400" placeholder="填写这一轮要发送给 DSH 的原话">${escapeHtml(turn.phrase)}</textarea></label>
      <div class="fields">
        ${selectField('执行动作', 'action', Object.entries(actions), turn.action)}
        ${selectField('执行目标', 'target', targetChoice, turn.target)}
        ${selectField('大屏', 'page', Object.entries(pages), turn.page, turn.action === 'confirm')}
        ${selectField('视口格', 'slot', Object.entries(slots), turn.slot, turn.action === 'confirm' || turn.page === 'overview')}
      </div>
      <p class="muted continuation-hint"${turn.action === 'confirm' ? '' : ' hidden'}>确认后沿用上轮的动作和视口。</p>
      <fieldset class="expectation">
        <legend>预期结果</legend>
        <div class="fields">
          ${selectField('响应类型', 'outcome', Object.entries(outcomes), turn.outcome)}
          ${selectField('候选工程段', 'candidates', Object.entries(candidateLabels), turn.candidates, turn.outcome !== 'ambiguous')}
          ${selectField('页面执行对象', 'expected', objectChoice, turn.expected, turn.outcome !== 'applied')}
        </div>
      </fieldset>
    </div>
  </section>`).join('')
}
function readRounds() {
  return [...document.querySelectorAll('[data-round]')].map((section) =>
    Object.fromEntries([...section.querySelectorAll('[data-field]')].map((field) => [field.dataset.field, field.value])))
}
function openEditor(version) {
  editing = version?.id ?? null
  showPanel('cases')
  element('case-list').hidden = true
  element('case-editor').hidden = false
  element('editor-title').textContent = version ? `编辑用例 · ${usingVersion(version)}` : '新建用例'
  element('case-name').value = version?.name ?? ''
  renderRounds(version?.rounds ?? [round({
    action: capabilityId,
    ...(capabilityId === 'select' ? { target: 'line:6035', page: 'overview', outcome: 'applied', expected: 'line:6035' } : {}),
  })])
  element('case-name').focus()
}

const runLabel = (run) => `RUN-${String(run.code).padStart(4, '0')}`
const runOutcome = (run) => run.results
  ? boolText(run.results.every((result) => result.pass))
  : state('运行中', 'warning')
function previousResult(run, result) {
  for (const previous of history.slice(history.indexOf(run) + 1)) {
    const compared = previous.results?.find(({ version }) => version.id === result.version.id)
    if (compared) return { run: previous, result: compared }
  }
  return null
}
function evidence(step, index, open) {
  return `<details class="evidence"${open ? ' open' : ''}>
    <summary><strong>第 ${index + 1} 轮 · ${escapeHtml(step.phrase)}</strong>${boolText(step.pass)}</summary>
    <div class="evidence-body">
      <dl class="result-grid">
        <div><dt>预期</dt><dd>${escapeHtml(step.expected)}</dd></div>
        <div class="${step.pass ? '' : 'result-failed'}"><dt>实际</dt><dd>${escapeHtml(step.actual)}</dd></div>
      </dl>
      <dl class="info">
        <div><dt>实际调用</dt><dd><code>tw_assembly_view ${escapeHtml(JSON.stringify(step.call))}</code></dd></div>
        <div><dt>工具结果</dt><dd>${step.outcome}</dd></div>
        <div><dt>页面回执</dt><dd>${step.receipt ? `<code>${step.receipt}</code> · ${step.viewport}` : step.outcome === outcomes.ambiguous ? '等待候选确认 · 尚未下发' : '未收到页面回执'}</dd></div>
        <div><dt>视口状态</dt><dd>${step.unchanged ? '相机保持原位' : '视角已聚焦'} · ${step.viewport}</dd></div>
      </dl>
    </div>
  </details>`
}
function comparisonCard(previous, run, result) {
  const side = (record, compared) => `<div>
    <dt>${runLabel(record)} · ${usingVersion(compared.version)}</dt>
    <dd>${boolText(compared.pass)}</dd>
    ${compared.steps.map((step, index) => `<dd class="muted">第 ${index + 1} 轮 · 预期 ${escapeHtml(step.expected)}<br>实际 ${escapeHtml(step.actual)}</dd>`).join('')}
  </div>`
  return `<section class="comparison"><h3>同一用例的两次运行</h3><dl class="result-grid">${side(previous.run, previous.result)}${side(run, result)}</dl></section>`
}
function renderRuns() {
  element('run-list').innerHTML = history.map((run) => {
    const failed = run.results?.filter((result) => !result.pass).length
    return `<button class="run-row" data-action="choose-run" data-id="${run.code}" aria-pressed="${selectedRun === run.code}">
      <span class="run-row-title"><code>${runLabel(run)}</code>${runOutcome(run)}</span>
      <span class="run-summary">${run.kind} · ${run.versions.length === 1 ? escapeHtml(run.versions[0].name) : run.versions.length + ' 条用例'}</span>
      <span class="row-meta">${failed === undefined ? '等待隔离运行结果' : `${run.results.length - failed} 通过 · ${failed} 失败`}</span>
    </button>`
  }).join('')
  const run = currentRun()
  const result = currentResult()
  const failed = run.results?.filter((item) => !item.pass) ?? []
  const detail = element('run-detail')
  if (!result) {
    detail.innerHTML = `<header class="panel-head"><h2>${runLabel(run)}</h2>${runOutcome(run)}</header>
      <p class="empty" role="status">正在准备新的隔离会话。</p>`
    return
  }
  const previous = previousResult(run, result)
  detail.innerHTML = `<header class="panel-head">
      <div class="details-heading"><h2>${runLabel(run)} · ${run.kind}</h2><p class="muted">执行回归 · <code>e2e-a</code> · 田东最小种子 v1</p></div>
      ${runOutcome(run)}
    </header>
    <div class="panel-body">
      ${run.results.length > 1 ? `<div class="batch-items" aria-label="批次用例">${run.results.map(({ version, pass }) =>
        `<button class="button secondary" data-action="run-item" aria-pressed="${version.id === result.version.id}" data-id="${version.id}">${escapeHtml(version.name)} ${usingVersion(version)} · ${pass ? '通过' : '失败'}</button>`).join('')}</div>` : ''}
      <div>
        <h3>${escapeHtml(result.version.name)} · ${usingVersion(result.version)}</h3>
        <p class="muted">试验构建 · 会话 <code>DSH-${run.code}-${run.results.indexOf(result) + 1}</code></p>
      </div>
      <div class="button-group">
        <button class="button secondary" data-action="rerun">复跑当前版本</button>
        <button class="button secondary" data-action="retry-failed"${failed.length ? '' : ' disabled'}>仅重跑失败项</button>
        <button class="button secondary" data-action="compare" aria-pressed="${showComparison}"${previous ? '' : ' disabled'}>与上次比较</button>
      </div>
      ${showComparison && previous ? comparisonCard(previous, run, result) : ''}
      <div aria-label="逐轮证据">${result.steps.map((step, index) => evidence(step, index, !step.pass || (result.pass && index === 0))).join('')}</div>
    </div>`
}
function startRun(versions, kind) {
  if (!versions.length) return
  const run = { code: ++runCounter, versions: structuredClone(versions), kind, results: null }
  history.unshift(run)
  selectedRun = run.code
  selectedCase = null
  showComparison = false
  showPanel('runs')
  renderRuns()
  setTimeout(() => {
    run.results = run.versions.map((version) => evaluate(version, run.code))
    renderRuns()
    renderCases()
    showNotice(`${runLabel(run)} 已完成`)
  }, 420)
}

element('query').addEventListener('input', renderCatalog)
element('case-editor').addEventListener('change', ({ target }) => {
  const section = target.closest('[data-round]')
  if (!section) return
  const isConfirmation = section.querySelector('[data-field="action"]').value === 'confirm'
  const isOverview = section.querySelector('[data-field="page"]').value === 'overview'
  const isAmbiguous = section.querySelector('[data-field="outcome"]').value === 'ambiguous'
  section.querySelector('[data-field="page"]').parentElement.hidden = isConfirmation
  section.querySelector('[data-field="slot"]').parentElement.hidden = isConfirmation || isOverview
  section.querySelector('.continuation-hint').hidden = !isConfirmation
  section.querySelector('[data-field="expected"]').parentElement.hidden = isAmbiguous
  section.querySelector('[data-field="candidates"]').parentElement.hidden = !isAmbiguous
})
element('case-editor').addEventListener('submit', (event) => {
  event.preventDefault()
  const name = element('case-name').value.trim()
  const turns = readRounds()
  if (!name || turns.some((turn) => !turn.phrase.trim())) {
    showNotice('请填写用例名称和每轮原话。')
    return
  }
  const previous = cases.get(editing)
  const id = previous?.id ?? `case-${++caseCounter}`
  cases.set(id, {
    id, name, rounds: turns, revision: (previous?.revision ?? 0) + 1,
    capability: turns.find(({ action }) => action !== 'confirm')?.action ?? capabilityId,
  })
  showCaseList()
  renderCatalog()
  showNotice(`已保存草稿 ${usingVersion(cases.get(id))}`)
})

element('nav-toggle').addEventListener('click', ({ currentTarget }) => {
  const opened = currentTarget.getAttribute('aria-expanded') === 'true'
  currentTarget.setAttribute('aria-expanded', String(!opened))
  element('sidebar').dataset.open = String(!opened)
})
document.querySelector('.sidebar-link').addEventListener('click', (event) => {
  event.preventDefault()
  element('nav-toggle').setAttribute('aria-expanded', 'false')
  element('sidebar').dataset.open = 'false'
  showPanel('catalog', true)
})
const tabList = document.querySelector('[role="tablist"]')
tabList.addEventListener('keydown', (event) => {
  const tabs = [...tabList.querySelectorAll('[role="tab"]')]
  const index = tabs.indexOf(event.target)
  const next = { ArrowLeft: (index + tabs.length - 1) % tabs.length, ArrowRight: (index + 1) % tabs.length, Home: 0, End: tabs.length - 1 }[event.key]
  if (next === undefined) return
  event.preventDefault()
  showPanel(tabs[next].dataset.tab, true)
})

document.addEventListener('click', (event) => {
  const tab = event.target.closest('[data-tab]')
  if (tab) showPanel(tab.dataset.tab)
  const control = event.target.closest('[data-action]')
  if (!control) return
  const { action, id, index } = control.dataset
  const run = currentRun()
  switch (action) {
    case 'capability':
      capabilityId = id
      renderCatalog()
      document.querySelector(`[data-action="capability"][data-id="${id}"]`).focus()
      break
    case 'new-case': openEditor(); break
    case 'related-cases': showCaseList(capabilityId); break
    case 'back-cases': showCaseList(); break
    case 'edit-case': openEditor(cases.get(id)); break
    case 'add-round': {
      const turns = readRounds()
      turns.push(round({ action: 'confirm', target: 'segment:86102', outcome: 'applied' }))
      renderRounds(turns)
      element('rounds').querySelector('.round:last-child textarea').focus()
      break
    }
    case 'remove-round': renderRounds(readRounds().filter((_, position) => position !== Number(index))); break
    case 'try-case': startRun([cases.get(id)], '单条试跑'); break
    case 'publish-case': {
      const version = cases.get(id)
      if (!canPublish(version)) break
      suite.set(id, version)
      renderCases()
      showNotice(`${version.name} ${usingVersion(version)} 已加入回归集`)
      break
    }
    case 'run-suite': startRun([...suite.values()], '回归集'); break
    case 'choose-run':
      selectedRun = Number(id)
      selectedCase = null
      showComparison = false
      renderRuns()
      document.querySelector(`[data-action="choose-run"][data-id="${id}"]`).focus()
      break
    case 'run-item':
      selectedCase = id
      showComparison = false
      renderRuns()
      break
    case 'rerun': startRun([currentResult().version], '单条复跑'); break
    case 'retry-failed': startRun(run.results.filter(({ pass }) => !pass).map(({ version }) => version), '失败项复跑'); break
    case 'compare':
      showComparison = !showComparison
      renderRuns()
      document.querySelector('[data-action="compare"]').focus()
      break
  }
})

renderCatalog()
renderCases()
renderRuns()
const initial = window.location.hash.slice(1)
if (['catalog', 'cases', 'runs'].includes(initial)) showPanel(initial)
