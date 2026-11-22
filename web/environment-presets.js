const element = id => document.getElementById(id)
const search = element('env-search')
const list = element('env-list')
const listStatus = element('env-list-status')
const details = element('env-detail')
const detailStatus = element('env-detail-status')
const zone = element('env-zone')
const theme = element('env-theme')
const preview = element('env-preview')
const onOff = value => value ? '开启' : '关闭'
const backgroundNames = { color: '纯色', gradient: '径向渐变', transparent: '透明' }
const appearanceNames = { 'follow-ui': '跟随主题', custom: '自定义', dark: '深色', light: '浅色' }
let presets = []
let defaultId
let selectedId
let detailRequest
let currentPreset
let editable = false
let draft
let saving = false
const editor = element('env-editor')
const nameField = element('env-edit-name')
const configField = element('env-edit-config')
const editorStatus = element('env-editor-status')
const enabledField = element('env-edit-enabled')
const sunField = element('env-edit-sun')
const fogField = element('env-edit-fog')
const deleteButton = element('env-delete')
const referencesStatus = element('env-references')

async function read(params, signal) {
  const url = new URL('/twin/api/environment-presets', location.origin)
  url.search = new URLSearchParams(params)
  const response = await fetch(url, { signal, cache: 'no-store' })
  if (!response.headers.get('content-type')?.includes('application/json')) throw new Error('请检查登录状态及预设服务。')
  const content = await response.json()
  if (!response.ok) throw new Error(content.error || '无法读取环境预设。')
  return content
}

function status(node, text, error = false) {
  node.textContent = text
  node.dataset.tone = error ? 'danger' : ''
  node.hidden = !text
}

function renderList() {
  const term = search.value.trim().toLocaleLowerCase()
  const visible = presets.filter(preset => preset.name.toLocaleLowerCase().includes(term))
  list.replaceChildren(...visible.map(preset => {
    const row = document.createElement('li')
    const button = document.createElement('button')
    button.className = 'btn'
    button.type = 'button'
    button.dataset.controlKind = 'button'
    button.dataset.variant = 'secondary'
    button.dataset.presetId = preset.id
    button.setAttribute('aria-pressed', String(preset.id === selectedId))
    const label = document.createElement('span')
    label.textContent = preset.name
    const meta = document.createElement('span')
    meta.textContent = preset.id === defaultId ? '默认 · 修订 ' + preset.revision : '修订 ' + preset.revision
    button.append(label, meta)
    button.addEventListener('click', () => {
      if (!saving && discardDraft()) loadDetail(preset.id)
    })
    row.append(button)
    return row
  }))
  status(listStatus, visible.length ? '' : '没有匹配的预设。')
}

function renderDetail(preset) {
  currentPreset = preset
  element('env-name').textContent = preset.name
  element('env-meta').textContent = [preset.isDefault ? '场景默认' : '', '修订 ' + preset.revision].filter(Boolean).join(' · ')
  const config = preset.resolved
  const background = backgroundNames[config.background?.mode] ?? '未配置'
  const fog = config.fog
  const rows = [
    ['环境总开关', onOff(preset.original.enabled)],
    ['外观模式', appearanceNames[preset.original.appearance?.mode] ?? '原始配置'],
    ['背景', background + (config.background?.color ? ' · ' + config.background.color : '')],
    ['暗角', onOff(config.vignette)],
    ['灯光', config.lighting.enabled
      ? [
        ['环境光', config.lighting.ambient],
        ['半球光', config.lighting.hemisphere],
        ['太阳光', config.lighting.directional],
      ].filter(([, light]) => light.enabled && light.intensity > 0).map(([name, light]) => name + ' ' + light.intensity).join(' · ') || '关闭'
      : '关闭'],
    ['太阳阴影', onOff(config.lighting.enabled && config.lighting.directional.enabled &&
      config.lighting.directional.intensity > 0 && config.shadow.canvasEnabled && config.shadow.castEnabled)],
    ['雾', fog?.mode === 'mountain' ? '山地雾 · 起始 ' + fog.start + ' 米' : fog ? '线性雾 · 远端 ' + fog.far + ' 米' : '关闭'],
    ['天空', onOff(config.sky)],
    ['体积云', config.cloud?.count ? config.cloud.count + ' 个 · 高度 ' + config.cloud.altitude + ' 米' : '关闭'],
    ['环境声', config.ambience ? (config.ambience.biome === 'desert' ? '沙漠' : '温带') +
      ' · 音量 ' + Math.round(config.ambience.volume * 100) + '%' : '关闭'],
  ]
  element('env-fields').replaceChildren(...rows.flatMap(([label, value]) => {
    const name = document.createElement('dt')
    const data = document.createElement('dd')
    name.textContent = label
    data.textContent = value
    return [name, data]
  }))
  element('env-original').textContent = JSON.stringify(preset.original, null, 2)
  preview.href = '/twin/scene-verification?' + new URLSearchParams({
    presetId: preset.id, presetRevision: preset.revision, zone: zone.value, theme: theme.value,
  })
  preview.hidden = false
  element('env-edit').hidden = !editable
  element('env-copy').hidden = !editable
  deleteButton.hidden = !editable
  details.hidden = false
}

async function loadDetail(id) {
  detailRequest?.abort()
  const controller = new AbortController()
  detailRequest = controller
  selectedId = id
  for (const button of list.querySelectorAll('button[data-preset-id]')) {
    button.setAttribute('aria-pressed', String(button.dataset.presetId === id))
  }
  const address = new URL(location.href)
  for (const [key, value] of Object.entries({ id, zone: zone.value, theme: theme.value })) address.searchParams.set(key, value)
  history.replaceState(null, '', address)
  preview.hidden = true
  element('env-edit').hidden = true
  element('env-copy').hidden = true
  deleteButton.disabled = true
  status(referencesStatus, '正在读取引用…')
  status(detailStatus, '正在读取生效配置…')
  try {
    const preset = await read({ id, zone: zone.value, theme: theme.value }, controller.signal)
    if (detailRequest !== controller) return
    renderDetail(preset)
    status(detailStatus, '')
    void loadReferences(preset, controller.signal)
  } catch (error) {
    if (detailRequest === controller) {
      details.hidden = true
      status(detailStatus, error.message, true)
    }
  }
}

async function loadReferences(preset, signal) {
  try {
    const { references } = await read({ id: preset.id, references: 1 }, signal)
    if (signal.aborted) return
    status(referencesStatus, references.length
      ? references.map(ref => ref.name + (ref.enabled ? '' : '（已停用）')).join('、')
      : '无容器引用')
    deleteButton.disabled = preset.isDefault || references.length > 0
  } catch {
    if (!signal.aborted) status(referencesStatus, '无法读取引用，当前不能删除。', true)
  }
}

function readConfig() {
  let config
  try { config = JSON.parse(configField.value) } catch { throw new Error('请先修正配置 JSON 格式。') }
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('配置须为 JSON 对象。')
  return config
}

function syncEditOptions() {
  try {
    const config = readConfig()
    enabledField.checked = config.enabled === true
    sunField.value = config.lighting?.zones?.overview?.directional?.intensity ?? ''
    fogField.value = config.atmosphere?.fog?.mountain?.start ?? ''
    for (const field of [enabledField, sunField, fogField]) field.disabled = false
  } catch {
    for (const field of [enabledField, sunField, fogField]) field.disabled = true
  }
}

function beginDraft(id, revision, name, config) {
  const formatted = JSON.stringify(config, null, 2)
  draft = { id, revision, name, formatted }
  nameField.value = name
  configField.value = formatted
  element('env-editor-title').textContent = id ? '编辑预设 · 修订 ' + revision : '新建预设草稿'
  status(editorStatus, '')
  editor.hidden = false
  syncEditOptions()
  nameField.focus()
}

function dirtyDraft() {
  return draft && (draft.name !== nameField.value || draft.formatted !== configField.value)
}

function discardDraft() {
  if (dirtyDraft() && !window.confirm('当前有未保存的预设改动。放弃改动并继续？')) return false
  draft = undefined
  editor.hidden = true
  return true
}

async function savePreset(body) {
  saving = true
  element('env-save').disabled = true
  nameField.readOnly = configField.readOnly = true
  try {
    const response = await fetch('/twin/api/environment-presets/save', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
    if (!response.headers.get('content-type')?.includes('application/json')) throw new Error('请检查登录状态及预设服务。')
    const result = await response.json()
    if (!response.ok) throw new Error(result.error || '无法保存预设。')
    draft = undefined
    editor.hidden = true
    const index = presets.findIndex(item => item.id === result.id)
    if (body.action === 'delete') presets.splice(index, 1)
    else if (index < 0) presets.push(result)
    else presets[index] = result
    search.value = ''
    renderList()
    await loadDetail(body.action === 'delete' ? defaultId : result.id)
    status(detailStatus, body.action === 'delete' ? '预设已删除。' : '已保存修订 ' + result.revision + '。')
  } catch (error) {
    status(body.action === 'copy' || body.action === 'delete' ? detailStatus : editorStatus, error.message, true)
  } finally {
    saving = false
    element('env-save').disabled = false
    nameField.readOnly = configField.readOnly = false
    syncEditOptions()
  }
}

configField.addEventListener('input', syncEditOptions)
for (const field of [enabledField, sunField, fogField]) {
  field.addEventListener('change', () => {
    if (saving) return
    try {
      const config = readConfig()
      if (field === enabledField) config.enabled = field.checked
      if (field === sunField && field.value !== '') config.lighting.zones.overview.directional.intensity = field.valueAsNumber
      if (field === fogField && field.value !== '') config.atmosphere.fog.mountain.start = field.valueAsNumber
      configField.value = JSON.stringify(config, null, 2)
      status(editorStatus, '')
    } catch (error) {
      status(editorStatus, error.message, true)
    }
  })
}
element('env-edit').addEventListener('click', () => {
  if (!saving && currentPreset && discardDraft()) beginDraft(currentPreset.id, currentPreset.revision,
    currentPreset.name, currentPreset.original)
})
element('env-new').addEventListener('click', async () => {
  if (saving || !discardDraft()) return
  saving = true
  try {
    const template = await read({ id: defaultId })
    beginDraft(undefined, undefined, '', template.original)
  } catch (error) {
    status(detailStatus, error.message, true)
  } finally {
    saving = false
  }
})
element('env-copy').addEventListener('click', () => {
  if (saving || !currentPreset || !discardDraft()) return
  savePreset({ action: 'copy', id: currentPreset.id, expectRevision: currentPreset.revision,
    name: currentPreset.name.slice(0, 117) + ' 副本' })
})
deleteButton.addEventListener('click', () => {
  if (saving || !currentPreset || !discardDraft() || !window.confirm('删除预设「' + currentPreset.name + '」？')) return
  savePreset({ action: 'delete', id: currentPreset.id, expectRevision: currentPreset.revision })
})
element('env-cancel').addEventListener('click', () => { if (!saving) discardDraft() })
window.addEventListener('beforeunload', event => {
  if (!dirtyDraft()) return
  event.preventDefault()
  event.returnValue = ''
})
editor.addEventListener('submit', event => {
  event.preventDefault()
  if (saving || !draft) return
  try {
    savePreset({ action: draft.id ? 'update' : 'create', id: draft.id, expectRevision: draft.revision,
      name: nameField.value, config: readConfig() })
  } catch (error) {
    status(editorStatus, error.message, true)
  }
})
search.addEventListener('input', renderList)
for (const select of [zone, theme]) select.addEventListener('change', () => loadDetail(selectedId))
try {
  const catalogue = await read({})
  presets = catalogue.presets
  defaultId = catalogue.defaultId
  editable = catalogue.editable
  element('env-new').hidden = !editable
  const params = new URL(location.href).searchParams
  if (params.get('zone') === 'detail') zone.value = 'detail'
  if (params.get('theme') === 'dark') theme.value = 'dark'
  const requested = presets.find(preset => preset.id === params.get('id'))
  selectedId = requested?.id ?? defaultId
  search.disabled = false
  renderList()
  if (selectedId) await loadDetail(selectedId)
} catch (error) {
  status(listStatus, error.message, true)
  status(detailStatus, '')
}
