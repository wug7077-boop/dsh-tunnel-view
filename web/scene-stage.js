const grid = document.getElementById('stage-grid')
const select = document.getElementById('stage-layout')
const status = document.getElementById('stage-status')
const workspace = document.getElementById('stage-workspace')
const fullscreen = document.getElementById('stage-fullscreen')
const parts = new Map()
let layouts
let containers
let layoutController

async function read(suffix, signal) {
  const response = await fetch('/twin/api/scene-stage' + suffix, { signal, cache: 'no-store' })
  if (!response.headers.get('content-type')?.includes('application/json')) throw new Error('请检查登录状态及场景服务。')
  const data = await response.json()
  if (!response.ok) throw new Error(data.error || '无法读取场景。')
  return data
}

function createSlot(slot) {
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
  panel.append(label, message, host)
  grid.append(panel)
  return { panel, label, message, host }
}

async function openSlot(layout, slot, part, signal) {
  part.message.textContent = '正在载入模型…'
  try {
    const query = new URLSearchParams({ layoutId: layout.id, slotId: slot.id })
    const [spec, { createSceneContainerInstance }] = await Promise.all([
      read('/instance?' + query, signal), import('/twin/admin-assets/scene-viewport.js'),
    ])
    signal.throwIfAborted()
    part.instance = createSceneContainerInstance(part.host, spec, () => {
      part.message.textContent = '视口已中断，请重新选择布局。'
    })
    await part.instance.mount()
    signal.throwIfAborted()
    part.panel.dataset.state = 'ready'
    part.message.textContent = spec.baseline.environmentPreset?.name ?? '场景已载入'
  } catch (error) {
    if (signal.aborted) return
    part.instance?.dispose()
    part.instance = undefined
    part.panel.dataset.state = 'failed'
    part.message.textContent = error.message
    part.message.dataset.tone = 'danger'
  }
}

function showLayout(id) {
  const layout = layouts.find(entry => entry.id === id)
  if (!layout) return
  layoutController?.abort()
  for (const part of parts.values()) part.instance?.dispose()
  parts.clear()
  grid.replaceChildren()
  layoutController = new AbortController()
  grid.dataset.count = String(layout.slots.length)
  grid.style.setProperty('--stage-columns', layout.slots.length)
  const url = new URL(location.href)
  url.searchParams.set('layout', id)
  history.replaceState(null, '', url)
  for (const slot of layout.slots) {
    const part = createSlot(slot)
    parts.set(slot.id, part)
    void openSlot(layout, slot, part, layoutController.signal)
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
  layoutController?.abort()
  for (const part of parts.values()) part.instance?.dispose()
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
