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
const settingsHost = element('env-settings')
let settingsEditor
let editorKey = 0
const binding = element('env-binding')
const containerSelect = element('env-container')
const bindButton = element('env-bind')
const unbindButton = element('env-unbind')
const openContainer = element('env-open-container')
const bindingStatus = element('env-binding-status')
let containers = []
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
  const background = config.background?.gradientType === 'linear' ? '线性渐变' : backgroundNames[config.background?.mode] ?? '未配置'
  const fog = config.fog
  const shadow = config.shadow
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
      config.lighting.directional.intensity > 0 && shadow.canvasEnabled && shadow.castEnabled)],
    ['阴影开关', '画布 ' + onOff(shadow.canvasEnabled) + ' · 太阳投射 ' + onOff(shadow.castEnabled) +
      ' · 模型接收 ' + onOff(shadow.modelReceiveShadow)],
    ['阴影强度与精度', shadow.modelShadowStrength + ' · ' + shadow.mapSize + ' × ' + shadow.mapSize],
    ['阴影视锥', '近远 ' + shadow.near + ' 至 ' + shadow.far + ' · 左右 ' + shadow.left + ' 至 ' + shadow.right +
      ' · 下 ' + shadow.bottom + ' 上 ' + shadow.top],
    ['阴影偏移与半径', '深度偏移 ' + shadow.bias + ' · 法线偏移 ' + shadow.normalBias + ' · 半径 ' + shadow.radius],
    ['太阳光跟随注视点', onOff(config.lighting.directional.followGaze)],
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
  address.searchParams.delete('edit')
  history.replaceState(null, '', address)
  preview.hidden = true
  element('env-edit').hidden = true
  element('env-copy').hidden = true
  deleteButton.disabled = true
  binding.hidden = true
  status(referencesStatus, '正在读取引用…')
  status(detailStatus, '正在读取生效配置…')
  try {
    const preset = await read({ id, zone: zone.value, theme: theme.value }, controller.signal)
    if (detailRequest !== controller) return
    renderDetail(preset)
    status(bindingStatus, '')
    status(detailStatus, '')
    void loadReferences(preset, controller.signal)
    return preset
  } catch (error) {
    if (detailRequest === controller) {
      details.hidden = true
      status(detailStatus, error.message, true)
    }
  }
}

function bindingKey(row) { return row.kind + ':' + row.id }
const selectedContainer = () => containers.find(row => bindingKey(row) === containerSelect.value)

function updateBindingControls() {
  const row = selectedContainer()
  bindButton.disabled = saving || !row?.editable || row.presetId === currentPreset?.id
  unbindButton.disabled = saving || !row?.editable || row.presetId !== currentPreset?.id
  openContainer.hidden = !row?.href
  if (row?.href) openContainer.href = row.href
}

async function loadReferences(preset, signal) {
  try {
    const { containers: rows } = await read({ bindings: 1 }, signal)
    if (signal.aborted) return
    containers = rows
    const references = rows.filter(row => row.presetId === preset.id)
    status(referencesStatus, references.length
      ? references.map(ref => ref.name + (ref.enabled ? '' : '（已停用）')).join('、')
      : '无容器引用')
    deleteButton.disabled = preset.isDefault || references.length > 0
    const previous = containerSelect.value
    containerSelect.replaceChildren(new Option('请选择场景容器', ''))
    for (const [kind, name] of [['formal', '正式大屏与三屏'], ['stage', '验证场景']]) {
      const group = document.createElement('optgroup')
      group.label = name
      for (const row of rows.filter(item => item.kind === kind)) {
        const bound = presets.find(item => item.id === row.presetId)
        group.append(new Option(row.name + (row.enabled ? '' : '（已停用）') +
          ' · ' + (bound?.name ?? '未绑定') + (row.editable ? '' : '（只读）'), bindingKey(row)))
      }
      if (group.children.length) containerSelect.append(group)
    }
    containerSelect.value = rows.some(row => bindingKey(row) === previous) ? previous : ''
    binding.hidden = !rows.length
    updateBindingControls()
  } catch {
    if (!signal.aborted) {
      binding.hidden = true
      status(referencesStatus, '无法读取容器绑定。', true)
    }
  }
}

async function saveBinding(unbind) {
  const row = selectedContainer()
  const preset = currentPreset
  if (saving || !row?.editable || !preset || (unbind && row.presetId !== preset.id)) return
  const existing = presets.find(item => item.id === row.presetId)
  if (!unbind && existing && existing.id !== preset.id &&
      !window.confirm('将「' + row.name + '」的环境从「' + existing.name + '」改为「' + preset.name + '」？')) return
  saving = true
  updateBindingControls()
  try {
    await write({ action: 'bind', kind: row.kind, containerId: row.id,
      presetId: unbind ? null : preset.id, expectRevision: row.revision })
    if (currentPreset === preset) {
      await loadReferences(preset, detailRequest.signal)
      status(bindingStatus, unbind ? '已解除容器绑定。' : '已绑定到「' + row.name + '」。')
    }
  } catch (error) {
    if (currentPreset === preset) {
      await loadReferences(preset, detailRequest.signal)
      status(bindingStatus, error.message, true)
    }
  } finally {
    saving = false
    updateBindingControls()
  }
}

containerSelect.addEventListener('change', () => { status(bindingStatus, ''); updateBindingControls() })
bindButton.addEventListener('click', () => saveBinding(false))
unbindButton.addEventListener('click', () => saveBinding(true))

function readConfig() {
  let config
  try { config = JSON.parse(configField.value) } catch { throw new Error('请先修正配置 JSON 格式。') }
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('配置须为 JSON 对象。')
  return config
}

async function refreshSettings() {
  const active = draft
  if (!active) return
  try {
    const { mountEnvironmentEditor } = await import('/twin/admin-assets/environment-editor.js')
    if (draft !== active) return
    settingsEditor ??= mountEnvironmentEditor(settingsHost, patch => {
      if (!draft || saving) return
      configField.value = JSON.stringify({ ...readConfig(), ...patch }, null, 2)
      settingsEditor.render(readConfig(), editorKey, draft.zone)
    })
    settingsEditor.render(readConfig(), editorKey, draft.zone)
  } catch (error) {
    if (draft === active) status(editorStatus, error.message, true)
  }
}

function beginDraft(id, revision, name, config) {
  const formatted = JSON.stringify(config, null, 2)
  draft = { id, revision, name, formatted, zone: zone.value }
  editorKey++
  nameField.value = name
  configField.value = formatted
  element('env-editor-title').textContent = id ? '编辑预设 · 修订 ' + revision : '新建预设草稿'
  status(editorStatus, '')
  editor.hidden = false
  refreshSettings()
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

async function write(body) {
  const response = await fetch('/twin/api/environment-presets/save', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  if (!response.headers.get('content-type')?.includes('application/json')) throw new Error('请检查登录状态及预设服务。')
  const result = await response.json()
  if (!response.ok) throw new Error(result.error || '无法保存环境预设。')
  return result
}

async function savePreset(body) {
  saving = true
  updateBindingControls()
  element('env-save').disabled = true
  nameField.readOnly = configField.readOnly = true
  settingsHost.inert = true
  try {
    const result = await write(body)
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
    settingsHost.inert = false
    updateBindingControls()
    refreshSettings()
  }
}

configField.addEventListener('change', refreshSettings)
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
  if (selectedId) {
    const preset = await loadDetail(selectedId)
    if (preset && requested && editable && params.get('edit') === '1') {
      beginDraft(preset.id, preset.revision, preset.name, preset.original)
    }
  }
} catch (error) {
  status(listStatus, error.message, true)
  status(detailStatus, '')
}
