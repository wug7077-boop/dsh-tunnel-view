import './config-panel.css'
import { viewportInteractionPath } from '../../src/viewport-interaction-contract.js'
import { parseViewportInteractionConfig, viewportPickRuleKey } from '../../src/viewport-interaction-rules.js'

const ruleTypes = {
  'meta-model': { label: '元模型', list: 'metaModels' },
  model: { label: '模型', list: 'models' },
  placement: { label: '摆放实例', list: 'placements' },
}
const granularities = [['placement', '摆放实例'], ['segment', '工程段'], ['tunnel', '单体']]
const focusFields = [
  ['doubleClickMs', '双击间隔', 'ms', 1, 1],
  ['sizeFactor', '尺寸系数', '×', 0, 'any'],
  ['minDistance', '最小距离', 'm', 0, 'any'],
  ['maxDistance', '最大距离', 'm', 0, 'any'],
  ['fallbackDistance', '回退距离', 'm', 0, 'any'],
  ['minHeightAbove', '最小抬升高度', 'm', 0, 'any'],
  ['transitionMs', '过渡时长', 'ms', 0, 1],
]

const markup = `
  <form class="viewport-config" aria-labelledby="viewport-config-title">
    <header class="config-heading">
      <div>
        <h2 id="viewport-config-title">视口交互配置</h2>
        <p>全局设置为默认值，正式容器可逐项覆盖。</p>
      </div>
      <span class="viewport-config-revision">修订 —</span>
    </header>
    <fieldset class="config-editor" hidden aria-label="视口交互设置">
      <section class="form-section global-section" aria-labelledby="viewport-global-title">
        <h3 id="viewport-global-title">全局策略</h3>
        <div class="global-fields">
          <fieldset>
            <legend>拾取模式</legend>
            <div class="choices">
              <label title="跳过规则命中对象，继续匹配其后的对象"><input type="radio" name="mode" value="skip">穿透跳过</label>
              <label title="前方对象命中规则时停止拾取"><input type="radio" name="mode" value="block">阻断拾取</label>
            </div>
          </fieldset>
          <fieldset>
            <legend>默认选中颗粒度</legend>
            <div class="choices">
              <label><input type="radio" name="selectionGranularity" value="placement">摆放实例</label>
              <label><input type="radio" name="selectionGranularity" value="segment">工程段</label>
              <label><input type="radio" name="selectionGranularity" value="tunnel">单体</label>
            </div>
          </fieldset>
        </div>
      </section>
      <div class="configuration-columns">
        <section class="form-section" aria-labelledby="viewport-rules-title">
          <div class="section-heading">
            <h3 id="viewport-rules-title">拾取规则</h3>
            <button type="button" class="btn" data-refresh-candidates>刷新候选</button>
          </div>
          <table id="viewport-pick-rules" class="data-table rules-table" role="table" aria-labelledby="viewport-rules-title">
            <thead><tr><th scope="col">对象类别</th><th scope="col">对象</th><th scope="col">操作</th></tr></thead>
            <tbody></tbody>
          </table>
          <div class="candidate-fields">
            <label class="field">对象类别<select name="ruleKind">
              <option value="meta-model">元模型</option><option value="model">模型</option><option value="placement">摆放实例</option>
            </select></label>
            <label class="field">策略对象<select name="ruleId"></select></label>
            <button type="button" class="btn" data-add-rule>添加规则</button>
          </div>
          <p class="config-note" role="status" data-candidate-status></p>
        </section>
        <section class="form-section" aria-labelledby="viewport-focus-title">
          <div class="section-heading">
            <h3 id="viewport-focus-title">双击聚焦</h3>
            <label class="focus-toggle"><input name="focusEnabled" type="checkbox">启用聚焦</label>
          </div>
          <div class="focus-fields"></div>
        </section>
      </div>
      <section class="form-section container-section" aria-labelledby="viewport-containers-title">
        <div class="section-heading">
          <h3 id="viewport-containers-title">正式容器覆盖</h3>
          <span class="config-note">继承项随全局设置更新</span>
        </div>
        <table class="data-table container-table" role="table" aria-labelledby="viewport-containers-title">
          <thead><tr><th scope="col">容器</th><th scope="col">选中颗粒度</th><th scope="col">双击聚焦</th><th scope="col">最大距离</th></tr></thead>
          <tbody></tbody>
        </table>
      </section>
    </fieldset>
    <footer class="form-footer">
      <p role="status" class="config-note" data-config-feedback>正在读取配置…</p>
      <div class="form-actions">
        <button type="button" class="btn" data-load-config hidden>重试读取配置</button>
        <button type="button" class="btn" data-resolve-conflict hidden>刷新修订并保留草稿</button>
        <button type="button" class="btn" data-reset-config hidden>恢复默认</button>
        <button type="submit" class="btn" data-variant="primary" hidden>保存配置</button>
      </div>
    </footer>
  </form>`

function element(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props)
  node.append(...children)
  return node
}

function numberField(name, unit, { min, step, required }) {
  const input = element('input', { type: 'number', name, min, step, required })
  const suffix = element('span', { className: 'unit' }, unit)
  suffix.setAttribute('aria-hidden', 'true')
  return { input, control: element('span', { className: 'number-field' }, input, suffix) }
}

function tableCell(label, ...children) {
  const caption = element('span', { className: 'mobile-label' }, label)
  caption.setAttribute('aria-hidden', 'true')
  const cell = element('td', {}, caption, ...children)
  cell.setAttribute('role', 'cell')
  return cell
}

function emptyRow(colSpan, message) {
  return element('tr', { className: 'config-empty-row' }, element('td', { colSpan }, message))
}

function makeSelect(name, label, options) {
  const select = element('select', { name }, ...options.map(([value, title]) => new Option(title, value)))
  select.setAttribute('aria-label', label)
  return select
}

function containerRow(id, name, override) {
  const row = element('tr')
  row.dataset.containerId = id
  row.setAttribute('role', 'row')
  const header = element('th', { scope: 'row' }, element('span', { className: 'row-name' }, name),
    element('code', { className: 'row-code' }, id))
  header.setAttribute('role', 'rowheader')
  const granularity = makeSelect('containerGranularity', `${name} 选中颗粒度`, [['', '继承全局'], ...granularities])
  const focus = makeSelect('containerFocus', `${name} 双击聚焦`, [['', '继承全局'], ['true', '开启'], ['false', '关闭']])
  const distance = numberField('containerMaxDistance', 'm', { min: 0, step: 'any', required: false })
  distance.input.setAttribute('aria-label', `${name} 最大距离（米），留空继承全局`)
  distance.input.placeholder = '继承全局'
  granularity.value = override.selectionGranularity ?? ''
  focus.value = override.focusEnabled === undefined ? '' : String(override.focusEnabled)
  distance.input.value = override.maxDistance ?? ''
  row.append(header, tableCell('选中颗粒度', granularity), tableCell('双击聚焦', focus), tableCell('最大距离', distance.control))
  return { row, id, granularity, focus, distance: distance.input }
}

async function request(path, signal, method = 'GET', body) {
  const response = await fetch(viewportInteractionPath + path, {
    method, signal, cache: 'no-store',
    ...(body && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  })
  const envelope = await response.json().catch(() => null)
  if (!response.ok || envelope?.code !== 0) {
    const error = new Error(envelope?.message || `配置服务返回 HTTP ${response.status}。`)
    error.status = response.status
    throw error
  }
  return envelope.data
}

function announceRevision(revision) {
  if (typeof BroadcastChannel !== 'function') return
  const channel = new BroadcastChannel('tunnel-viewport-interaction')
  try { channel.postMessage({ revision }) }
  finally { channel.close() }
}

export function mountPluginConfigPanel(container, { signal }) {
  if (signal.aborted) return
  const lifetime = new AbortController()
  const active = AbortSignal.any([signal, lifetime.signal])
  const template = element('template', { innerHTML: markup })
  const form = template.content.firstElementChild
  const get = selector => form.querySelector(selector)
  const control = name => form.elements.namedItem(name)
  const editor = get('.config-editor')
  const revisionLabel = get('.viewport-config-revision')
  const feedback = get('[data-config-feedback]')
  const retry = get('[data-load-config]')
  const resolveConflict = get('[data-resolve-conflict]')
  const reset = get('[data-reset-config]')
  const save = get('[type="submit"]')
  const ruleKind = control('ruleKind')
  const ruleId = control('ruleId')
  const addRule = get('[data-add-rule]')
  const refreshCandidates = get('[data-refresh-candidates]')
  const candidateStatus = get('[data-candidate-status]')
  const rulesTable = get('.rules-table tbody')
  const containersTable = get('.container-table tbody')
  const focusGrid = get('.focus-fields')
  const fields = focusFields.map(([name, label, unit, min, step]) => {
    const { input, control: field } = numberField(name, unit, { min, step, required: true })
    input.setAttribute('aria-label', unit === '×' ? label : `${label}（${unit}）`)
    focusGrid.append(element('label', { className: 'field' }, label, field))
    return input
  })
  let revision
  let rules = []
  let containers = []
  let candidates
  let readingCandidates = false
  let busy = false
  let conflict = false

  const on = (target, event, callback) => target.addEventListener(event, callback, { signal: active })
  function show(message, tone = '') {
    feedback.textContent = message
    feedback.dataset.tone = tone
  }
  function setRevision(next) {
    revision = next
    revisionLabel.textContent = `修订 ${next}`
  }
  function updateActions() {
    editor.hidden = revision === undefined
    editor.disabled = busy
    retry.hidden = revision !== undefined || busy
    save.hidden = reset.hidden = revision === undefined
    save.disabled = reset.disabled = busy || conflict
    resolveConflict.hidden = !conflict
    resolveConflict.disabled = busy
  }

  function renderRules() {
    const rows = rules.map(rule => {
      const { label, list } = ruleTypes[rule.kind]
      const match = candidates?.[list].get(rule.id)
      const row = element('tr')
      row.setAttribute('role', 'row')
      row.dataset.ruleKey = viewportPickRuleKey(rule)
      const heading = element('th', { scope: 'row' }, label)
      heading.setAttribute('role', 'rowheader')
      const remove = element('button', { type: 'button', className: 'btn' }, '删除')
      row.append(heading, tableCell('对象', match ? `${match.name} · #${rule.id}` : `#${rule.id}`), tableCell('操作', remove))
      return row
    })
    rulesTable.replaceChildren(...(rows.length ? rows : [emptyRow(3, '暂无拾取规则。')]))
  }

  function renderChoices() {
    const alreadyAdded = new Set(rules.filter(rule => rule.kind === ruleKind.value).map(rule => rule.id))
    const options = [...(candidates?.[ruleTypes[ruleKind.value].list].values() ?? [])]
      .filter(candidate => !alreadyAdded.has(candidate.id))
    const previous = ruleId.value
    ruleId.replaceChildren(new Option(options.length ? '请选择策略对象' : '暂无候选', ''),
      ...options.map(({ id, name }) => new Option(`${name} · #${id}`, String(id))))
    if (options.some(({ id }) => String(id) === previous)) ruleId.value = previous
    ruleKind.disabled = ruleId.disabled = readingCandidates || !candidates
    addRule.disabled = ruleId.disabled || !ruleId.value
    refreshCandidates.disabled = readingCandidates
  }

  async function loadCandidates() {
    if (readingCandidates) return
    readingCandidates = true
    candidateStatus.textContent = '正在读取策略候选…'
    renderChoices()
    try {
      const result = await request('/candidates', active)
      if (active.aborted) return
      candidates = result.assetsAvailable ? Object.fromEntries(
        Object.values(ruleTypes).map(({ list }) => [list, new Map(result[list].map(item => [item.id, item]))]),
      ) : undefined
      candidateStatus.textContent = candidates ? '' : '资产插件离线。仍可查看和删除已有规则。'
    } catch {
      if (active.aborted) return
      candidates = undefined
      candidateStatus.textContent = '无法读取资产候选。仍可查看和删除已有规则。'
    } finally {
      if (!active.aborted) {
        readingCandidates = false
        renderRules()
        renderChoices()
      }
    }
  }

  function showSnapshot(snapshot) {
    const { config } = snapshot
    setRevision(snapshot.revision)
    control('mode').value = config.mode
    control('selectionGranularity').value = config.selectionGranularity
    control('focusEnabled').checked = config.focus.enabled
    for (const input of fields) input.value = config.focus[input.name]
    rules = config.rules
    renderRules()
    renderChoices()
    const directory = new Map(snapshot.containers.map(({ id, name }) => [id, name]))
    for (const id of Object.keys(config.containerOverrides)) {
      if (!directory.has(id)) directory.set(id, '目录未列出')
    }
    containers = [...directory].map(([id, name]) => containerRow(id, name, config.containerOverrides[id] ?? {}))
    containersTable.replaceChildren(...(containers.length ? containers.map(item => item.row) : [emptyRow(4, '暂无正式容器。')]))
  }

  function readDraft() {
    const focus = { enabled: control('focusEnabled').checked }
    for (const input of fields) focus[input.name] = input.valueAsNumber
    const containerOverrides = Object.fromEntries(containers.flatMap(({ id, granularity, focus, distance }) => {
      const override = {}
      if (granularity.value) override.selectionGranularity = granularity.value
      if (focus.value) override.focusEnabled = focus.value === 'true'
      if (distance.value) override.maxDistance = distance.valueAsNumber
      return Object.keys(override).length ? [[id, override]] : []
    }))
    return parseViewportInteractionConfig({
      mode: control('mode').value, selectionGranularity: control('selectionGranularity').value, rules, focus, containerOverrides,
    })
  }

  async function loadConfig({ keepDraft = false } = {}) {
    busy = true
    updateActions()
    show('正在读取配置…')
    try {
      const snapshot = await request('', active)
      if (active.aborted) return
      if (keepDraft) {
        setRevision(snapshot.revision)
        show('已读取最新修订，草稿仍保留。请核对后保存，当前表单将覆盖服务器配置。')
      } else {
        showSnapshot(snapshot)
        show('')
      }
      conflict = false
    } catch (error) {
      if (!active.aborted) show(error.message, 'error')
    } finally {
      busy = false
      updateActions()
    }
  }

  async function writeConfig(path, method, config) {
    if (busy || conflict) return
    busy = true
    updateActions()
    show('正在保存配置…')
    try {
      const snapshot = await request(path, active, method, { expectRevision: revision, config })
      if (active.aborted) return
      announceRevision(snapshot.revision)
      showSnapshot(snapshot)
      show(config ? '配置已保存。' : '已恢复默认配置。', 'success')
    } catch (error) {
      if (active.aborted) return
      conflict = error.status === 409
      show(conflict ? '服务器配置已变化，草稿已保留。' : error.message, 'error')
    } finally {
      busy = false
      updateActions()
    }
  }

  on(ruleKind, 'change', renderChoices)
  on(ruleId, 'change', () => { addRule.disabled = !ruleId.value })
  on(rulesTable, 'click', event => {
    const key = event.target.closest('button')?.closest('tr').dataset.ruleKey
    if (!key) return
    rules = rules.filter(rule => viewportPickRuleKey(rule) !== key)
    renderRules()
    renderChoices()
    const next = rulesTable.querySelector('button') ?? refreshCandidates
    next.focus()
  })
  on(addRule, 'click', () => {
    if (!ruleId.value) return
    rules.push({ kind: ruleKind.value, id: Number(ruleId.value) })
    renderRules()
    renderChoices()
    ruleId.focus()
  })
  on(refreshCandidates, 'click', loadCandidates)
  on(retry, 'click', () => loadConfig())
  on(resolveConflict, 'click', () => loadConfig({ keepDraft: true }))
  on(reset, 'click', () => {
    if (confirm('恢复并保存默认配置？已设置的规则与容器覆盖将清除。')) return writeConfig('/reset', 'POST')
  })
  on(form, 'submit', event => {
    event.preventDefault()
    if (revision === undefined || busy || conflict) return
    try { void writeConfig('', 'PUT', readDraft()) }
    catch (error) { show(error.message, 'error') }
  })

  const style = element('link', { rel: 'stylesheet', href: new URL('./config-panel.css', import.meta.url).href })
  container.replaceChildren(style, form)
  void loadConfig()
  void loadCandidates()
  return () => {
    lifetime.abort()
    style.remove()
    form.remove()
  }
}
