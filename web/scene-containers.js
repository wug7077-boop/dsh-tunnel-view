import { formalSpaceChannel } from '/twin/formal-scene/assets/admin-query.js'

const get = id => document.getElementById(id)
const state = get('container-status')
const list = get('container-list')
const formalForm = get('formal-container-form')
const spaceChoice = get('container-space')
const previewSlot = get('preview-slot')
const originalChoice = get('container-space-original')
const hit = get('container-hit')
const hitList = get('container-hit-list')
const hitSummary = get('container-hit-summary')
const hitIssues = get('container-hit-issues')
const rules = {
  excludeSpaceIds: get('container-exclude-spaces'), excludeModelIds: get('container-exclude-models'),
  excludePlacementIds: get('container-exclude-placements'), includeModelIds: get('container-include-models'),
  includePlacementIds: get('container-include-placements'),
}
const sources = { space: '空间命中', included: '追加', mixed: '空间命中与追加' }
const formalRoute = 'formal-scene/containers'
let selectedId = new URL(location.href).searchParams.get('container')
let formal
// 版本跟随编辑器的基线。刷新目录时，仍在编辑的值可能来自较早的服务器状态。
let headerBase
let cameraBase
let layoutBase
let spaceBase
let spaceNodes = new Map()
let presets = []
let busy = false
let draftValid = true
let hitModelIds = new Set()
let preview
let previewTimer

async function request(path, options) {
  const response = await fetch('/twin/api/' + path, options)
  if (!response.headers.get('content-type')?.includes('application/json')) throw new Error('请检查登录状态及场景服务。')
  const value = await response.json()
  if (!response.ok) throw new Error(value.error || '场景配置操作失败。')
  return value
}

function feedback(text, tone = '') {
  state.textContent = text
  state.dataset.tone = tone
}

function fillOptions(node, items, selected) {
  node.replaceChildren(...items.map(item => new Option(item.name, item.id)))
  node.value = selected ?? items[0]?.id ?? ''
}

// 多选列表：选中的编号已不在目录里时补一项占位，便于看清并取消。
function fillMulti(node, items, selected) {
  const picked = new Set(selected.map(String))
  const known = new Set(items.map(item => String(item.id)))
  const stale = [...picked].filter(id => !known.has(id))
    .map(id => ({ id, name: node.dataset.missingLabel + ' #' + id + '（已不存在）' }))
  node.replaceChildren(...[...items, ...stale].map(item => {
    const option = new Option(item.name, String(item.id), false, picked.has(String(item.id)))
    option.title = item.title ?? item.name
    return option
  }))
}

const chosen = node => [...node.selectedOptions].map(option => Number(option.value))

function spacePath(id) {
  const names = []
  const seen = new Set()
  for (let node = spaceNodes.get(id); node && !seen.has(node.id); node = spaceNodes.get(node.parentId)) {
    seen.add(node.id)
    names.unshift(node.name)
  }
  return names.join(' / ') || ('空间 #' + id + '（已不存在）')
}

// 表单里当前的选择；尚未保存，保存和预览都用它。
function draft() {
  return { id: selectedId, spaceIds: originalChoice.checked ? null : chosen(spaceChoice),
    ...Object.fromEntries(Object.entries(rules).map(([key, node]) => [key, chosen(node)])) }
}

// 没有任何摆放的模型只能经原场景的历史资产进入场景，所以只在已被规则引用或出现在命中清单里时列出。
function fillModels(row) {
  const placed = new Set(formal.placements.map(item => item.modelId))
  const listed = new Set([...placed, ...hitModelIds, ...row.excludeModelIds, ...row.includeModelIds])
  const models = formal.models.filter(model => listed.has(model.id)).map(model => ({ id: model.id, name: model.name + ' #' + model.id }))
  fillMulti(rules.excludeModelIds, models, row.excludeModelIds)
  fillMulti(rules.includeModelIds, models, row.includeModelIds)
}

function formalFields(row) {
  spaceBase = { revision: formal.revision, selection: row.assetSelection }
  const spaces = formal.spaces.map(space => ({ id: space.id, name: spacePath(space.id) }))
  originalChoice.checked = row.usesOriginal
  fillMulti(spaceChoice, spaces, row.usesOriginal ? [] : row.spaceIds)
  fillMulti(rules.excludeSpaceIds, spaces, row.excludeSpaceIds)
  hitModelIds = new Set()
  fillModels(row)
  const names = new Map(formal.models.map(model => [model.id, model.name]))
  // 下拉列表不换行，摆放只列编号、名称和所在节点，悬停再看模型与完整路径。
  const placements = formal.placements.map(item => {
    const place = item.spaceId === null ? '未归属空间' : spaceNodes.get(item.spaceId)?.name ?? '空间 #' + item.spaceId
    return { id: item.id, name: '#' + item.id + ' ' + item.name + ' · ' + place + (item.placed ? '' : '（未摆放）'),
      title: item.name + ' · ' + (names.get(item.modelId) ?? '模型 #' + item.modelId) + ' · ' + (item.spaceId === null ? '未归属空间' : spacePath(item.spaceId)) }
  })
  fillMulti(rules.excludePlacementIds, placements, row.excludePlacementIds)
  fillMulti(rules.includePlacementIds, placements, row.includePlacementIds)
  for (const input of formalForm.querySelectorAll('input, select, button')) input.disabled = !formal.editable
  syncSpaceField()
}

function syncSpaceField() {
  for (const node of [rules.excludePlacementIds, rules.includePlacementIds]) {
    const caption = get(node.id + '-caption')
    caption.textContent = [...node.selectedOptions].map(option => option.text).join('；')
    caption.hidden = !caption.textContent
  }
  spaceChoice.disabled = !formal?.editable || originalChoice.checked
  updateSpaceSave()
}

function updateSpaceSave() {
  get('container-space-save').disabled = !formal?.editable || !draftValid
}

function renderHit({ models, issues }) {
  hitList.replaceChildren(...models.map(row => {
    const tr = document.createElement('tr')
    const legacy = row.legacyCount ?? 0
    for (const [label, value] of [
      ['模型', row.modelName + ' #' + row.modelId], ['版本', '#' + row.versionId],
      ['摆放数', row.placementCount + legacy + (legacy ? '（含原场景历史资产 ' + legacy + '）' : '')],
      ['来源', sources[row.source]], ['来源空间', row.spaceIds.map(spacePath).join('；') || '—'],
      ['标记', [row.isDecorative && '装饰件', row.vegetationBound && '植被绑定'].filter(Boolean).join('、') || '—'],
    ]) {
      const cell = tr.insertCell()
      cell.dataset.label = label
      cell.textContent = value
    }
    return tr
  }))
  const total = models.reduce((sum, row) => sum + row.placementCount + (row.legacyCount ?? 0), 0)
  hitSummary.textContent = models.length ? '共 ' + models.length + ' 个模型、' + total + ' 个摆放实例。' : '当前选择没有命中任何模型。'
  hitIssues.replaceChildren(...issues.map(item => {
    const li = document.createElement('li')
    li.textContent = [item.modelId ? '模型 ' + item.modelId : '', item.placementId ? '实例 ' + item.placementId : '', item.message]
      .filter(Boolean).join(' · ')
    return li
  }))
  hitIssues.hidden = !issues.length
}

// 命中的清单由服务端按正式场景同一段解析得出，每次改动后重新预览。
async function refreshPreview() {
  clearTimeout(previewTimer)
  preview?.abort()
  hitList.replaceChildren()
  hitIssues.replaceChildren()
  hitIssues.hidden = true
  if (!formal?.containers.some(item => item.id === selectedId)) return
  const selection = draft()
  if (selection.spaceIds?.length === 0) {
    hitSummary.textContent = '请选择空间节点。'
    draftValid = false
    updateSpaceSave()
    return
  }
  hitSummary.textContent = '正在解析命中的模型…'
  preview = new AbortController()
  const { signal } = preview
  try {
    const result = await request(formalRoute + '/preview', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...selection, ...previewAddress() }), signal })
    if (signal.aborted) return
    draftValid = true
    renderHit(result)
    // 清单里出现的模型随后可以被排除，补进模型列表并保留已选的编号。
    hitModelIds = new Set(result.models.map(row => row.modelId))
    fillModels(draft())
  } catch (error) {
    if (signal.aborted) return
    draftValid = false
    hitSummary.textContent = error.message
  }
  updateSpaceSave()
}

const layoutRoute = 'formal-scene/layouts'
const layoutChoice = get('formal-layout')
const grids = [
  ['single', '单格', 1], ['dual-h', '左右双格', 2], ['dual-v', '上下双格', 2],
  ['triple-work', '作业三格', 3], ['quad', '四格', 4],
]
let layouts = []
let slots = []
let tab = 'spaces'
let mounted
let slotRead = 0
const selected = () => formal.containers.find(row => row.id === selectedId)
const currentLayout = () => layouts.find(row => row.id === layoutChoice.value)

function button(text, action) {
  const node = document.createElement('button')
  node.type = 'button'
  node.className = 'btn'
  node.dataset.controlKind = 'button'
  node.dataset.variant = 'secondary'
  node.textContent = text
  node.addEventListener('click', action)
  return node
}

function updateLocation() {
  const id = selectedId
  const url = new URL(location.href)
  if (id) url.searchParams.set('container', id)
  else url.searchParams.delete('container')
  history.replaceState(null, '', url)
}

function selectContainer(id) {
  selectedId = id
  tab = 'spaces'
  updateLocation()
  render()
}

function renderList() {
  const filter = get('container-filter').value.trim().toLowerCase()
  const rows = formal.containers.filter(row => (row.name + row.id).toLowerCase().includes(filter))
  list.replaceChildren(...rows.map(row => {
    const node = button(row.name, () => selectContainer(row.id))
    const status = document.createElement('small')
    status.textContent = row.enabled ? '启用' : '停用'
    node.append(status)
    node.setAttribute('aria-pressed', String(row.id === selectedId))
    return node
  }))
  if (!rows.length) list.textContent = '没有匹配的容器。'
}

async function dispose(panel) {
  try { await panel?.dispose?.() } catch (error) { feedback('面板清理失败：' + error.message, 'danger') }
}

function unmount() {
  const panel = mounted
  mounted = undefined
  panel?.controller.abort()
  dispose(panel)
  get('plugin-panel').replaceChildren()
}

async function mountSlot(slot, row) {
  const controller = new AbortController()
  const panel = { controller }
  mounted = panel
  // 每次挂载使用独立节点，已卸载插件即使忽略 signal 也无法覆盖新面板。
  const host = document.createElement('div')
  get('plugin-panel').replaceChildren(host)
  try {
    const url = new URL(slot.panelModuleUrl, location.origin)
    if (!['http:', 'https:'].includes(url.protocol) || url.origin !== location.origin || !url.pathname.startsWith('/twin/')) {
      throw Error('模块须位于同源 /twin/ 路径下。')
    }
    const module = await import(url.href)
    if (controller.signal.aborted) return
    const cleanup = await (module.mountContainerConfigPanel ?? module.mount)(host, {
      containerId: row.id, containerName: row.name, containerEnabled: row.enabled, editable: formal.editable,
      signal: controller.signal, notifyChanged: async () => {
        if (controller.signal.aborted) return
        feedback('插件绑定已更新。')
        try {
          const [presetResult] = await Promise.all([
            request('formal-scene/environment-presets').catch(() => null),
            loadCatalog('plugin'),
          ])
          if (presetResult?.data) {
            presets = new Map(presetResult.data.map(item => [item.id, item]))
            const current = selected()
            if (current) renderHeader(current)
          }
        } catch { /* 保持当前插槽视图 */ }
      },
    })
    panel.dispose = typeof cleanup === 'function' ? cleanup : cleanup?.dispose?.bind(cleanup)
    if (controller.signal.aborted) dispose(panel)
  } catch (error) {
    if (!controller.signal.aborted) host.textContent = '无法打开配置面板：' + error.message
  }
}

function renderTabs() {
  const items = [['spaces', '空间与模型'], ['base', '基础与镜头'], ...slots.map(slot => ['plugin/' + slot.id, slot.title])]
  get('tabs').replaceChildren(...items.map(([key, title]) => {
    const node = button(title, () => { if (tab !== key) { tab = key; showTab() } })
    node.setAttribute('aria-pressed', String(tab === key))
    return node
  }))
}

function showTab() {
  unmount()
  const slot = slots.find(item => 'plugin/' + item.id === tab)
  if (!slot && tab.startsWith('plugin/')) tab = 'spaces'
  renderTabs()
  formalForm.hidden = hit.hidden = tab !== 'spaces' || !selected()
  get('base-panel').hidden = tab !== 'base'
  get('plugin-panel').hidden = !slot
  if (slot && selected()) void mountSlot(slot, selected())
}

async function refreshSlots() {
  const read = ++slotRead
  try {
    const result = await request('formal-scene/container-slots')
    if (read !== slotRead) return
    const prior = slots.find(item => 'plugin/' + item.id === tab)
    if (JSON.stringify(slots) === JSON.stringify(result.slots)) return
    slots = result.slots
    if (prior && !slots.some(item => item.id === prior.id && item.panelModuleUrl === prior.panelModuleUrl)) showTab()
    else renderTabs()
  } catch (error) { if (read === slotRead) feedback(error.message, 'danger') }
}

function inputField(host, title, value) {
  const label = document.createElement('label')
  label.className = 'query-field'
  label.textContent = title
  const input = document.createElement('input')
  input.className = 'input'
  input.dataset.controlKind = 'input'
  input.required = true
  input.value = value
  label.append(input)
  host.append(label)
  return input
}

function cameraRow(camera = { name: '', position: [0, 0, 1], target: [0, 0, 0] }) {
  const row = document.createElement('fieldset')
  row.className = 'camera-row'
  const title = inputField(row, '镜头名称', camera.name)
  const position = inputField(row, '位置 X, Y, Z', camera.position.join(', '))
  const target = inputField(row, '目标 X, Y, Z', camera.target.join(', '))
  const vector = input => {
    const parts = input.value.split(/[,，]/).map(s => s.trim())
    if (parts.length !== 3 || parts.some(s => !s || !Number.isFinite(Number(s)))) throw Error('请填写三个有效坐标。')
    return parts.map(Number)
  }
  row.readCamera = () => ({ ...camera, name: title.value.trim(), position: vector(position), target: vector(target) })
  row.append(button('移除镜头', () => row.remove()))
  get('cameras').append(row)
}

function layoutSlots() {
  const prior = layoutBase
  const count = grids.find(([key]) => key === get('grid').value)?.[2] ?? 0
  const choices = formal.containers.filter(row => row.enabled)
  get('layout-slots').replaceChildren(...Array.from({ length: count }, (_, index) => {
    const label = document.createElement('label')
    label.className = 'query-field'
    label.textContent = '第 ' + (index + 1) + ' 格'
    const select = document.createElement('select')
    select.className = 'select'
    select.dataset.controlKind = 'input'
    select.required = true
    fillOptions(select, choices, prior?.slots[index]?.containerId)
    label.append(select)
    return label
  }))
}

function renderLayout() {
  const layout = currentLayout()
  layoutBase = layout
  get('layout-name').value = layout?.name ?? ''
  fillOptions(get('grid'), grids.map(([id, name]) => ({ id, name })), layout?.gridTemplate)
  get('grid').disabled = Boolean(layout?.builtin && layout.gridTemplate !== 'custom')
  get('open-layout').hidden = !layout
  if (layout) get('open-layout').href = '/twin/scene?layout=' + encodeURIComponent(layout.id)
  get('remove-layout').hidden = !layout || layout.builtin
  layoutSlots()
}

function previewAddress() {
  return previewSlot.value ? JSON.parse(previewSlot.value) : {}
}

function subjectLabel(subject) {
  if (!subject) return '无主题限定'
  return subject.kind === 'segment' ? '分段 #' + subject.id : '构件 #' + subject.id
}

function renderOriginalScope(row) {
  const address = previewAddress()
  const subject = layouts.find(layout => layout.id === address.layout)?.slots.find(slot => slot.id === address.slot)?.initial.subject
  const scope = subject?.kind === 'segment' ? [spacePath(Number(subject.id))] : row.sourceSpaceIds.map(spacePath)
  if (subject?.kind === 'component') scope.push(subjectLabel(subject))
  get('container-space-current').textContent = scope.length ? '原场景范围：' + scope.join('；') : '原场景未配置可选空间节点。'
}

function renderHeader(row) {
  headerBase = row
  const choices = layouts.flatMap(layout => layout.slots.filter(slot => slot.containerId === row.id)
    .map(slot => ({ id: JSON.stringify({ layout: layout.id, slot: slot.id }),
      name: [layout.name, slot.name, subjectLabel(slot.initial.subject)].join(' · ') })))
  const previous = previewSlot.value
  fillOptions(previewSlot, choices, choices.some(choice => choice.id === previous) ? previous : undefined)
  get('preview-slot-field').hidden = !choices.length
  renderOriginalScope(row)
  get('formal-container-name').textContent = row.name
  get('formal-container-open').hidden = !row.href
  if (row.href) get('formal-container-open').href = row.href
  get('formal-container-preset').textContent = presets.find(preset => preset.id === row.presetId)?.name
    ?? (row.presetId ? '已绑定预设' : '无预设')
  get('template-kind').textContent = row.templateKind
  get('base-status').textContent = row.enabled ? '启用' : '停用'
  get('toggle').textContent = row.enabled ? '停用' : '启用'
}

function renderCameras(row) {
  cameraBase = row
  get('cameras').replaceChildren()
  row.cameras.forEach(cameraRow)
}

function render() {
  const row = selected()
  get('details').hidden = !row
  renderList()
  if (row) {
    renderHeader(row)
    formalFields(row)
    renderCameras(row)
  }
  showTab()
  void refreshPreview()
}

async function loadCatalog(section, savedId) {
  const previous = formal && selected()
  const layoutId = section === 'layout' ? savedId : layoutChoice.value
  const [containers, directory] = await Promise.all([request(formalRoute), request(layoutRoute)])
  formal = containers
  layouts = directory.layouts
  spaceNodes = new Map(formal.spaces.map(row => [row.id, row]))
  if (section === 'create') selectedId = savedId
  if (!selected()) selectedId = formal.containers[0]?.id
  const row = selected()
  // 空字符串是“新建布局”草稿；初始化或删除布局后才回落到第一个条目。
  const keepChoice = (section && layoutId === '') || layouts.some(layout => layout.id === layoutId)
  fillOptions(layoutChoice, [...layouts, { id: '', name: '＋ 新建布局' }], keepChoice ? layoutId : undefined)
  if (section !== 'layout' && keepChoice) {
    const enabled = formal.containers.filter(item => item.enabled)
    for (const select of get('layout-slots').querySelectorAll('select')) fillOptions(select, enabled, select.value)
  } else renderLayout()
  updateLocation()
  if (!previous || !row || previous.id !== row.id || previous.generation !== row.generation) {
    tab = 'spaces'
    render()
    return
  }
  renderHeader(row)
  renderList()
  if (section === 'camera') renderCameras(row)
  // 容器属性、镜头和空间写入均会推进容器修订。自己的写入后，先核对
  // 相邻表单所依据的字段；其他操作者改过这些字段时，保留原修订让服务器检测冲突。
  if (section === 'spaces') formalFields(row)
  if ((section === 'container' || section === 'spaces') && JSON.stringify(cameraBase.cameras) === JSON.stringify(row.cameras)) {
    cameraBase = row
  }
  if ((section === 'container' || section === 'camera') && JSON.stringify(spaceBase.selection) === JSON.stringify(row.assetSelection)) {
    spaceBase.revision = formal.revision
  }
  // 布局换绑会改变原场景范围。使用当前表单草稿重算命中清单。
  void refreshPreview()
  if (tab.startsWith('plugin/') && (previous.name !== row.name || previous.enabled !== row.enabled)) showTab()
}

const write = (path, method, value) => request(path, {
  method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(value),
})
const byId = (path, id) => path + '?' + new URLSearchParams({ id })
async function save(action, message, section = 'container') {
  if (busy) return
  const workspace = document.querySelector('.settings')
  workspace.inert = busy = true
  try {
    const savedId = await action()
    await loadCatalog(section, savedId)
    feedback(message)
  } catch (error) { feedback(error.message, 'danger') }
  finally { workspace.inert = busy = false }
}

function submit(id, action, message, section) {
  get(id).addEventListener('submit', event => {
    event.preventDefault()
    void save(action, message, section)
  })
}

function promptUser(title, message, initial) {
  const dialog = get('confirm-dialog')
  const input = get('prompt-name')
  get('prompt-title').textContent = title
  get('prompt-body').textContent = message
  input.parentElement.hidden = initial === undefined
  input.required = initial !== undefined
  input.value = initial ?? ''
  dialog.returnValue = ''
  return new Promise(resolve => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'confirm' ? input.value.trim() : null), { once: true })
    dialog.showModal()
  })
}

const updateContainer = (base, value) => write(byId(formalRoute, base.id), 'PATCH', { ...value, expectRevision: base.revision })
submit('create-container', async () => {
  const result = await write(formalRoute, 'POST', { name: get('create-name').value.trim() })
  get('create-name').value = get('container-filter').value = ''
  get('create-container').closest('details').open = false
  return result.id
}, '已创建容器。', 'create')
get('rename').onclick = async () => {
  const base = headerBase
  const name = await promptUser('容器改名', '', base.name)
  if (name) void save(async () => { await updateContainer(base, { name }) }, '已更新容器名称。')
}
get('toggle').onclick = () => save(async () => { await updateContainer(headerBase, { enabled: !headerBase.enabled }) }, '已更新容器状态。')
get('remove').onclick = async () => {
  const row = headerBase
  if (await promptUser('删除容器', '确认删除「' + row.name + '」？') === null) return
  const remove = confirm => write(byId(formalRoute, row.id), 'DELETE', { expectRevision: row.revision, confirm })
  await save(async () => {
    const result = await remove(false)
    if (result.requiresConfirmation) {
      const summary = result.bindings.map(binding => binding.title + ' · ' + binding.summary).join('\n')
      if (await promptUser('解除绑定并删除', summary) === null) throw Error('已取消删除。')
      await remove(true)
    }
  }, '已删除容器。')
}
get('container-filter').oninput = renderList
layoutChoice.onchange = renderLayout
get('grid').onchange = layoutSlots
submit('layout-editor', async () => {
  const prior = layoutBase
  const slots = [...get('layout-slots').querySelectorAll('select')].map(select => ({ containerId: select.value }))
  const result = await write(prior ? byId(layoutRoute, prior.id) : layoutRoute, prior ? 'PUT' : 'POST', {
    name: get('layout-name').value.trim(), gridTemplate: get('grid').value, slots, expectRevision: prior?.revision,
  })
  return result.id
}, '已保存布局。', 'layout')
get('remove-layout').onclick = async () => {
  const prior = layoutBase
  if (await promptUser('删除布局', '确认删除「' + prior.name + '」？') !== null) {
    void save(async () => { await write(byId(layoutRoute, prior.id), 'DELETE', { expectRevision: prior.revision }) }, '已删除布局。', 'layout')
  }
}
get('add-camera').onclick = () => cameraRow()
submit('camera-form', async () => {
  await updateContainer(cameraBase, { cameras: [...get('cameras').children].map(row => row.readCamera()) })
}, '已保存镜头预设。', 'camera')
formalForm.addEventListener('change', event => {
  clearTimeout(previewTimer)
  preview?.abort()
  draftValid = false
  syncSpaceField()
  if (event.target === previewSlot) {
    renderOriginalScope(selected())
    void refreshPreview()
  } else previewTimer = setTimeout(refreshPreview, 200)
})
submit('formal-container-form', async () => {
  const selection = draft()
  await write(formalRoute, 'POST', { ...selection, expectRevision: spaceBase.revision })
  if (typeof BroadcastChannel === 'function') {
    const channel = new BroadcastChannel(formalSpaceChannel)
    channel.postMessage(selection.id)
    channel.close()
  }
}, '已保存空间绑定。可打开对应正式场景查看。', 'spaces')

try {
  presets = (await request('formal-scene/environment-presets').catch(() => ({ presets: [] }))).presets
  await loadCatalog()
  document.querySelector('.settings').hidden = false
  feedback('')
  await refreshSlots()
  window.addEventListener('focus', refreshSlots)
  const poll = () => setInterval(() => { if (!document.hidden) void refreshSlots() }, 15000)
  let timer = poll()
  window.addEventListener('pagehide', () => {
    clearInterval(timer)
    ++slotRead
    unmount()
  })
  window.addEventListener('pageshow', event => {
    if (event.persisted) {
      showTab()
      void refreshSlots()
      timer = poll()
    }
  })
} catch (error) { feedback(error.message, 'danger') }
