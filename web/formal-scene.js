import { createBufferLoader, createSceneContainerInstance } from '/twin/formal-scene/assets/scene-viewport.js'
import { formalFocusChannel, formalSpaceChannel } from '/twin/formal-scene/assets/admin-query.js'
import { imageSettingsFor, watchImageSettings } from './formal-image-settings.js'
import { connectViewportClient } from './formal-viewport-client.js'

const layout = location.pathname === '/twin/scene' ? new URLSearchParams(location.search).get('layout') ?? 'layout-overview'
  : location.pathname.endsWith('/scene-triple') ? 'layout-work' : 'layout-overview'
const shell = document.getElementById('formal-shell')
const board = document.getElementById('formal-board')
const status = document.getElementById('formal-status')
const fullscreen = document.getElementById('formal-fullscreen')
const template = document.getElementById('formal-slot')
const cameraControls = document.getElementById('formal-camera-controls')
const pageLifetime = new AbortController()
const slots = new Map()
let sceneLoad
let sceneMounted
let displayedScene
let currentBoard
const mountedSlots = new Map()
let imageWatcher
let interactionWatcher
const importAttempts = new Map()
let dirtyGeneration = 0
let refreshing = false
const channels = new Map()

/** @type {import('dsh-tunnel-view/formal-scene-contract').OperateFormalViewport} */
export async function operateFormalViewport(command, signal) {
  const { viewport, action, object } = command ?? {}
  if (typeof viewport?.layoutId !== 'string' || typeof viewport.slotId !== 'string' ||
      !['select', 'focus', 'clear'].includes(action) || (action !== 'clear' &&
      (!['tunnel', 'line', 'segment', 'placement'].includes(object?.kind) || !Number.isSafeInteger(object.id) || object.id <= 0))) {
    return { status: 'invalid-request', message: '请指定布局、槽位和有效的工程对象操作。' }
  }
  const address = { layoutId: viewport.layoutId, slotId: viewport.slotId }
  const target = action === 'clear' ? null : { kind: object.kind, id: object.id }
  const matches = address.layoutId === layout ? [...slots.values()].filter(slot => slot.id === address.slotId) : []
  if (matches.length === 1 && (('expectedContainerId' in command && command.expectedContainerId !== matches[0].containerId) ||
      ('containerGeneration' in command && command.containerGeneration !== matches[0].containerGeneration))) {
    requestScene()
    return { status: 'unavailable', viewport: address, action, object: target, message: '槽位已换绑，正在刷新大屏。' }
  }
  if (matches.length === 1) return matches[0].submit(action, target, undefined, signal)
  return { status: 'unavailable', viewport: address, action, object: target,
    message: matches.length ? '此页面有多个同名槽位。' : '此页面没有指定的正式视口。' }
}

async function readPlacementIds(object, signal) {
  const response = await fetch(`/twin/api/engineering-objects/${object.kind}/${object.id}/placements`, { signal })
  const { data, message } = await response.json().catch(() => ({}))
  if (response.status === 404) return { message: message || '未找到工程对象。' }
  if (!response.ok || !Array.isArray(data)) throw new Error(message || '无法读取工程对象成员。')
  return { ids: data.map(row => row.ref.id) }
}

async function resolveFocusTarget({ object, segmentIds }, signal) {
  if (Array.isArray(segmentIds) && segmentIds.length > 0) {
    const valid = [...new Set(segmentIds.map(Number).filter(id => Number.isSafeInteger(id) && id > 0))]
    if (!valid.length) return { message: '未提供有效的工程段编号。' }
    const results = await Promise.all(valid.map(id => readPlacementIds({ kind: 'segment', id }, signal).catch(() => ({ ids: [] }))))
    const ids = [...new Set(results.flatMap(row => row.ids ?? []))]
    if (!ids.length) return { message: '该区段暂无已落位的工程摆放，无法在大屏聚焦。' }
    return { ids, kind: 'segment-range', object: { kind: 'segment-range', segmentIds: valid }, pick: { placementIds: ids } }
  }
  if (!object || !['tunnel', 'line', 'segment', 'placement'].includes(object.kind) || !Number.isSafeInteger(object.id) || object.id <= 0) {
    return { message: '无效的大屏聚焦目标。' }
  }
  const members = await readPlacementIds(object, signal)
  if (!members.ids?.length) return { message: members.message || '该工程对象暂无可聚焦的模型摆放。' }
  return { ids: members.ids, kind: object.kind, object, pick: undefined }
}

function pickFocusSlot(ids, kind) {
  const candidates = [...slots.values()].filter(slot => slot.canSelect(ids))
  if (!candidates.length) return null
  if (layout === 'layout-work') {
    const preference = kind === 'tunnel' || kind === 'line'
      ? ['screen-a', 'screen-b', 'screen-c']
      : kind === 'placement'
        ? ['screen-c', 'screen-b', 'screen-a']
        : ['screen-b', 'screen-a', 'screen-c']
    for (const id of preference) {
      const hit = candidates.find(slot => slot.id === id)
      if (hit) return hit
    }
  }
  return candidates[0]
}

const nowMs = () => (typeof performance === 'object' && typeof performance.now === 'function' ? performance.now() : Date.now())

async function applyFocusTarget(request, signal) {
  const startedAt = nowMs()
  if (sceneMounted) await sceneMounted.catch(() => undefined)
  if (signal.aborted) return { status: 'unavailable', message: '大屏视口已关闭。', elapsedMs: 0 }
  const resolved = await resolveFocusTarget(request, signal)
  if (!resolved.ids) {
    return { status: 'not-found', message: resolved.message, elapsedMs: Math.round(nowMs() - startedAt) }
  }
  const slot = pickFocusSlot(resolved.ids, resolved.kind)
  if (!slot) {
    return { status: 'outside-viewport', message: '当前大屏布局不含所选工程对象的模型摆放。', elapsedMs: Math.round(nowMs() - startedAt) }
  }
  const result = await slot.submit('focus', resolved.object, resolved.pick, signal)
  return {
    status: result.status,
    message: result.message || (result.status === 'applied' ? '大屏已聚焦目标。' : '聚焦失败。'),
    slotId: slot.id,
    slotName: currentBoard?.slots?.find(row => row.baseline.slot.id === slot.id)?.name ?? slot.id,
    placementCount: resolved.ids.length,
    elapsedMs: Math.max(1, Math.round(nowMs() - startedAt)),
  }
}

function parseUrlFocusParams(searchParams) {
  const rawSegments = searchParams.get('focusSegments')
  if (rawSegments) {
    const segmentIds = rawSegments.split(',').map(Number).filter(id => Number.isSafeInteger(id) && id > 0)
    if (segmentIds.length) return { segmentIds }
  }
  const rawObject = searchParams.get('focusObject')
  if (rawObject) {
    const [kind, rawId, extra] = rawObject.split(':')
    const id = Number(rawId)
    if (extra === undefined && ['tunnel', 'line', 'segment', 'placement'].includes(kind) && Number.isSafeInteger(id) && id > 0) {
      return { object: { kind, id } }
    }
  }
  const target = Number(searchParams.get('focusPlacement'))
  if (Number.isSafeInteger(target) && target > 0) {
    return { object: { kind: 'placement', id: target } }
  }
  return null
}

async function locateObject(object, signal) {
  const { ids } = await readPlacementIds(object, signal)
  if (!ids?.length) return []
  return [...slots.values()].filter(slot => slot.canSelect(ids)).map(slot => slot.id)
}

async function readLayout(signal) {
  const response = await fetch('/twin/api/formal-scene?layout=' + encodeURIComponent(layout), { signal })
  const data = await response.json()
  signal.throwIfAborted()
  if (!response.ok) throw new Error(data.error)
  return data
}

function requestScene(data) {
  sceneLoad?.abort()
  sceneLoad = new AbortController()
  sceneMounted = loadScene(AbortSignal.any([sceneLoad.signal, pageLifetime.signal]), data)
  return sceneMounted
}

function syncChannels(contributors) {
  if (typeof BroadcastChannel !== 'function') return false
  let added = false
  const names = new Set(contributors.map(row => row.broadcastChannel).filter(Boolean))
  for (const [name, channel] of channels) {
    if (names.has(name)) continue
    channel.close()
    channels.delete(name)
  }
  for (const name of names) {
    if (channels.has(name)) continue
    const channel = new BroadcastChannel(name)
    channels.set(name, channel)
    added = true
    channel.addEventListener('message', () => {
      // 画质、交互有轻量只读接口，沿用其重试与轮询；其他贡献由布局接口刷新。
      const entries = currentBoard?.contributors?.filter(row => row.broadcastChannel === name) ?? []
      let needsLayout = refreshing || !entries.length
      for (const entry of entries) {
        const watcher = entry.key === 'image-adjustments' ? imageWatcher : entry.key === 'viewport-interaction' ? interactionWatcher : undefined
        if (entry.reloadMode === 'hot-update' && watcher?.adapter && watcher.adapter.alive?.() !== false) void watcher.adapter.refresh()
        else needsLayout = true
      }
      if (needsLayout) refreshContributors()
    })
  }
  return added
}

function layoutStructure(data) {
  return JSON.stringify([data.id, data.gridTemplate, data.slots.map(slot => [slot.baseline.slot.id, slot.rect])])
}

function rebuildState(slot, data) {
  const geometries = slot.geometries.map(geometry => [geometry, data.assets[geometry.assetKey],
    slot.contributions?.vegetation ? undefined : (slot.vegetationInputs ?? data.vegetationInputs)?.[(geometry.assetSource ?? 'assets') + ':' + geometry.modelId + '/' + geometry.versionId]])
  const contributions = (data.contributors ?? []).filter(row => row.reloadMode === 'rebuild-slot' && slot.contributions?.[row.key])
    .map(({ key }) => [key, slot.contributions[key].fingerprint ?? slot.contributions[key]])
  return JSON.stringify([slot.baseline.container.id, slot.baseline.container.generation, slot.name, slot.placeholder,
    slot.subject, slot.baseline.camera, slot.cameras, geometries, slot.autoFrame, slot.terrain,
    slot.terrainModuleUrl, data.terrainState?.containers?.[slot.baseline.container.id], contributions, data.vegetationRenderer])
}

async function loadModelExtensions(contributions, signal) {
  const entries = Object.values(contributions ?? {}).filter(row => row.modelExtension && row.extensionModuleUrl)
  const loaded = await Promise.all(entries.map(async row => {
    try {
      const module = await import(row.extensionModuleUrl)
      signal.throwIfAborted()
      return module.createModelExtension(row.data, refreshContributors)
    } catch (error) {
      signal.throwIfAborted()
      console.warn('模型视口扩展暂不可用。', error)
    }
  }))
  const extensions = loaded.filter(Boolean)
  if (!extensions.length) return
  return {
    entries, extensions,
    canUpdate(next) { return next?.extensions.length === extensions.length && entries.every((row, i) =>
      row.extensionModuleUrl === next.entries[i]?.extensionModuleUrl && extensions[i]?.canUpdate?.(next.entries[i].data)) },
    update(next, assets) {
      next.entries.forEach((row, i) => extensions[i].update(row.data, assets))
      this.placementIds = next.placementIds
    },
    placementIds: new Set(extensions.flatMap(ext => [...ext.placementIds])),
    onInit(core) { for (const ext of extensions) ext.onInit?.(core) },
    attach(asset) { for (const ext of extensions) ext.attach?.(asset) },
    beforeDraw(frame) { for (const ext of extensions) ext.beforeDraw?.(frame) },
    onContextLost() { for (const ext of extensions) ext.onContextLost?.() },
    onContextRestored() { for (const ext of extensions) ext.onContextRestored?.() },
    dispose() { for (const ext of [...extensions].reverse()) ext.dispose?.() },
  }
}

async function applyHotUpdates(previous, fresh, signal) {
  const metadata = new Map([...(previous.contributors ?? []), ...(fresh.contributors ?? [])].map(row => [row.key, row]))
  for (const { key, reloadMode } of metadata.values()) {
    if (reloadMode !== 'hot-update') continue
    const nextState = fresh.contributors?.find(row => row.key === key)
    if (key === 'image-adjustments' || key === 'viewport-interaction') {
      await updateWatcher(key, nextState, signal)
    }
    for (const [instance, slot] of [...slots]) {
      signal.throwIfAborted()
      const next = fresh.slots.find(row => row.baseline.slot.id === slot.id)
      if (next?.baseline.container.id !== slot.containerId || next.baseline.container.generation !== slot.containerGeneration) continue
      const contribution = next.contributions?.[key]
      if (JSON.stringify(slot.contributions[key]) === JSON.stringify(contribution)) continue
      if (contribution?.modelExtension || slot.contributions[key]?.modelExtension) {
        if (await instance.setModelExtension(await loadModelExtensions(next.contributions, signal)) === false) {
          const lifetime = AbortSignal.any([displayedScene.signal, pageLifetime.signal])
          const buffers = createBufferLoader(fresh.assets, lifetime)
          try { await mountSlot(next, buffers, lifetime, fresh, { preserveCamera: key === 'device-linkage' }) }
          finally { buffers.clear() }
          continue
        }
      }
      if (key === 'environment') await instance.setEnvironment(next.baseline)
      if (contribution) slot.contributions[key] = contribution
      else delete slot.contributions[key]
      slot.part.dispatchEvent(new CustomEvent('slot-contribution', { detail: { key, contribution } }))
    }
  }
}

async function reconcileLayout(signal) {
  const fresh = await readLayout(signal)
  if (!currentBoard || layoutStructure(currentBoard) !== layoutStructure(fresh)) {
    await requestScene(fresh)
    return
  }
  // 频道不会重放订阅前的消息，安装新监听后须再读一次布局。
  if (syncChannels(fresh.contributors ?? [])) dirtyGeneration++
  const changed = []
  for (const [index, slot] of fresh.slots.entries()) {
    const previous = currentBoard.slots[index]
    if (rebuildState(slot, fresh) !== rebuildState(previous, currentBoard)) changed.push(slot)
    else if (JSON.stringify(slot.issues) !== JSON.stringify(previous.issues)) {
      mountedSlots.get(slot.baseline.slot.id).setServerIssues(slot.issues)
    }
  }
  if (changed.length) {
    const lifetime = AbortSignal.any([displayedScene.signal, pageLifetime.signal])
    const buffers = createBufferLoader(fresh.assets, lifetime)
    try {
      await Promise.all(changed.map(slot => mountSlot(slot, buffers, lifetime, fresh)))
    } finally { buffers.clear() }
  }
  signal.throwIfAborted()
  await applyHotUpdates(currentBoard, fresh, signal)
  signal.throwIfAborted()
  currentBoard = fresh
}

async function refreshContributors() {
  dirtyGeneration++
  if (pageLifetime.signal.aborted) return
  if (!currentBoard) return requestScene()
  if (refreshing) return
  refreshing = true
  try {
    let observed
    do {
      observed = dirtyGeneration
      const mounting = sceneMounted
      await mounting
      if (mounting !== sceneMounted) { dirtyGeneration++; continue }
      if (pageLifetime.signal.aborted) return
      const signal = AbortSignal.any([sceneLoad.signal, pageLifetime.signal])
      try {
        await reconcileLayout(signal)
      } catch (error) {
        if (signal.aborted && !pageLifetime.signal.aborted) dirtyGeneration++
        else if (!signal.aborted) console.warn('无法更新场景槽位。', error)
      }
    } while (observed !== dirtyGeneration && !pageLifetime.signal.aborted)
  } finally { refreshing = false }
}

async function startBoard() {
  shell.dataset.layout = layout
  connectViewportClient(layout, operateFormalViewport, locateObject)
  const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(formalSpaceChannel) : null
  const membership = typeof BroadcastChannel === 'function' ? new BroadcastChannel('tunnel-scene-contributors') : null
  const focusChannel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(formalFocusChannel) : null
  const boardTitle = () => currentBoard?.name ?? (layout === 'layout-work' ? '作业三屏' : '全线大屏')
  focusChannel?.addEventListener('message', async ({ data }) => {
    if (!data || typeof data !== 'object') return
    if (data.type === 'ping') {
      focusChannel.postMessage({
        type: 'pong',
        requestId: data.requestId,
        layoutId: layout,
        boardName: boardTitle(),
        ready: slots.size > 0,
      })
      return
    }
    if (data.type !== 'focus-request') return
    if (data.targetBoard && data.targetBoard !== 'all' && data.targetBoard !== layout) return
    const result = await applyFocusTarget(data, pageLifetime.signal)
    if (pageLifetime.signal.aborted) return
    focusChannel.postMessage({
      type: 'focus-receipt',
      requestId: data.requestId,
      layoutId: layout,
      boardName: boardTitle(),
      ...result,
    })
  })
  membership?.addEventListener('message', refreshContributors)
  channel?.addEventListener('message', ({ data }) => {
    if (data && typeof data === 'object') {
      // 新对象载荷标明变更对象；只有当前布局或其中容器受影响时才热刷新。
      const current = board.dataset.layout ?? layout
      if (data.type === 'layout') {
        if (data.layoutId === current) requestScene()
      } else if (data.containerId && [...board.children].some(part => part.dataset.container === data.containerId)) {
        requestScene()
      }
      return
    }
    if (!board.dataset.layout || [...board.children].some(part => part.dataset.container === data)) requestScene()
  })

  document.addEventListener('visibilitychange', () => { if (!document.hidden && sceneLoad) refreshContributors() }, { signal: pageLifetime.signal })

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
    membership?.close()
    channel?.close()
    focusChannel?.close()
    for (const channel of channels.values()) channel.close()
    channels.clear()
    sizing.disconnect()
  })
  try {
    const response = await fetch('/twin/api/formal-scene/contributors', { signal: pageLifetime.signal })
    if (response.ok) {
      const { contributors } = await response.json()
      pageLifetime.signal.throwIfAborted()
      if (!currentBoard) syncChannels(contributors)
    }
  } catch (error) {
    if (!pageLifetime.signal.aborted) console.warn('无法预订阅场景槽位。', error)
  }
  if (!sceneLoad && !pageLifetime.signal.aborted) requestScene()
}

function addCameraSelect(spec, slotId, before) {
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
  if (!spec.terrain) select.add(new Option('主体自动取景', 'auto'))
  for (const [index, camera] of spec.cameras.entries()) select.add(new Option(camera.name, String(index)))
  select.value = spec.terrain ? String(Math.max(0, spec.cameras.findIndex(camera => camera.name === spec.baseline.camera.name))) : 'auto'
  label.append(select)
  cameraControls.insertBefore(label, before)
  cameraControls.hidden = false
  return select
}

async function mountSlot(spec, assetBuffer, lifetime, data, { preserveCamera = false } = {}) {
  const part = template.content.firstElementChild.cloneNode(true)
  const host = part.querySelector('.formal-viewport')
  const note = part.querySelector('.formal-error')
  const issues = part.querySelector('details')
  const { container, slot } = spec.baseline
  let instance
  const previous = mountedSlots.get(slot.id)
  const preservedCamera = preserveCamera && previous?.containerId === container.id ? previous.camera() : undefined
  previous?.controller.abort()
  const controller = new AbortController()
  const signal = AbortSignal.any([lifetime, controller.signal])
  board.insertBefore(part, previous?.part ?? null)
  previous?.part.remove()
  const index = data.slots.indexOf(spec)
  const nextField = data.slots.slice(index + 1).map(row => mountedSlots.get(row.baseline.slot.id)?.field).find(Boolean)
  const cameras = addCameraSelect(spec, slot.id, previous?.field ?? nextField ?? null)
  if (preservedCamera && cameras && previous.select) cameras.value = previous.select.value
  previous?.field?.remove()
  let serverIssues = spec.issues
  const runtimeIssues = []
  mountedSlots.set(slot.id, { part, controller, containerId: container.id, select: cameras, camera: () => instance?.currentCamera?.(), field: cameras?.parentElement, setServerIssues(issues) {
    serverIssues = issues
    renderIssues()
  } })
  cameraControls.hidden = !cameraControls.children.length
  function showError(message) {
    part.dataset.state = 'error'
    part.dataset.phase = 'error'
    if (cameras) cameras.disabled = true
    note.textContent = message
    note.hidden = false
  }
  part.dataset.slot = slot.id
  part.dataset.container = container.id
  if (container.generation) part.dataset.containerGeneration = container.generation
  part.dataset.state = 'loading'
  part.dataset.phase = 'loading'
  if (spec.subject) part.dataset.subject = spec.subject.id
  const title = part.querySelector('h2')
  if (layout !== 'layout-overview') {
    title.textContent = spec.name
    title.hidden = false
  }
  if (data.gridTemplate === 'custom') {
    for (const [key, value] of Object.entries(spec.rect)) part.style.setProperty('--slot-' + key, value * 100 + '%')
  }
  function renderIssues() {
    const list = issues.querySelector('ul')
    list.replaceChildren()
    for (const diagnostic of [...serverIssues, ...runtimeIssues]) {
      const item = document.createElement('li')
      item.textContent = [diagnostic.name, diagnostic.placementId ? '实例 ' + diagnostic.placementId : '',
        diagnostic.modelId ? '模型 ' + diagnostic.modelId : '', diagnostic.message].filter(Boolean).join(' · ')
      list.append(item)
    }
    issues.hidden = list.children.length === 0
    issues.querySelector('summary').textContent = '资产问题（' + list.children.length + '）'
  }
  function report(diagnostics) {
    if (!diagnostics.length) return
    runtimeIssues.push(...diagnostics)
    renderIssues()
  }
  renderIssues()
  if (spec.placeholder) {
    showError(spec.placeholder)
    return
  }

  if (!spec.geometries.length && !spec.terrain) {
    showError('当前容器未绑定工程主体且地形未启用。')
    return
  }

  let settled = false
  let queued = Promise.resolve()
  function submit(action, object, pick, callerSignal) {
    if (!pick?.hit && !signal.aborted && !callerSignal?.aborted) instance.interruptInteraction('viewport-operation')
    const receipt = { viewport: { layoutId: layout, slotId: slot.id }, containerId: container.id, containerGeneration: container.generation, instanceId: spec.id, action, object }
    const execute = async () => {
      const phase = part.dataset.phase
      if (signal.aborted || callerSignal?.aborted || (phase !== 'settled' && !(pick?.hit && phase === 'interactive'))) {
        return { ...receipt, status: 'unavailable', message: '目标视口尚未就绪。' }
      }
      const signals = [signal, AbortSignal.timeout(8000)]
      if (callerSignal) signals.push(callerSignal)
      const deadline = AbortSignal.any(signals)
      try {
        let ids = pick?.placementIds ?? []
        if (!pick && object) {
          const members = await readPlacementIds(object, deadline)
          if (!members.ids) return { ...receipt, status: 'not-found', message: members.message }
          ids = members.ids
        }
        const result = await instance.applySelection(action, ids, deadline)
        if (result.status === 'applied') {
          const { dataset } = host.querySelector('canvas')
          if (object) dataset.selectedObject = JSON.stringify(object)
          else delete dataset.selectedObject
          if (pick?.fallback) dataset.selectionFallback = JSON.stringify(pick.fallback)
          else delete dataset.selectionFallback
          if (pick?.hit) {
            const { hit } = pick
            part.dataset.pickedModel = String(hit?.modelId ?? '')
            part.dataset.pickedVersion = String(hit?.versionId ?? '')
            part.dataset.pickedPlacement = String(hit?.placementId ?? '')
          }
        }
        return { ...receipt, ...result }
      } catch (error) {
        if (signal.aborted || part.dataset.phase === 'recovering' || part.dataset.phase === 'error') {
          return { ...receipt, status: 'unavailable', message: '目标视口已中断或正在重载。' }
        }
        return { ...receipt, status: 'failed', message: deadline.aborted ? '等待视口操作超时。' : error.message }
      }
    }
    const result = queued.then(execute)
    // 点击、清除和程序调用在本格按提交顺序执行，格与格之间互不等待。
    queued = result.then(() => undefined, () => undefined)
    return result
  }

  function showAvailable() {
    part.dataset.state = settled ? 'ready' : 'loading'
    part.dataset.phase = settled ? 'settled' : 'interactive'
    note.hidden = true
    note.textContent = ''
    if (cameras) cameras.disabled = false
  }
  const onCameraChange = () => {
    if (cameras.value !== 'auto') return instance.setCamera(spec.cameras[Number(cameras.value)])
    void instance.focus().catch(error => {
      if (!signal.aborted && cameras.value === 'auto') report([{ message: error.message || '无法自动取景。' }])
    })
  }
  function dispose() {
    signal.removeEventListener('abort', dispose)
    cameras?.removeEventListener('change', onCameraChange)
    slots.delete(instance)
    instance?.dispose()
    instance = undefined
  }
  try {
    const modelExtension = await loadModelExtensions(spec.contributions, signal)
    instance = createSceneContainerInstance(host, {
      ...spec,
      modelExtension,
      vegetationInputs: spec.vegetationInputs ?? data.vegetationInputs,
      vegetationRenderer: data.vegetationRenderer,
      imageAdjustments: imageSettingsFor(data.imageAdjustments, container.id),
      onVegetationIssue(message) { report([{ name: '植被', message }]) },
      onImageAdjustmentsIssue(message) { report([{ name: '图像调整', message }]) },
      ambientAudioUrl: '/twin/api/formal-scene/ambient-audio',
      assetBuffer: typeof assetBuffer === 'function' ? assetBuffer : assetBuffer.loadBuffer,
      assetBufferMeta: typeof assetBuffer === 'object' ? assetBuffer?.loadBufferWithMeta : undefined,
      probeAssetVariant: typeof assetBuffer === 'object' ? assetBuffer?.probeVariantStatus : undefined,
      invalidateAsset: typeof assetBuffer === 'object' ? assetBuffer?.invalidate : undefined,
      prefetchAssets: typeof assetBuffer === 'object' ? assetBuffer?.prefetch : undefined,
      onInteractive: showAvailable,
      onContextState(state) {
        if (state === 'restored') {
          showAvailable()
          return
        }
        part.dataset.state = 'recovering'
        part.dataset.phase = 'recovering'
        if (cameras) cameras.disabled = true
        note.textContent = '图形设备已中断，正在等待恢复。长时间没有画面时，请刷新页面。'
        note.hidden = false
      },
      onPick(hit, selection, pickSignal) {
        const object = selection?.object ?? (hit?.placementId ? { kind: 'placement', id: hit.placementId } : null)
        return submit(object ? 'select' : 'clear', object, {
          hit, placementIds: selection?.placementIds ?? (object ? [object.id] : []), fallback: selection?.fallback,
        }, pickSignal)
      },
    }, () => {
      dispose()
      showError('当前格的 3D 视口已中断。')
    })
    slots.set(instance, { id: slot.id, containerId: container.id, containerGeneration: container.generation, part, contributions: { ...spec.contributions }, submit,
      canSelect: ids => !signal.aborted && part.dataset.phase === 'settled' && instance.canSelect(ids) })
    signal.addEventListener('abort', dispose, { once: true })
    cameras?.addEventListener('change', onCameraChange)
    interactionWatcher?.installSlot?.(instance, container.id)
    const mounted = await instance.mount()
    if (preservedCamera && !signal.aborted) instance.setCamera(preservedCamera)
    signal.throwIfAborted()
    report(mounted.failures)
    settled = true
    if (part.dataset.state !== 'recovering') showAvailable()
  } catch (error) {
    dispose()
    if (!signal.aborted) showError(error.message)
  }
}

async function loadViewportInteraction(snapshot, signal, watcher) {
  if (!snapshot?.moduleUrl) return
  const install = (attach, disabled = new Set()) => {
    if (signal.aborted) return
    watcher.installSlot = (instance, containerId) => instance.setInteraction(disabled.has(containerId) ? undefined : attach)
    for (const [instance, { containerId }] of slots) watcher.installSlot(instance, containerId)
  }
  try {
    const url = new URL(snapshot.moduleUrl, location.href)
    if (url.origin !== location.origin) return
    // Browsers can remember a failed module fetch for the lifetime of its URL.
    const attempt = importAttempts.get(url.href) ?? 0
    if (attempt) url.searchParams.set('scene-retry', String(attempt))
    let module
    try {
      module = await import(url.href)
    } catch (error) {
      importAttempts.set(new URL(snapshot.moduleUrl, location.href).href, attempt + 1)
      throw error
    }
    const { watchViewportInteraction } = module
    if (!signal.aborted) return watchViewportInteraction(snapshot, install, signal, false)
  } catch {
    // 插件未装配、已停用或模块不可用时，仍接收基础单击选中。
    install()
  }
}

async function updateWatcher(key, metadata, signal) {
  const image = key === 'image-adjustments'
  let watcher = image ? imageWatcher : interactionWatcher
  const snapshot = metadata?.layoutState
  if (!metadata || (!image && !snapshot?.moduleUrl)) {
    watcher?.controller.abort()
    if (image) {
      imageWatcher = undefined
      if (watcher) for (const instance of slots.keys()) instance.setImageAdjustments(imageSettingsFor(null))
    } else {
      interactionWatcher = undefined
      if (watcher) for (const instance of slots.keys()) instance.setInteraction(undefined)
    }
    return
  }
  if (watcher?.adapter && watcher.adapter.alive?.() !== false && watcher.moduleUrl === snapshot?.moduleUrl) {
    if (snapshot) watcher.adapter?.update(snapshot)
    return
  }
  watcher?.controller.abort()
  const controller = new AbortController()
  const lifetime = AbortSignal.any([displayedScene.signal, controller.signal, pageLifetime.signal])
  watcher = { controller, moduleUrl: snapshot?.moduleUrl, adapter: undefined }
  if (image) {
    imageWatcher = watcher
    watcher.adapter = watchImageSettings(snapshot, slots, lifetime, false)
  } else {
    interactionWatcher = undefined
    watcher.adapter = await loadViewportInteraction(snapshot, lifetime, watcher)
    if (watcher.adapter && !lifetime.aborted) interactionWatcher = watcher
    else controller.abort()
  }
  signal.throwIfAborted()
}

async function loadScene(signal, snapshot) {
  if (signal.aborted) return
  try {
    const data = snapshot ?? await readLayout(signal)
    signal.throwIfAborted()
    currentBoard = data
    const addedChannels = syncChannels(data.contributors ?? [])
    imageWatcher = interactionWatcher = undefined
    displayedScene?.abort()
    displayedScene = new AbortController()
    const lifetime = AbortSignal.any([displayedScene.signal, pageLifetime.signal])
    mountedSlots.clear()
    board.replaceChildren()
    cameraControls.replaceChildren()
    cameraControls.hidden = true
    board.dataset.gridTemplate = data.gridTemplate
    if (location.pathname === '/twin/scene') {
      document.title = data.name
      shell.querySelector('h1').textContent = data.name
    }
    board.dataset.layout = data.id
    status.hidden = true
    const assetBuffer = createBufferLoader(data.assets, lifetime)
    try {
      const mounts = data.slots.map(slot => mountSlot(slot, assetBuffer, lifetime, data))
      for (const row of data.contributors ?? []) {
        if (row.key === 'image-adjustments' || row.key === 'viewport-interaction') mounts.push(updateWatcher(row.key, row, lifetime))
      }
      await Promise.all(mounts)
      const urlFocus = parseUrlFocusParams(new URL(location.href).searchParams)
      if (!signal.aborted && urlFocus) {
        const resolved = await resolveFocusTarget(urlFocus, signal)
        const slot = resolved.ids ? pickFocusSlot(resolved.ids, resolved.kind) : null
        if (slot) await slot.submit('focus', resolved.object, resolved.pick, signal)
        else {
          status.hidden = false
          status.textContent = resolved.message || '此布局不含所选工程对象。'
        }
      }
      if (addedChannels && !signal.aborted) void refreshContributors()
    } finally { assetBuffer.clear() }
  } catch (error) {
    if (signal.aborted) return
    status.hidden = false
    status.textContent = error.message || '无法读取场景。'
  }
}

if (shell) startBoard()
