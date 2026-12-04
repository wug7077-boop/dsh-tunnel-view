const api = '/twin/api/scene-verification/'
const element = id => document.getElementById(id)
const modeSelect = element('scene-mode')
const presetSelect = element('scene-preset')
const startButton = element('scene-run')
const focusButton = element('scene-focus')
const historySelect = element('scene-history')
const host = element('scene-viewport')
const notice = element('scene-status')
const viewParams = new URL(location.href).searchParams
const sourceParams = new URLSearchParams()
for (const key of ['layoutId', 'slotId', 'containerId']) {
  if (viewParams.has(key)) sourceParams.set(key, viewParams.get(key))
}
element('scene-use-dedicated').hidden = !sourceParams.has('layoutId') && !sourceParams.has('slotId')
let linkedRevision = Number(viewParams.get('presetRevision')) || undefined
let selectPresetForLinkedSlot = !viewParams.has('layoutId') || viewParams.has('presetId')
const records = new Map()
const stepLabels = {
  'layout-ready': '布局槽位就绪',
  'model-mounted': '模型已挂载',
  'focus-requested': '已发出聚焦请求',
  'focus-landed': '目标视口已落位',
  failed: '验证失败',
}
function statusLabel(run) {
  if (run.status === 'running') return run.id === active?.id ? '待完成' : '未完成'
  return run.status === 'passed' ? '通过' : '失败'
}
const modeLabel = mode => mode === 'normal' ? '正常模型' : '缺少模型文件'
let active
let viewport
let busy = false
let available = false
let environmentAvailable = false
let currentPreset = null

function feedback(text, tone = '') {
  notice.textContent = text
  notice.dataset.tone = tone
}

function explain(error) {
  if (error.name === 'TimeoutError') return '等待操作超时，请检查视口和服务后重新验证。'
  if (error instanceof TypeError) return '请求未能完成，请检查网络及验证服务后重试。'
  return error.message || '验证发生错误，请重新验证。'
}

function updateControls() {
  modeSelect.disabled = startButton.disabled = busy || !available
  presetSelect.disabled = busy || !available || !presetSelect.options.length
  startButton.textContent = active ? '重新验证' : '开始验证'
  focusButton.disabled = busy || !viewport || active?.status !== 'running' ||
    active.events.at(-1)?.step !== 'model-mounted'
  const canChangeEnvironment = environmentAvailable && !busy && viewport &&
    active?.status !== 'failed' && active?.events.some(event => event.step === 'model-mounted')
  element('scene-apply-environment').disabled = !canChangeEnvironment
  element('scene-detach-environment').disabled = !canChangeEnvironment || !currentPreset
}

async function read(path, body) {
  const options = { signal: AbortSignal.timeout(20000) }
  if (body) Object.assign(options, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const response = await fetch(api + path, options)
  if (!response.headers.get('content-type')?.includes('application/json')) {
    throw new Error('验证服务未返回 JSON，请检查登录状态及插件配置。')
  }
  const result = await response.json()
  if (!response.ok) throw new Error(result.message || result.error || '验证服务请求失败，请检查服务状态。')
  return result
}

function addField(list, title, value) {
  const label = document.createElement('dt')
  label.textContent = title
  const data = document.createElement('dd')
  data.textContent = value
  list.append(label, data)
}

function showSelected() {
  const record = records.get(historySelect.value)
  const identities = element('scene-identities')
  element('scene-baseline-empty').hidden = Boolean(record)
  const events = element('scene-events')
  identities.hidden = !record
  identities.replaceChildren()
  events.replaceChildren()
  if (!record) return
  const { baseline } = record
  const owner = active?.id === record.id ? '本页运行' : '历史记录'
  element('scene-summary').textContent = [owner, modeLabel(record.mode), statusLabel(record)].join(' · ')
  addField(identities, '运行编号', record.id)
  addField(identities, '基线版本', baseline.version)
  if (baseline.environmentPreset) {
    const { name, revision } = baseline.environmentPreset
    addField(identities, '环境预设', name + ' · 修订 ' + revision)
  }
  const latest = record.environmentReceipts?.at(-1)
  if (latest) addField(identities, '最近一次环境操作', latest.preset
    ? latest.preset.name + ' · 修订 ' + latest.preset.revision : '已解绑')
  addField(identities, '容器 / 槽位', baseline.container.name + ' / ' + baseline.slot.id)
  addField(identities, '目标模型', baseline.model.name + '（' + baseline.model.id + '）')
  addField(identities, '模型校验值', baseline.model.sha256)
  for (const event of record.events) {
    const row = document.createElement('li')
    row.dataset.step = event.step
    const title = document.createElement('strong')
    title.textContent = stepLabels[event.step] || '验证记录'
    const time = document.createElement('time')
    time.dateTime = event.at
    time.textContent = new Date(event.at).toLocaleTimeString('zh-CN', { hour12: false })
    row.append(title, time)
    if (event.detail) {
      const detail = document.createElement('p')
      detail.textContent = event.detail
      row.append(detail)
    }
    if (event.requestId) {
      const request = document.createElement('p')
      request.className = 'muted'
      request.textContent = '聚焦请求 ' + event.requestId
      row.append(request)
    }
    events.append(row)
  }
  for (const receipt of record.environmentReceipts ?? []) {
    const row = document.createElement('li')
    row.dataset.step = 'environment'
    const time = document.createElement('time')
    time.dateTime = receipt.at
    time.textContent = new Date(receipt.at).toLocaleTimeString('zh-CN', { hour12: false })
    row.append(receipt.preset ? '预设已生效：' + receipt.preset.name + ' · 修订 ' + receipt.preset.revision : '环境已解绑', time)
    events.append(row)
  }
}

function remember(run, select = false) {
  records.set(run.id, run)
  let option = [...historySelect.options].find(item => item.value === run.id)
  if (!option) {
    option = new Option('', run.id)
    historySelect.prepend(option)
  }
  option.textContent = new Date(run.createdAt).toLocaleString('zh-CN', { hour12: false }) +
    ' · ' + modeLabel(run.mode) + ' · ' + statusLabel(run) + ' · ' + run.id.slice(0, 8)
  historySelect.disabled = false
  if (select) historySelect.value = run.id
  if (historySelect.value === run.id) showSelected()
}

async function recordStep(id, step, detail, requestId) {
  const run = await read('events', { runId: id, step, detail, requestId })
  remember(run)
  if (active?.id === id) active = run
}

function clearViewport(message) {
  viewport?.dispose()
  viewport = undefined
  const placeholder = document.createElement('p')
  placeholder.id = 'scene-placeholder'
  placeholder.textContent = message
  host.replaceChildren(placeholder)
}

async function reportFailure(id, error, requestId) {
  if (active?.id !== id) return
  const detail = explain(error)
  clearViewport('本次场景验证已停止')
  feedback(detail, 'danger')
  try {
    await recordStep(id, 'failed', detail, requestId)
  } catch (saveError) {
    feedback(detail + ' 轨迹保存失败。' + explain(saveError), 'danger')
  }
}

async function start() {
  if (busy || !available) return
  busy = true
  updateControls()
  let id
  try {
    if (active?.status === 'running') {
      await recordStep(active.id, 'failed', '用户重新开始验证，本次运行已结束。')
    }
    const selected = presetSelect.selectedOptions[0]
    active = await read('runs', {
      mode: modeSelect.value,
      presetId: selectPresetForLinkedSlot ? selected?.value : undefined,
      presetRevision: selected && selectPresetForLinkedSlot ? linkedRevision ?? Number(selected.dataset.revision) : undefined,
      zone: viewParams.get('zone') ?? undefined,
      theme: viewParams.get('theme') ?? undefined,
      ...Object.fromEntries(sourceParams),
    })
    id = active.id
    currentPreset = active.baseline.environmentPreset ?? null
    if (currentPreset && presetSelect.querySelector('option[value="' + CSS.escape(currentPreset.id) + '"]')) {
      presetSelect.value = currentPreset.id
    }
    remember(active, true)
    const owner = element('scene-view-owner')
    owner.textContent = active.baseline.container.name + ' · 本页运行 ' + id
    owner.hidden = false
    clearViewport('正在打开验证场景…')
    feedback('正在打开「' + active.baseline.container.name + '」…')
    const { createSceneContainerInstance } = await import('/twin/scene-verification/assets/scene-viewport.js')
    viewport = createSceneContainerInstance(host, active, () => {
      if (busy || active?.id !== id) return
      if (active.status === 'passed') {
        clearViewport('视口已关闭，可重新验证')
        feedback('3D 视口已中断。本次聚焦结果已保存。', 'warning')
        updateControls()
      } else {
        busy = true
        updateControls()
        reportFailure(id, new Error('3D 视口已中断，请重新验证。')).finally(() => {
          busy = false
          updateControls()
        })
      }
    })
    await recordStep(id, 'layout-ready', '已绑定「' + active.baseline.container.name + '」的槽位 ' + active.baseline.slot.id + '。')
    feedback('正在加载「' + active.baseline.model.name + '」…')
    const mounted = await viewport.mount()
    await recordStep(id, 'model-mounted', mounted)
    feedback('模型已加载。可拖动旋转、滚轮缩放，点击“聚焦模型”验证镜头落位。')
  } catch (error) {
    if (id) await reportFailure(id, error)
    else feedback(explain(error), 'danger')
  } finally {
    busy = false
    updateControls()
  }
}

async function focus() {
  if (focusButton.disabled) return
  const id = active.id
  const requestId = id + '/focus'
  busy = true
  updateControls()
  try {
    await recordStep(id, 'focus-requested', '已请求聚焦「' + active.baseline.model.name + '」。', requestId)
    const landed = await viewport.focus()
    await recordStep(id, 'focus-landed', landed, requestId)
    feedback('聚焦验证通过，执行轨迹已保存。')
  } catch (error) {
    await reportFailure(id, error, requestId)
  } finally {
    busy = false
    updateControls()
  }
}

async function changeEnvironment(detach) {
  const button = element(detach ? 'scene-detach-environment' : 'scene-apply-environment')
  if (button.disabled) return
  const option = presetSelect.selectedOptions[0]
  busy = true
  updateControls()
  let applied = false
  try {
    const preset = detach ? null : await read('presets?' + new URLSearchParams({
      presetId: option.value, presetRevision: option.dataset.revision, runId: active.id,
    }))
    await viewport.setEnvironment(preset)
    currentPreset = preset?.identity ?? null
    applied = true
    active = await read('environment', {
      runId: active.id, receiptId: crypto.randomUUID(), presetId: currentPreset?.id ?? null,
      presetRevision: currentPreset?.revision,
    })
    remember(active, true)
    feedback(preset ? '环境已应用，当前模型和镜头已保留。' : '环境已解绑，当前模型和镜头已保留。')
  } catch (error) {
    feedback((applied ? '当前画面已更新，回执保存失败。' : '') + explain(error), 'danger')
  } finally {
    busy = false
    updateControls()
  }
}

startButton.addEventListener('click', start)
presetSelect.addEventListener('change', () => {
  linkedRevision = undefined
  selectPresetForLinkedSlot = true
})
focusButton.addEventListener('click', focus)
element('scene-apply-environment').addEventListener('click', () => changeEnvironment(false))
element('scene-detach-environment').addEventListener('click', () => changeEnvironment(true))
historySelect.addEventListener('change', showSelected)
void initStageEditor().catch(error => { element('stage-editor-status').textContent = error.message })
try {
  const [history, catalog, source] = await Promise.all([read('runs'), read('presets'), read('source?' + sourceParams)])
  const sourceLabel = source.kind === 'dedicated' ? '专用验证容器' : '验证大屏容器'
  element('scene-heading').textContent = sourceLabel + ' · ' + source.container.name
  environmentAvailable = catalog.live === true
  element('scene-environment-controls').hidden = !environmentAvailable
  for (const run of history.reverse()) remember(run, true)
  for (const { id, name, revision } of catalog.presets) {
    const option = new Option(name + ' · 修订 ' + revision, id)
    option.dataset.revision = revision
    presetSelect.add(option)
  }
  if (catalog.defaultId) {
    const requested = viewParams.get('presetId')
    const linked = catalog.presets.find(preset => preset.id === requested)
    presetSelect.value = linked?.id ?? catalog.defaultId
    if (!linked) linkedRevision = undefined
    element('scene-preset-field').hidden = false
  }
  available = true
  feedback('选择验证条件后开始，每次使用基线中的初始镜头。')
} catch (error) {
  feedback(explain(error), 'danger')
}
updateControls()

async function initStageEditor() {
  const get = element
  const choice = get('stage-container')
  const layoutChoice = get('stage-layout')
  const layoutForm = get('container-layout-form')
  const containerForm = get('container-form')
  const status = get('stage-editor-status')
  const feedback = (message, tone = '') => {
    status.textContent = message
    status.dataset.tone = tone
  }
  // 验证运行可使用临时对照预设，持久容器只能引用环境插件的原始预设。
  let presets = []
  let catalog
  let selectedId = viewParams.get('container')
  function fillOptions(node, items, selected) {
    node.replaceChildren(...items.map(item => new Option(item.name, item.id)))
    node.value = selected ?? items[0]?.id ?? ''
  }

  function containerFields(row) {
    get('container-name').value = row.name
    get('container-enabled').checked = row.enabled
    get('container-zone').value = row.zone
    get('container-position').value = row.camera.position.join(', ')
    get('container-target').value = row.camera.target.join(', ')
    const options = [{ id: '', name: '无预设' }, ...presets]
    if (row.presetId && !options.some(item => item.id === row.presetId)) {
      options.push({ id: row.presetId, name: '当前绑定不可读取' })
    }
    fillOptions(get('container-preset'), options, row.presetId ?? '')
    for (const input of containerForm.querySelectorAll('input, select, button')) input.disabled = !catalog.editable
  }

  function fillContainerOptions(select, id) {
    fillOptions(select, catalog.containers.map(row => ({
      ...row, name: row.name + (row.enabled ? '' : '（已停用）'),
    })), id)
  }

  function layoutFields() {
    const layout = catalog.layouts.find(item => item.id === layoutChoice.value)
    const children = layout.slots.map((slot, index) => {
      const label = document.createElement('label')
      label.className = 'query-field'
      label.textContent = '第 ' + (index + 1) + ' 格'
      const select = document.createElement('select')
      select.className = 'select'
      select.dataset.controlKind = 'input'
      select.dataset.slotId = slot.id
      fillContainerOptions(select, slot.containerId)
      select.disabled = !catalog.editable
      label.append(select)
      return label
    })
    get('container-layout-slots').replaceChildren(...children)
    get('container-layout-open').href = '/twin/scene-stage?' + new URLSearchParams({ layout: layout.id })
  }

  function vector(id) {
    const coordinates = get(id).value.split(/[,，]/).map(value => value.trim())
    if (coordinates.length !== 3 || coordinates.some(value => !value || !Number.isFinite(Number(value)))) {
      throw new Error('请用逗号分隔三个有效的镜头坐标。')
    }
    return coordinates.map(Number)
  }

  function renderContainer() {
    selectedId = catalog.containers.find(row => row.id === selectedId)?.id ?? catalog.containers[0]?.id
    fillOptions(choice, catalog.containers, selectedId)
    containerForm.hidden = !selectedId
    if (selectedId) containerFields(catalog.containers.find(row => row.id === selectedId))
  }

  function renderLayout() {
    const layoutId = catalog.layouts.find(row => row.id === layoutChoice.value)?.id
    fillOptions(layoutChoice, catalog.layouts, layoutId)
    layoutChoice.disabled = layoutForm.hidden = !catalog.layouts.length
    if (catalog.layouts.length) layoutFields()
    get('container-layout-save').disabled = !catalog.editable
  }

  async function saveStage(kind, value) {
    if (!catalog.editable || containerForm.inert) return
    containerForm.inert = layoutForm.inert = choice.disabled = layoutChoice.disabled = true
    try {
      const response = await fetch('/twin/api/scene-stage/save', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind, value, expectRevision: catalog.revision }) })
      const result = await response.json()
      if (!response.ok) throw Error(result.error)
      catalog = result
      if (kind === 'container') {
        renderContainer()
        for (const select of get('container-layout-slots').querySelectorAll('select')) fillContainerOptions(select, select.value)
      } else renderLayout()
      feedback('已保存场景配置。')
    } catch (error) { feedback(error.message) }
    finally { containerForm.inert = layoutForm.inert = choice.disabled = layoutChoice.disabled = false }
  }

  choice.addEventListener('change', () => {
    selectedId = choice.value
    const url = new URL(location.href)
    url.searchParams.set('container', selectedId)
    history.replaceState(null, '', url)
    renderContainer()
  })
  layoutChoice.addEventListener('change', layoutFields)
  containerForm.addEventListener('submit', event => {
    event.preventDefault()
    try {
      void saveStage('container', {
        ...catalog.containers.find(item => item.id === selectedId),
        id: selectedId, name: get('container-name').value.trim(), enabled: get('container-enabled').checked,
        presetId: get('container-preset').value || null, zone: get('container-zone').value,
        camera: { position: vector('container-position'), target: vector('container-target') },
      })
    } catch (error) { feedback(error.message, 'danger') }
  })
  layoutForm.addEventListener('submit', event => {
    event.preventDefault()
    const layout = catalog.layouts.find(item => item.id === layoutChoice.value)
    const slots = [...get('container-layout-slots').querySelectorAll('select')].map(select => ({
      id: select.dataset.slotId, containerId: select.value,
    }))
    void saveStage('layout', { ...layout, slots })
  })

  const response = await fetch('/twin/api/scene-stage')
  if (!response.ok) throw Error('无法读取验证容器与布局。')
  catalog = await response.json()
  if (document.body.dataset.environmentEnabled === 'true') {
    try {
      const response = await fetch('/twin/api/environment-presets')
      if (!response.ok) throw Error('环境预设目录暂不可用。')
      presets = (await response.json()).presets
    } catch (error) { feedback(error.message) }
  }
  renderContainer()
  renderLayout()
}
