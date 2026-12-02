import { viewportInteractionPath } from '../src/viewport-interaction-contract.js'
import {
  computeFocusDistance, computeFocusPosition, parseViewportInteractionConfig, pickViewportHit, resolveViewportInteractionConfig,
} from '../src/viewport-interaction-rules.js'

const engineeringObjects = '/twin/api/engineering-objects'

function report(level, event, message, containerId, slotId) {
  void fetch(viewportInteractionPath + '/telemetry', {
    method: 'POST', keepalive: true, headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ level, event, message, containerId, slotId }),
  }).catch(() => {})
}

async function readObject(path, signal) {
  const response = await fetch(engineeringObjects + path, { signal })
  const { data, message } = await response.json()
  if (!response.ok) throw new Error(message || `工程对象接口返回 HTTP ${response.status}。`)
  return data
}

async function resolveSelection(hit, kind, signal, trace) {
  const id = hit.placementId
  const placement = { object: { kind: 'placement', id }, placementIds: [id] }
  if (kind === 'placement') return placement
  const fallback = reason => {
    trace('warn', 'selection-fallback', `摆放 #${id} 从 ${kind} 回退到 placement（${reason}）。`)
    return { ...placement, fallback: { requested: kind, reason } }
  }
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(4000)])
  try {
    const { object, ancestors } = await readObject(`/placement/${id}`, deadline)
    const ancestor = ancestors.find(row => row.ref.kind === kind)?.ref
    if (!ancestor) return fallback(object.ownership?.reason ?? 'missing-ancestor')
    const members = await readObject(`/${kind}/${ancestor.id}/placements`, deadline)
    const placementIds = members.filter(row => row.isDecorative !== true).map(row => row.ref.id)
    if (!placementIds.includes(id)) return fallback('missing-membership')
    return { object: ancestor, placementIds }
  } catch (error) {
    signal.throwIfAborted()
    trace('warn', 'interaction-fault', `读取摆放 #${id} 的工程归属失败：${error.message}`)
    return fallback('lookup-failed')
  }
}

function attachPicking(viewport, config, revision) {
  const { canvas, containerId, slotId, signal, isInteractive, raycast, select, resolveBounds, currentCamera, animateCameraTo } = viewport
  const trace = (level, event, message) => report(level, event, message, containerId, slotId)
  let gesture = new AbortController()
  let queued = Promise.resolve()
  let previousClick
  let pressed
  let released
  let clickNumber = 0

  function reset() {
    gesture.abort()
    gesture = new AbortController()
    queued = Promise.resolve()
    previousClick = pressed = released = undefined
  }

  async function focusObject({ object, placementIds }) {
    const bounds = resolveBounds(placementIds)
    if (!bounds) throw new Error('已选摆放没有可聚焦的包围盒。')
    const { position: camera } = currentCamera()
    const { focus } = config
    const { center, radius } = bounds
    const pose = {
      target: center,
      position: computeFocusPosition(camera, center, computeFocusDistance(radius, focus), focus.minHeightAbove),
    }
    trace('debug', 'double-click-focus', `双击聚焦 ${object.kind} #${object.id}。`)
    const result = await animateCameraTo(pose, focus.transitionMs)
    if (result.status === 'interrupted') trace('debug', 'focus-interrupted', `聚焦已打断（${result.reason}）。`)
    if (result.status === 'unavailable') throw new Error('聚焦时视口尚未就绪。')
  }

  const fault = error => trace('error', 'interaction-fault', error.message || '视口交互失败。')

  async function handleClick(hits, time, number, clickSignal) {
    clickSignal.throwIfAborted()
    const filtered = { decorative: 0, skip: 0, block: 0 }
    const hit = pickViewportHit(hits, config, reason => filtered[reason]++)
    if (Object.values(filtered).some(Boolean)) {
      trace('debug', 'pick-filtered', `拾取过滤：装饰 ${filtered.decorative}，穿透 ${filtered.skip}，阻断 ${filtered.block}。`)
    }
    if (!hit) {
      previousClick = undefined
      const result = await select(undefined, undefined, clickSignal)
      if (!clickSignal.aborted && result?.status !== 'applied' && result?.message) fault(new Error(result.message))
      return
    }

    const selection = await resolveSelection(hit, config.selectionGranularity, clickSignal, trace)
    clickSignal.throwIfAborted()
    const result = await select(hit, selection, clickSignal)
    clickSignal.throwIfAborted()
    if (result?.status !== 'applied') {
      previousClick = undefined
      if (result?.message) fault(new Error(result.message))
      return
    }
    const { object } = selection
    trace('debug', 'pick-hit', `命中摆放 #${hit.placementId}，选中 ${object.kind} #${object.id}。`)
    const double = config.focus.enabled && previousClick && time - previousClick.time <= config.focus.doubleClickMs &&
      previousClick.object.kind === object.kind && previousClick.object.id === object.id
    previousClick = double ? undefined : { time, object }
    // 新一次按下或点击可以发生在工程对象请求返回前。
    if (double && number === clickNumber && !pressed && !released) {
      void focusObject({ object, placementIds: result.placementIds }).catch(fault)
    }
  }

  const listen = (event, listener) => canvas.addEventListener(event, listener, { signal })
  listen('pointerdown', event => {
    released = undefined
    if (event.button !== 0 || event.isPrimary === false || pressed || !isInteractive()) return reset()
    pressed = { id: event.pointerId, x: event.clientX, y: event.clientY }
  })
  const dragged = event => pressed?.id === event.pointerId &&
    Math.hypot(event.clientX - pressed.x, event.clientY - pressed.y) > 2
  listen('pointermove', event => { if (dragged(event)) reset() })
  listen('pointerup', event => {
    if (event.button !== 0 || dragged(event)) return reset()
    if (pressed?.id === event.pointerId) {
      pressed = undefined
      released = event.pointerId
    }
  })
  listen('pointercancel', reset)
  listen('wheel', reset)
  listen('click', event => {
    if (released === undefined || event.button !== 0 || !isInteractive()) return
    if (event.pointerId !== undefined && event.pointerId !== released) return reset()
    released = undefined
    const clickSignal = AbortSignal.any([signal, gesture.signal])
    const time = event.timeStamp
    const number = ++clickNumber
    let hits
    try { hits = raycast(event.clientX, event.clientY).filter(hit => hit.placementId !== undefined) }
    catch (error) {
      reset()
      fault(error)
      return
    }
    queued = queued.then(() => handleClick(hits, time, number, clickSignal)).catch(error => {
      if (!clickSignal.aborted) {
        previousClick = undefined
        fault(error)
      }
    })
  })
  canvas.dataset.interactionRevision = String(revision)
  signal.addEventListener('abort', () => {
    gesture.abort()
    delete canvas.dataset.interactionRevision
  }, { once: true })
  return reset
}

// 一个大屏布局只订阅一次。安装或撤下监听器时保留每格的画布、模型和镜头。
export function watchViewportInteraction(initial, install, signal, subscribe = true) {
  const watcher = new AbortController()
  const watching = AbortSignal.any([signal, watcher.signal])
  let revision
  let pending
  function apply(snapshot) {
    if (!Number.isSafeInteger(snapshot?.revision)) throw new Error('视口交互配置缺少有效修订。')
    if (snapshot.revision === revision) return
    const config = parseViewportInteractionConfig(snapshot.config)
    const disabled = new Set(Object.entries(snapshot.containerConfigs ?? {}).filter(([, policy]) => !policy).map(([id]) => id))
    install(viewport => {
      const policy = Object.hasOwn(snapshot.containerConfigs ?? {}, viewport.containerId)
        ? snapshot.containerConfigs[viewport.containerId] : resolveViewportInteractionConfig(config, viewport.containerId)
      if (policy) return attachPicking(viewport, policy, snapshot.revision)
    }, disabled)
    revision = snapshot.revision
  }

  async function refresh() {
    if (watching.aborted) return
    pending?.abort()
    const request = new AbortController()
    pending = request
    const lifetime = AbortSignal.any([watching, request.signal])
    try {
      const response = await fetch(viewportInteractionPath, {
        cache: 'no-store', signal: AbortSignal.any([lifetime, AbortSignal.timeout(5000)]),
      })
      if (lifetime.aborted) return
      if (response.status === 404) {
        install()
        watcher.abort()
        return
      }
      if (!response.ok) throw new Error(`配置接口返回 HTTP ${response.status}。`)
      const { data: snapshot } = await response.json()
      if (!lifetime.aborted) apply(snapshot)
    } catch (error) {
      if (!lifetime.aborted) report('warn', 'interaction-fault', `刷新视口交互配置失败：${error.message}`)
    } finally {
      if (pending === request) pending = undefined
    }
  }

  function refreshWhenVisible() {
    if (!document.hidden) void refresh()
  }

  apply(initial)
  const channel = subscribe && typeof BroadcastChannel === 'function' ? new BroadcastChannel('tunnel-viewport-interaction') : null
  channel?.addEventListener('message', refresh, { signal: watching })
  document.addEventListener('visibilitychange', refreshWhenVisible, { signal: watching })
  const timer = setInterval(refreshWhenVisible, 15000)
  watching.addEventListener('abort', () => {
    channel?.close()
    clearInterval(timer)
  }, { once: true })
  refreshWhenVisible()
  return {
    alive: () => !watching.aborted,
    refresh,
    update(next) {
      pending?.abort()
      apply(next)
    },
  }
}
