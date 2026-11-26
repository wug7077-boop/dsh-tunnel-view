import { createSceneContainerInstance } from '/twin/formal-scene/assets/scene-viewport.js'
import { formalSpaceChannel } from '/twin/formal-scene/assets/admin-query.js'

const layout = location.pathname.endsWith('/scene-triple') ? 'layout-work' : 'layout-overview'
const shell = document.getElementById('formal-shell')
shell.dataset.layout = layout
const board = document.getElementById('formal-board')
const status = document.getElementById('formal-status')
const fullscreen = document.getElementById('formal-fullscreen')
const template = document.getElementById('formal-slot')
const cameraControls = document.getElementById('formal-camera-controls')
const pageLifetime = new AbortController()
const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(formalSpaceChannel) : null
let sceneLoad
let displayedScene

function requestScene() {
  sceneLoad?.abort()
  sceneLoad = new AbortController()
  void loadScene(AbortSignal.any([sceneLoad.signal, pageLifetime.signal]))
}

channel?.addEventListener('message', ({ data: containerId }) => {
  if (!board.dataset.layout || [...board.children].some(part => part.dataset.container === containerId)) requestScene()
})

document.querySelector('nav a[href="' + location.pathname + '"]')?.setAttribute('aria-current', 'page')
fullscreen.addEventListener('click', async () => {
  try {
    if (document.fullscreenElement) await document.exitFullscreen()
    else await shell.requestFullscreen()
  } catch {
    status.hidden = false
    status.textContent = '浏览器无法切换全屏。'
  }
})
document.addEventListener('fullscreenchange', () => {
  fullscreen.textContent = document.fullscreenElement ? '退出全屏' : '全屏'
})
const sizing = new ResizeObserver(([entry]) => {
  const { width, height } = entry.contentRect
  board.dataset.width = String(width)
  board.dataset.height = String(height)
})
sizing.observe(board)
addEventListener('pagehide', event => {
  if (event.persisted) return
  pageLifetime.abort()
  channel?.close()
  sizing.disconnect()
})

function createBufferLoader(assets, sceneSignal) {
  const buffers = new Map()
  function loadBuffer(key, signal) {
    signal.throwIfAborted()
    if (!buffers.has(key)) {
      const url = assets[key]?.url
      if (!url) throw new Error('缺少模型资源地址。')
      const controller = new AbortController()
      const entry = { controller, consumers: 0, settled: false }
      const downloadSignal = AbortSignal.any([sceneSignal, controller.signal, AbortSignal.timeout(60000)])
      entry.promise = fetch(url, { signal: downloadSignal }).then(response => {
        if (!response.ok) throw new Error('资源下载失败（HTTP ' + response.status + '）。')
        return response.arrayBuffer()
      }).finally(() => { entry.settled = true })
      buffers.set(key, entry)
    }
    const entry = buffers.get(key)
    entry.consumers++
    return new Promise((resolve, reject) => {
      const abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      entry.promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
    }).finally(() => {
      if (--entry.consumers === 0 && !entry.settled) {
        buffers.delete(key)
        entry.controller.abort()
      }
    })
  }
  return { loadBuffer, clear: () => buffers.clear() }
}

function addCameraSelect(spec, slotId) {
  if (!spec.cameras.length) return
  const label = document.createElement('label')
  label.className = 'formal-camera-field'
  label.textContent = layout === 'layout-overview' ? '视角' : spec.name + '视角'
  const select = document.createElement('select')
  select.className = 'select'
  select.dataset.controlKind = 'input'
  select.dataset.slot = slotId
  if (layout === 'layout-overview') select.setAttribute('aria-label', '取景预设')
  select.disabled = true
  for (const [index, camera] of spec.cameras.entries()) select.add(new Option(camera.name, String(index)))
  select.value = String(Math.max(0, spec.cameras.findIndex(camera => camera.name === spec.baseline.camera.name)))
  label.append(select)
  cameraControls.append(label)
  cameraControls.hidden = false
  return select
}

async function mountSlot(spec, assetBuffer, signal, vegetationInputs) {
  const part = template.content.firstElementChild.cloneNode(true)
  const host = part.querySelector('.formal-viewport')
  const note = part.querySelector('.formal-error')
  const issues = part.querySelector('details')
  const { container, slot } = spec.baseline
  const cameras = addCameraSelect(spec, slot.id)
  function showError(message) {
    part.dataset.state = 'error'
    part.dataset.phase = 'error'
    if (cameras) cameras.disabled = true
    note.textContent = message
    note.hidden = false
  }
  part.dataset.slot = slot.id
  part.dataset.container = container.id
  part.dataset.state = 'loading'
  part.dataset.phase = 'loading'
  if (spec.subject) part.dataset.subject = spec.subject.id
  const title = part.querySelector('h2')
  if (layout !== 'layout-overview') {
    title.textContent = spec.name
    title.hidden = false
  }
  const { x, y, w, h } = spec.rect
  for (const [property, value] of Object.entries({ left: x, top: y, width: w, height: h })) {
    part.style.setProperty('--slot-' + property, value * 100 + '%')
  }
  board.append(part)

  function report(diagnostics) {
    const list = issues.querySelector('ul')
    for (const diagnostic of diagnostics) {
      const item = document.createElement('li')
      item.textContent = [diagnostic.name, diagnostic.placementId ? '实例 ' + diagnostic.placementId : '',
        diagnostic.modelId ? '模型 ' + diagnostic.modelId : '', diagnostic.message].filter(Boolean).join(' · ')
      list.append(item)
    }
    issues.hidden = list.children.length === 0
    if (!issues.hidden) issues.querySelector('summary').textContent = '资产问题（' + list.children.length + '）'
  }
  report(spec.issues)

  let instance
  const changeCamera = () => instance.setCamera(spec.cameras[Number(cameras.value)])
  function dispose() {
    signal.removeEventListener('abort', dispose)
    cameras?.removeEventListener('change', changeCamera)
    instance?.dispose()
  }
  try {
    instance = createSceneContainerInstance(host, {
      ...spec,
      vegetationInputs,
      onVegetationIssue(message) { report([{ name: '植被', message }]) },
      ambientAudioUrl: '/twin/api/formal-scene/ambient-audio',
      assetBuffer,
      onInteractive() {
        part.dataset.phase = 'interactive'
        if (cameras) cameras.disabled = false
      },
      onPick(hit) {
        part.dataset.pickedModel = String(hit.modelId)
        part.dataset.pickedVersion = String(hit.versionId)
        part.dataset.pickedPlacement = String(hit.placementId ?? '')
      },
    }, () => {
      dispose()
      showError('当前格的 3D 视口已中断。')
    })
    signal.addEventListener('abort', dispose, { once: true })
    cameras?.addEventListener('change', changeCamera)
    const mounted = await instance.mount()
    signal.throwIfAborted()
    report(mounted.failures)
    part.dataset.phase = 'settled'
    part.dataset.state = 'ready'
  } catch (error) {
    dispose()
    if (!signal.aborted) showError(error.message)
  }
}

async function loadScene(signal) {
  if (signal.aborted) return
  try {
    const response = await fetch('/twin/api/formal-scene?layout=' + layout, { signal })
    const data = await response.json()
    signal.throwIfAborted()
    if (!response.ok) throw new Error(data.error)
    displayedScene?.abort()
    displayedScene = new AbortController()
    const lifetime = AbortSignal.any([displayedScene.signal, pageLifetime.signal])
    board.replaceChildren()
    cameraControls.replaceChildren()
    cameraControls.hidden = true
    board.dataset.layout = data.id
    status.hidden = true
    const assetBuffer = createBufferLoader(data.assets, lifetime)
    try {
      await Promise.all(data.slots.map(slot => mountSlot(slot, assetBuffer.loadBuffer, lifetime, data.vegetationInputs)))
    } finally { assetBuffer.clear() }
  } catch (error) {
    if (signal.aborted) return
    status.hidden = false
    status.textContent = error.message || '无法读取场景。'
  }
}

requestScene()
