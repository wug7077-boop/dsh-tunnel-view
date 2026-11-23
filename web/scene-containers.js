import { formalSpaceChannel } from '/twin/formal-scene/assets/admin-query.js'

const get = id => document.getElementById(id)
const state = get('container-status')
const list = get('container-list')
const layoutChoice = get('container-layout')
const containerForm = get('container-form')
const formalForm = get('formal-container-form')
const layoutForm = get('container-layout-form')
const spaceChoice = get('container-space')
const formalRoute = 'formal-scene/containers'
const selectedFromUrl = new URL(location.href).searchParams.get('container')
let selectedId = selectedFromUrl
let catalog
let formal
let presets = []
let busy = false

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

function formalFields(row) {
  const nodes = new Map(formal.spaces.map(space => [space.id, space]))
  const path = id => {
    const names = []
    const seen = new Set()
    for (let node = nodes.get(id); node && !seen.has(node.id); node = nodes.get(node.parentId)) {
      seen.add(node.id)
      names.unshift(node.name)
    }
    return names.join(' / ') || ('空间 #' + id + '（已不存在）')
  }
  const current = row.spaceIds.map(path)
  fillOptions(spaceChoice, [
    { id: '', name: '沿用原场景范围' },
    ...formal.spaces.map(space => ({ id: String(space.id), name: path(space.id) })),
  ])
  if (!row.usesOriginal) {
    if (row.spaceIds.length === 1 && nodes.has(row.spaceIds[0])) spaceChoice.value = String(row.spaceIds[0])
    else spaceChoice.add(new Option('保留当前绑定', 'current', false, true))
  }
  get('formal-container-name').textContent = row.name
  get('formal-container-open').href = row.href
  get('formal-container-preset').textContent = presets.find(preset => preset.id === row.presetId)?.name
    ?? (row.presetId ? '已绑定预设' : '无预设')
  get('container-space-current').textContent = current.length ? current.join('；') : '原场景未配置可选空间节点。'
  spaceChoice.disabled = !formal.editable
  updateSpaceSave()
}

function updateSpaceSave() {
  get('container-space-save').disabled = !formal?.editable || spaceChoice.value === 'current'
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
  containerForm.hidden = row?.kind !== '验证'
  get('container-empty').hidden = Boolean(row)
  if (row?.kind === '正式') formalFields(row)
  if (row?.kind === '验证') containerFields(row)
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
spaceChoice.addEventListener('change', updateSpaceSave)
formalForm.addEventListener('submit', event => {
  event.preventDefault()
  if (!formal?.editable || spaceChoice.value === 'current') return
  const id = selectedId
  const spaceIds = spaceChoice.value ? [Number(spaceChoice.value)] : null
  void save(async () => {
    const result = await post(formalRoute, { id, spaceIds, expectRevision: formal.revision })
    formal.revision = result.revision
    const row = formal.containers.find(item => item.id === id)
    row.spaceIds = spaceIds ?? row.defaultSpaceIds
    row.usesOriginal = spaceIds === null
    if (typeof BroadcastChannel === 'function') {
      const channel = new BroadcastChannel(formalSpaceChannel)
      channel.postMessage(id)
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
if (formalResult.status === 'fulfilled') formal = formalResult.value
if (stageResult.status === 'fulfilled') catalog = stageResult.value
if (envResult.status === 'fulfilled') presets = envResult.value.presets
render()
const problems = [formalResult, stageResult].filter(result => result.status === 'rejected')
feedback(problems.map(result => result.reason.message).join(' '), problems.length ? 'danger' : '')
