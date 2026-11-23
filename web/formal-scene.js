import { createSceneContainerInstance } from '/twin/admin-assets/scene-viewport.js'

const layout = location.pathname.endsWith('/scene-triple') ? 'layout-work' : 'layout-overview'
const shell = document.getElementById('formal-shell')
shell.dataset.layout = layout
const board = document.getElementById('formal-board')
const status = document.getElementById('formal-status')
const fullscreen = document.getElementById('formal-fullscreen')
const template = document.getElementById('formal-slot')
const pageLifetime = new AbortController()
const instances = []
const buffers = new Map()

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
  sizing.disconnect()
  instances.forEach(instance => instance.dispose())
  buffers.clear()
})

function loadBuffer(assets, key) {
  if (!buffers.has(key)) {
    const url = assets[key]?.url
    if (!url) throw new Error('缺少模型资源地址。')
    const signal = AbortSignal.any([pageLifetime.signal, AbortSignal.timeout(60000)])
    buffers.set(key, fetch(url, { signal }).then(response => {
      if (!response.ok) throw new Error('资源下载失败（HTTP ' + response.status + '）。')
      return response.arrayBuffer()
    }))
  }
  return buffers.get(key)
}

async function mountSlot(spec, assets) {
  const part = template.content.firstElementChild.cloneNode(true)
  const host = part.querySelector('.formal-viewport')
  const note = part.querySelector('.formal-message')
  const focus = part.querySelector('button')
  const cameras = part.querySelector('select')
  const issues = part.querySelector('details')
  const { container, slot, environmentPreset, environmentView } = spec.baseline
  const environment = part.querySelector('.formal-environment')
  if (environmentPreset) {
    environment.href += '?' + new URLSearchParams({ id: environmentPreset.id,
      zone: environmentView.zone, theme: environmentView.theme, edit: '1' })
    environment.hidden = false
  }
  part.dataset.slot = slot.id
  part.dataset.container = container.id
  part.dataset.state = 'loading'
  if (spec.subject) part.dataset.subject = spec.subject.id
  const title = part.querySelector('h2')
  title.textContent = spec.name === '整屏' ? container.name : spec.name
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

  try {
    const instance = createSceneContainerInstance(host, {
      ...spec,
      assetBuffer: key => loadBuffer(assets, key),
      onPick(hit) {
        part.dataset.pickedModel = String(hit.modelId)
        part.dataset.pickedVersion = String(hit.versionId)
        part.dataset.pickedPlacement = String(hit.placementId ?? '')
        note.textContent = [hit.name, hit.meshName].filter(Boolean).join(' · ')
      },
    }, () => {
      part.dataset.state = 'error'
      focus.disabled = true
      note.textContent = '当前格的 3D 视口已中断。'
    })
    instances.push(instance)
    const mounted = await instance.mount()
    part.dataset.state = 'ready'
    note.textContent = '已加载 ' + mounted.count + ' 个摆放' +
      (spec.baseline.environmentPreset?.name ? ' · ' + spec.baseline.environmentPreset.name : '')
    report(mounted.failures)
    focus.disabled = false
    focus.addEventListener('click', async () => {
      focus.disabled = true
      try { note.textContent = await instance.focus() }
      catch (error) { note.textContent = error.message }
      finally { focus.disabled = false }
    })
    for (const [index, camera] of spec.cameras.entries()) cameras.add(new Option(camera.name, String(index)))
    if (cameras.options.length) {
      cameras.value = String(Math.max(0, spec.cameras.findIndex(camera => camera.name === spec.baseline.camera.name)))
      cameras.hidden = false
      cameras.addEventListener('change', () => instance.setCamera(spec.cameras[Number(cameras.value)]))
    }
  } catch (error) {
    part.dataset.state = 'error'
    note.textContent = error.message
  }
}

try {
  const response = await fetch('/twin/api/formal-scene?layout=' + layout, { signal: pageLifetime.signal })
  const data = await response.json()
  if (!response.ok) throw new Error(data.error)
  board.dataset.layout = data.id
  status.hidden = true
  await Promise.all(data.slots.map(slot => mountSlot(slot, data.assets)))
  buffers.clear()
} catch (error) {
  status.hidden = false
  status.textContent = error.message || '无法读取场景。'
}
