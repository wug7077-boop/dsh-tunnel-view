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
    button.addEventListener('click', () => loadDetail(preset.id))
    row.append(button)
    return row
  }))
  status(listStatus, visible.length ? '' : '没有匹配的预设。')
}

function renderDetail(preset) {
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
  preview.href = '/twin/scene-verification?' + new URLSearchParams({ presetId: preset.id, zone: zone.value, theme: theme.value })
  preview.hidden = false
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
  status(detailStatus, '正在读取生效配置…')
  try {
    const preset = await read({ id, zone: zone.value, theme: theme.value }, controller.signal)
    if (detailRequest !== controller) return
    renderDetail(preset)
    status(detailStatus, '')
  } catch (error) {
    if (detailRequest === controller) {
      details.hidden = true
      status(detailStatus, error.message, true)
    }
  }
}

search.addEventListener('input', renderList)
for (const select of [zone, theme]) select.addEventListener('change', () => loadDetail(selectedId))
try {
  const catalogue = await read({})
  presets = catalogue.presets
  defaultId = catalogue.defaultId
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
