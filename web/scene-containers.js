import { formalSpaceChannel } from '/twin/formal-scene/assets/admin-query.js'

const get = id => document.getElementById(id)
const state = get('container-status')
const list = get('container-list')
const layoutChoice = get('container-layout')
const containerForm = get('container-form')
const formalForm = get('formal-container-form')
const layoutForm = get('container-layout-form')
const spaceChoice = get('container-space')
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
const selectedFromUrl = new URL(location.href).searchParams.get('container')
let selectedId = selectedFromUrl
let catalog
let formal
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

function listRows() {
  return [
    ...(formal?.containers ?? []).map(row => ({ ...row, kind: '正式' })),
    ...(catalog?.containers ?? []).map(row => ({ ...row, kind: '验证' })),
  ]
}

function renderList(rows) {
  list.replaceChildren(...rows.map(item => {
    const row = document.createElement('tr')
    for (const [label, value] of [['名称', item.name], ['类型', item.kind], ['状态', item.enabled ? '启用' : '停用']]) {
      const cell = row.insertCell()
      cell.dataset.label = label
      cell.textContent = value
    }
    const label = document.createElement('label')
    label.className = 'choose-container'
    const radio = document.createElement('input')
    radio.type = 'radio'
    radio.name = 'container-choice'
    radio.value = item.id
    radio.checked = item.id === selectedId
    radio.setAttribute('aria-label', '选择' + item.name)
    radio.addEventListener('change', () => {
      if (busy) return
      selectedId = item.id
      const url = new URL(location.href)
      url.searchParams.set('container', selectedId)
      history.replaceState(null, '', url)
      showContainer(listRows().find(entry => entry.id === selectedId))
    })
    label.append(radio)
    const cell = row.insertCell()
    cell.dataset.label = '选择'
    cell.append(label)
    return row
  }))
}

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
      title: (names.get(item.modelId) ?? '模型 #' + item.modelId) + ' · ' + (item.spaceId === null ? '未归属空间' : spacePath(item.spaceId)) }
  })
  fillMulti(rules.excludePlacementIds, placements, row.excludePlacementIds)
  fillMulti(rules.includePlacementIds, placements, row.includePlacementIds)
  get('formal-container-name').textContent = row.name
  get('formal-container-open').href = row.href
  get('formal-container-preset').textContent = presets.find(preset => preset.id === row.presetId)?.name
    ?? (row.presetId ? '已绑定预设' : '无预设')
  get('container-space-current').textContent = row.defaultSpaceIds.length
    ? '原场景范围：' + row.defaultSpaceIds.map(spacePath).join('；') : '原场景未配置可选空间节点。'
  for (const input of formalForm.querySelectorAll('input, select, button')) input.disabled = !formal.editable
  syncSpaceField()
}

function syncSpaceField() {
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
  hitSummary.textContent = '正在解析命中的模型…'
  preview = new AbortController()
  const { signal } = preview
  try {
    const result = await request(formalRoute + '/preview', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(draft()), signal })
    if (signal.aborted) return
    draftValid = true
    renderHit(result)
    // 清单里出现的模型随后可以被排除，补进模型列表并保留已选的编号。
    hitModelIds = new Set(result.models.map(row => row.modelId))
    fillModels(formal.containers.find(item => item.id === selectedId))
  } catch (error) {
    if (signal.aborted) return
    draftValid = false
    hitSummary.textContent = error.message
  }
  updateSpaceSave()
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

function showContainer(row) {
  formalForm.hidden = row?.kind !== '正式'
  hit.hidden = row?.kind !== '正式'
  containerForm.hidden = row?.kind !== '验证'
  get('container-empty').hidden = Boolean(row)
  if (row?.kind === '正式') formalFields(row)
  if (row?.kind === '验证') containerFields(row)
  void refreshPreview()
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
    fillOptions(select, catalog.containers.map(row => ({
      ...row, name: row.name + (row.enabled ? '' : '（已停用）'),
    })), slot.containerId)
    select.disabled = !catalog.editable
    label.append(select)
    return label
  })
  get('container-layout-slots').replaceChildren(...children)
  get('container-layout-open').href = '/twin/scene-stage?' + new URLSearchParams({ layout: layout.id })
}

function render() {
  const rows = listRows()
  const selected = rows.find(item => item.id === selectedId) ?? rows[0]
  selectedId = selected?.id
  renderList(rows)
  showContainer(selected)
  if (catalog) {
    fillOptions(layoutChoice, catalog.layouts, layoutChoice.value || undefined)
    layoutFields()
    layoutChoice.disabled = false
    layoutForm.hidden = false
    get('container-layout-save').disabled = !catalog.editable
  }
}

function vector(id) {
  const coordinates = get(id).value.split(/[,，]/).map(value => value.trim())
  if (coordinates.length !== 3 || coordinates.some(value => !value || !Number.isFinite(Number(value)))) {
    throw new Error('请用逗号分隔三个有效的镜头坐标。')
  }
  return coordinates.map(Number)
}

async function save(action, message) {
  if (busy) return
  busy = true
  list.inert = containerForm.inert = formalForm.inert = layoutForm.inert = true
  layoutChoice.disabled = true
  feedback('正在保存…')
  try {
    await action()
    render()
    feedback(message)
  } catch (error) {
    feedback(error.message, 'danger')
  } finally {
    busy = false
    list.inert = containerForm.inert = formalForm.inert = layoutForm.inert = false
    layoutChoice.disabled = !catalog
  }
}

function post(path, value) {
  return request(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) })
}

async function saveStage(kind, value) {
  if (!catalog?.editable) return
  await save(async () => {
    catalog = await post('scene-stage/save', { kind, value, expectRevision: catalog.revision })
  }, '已保存场景配置。')
}

layoutChoice.addEventListener('change', layoutFields)
formalForm.addEventListener('change', () => {
  syncSpaceField()
  previewTimer = setTimeout(() => void refreshPreview(), 200)
})
formalForm.addEventListener('submit', event => {
  event.preventDefault()
  if (!formal?.editable || !draftValid) return
  const selection = draft()
  void save(async () => {
    const result = await post(formalRoute, { ...selection, expectRevision: formal.revision })
    formal.revision = result.revision
    const row = formal.containers.find(item => item.id === selection.id)
    Object.assign(row, selection, { usesOriginal: selection.spaceIds === null, spaceIds: selection.spaceIds ?? row.defaultSpaceIds })
    if (typeof BroadcastChannel === 'function') {
      const channel = new BroadcastChannel(formalSpaceChannel)
      channel.postMessage(selection.id)
      channel.close()
    }
  }, '已保存空间绑定。可打开对应正式场景查看。')
})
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

const [formalResult, stageResult, envResult] = await Promise.allSettled([
  request(formalRoute),
  document.body.dataset.verificationEnabled === 'true' ? request('scene-stage') : undefined,
  request('formal-scene/environment-presets'),
])
if (formalResult.status === 'fulfilled') {
  formal = formalResult.value
  spaceNodes = new Map(formal.spaces.map(space => [space.id, space]))
}
if (stageResult.status === 'fulfilled') catalog = stageResult.value
if (envResult.status === 'fulfilled') presets = envResult.value.presets
render()
const problems = [formalResult, stageResult].filter(result => result.status === 'rejected')
feedback(problems.map(result => result.reason.message).join(' '), problems.length ? 'danger' : '')
