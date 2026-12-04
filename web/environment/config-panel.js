import markup from './panel.html'
import styles from './panel.css'
import { notifyEnvironment } from './notify.js'

export async function mountPluginConfigPanel(host, { signal }) {
  host.innerHTML = markup
  const style = document.createElement('style')
  style.textContent = styles
  host.prepend(style)
  const element = id => host.querySelector('#' + id)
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
  let verificationEnabled = false
  let draft
  let saving = false
  const editor = element('env-editor')
  const nameField = element('env-edit-name')
  const editorStatus = element('env-editor-status')
  const settingsHost = element('env-settings')
  let settingsEditor
  let editorKey = 0
  const deleteButton = element('env-delete')
  const referencesStatus = element('env-references')

  async function read(params, requestSignal = signal) {
    const url = new URL('/twin/api/environment-presets', location.origin)
    url.search = new URLSearchParams(params)
    const response = await fetch(url, { signal: requestSignal, cache: 'no-store' })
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
      const row = document.createElement('tr')
      const button = document.createElement('button')
      button.className = 'btn'
      button.type = 'button'
      button.dataset.controlKind = 'button'
      button.dataset.variant = 'secondary'
      button.dataset.presetId = preset.id
      button.setAttribute('aria-pressed', String(preset.id === selectedId))
      button.textContent = preset.name
      const name = row.insertCell()
      name.dataset.label = '名称'
      name.append(button)
      const revision = row.insertCell()
      revision.dataset.label = '修订'
      revision.textContent = 'r' + preset.revision
      const usage = row.insertCell()
      usage.dataset.label = '用途'
      usage.textContent = preset.id === defaultId ? '场景默认' : '可绑定'
      button.addEventListener('click', () => {
        if (!saving && discardDraft()) loadDetail(preset.id)
      })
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
      ['外观模式', appearanceNames[preset.original.appearance?.mode] ?? '自定义'],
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
    preview.href = '/twin/scene-verification?' + new URLSearchParams({
      presetId: preset.id, presetRevision: preset.revision, zone: zone.value, theme: theme.value,
    })
    preview.hidden = !verificationEnabled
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
    status(referencesStatus, '正在读取引用…')
    status(detailStatus, '正在读取生效配置…')
    try {
      const preset = await read({ id, zone: zone.value, theme: theme.value }, controller.signal)
      if (detailRequest !== controller) return
      renderDetail(preset)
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

  async function loadReferences(preset, signal) {
    try {
      const { references } = await read({ id: preset.id, references: 1 }, signal)
      if (signal.aborted) return
      status(referencesStatus, references.length ? references.map(row => row.name + (row.enabled ? '' : '（已停用）')).join('、') : '无容器引用')
      deleteButton.disabled = preset.isDefault || references.length > 0
    } catch (error) { if (!signal.aborted) status(referencesStatus, error.message, true) }
  }

  async function loadOrphans() {
    const result = await read({ orphans: 1 }, signal).catch(() => null)
    const rows = result?.orphans ?? []
    element('env-orphans').textContent = rows.map(row => row.id).join('、')
    element('env-cleanup').hidden = !rows.length
  }
  element('env-cleanup').onclick = async () => {
    try { await write({ action: 'cleanup-orphans' }); await loadOrphans(); await loadDetail(selectedId) }
    catch (error) { status(listStatus, error.message, true) }
  }

  async function loadSettings() {
    const active = draft
    if (!active) return
    try {
      const { mountEnvironmentEditor } = await import('/twin/environment/assets/environment-editor.js')
      if (draft !== active || signal.aborted) return
      settingsEditor ??= mountEnvironmentEditor(settingsHost, patch => {
        if (!draft || saving) return
        draft.config = { ...draft.config, ...patch }
        settingsEditor.render(draft.config, editorKey, draft.zone)
      })
      settingsEditor.render(active.config, editorKey, active.zone)
      active.ready = true
      element('env-save').disabled = false
    } catch (error) {
      if (draft === active) status(editorStatus, error.message, true)
    }
  }

  function beginDraft(id, revision, name, config) {
    draft = { id, revision, name, config, initial: JSON.stringify(config), zone: zone.value, ready: false }
    editorKey++
    nameField.value = name
    element('env-save').disabled = true
    element('env-editor-title').textContent = id ? '编辑预设 · 修订 ' + revision : '新建预设草稿'
    status(editorStatus, '')
    editor.hidden = false
    loadSettings()
    nameField.focus()
  }

  function dirtyDraft() {
    return draft && (draft.name !== nameField.value || draft.initial !== JSON.stringify(draft.config))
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
    element('env-save').disabled = true
    nameField.readOnly = true
    settingsHost.inert = true
    try {
      const result = await write(body)
      notifyEnvironment({ instanceId: result.id })
      if (signal.aborted) return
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
      element('env-save').disabled = !draft?.ready
      nameField.readOnly = false
      settingsHost.inert = false
    }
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
  }, { signal })
  editor.addEventListener('submit', event => {
    event.preventDefault()
    if (saving || !draft?.ready) return
    void savePreset({ action: draft.id ? 'update' : 'create', id: draft.id, expectRevision: draft.revision,
      name: nameField.value, config: draft.config })
  })
  search.addEventListener('input', renderList)
  for (const select of [zone, theme]) select.addEventListener('change', () => loadDetail(selectedId))
  try {
    const catalogue = await read({}, signal)
    signal.throwIfAborted()
    presets = catalogue.presets
    defaultId = catalogue.defaultId
    editable = catalogue.editable
    verificationEnabled = catalogue.verificationEnabled
    if (catalogue.formalOnline) void loadOrphans()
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
  return {
    dispose() {
      detailRequest?.abort()
      settingsEditor?.dispose()
    },
    hasUnsavedChanges: () => Boolean(draft),
  }
}
