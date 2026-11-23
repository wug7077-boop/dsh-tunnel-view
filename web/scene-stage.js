const grid = document.getElementById('stage-grid')
const select = document.getElementById('stage-layout')
const status = document.getElementById('stage-status')
const workspace = document.getElementById('stage-workspace')
const fullscreen = document.getElementById('stage-fullscreen')
const parts = new Map()
let layouts
let containers

async function read(suffix, signal) {
  const response = await fetch('/twin/api/scene-stage' + suffix, { signal, cache: 'no-store' })
  if (!response.headers.get('content-type')?.includes('application/json')) throw new Error('请检查登录状态及场景服务。')
  const data = await response.json()
  if (!response.ok) throw new Error(data.error || '无法读取场景。')
  return data
}

function createSlot(layout, slot) {
  const panel = document.createElement('section')
  panel.className = 'base-card stage-slot'
  panel.dataset.surface = 'card'
  panel.dataset.stageSlot = slot.id
  const label = document.createElement('h2')
  label.textContent = containers.find(entry => entry.id === slot.containerId)?.name ?? slot.containerId
  const message = document.createElement('p')
  message.className = 'notice'
  message.setAttribute('role', 'status')
  const host = document.createElement('div')
  host.className = 'stage-viewport'
  const header = document.createElement('div')
  header.className = 'stage-slot-header'
  const controls = document.createElement('div')
  controls.className = 'stage-actions'
  const source = document.createElement('select')
  source.className = 'select'
  source.dataset.controlKind = 'input'
  source.setAttribute('aria-label', slot.id + ' 场景容器')
  for (const container of containers) {
    const option = new Option(container.name, container.id)
    option.disabled = !container.enabled
    source.add(option)
  }
  source.value = slot.containerId
  const focus = stageButton('聚焦')
  focus.disabled = true
  const retry = stageButton('重新加载')
  retry.hidden = true
  const verify = document.createElement('a')
  verify.textContent = '验证'
  verify.className = 'btn'
  verify.dataset.controlKind = 'button'
  verify.dataset.variant = 'secondary'
  const linkVerification = () => {
    verify.href = '/twin/scene-verification?' + new URLSearchParams({ layoutId: layout.id, slotId: slot.id, containerId: source.value })
  }
  linkVerification()
  controls.append(source, focus, verify, retry)
  header.append(label, controls)
  panel.append(header, message, host)
  grid.append(panel)
  const part = { panel, label, message, host, focus, retry }
  const request = () => openSlot(layout, slot.id, source.value, part)
  source.addEventListener('change', () => { linkVerification(); void request() })
  retry.addEventListener('click', request)
  focus.addEventListener('click', async () => {
    const current = part.controller
    const instance = part.instance
    if (focus.disabled || !instance) return
    focus.disabled = true
    try {
      const result = await instance.focus()
      if (part.controller === current && !current.signal.aborted) part.message.textContent = result
    } catch (error) {
      if (part.controller === current && !current.signal.aborted) part.message.textContent = error.message
    } finally {
      if (part.controller === current && !current.signal.aborted && part.panel.dataset.state === 'ready') focus.disabled = false
    }
  })
  return { part, request }
}

function stageButton(label) {
  const button = document.createElement('button')
  button.type = 'button'
  button.className = 'btn'
  button.dataset.controlKind = 'button'
  button.dataset.variant = 'secondary'
  button.textContent = label
  return button
}

function releaseSlot(part) {
  part.controller?.abort()
  part.instance?.dispose()
  part.instance = undefined
}

async function openSlot(layout, slotId, containerId, part) {
  releaseSlot(part)
  const controller = new AbortController()
  part.controller = controller
  const { signal } = controller
  const fail = message => {
    if (signal.aborted) return
    releaseSlot(part)
    part.panel.dataset.state = 'failed'
    part.message.textContent = message
    part.message.dataset.tone = 'danger'
    part.focus.disabled = true
    part.retry.hidden = false
  }
  part.panel.dataset.state = 'loading'
  part.label.textContent = containers.find(entry => entry.id === containerId)?.name ?? containerId
  part.focus.disabled = true
  part.retry.hidden = true
  delete part.message.dataset.tone
  part.message.textContent = '正在载入模型…'
  try {
    const query = new URLSearchParams({ layoutId: layout.id, slotId, containerId })
    const [spec, { createSceneContainerInstance }] = await Promise.all([
      read('/instance?' + query, signal), import('/twin/scene-verification/assets/scene-viewport.js'),
    ])
    signal.throwIfAborted()
    part.instance = createSceneContainerInstance(part.host, spec, () => fail('当前视口已中断。'))
    await part.instance.mount()
    signal.throwIfAborted()
    part.panel.dataset.state = 'ready'
    part.focus.disabled = false
    part.message.textContent = spec.baseline.environmentPreset?.name ?? '场景已载入'
  } catch (error) {
    fail(error.message)
  }
}

function showLayout(id) {
  const layout = layouts.find(entry => entry.id === id)
  if (!layout) return
  for (const part of parts.values()) releaseSlot(part)
  parts.clear()
  grid.replaceChildren()
  grid.dataset.count = String(layout.slots.length)
  grid.style.setProperty('--stage-columns', layout.slots.length)
  const url = new URL(location.href)
  url.searchParams.set('layout', id)
  history.replaceState(null, '', url)
  for (const slot of layout.slots) {
    const { part, request } = createSlot(layout, slot)
    parts.set(slot.id, part)
    void request()
  }
}

fullscreen.addEventListener('click', async () => {
  try {
    if (document.fullscreenElement) await document.exitFullscreen()
    else await workspace.requestFullscreen()
  } catch { status.hidden = false; status.textContent = '当前浏览器未能进入全屏。' }
})
document.addEventListener('fullscreenchange', () => {
  fullscreen.textContent = document.fullscreenElement ? '退出全屏' : '全屏'
})
select.addEventListener('change', () => showLayout(select.value))
window.addEventListener('pagehide', () => {
  for (const part of parts.values()) releaseSlot(part)
})
window.addEventListener('pageshow', event => { if (event.persisted && layouts) showLayout(select.value) })
try {
  ({ layouts, containers } = await read(''))
  for (const layout of layouts) select.add(new Option(layout.name, layout.id))
  const requested = new URL(location.href).searchParams.get('layout')
  select.value = layouts.find(entry => entry.id === requested)?.id ?? layouts[0].id
  select.disabled = false
  status.hidden = true
  showLayout(select.value)
} catch (error) {
  status.textContent = error.message
  status.dataset.tone = 'danger'
}
