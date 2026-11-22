const get = id => document.getElementById(id)
const state = get('container-status')
const choice = get('container-select')
const layoutChoice = get('container-layout')
const containerForm = get('container-form')
const layoutForm = get('container-layout-form')
let catalog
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

function containerFields() {
  const row = catalog.containers.find(item => item.id === choice.value)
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
  fillOptions(choice, catalog.containers, choice.value || undefined)
  fillOptions(layoutChoice, catalog.layouts, layoutChoice.value || undefined)
  containerFields()
  layoutFields()
  choice.disabled = layoutChoice.disabled = false
  containerForm.hidden = layoutForm.hidden = false
  for (const input of containerForm.querySelectorAll('input, select, button')) input.disabled = !catalog.editable
  get('container-layout-save').disabled = !catalog.editable
}

function vector(id) {
  const coordinates = get(id).value.split(/[,，]/).map(value => value.trim())
  if (coordinates.length !== 3 || coordinates.some(value => !value || !Number.isFinite(Number(value)))) {
    throw new Error('请用逗号分隔三个有效的镜头坐标。')
  }
  return coordinates.map(Number)
}

async function save(kind, value) {
  if (busy || !catalog.editable) return
  busy = true
  get('container-save').disabled = get('container-layout-save').disabled = true
  feedback('正在保存…')
  try {
    catalog = await request('scene-stage/save', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind, value, expectRevision: catalog.revision }),
    })
    render()
    feedback('已保存场景配置，目录修订 ' + catalog.revision + '。')
  } catch (error) {
    feedback(error.message, 'danger')
  } finally {
    busy = false
    get('container-save').disabled = get('container-layout-save').disabled = false
  }
}

choice.addEventListener('change', containerFields)
layoutChoice.addEventListener('change', layoutFields)
containerForm.addEventListener('submit', event => {
  event.preventDefault()
  try {
    void save('container', {
      ...catalog.containers.find(item => item.id === choice.value),
      id: choice.value, name: get('container-name').value.trim(), enabled: get('container-enabled').checked,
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
  void save('layout', { ...layout, slots })
})

try {
  catalog = await request('scene-stage')
  try { ({ presets } = await request('environment-presets')) } catch { /* 预设插件为可选依赖。 */ }
  render()
  feedback(catalog.editable ? '' : '当前实例的场景目录为只读。')
} catch (error) { feedback(error.message, 'danger') }
