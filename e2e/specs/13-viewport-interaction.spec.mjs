// AC-B2：默认 bundle、真实 WebGL 点击、聚焦运镜与工具打断、插件管理热停用。
// AC-B3：插件详情、配置热更新、实际调试事件与同尺寸原型对照。
import { viewportInteractionModuleUrl, viewportInteractionPath } from 'dsh-tunnel-view/viewport-interaction-contract'
import { terrainApiPath, terrainExtensionModuleUrl } from 'dsh-tunnel-view/terrain-contract'
import { fileURLToPath } from 'node:url'
import { expect, record, recordShot, settle, test } from '../harness/assertions.mjs'
import { openAssemblyBoard, openAssemblyChat, observeAssemblyReceipts } from '../harness/assembly-chat-browser.mjs'
import { documentIdentity, markCanvases, openBoard, outlinePixels, screenPositions } from '../harness/boards.mjs'
import { viewportDefaultScenario } from '../harness/dsh-sandbox.mjs'
import { runContext } from '../harness/run-context.mjs'
import { bindSpaces, call, ensurePublishedModel, minimalGlb, must, readScene, segments, tunnel, viewportFixture } from '../harness/seed-minimal.mjs'
import { readTarEntry } from '../harness/tarball.mjs'

const context = runContext()
const host = context.hosts[viewportDefaultScenario]
const base = host?.origin
const overview = '/twin/scene-overview'
const triple = '/twin/scene-triple'
const placements = '/twin/api/spaces/placements'
const templates = '/twin/api/meta-models'
const api = viewportInteractionPath
const defaultInstance = api + '/instances/default'
const ref = (kind, id) => ({ kind, id })
const ids = entries => entries.map(row => row.id).sort((a, b) => a - b)
const world = position => ({ kind: 'world', position, rotation: [0, 0, 0] })
const { pending, terrain } = viewportFixture
let seed

test.use({ baseURL: base, locale: 'en-US', viewport: { width: 1000, height: 650 } })

async function data(path, method, body) {
  return must(await call(base, path, { method, body }), 200, path).body.data
}

async function makeSeed() {
  await data('/twin/api/spaces/import', 'POST')
  const model = await ensurePublishedModel(base)
  const ground = await ensurePublishedModel(base, terrain.name)
  const existing = await data(placements)
  async function place(name, modelId, spaceId, position) {
    const saved = existing.find(row => row.name === name) ??
      await data(placements, 'POST', { name, modelId, spaceId, anchor: world(position) })
    return { id: saved.id, name, modelId, spaceId, position }
  }
  async function placeMeta(name, spaceId, position, isDecorative) {
    const template = (await data(templates)).find(row => row.name === name) ??
      await data(templates, 'POST', { name })
    const path = templates + '/' + template.id
    await data(path, 'PATCH', { isDecorative })
    const saved = existing.find(row => row.metaModelId === template.id)
    if (saved) return { id: saved.id, name, metaModelId: template.id, spaceId, position }
    const bytes = minimalGlb()
    const version = await data(path + '/versions/presign-upload', 'POST', { fileName: 'viewport.glb', fileSize: bytes.length })
    must(await call(base, version.uploadUrl, { method: 'PUT', body: bytes, type: 'model/gltf-binary' }), 204, '上传合成元模型')
    await data(templates + '/versions/' + version.versionId + '/confirm', 'POST')
    await data(path + '/versions/' + version.versionId + '/publish', 'POST')
    const { instanceId } = await data(path + '/instances', 'POST', { tagName: name + '实例' })
    const { object } = await data('/twin/api/engineering-objects/placement/' + instanceId)
    await data(placements + '/' + instanceId, 'PUT', { spaceId, expectRevision: object.revision, anchor: world(position) })
    return { id: instanceId, name, metaModelId: template.id, spaceId, position }
  }
  const [left, right] = segments.map(row => row.tagId)
  const rear = await place('E2E 后方摆放', model.id, left, [0, 0, 0])
  const peer = await place('E2E 同段摆放', model.id, left, [65, 0, 0])
  const across = await place('E2E 跨段摆放', model.id, right, [-38, 0, -45])
  const front = await placeMeta('E2E 前方元模型', right, [0, 0, 55], false)
  const decoration = await placeMeta('E2E 装饰元模型', left, [-65, 0, 0], true)
  const groundPlacement = await place(terrain.name, ground.id, right, terrain.position)
  for (const id of ['scene-s0', 'scene-s1', 'scene-s2', 'scene-s3']) {
    must(await bindSpaces(base, id, [tunnel.id]), 200, '绑定 ' + id)
  }
  return { rear, peer, across, front, decoration, groundPlacement }
}

test.beforeAll(async () => { seed = await makeSeed() })

const cameraState = canvas => canvas.evaluate(({ dataset }) => ({
  position: JSON.parse(dataset.cameraPosition), target: JSON.parse(dataset.cameraTarget),
}))
const selected = canvas => canvas.evaluate(({ dataset }) => ({
  object: JSON.parse(dataset.selectedObject ?? 'null'),
  placementIds: JSON.parse(dataset.selectedPlacementIds ?? '[]').sort((a, b) => a - b),
  fallback: JSON.parse(dataset.selectionFallback ?? 'null'),
}))
const canvasFor = (page, slot = 'screen-a') => page.locator(`.formal-part[data-slot="${slot}"] canvas`)
const telemetry = () => data(api + '/telemetry')
const pluginState = async () => (await data('/twin/api/plugins')).plugins.find(row => row.id === 'viewport-interaction')

async function configure(notifier, changes) {
  const { revision, config } = await data(defaultInstance)
  const next = await data(defaultInstance, 'PUT', { expectRevision: revision, config: {
    ...config, mode: 'skip', selectionGranularity: 'placement', rules: [], containerOverrides: {}, ...changes,
    focus: { ...config.focus, doubleClickMs: 500, transitionMs: 200, minDistance: 10, maxDistance: 500, ...changes.focus },
  } })
  await notifier.evaluate(() => {
    const channel = new BroadcastChannel('tunnel-viewport-interaction')
    channel.postMessage('refresh')
    channel.close()
  })
  return next
}

async function setupBoard(page, path = overview) {
  await openBoard(page, path, base)
  await expect(page.locator('.formal-part:not([data-state="ready"])')).toHaveCount(0)
  const canvas = canvasFor(page)
  await expect(canvas).toHaveAttribute('data-interaction-revision', String((await data(api)).revision))
  return canvas
}

async function clickPositions(canvas, entries) {
  const box = await canvas.boundingBox()
  const xy = await screenPositions(canvas, entries.map(row => row.position))
  return xy.map(({ x, y }) => ({ x: box.x + box.width * x, y: box.y + box.height * y }))
}
const clickAt = (page, { x, y }, options) => page.mouse.click(x, y, options)
const expectPick = (canvas, object, placementIds, fallback = null) =>
  expect.poll(() => selected(canvas)).toEqual({ object, placementIds, fallback })

test('AC-B2.1 默认 bundle 启动视口交互，模块与实包字节一致 @packed @smoke', async ({}, info) => {
  const plugin = await pluginState()
  expect(plugin.status).toBe('running')
  const snapshot = await data(api)
  expect(snapshot).toMatchObject({ revision: 1, config: { focus: { doubleClickMs: 500, transitionMs: 200 } },
    extensionModuleUrl: viewportInteractionModuleUrl })
  const scene = await readScene(base, 'layout-overview')
  expect(scene.viewportInteraction).toEqual({ revision: snapshot.revision, config: snapshot.config, containerConfigs: snapshot.containerConfigs, moduleUrl: viewportInteractionModuleUrl })
  const response = must(await call(base, viewportInteractionModuleUrl), 200, '浏览器模块')
  const bytes = await readTarEntry(context.tarballs.main.path, 'package/dist/web/viewport-interaction/viewport-extension.js')
  expect(response.headers.get('content-type')).toContain('application/javascript')
  expect(response.bytes.equals(bytes)).toBe(true)
  const geometries = scene.slots[0].geometries
  expect(geometries.some(row => row.placementId === seed.groundPlacement.id)).toBe(false)
  for (const [place, isDecorative] of [[seed.front, false], [seed.decoration, true]]) {
    expect(geometries.find(row => row.placementId === place.id)).toMatchObject({
      metaModelId: place.metaModelId, isDecorative, spaceId: place.spaceId,
    })
  }
  await record(info, '默认装配与元数据', { status: plugin.status, moduleUrl: viewportInteractionModuleUrl,
    moduleBytes: bytes.length, snapshot, geometry: geometries.map(({ placementId, metaModelId, isDecorative, spaceId }) =>
      ({ placementId, metaModelId, isDecorative, spaceId })) })
})

test('AC-B2.2–3 拾取过滤、三档画布描边、待归属回退与原地热更新 @packed @smoke @webgl', async ({ page }, info) => {
  const { rear, peer, across, front, decoration } = seed
  const board = await setupBoard(page)
  await markCanvases(page)
  const identity = await documentIdentity(page)
  const camera = await cameraState(board)
  const clear = await board.screenshot()
  const [overlap, decorativePoint, pendingPoint] = await clickPositions(board, [rear, decoration, pending])
  const settings = await page.context().newPage()
  await settings.goto(base + '/twin/plugins')
  await page.bringToFront()
  const rules = [ref('meta-model', front.metaModelId)]
  async function update(changes) {
    const next = await configure(settings, { rules, ...changes, focus: { enabled: false } })
    await expect(board).toHaveAttribute('data-interaction-revision', String(next.revision))
    expect(await cameraState(board)).toEqual(camera)
    await expect(board).toHaveAttribute('data-e2e-kept', 'yes')
    expect(await documentIdentity(page)).toEqual(identity)
  }

  await update({ mode: 'skip' })
  await clickAt(page, overlap)
  await expectPick(board, ref('placement', rear.id), [rear.id])
  await update({ mode: 'block' })
  await clickAt(page, overlap)
  await expectPick(board, null, [])
  await clickAt(page, decorativePoint)
  await expectPick(board, null, [])
  await expect.poll(async () => (await telemetry()).filter(row => row.event === 'pick-filtered').map(row => row.message))
    .toEqual(expect.arrayContaining([expect.stringContaining('穿透 1'), expect.stringContaining('阻断 1'), expect.stringContaining('装饰 1')]))

  const results = []
  for (const [kind, objectId, expected] of [
    ['placement', rear.id, [rear]], ['segment', rear.spaceId, [rear, peer]],
    ['tunnel', tunnel.id, [rear, peer, across, front]],
  ]) {
    await update({ selectionGranularity: kind })
    await clickAt(page, overlap)
    await expectPick(board, ref(kind, objectId), ids(expected))
    const shot = await board.screenshot()
    const [pixels] = await outlinePixels(page, clear, shot, [])
    expect(pixels).toBeGreaterThan(18)
    results.push({ ...(await selected(board)), pixels })
    await recordShot(info, kind, shot)
  }

  await clickAt(page, pendingPoint)
  await expectPick(board, ref('placement', pending.id), [pending.id], { requested: 'tunnel', reason: 'not-segment' })
  const fallback = await selected(board)
  await expect.poll(async () => (await telemetry()).some(row => row.event === 'selection-fallback' && row.message.includes('not-segment')))
    .toBe(true)

  // 显示在首格的容器覆盖与全局配置不同，兄弟格应保留自己的选择。
  const policy = await configure(settings, { rules, focus: { enabled: false } })
  const segment = await data(api + '/instances','POST',{ name: '分段策略',config: { ...policy.config,selectionGranularity: 'segment' } })
  await data(api + '/bindings/scene-s1','PUT',{ instanceId: segment.id,enabled: true,expectRevision: 0 })
  const firstSlot = await setupBoard(page, triple)
  const [slotCenter] = await clickPositions(firstSlot, [rear])
  await clickAt(page, slotCenter)
  await expectPick(firstSlot, ref('segment', rear.spaceId), ids([rear, peer]))
  for (const id of ['screen-b', 'screen-c']) await expectPick(canvasFor(page, id), null, [])
  await expect(page.locator('dialog:visible, [role="dialog"]:visible, [role="tooltip"]:visible, [popover]:visible')).toHaveCount(0)
  await record(info, '拾取、选中、像素与调试事件', { results, fallback, triple: await selected(firstSlot), telemetry: await telemetry() })
})

async function trackAnimation(canvas) {
  await canvas.evaluate(element => {
    let active = false
    element.e2eMotion = []
    new MutationObserver(() => {
      const running = element.dataset.cameraAnimating === 'true'
      if (running || active) element.e2eMotion.push({ running, at: performance.now(),
        position: JSON.parse(element.dataset.cameraPosition), target: JSON.parse(element.dataset.cameraTarget) })
      active = running
    }).observe(element, { attributeFilter: ['data-camera-animating', 'data-camera-position', 'data-camera-target'] })
  })
  return () => canvas.evaluate(element => element.e2eMotion)
}

test('AC-B2.4 固定预设下双击配对、限距、拖拽及真实工具打断 @packed @webgl', async ({ page, context: browserContext }, info) => {
  // Hold the real SSE command at the board until the real pointer gesture starts motion.
  // Opening the chat brings it forward, which normally finishes a hidden board's animation.
  await page.addInitScript(() => {
    const NativeEventSource = window.EventSource
    window.EventSource = class extends NativeEventSource {
      addEventListener(type, listener, options) {
        if (type !== 'request') return super.addEventListener(type, listener, options)
        super.addEventListener(type, async event => {
          if (JSON.parse(event.data).data.kind === 'operate') await window.startInterruptibleFocus()
          return listener.call(this, event)
        }, options)
      }
    }
  })
  const { front, rear, peer } = seed
  const config = await configureOnBoard(page, { focus: { enabled: true, maxDistance: 45 } })
  const board = canvasFor(page)
  const viewSelect = page.getByLabel('取景预设')
  await viewSelect.selectOption({ label: '总览' })
  const start = await cameraState(board)
  const [a, b] = await clickPositions(board, [front, peer])
  const samples = await trackAnimation(board)
  const beginPair = async point => {
    await clickAt(page, point)
    await clickAt(page, point)
  }
  async function resetCamera() {
    await viewSelect.selectOption({ label: '高位' })
    await viewSelect.selectOption({ label: '总览' })
  }

  await clickAt(page, a)
  await clickAt(page, b)
  await expectPick(board, ref('placement', peer.id), [peer.id])
  await clickAt(page, a)
  await page.waitForTimeout(config.config.focus.doubleClickMs + 60)
  await clickAt(page, a)
  await expectPick(board, ref('placement', front.id), [front.id])
  await page.waitForTimeout(config.config.focus.transitionMs + 40)
  expect(await samples()).toEqual([])

  await resetCamera()
  await clickAt(page, a)
  await page.mouse.move(a.x, a.y)
  await page.mouse.down()
  await page.mouse.move(a.x + 5, a.y)
  await page.mouse.move(a.x, a.y)
  await page.mouse.up()
  await clickAt(page, a)
  await expectPick(board, ref('placement', front.id), [front.id])
  await page.waitForTimeout(config.config.focus.transitionMs + 40)
  expect(await samples()).toEqual([])

  await resetCamera()
  await beginPair(a)
  await expect(board).not.toHaveAttribute('data-camera-animating', 'true')
  const landed = await cameraState(board)
  const frames = await samples()
  expect(frames.some(frame => frame.running && frame.position[2] < start.position[2] && frame.position[2] > landed.position[2])).toBe(true)
  expect(landed.target[0]).toBeCloseTo(0, 5)
  expect(landed.target[1]).toBeCloseTo(30, 5)
  expect(landed.target[2]).toBeCloseTo(55, 5)
  expect(landed.position[1] - landed.target[1]).toBeCloseTo(3, 5)
  expect(landed.position[2] - landed.target[2]).toBeCloseTo(165 / Math.hypot(165, 20) * 45, 5)

  // 给软件 WebGL 与真实 DSH 请求留足发送时间，默认 200ms 过渡已在上一步取样。
  const extended = await configure(page, { focus: { enabled: true, maxDistance: 45, transitionMs: 6000 } })
  await expect(board).toHaveAttribute('data-interaction-revision', String(extended.revision))
  await resetCamera()
  await beginPair(a)
  await expect(board).toHaveAttribute('data-camera-animating', 'true')
  const preDrag = await cameraState(board)
  await page.mouse.move(a.x, a.y)
  await page.mouse.down()
  await page.mouse.move(a.x + 70, a.y + 20, { steps: 4 })
  await page.mouse.up()
  await expect(board).not.toHaveAttribute('data-camera-animating', 'true')
  const dragged = await cameraState(board)
  expect(dragged).not.toEqual(preDrag)
  await expect.poll(async () => (await telemetry()).some(row => row.event === 'focus-interrupted' && row.message.includes('pointerdown'))).toBe(true)

  await resetCamera()
  await beginPair(a)
  await expect(board).toHaveAttribute('data-camera-animating', 'true')
  await page.mouse.wheel(0, 70)
  await expect(board).not.toHaveAttribute('data-camera-animating', 'true')
  await expect.poll(async () => (await telemetry()).some(row => row.event === 'focus-interrupted' && row.message.includes('wheel'))).toBe(true)

  await resetCamera()
  await beginPair(a)
  await expect(board).toHaveAttribute('data-camera-animating', 'true')
  await viewSelect.selectOption({ label: '高位' })
  await expect(board).not.toHaveAttribute('data-camera-animating', 'true')
  expect((await cameraState(board)).position[1]).toBeCloseTo(85, 5)
  await expect.poll(async () => (await telemetry()).some(row => row.event === 'focus-interrupted' && row.message.includes('camera-change'))).toBe(true)

  const chat = await browserContext.newPage()
  const send = await openAssemblyChat(chat, host)
  const receipts = observeAssemblyReceipts(browserContext)
  await resetCamera()
  await page.exposeFunction('startInterruptibleFocus', async () => {
    await page.bringToFront()
    await beginPair(a)
    await expect(board).toHaveAttribute('data-camera-animating', 'true')
  })
  const reply = await send('聚焦' + rear.name)
  expect(reply.tool).toBe('tw_assembly_view')
  expect(reply.result).toMatchObject({ status: 'applied', receipt: { result: { status: 'applied', action: 'focus',
    object: ref('placement', rear.id), placementIds: [rear.id], drawnPlacementIds: [rear.id] } } })
  await expect(board).not.toHaveAttribute('data-camera-animating', 'true')
  await expect.poll(async () => (await telemetry()).some(row => row.event === 'focus-interrupted' && row.message.includes('viewport-operation'))).toBe(true)
  expect(await cameraState(board)).toEqual(reply.result.receipt.result.camera)
  expect(receipts.some(row => row.id === reply.result.receipt.commandId)).toBe(true)
  await record(info, '双击运镜、拖拽与 tw_assembly_view 回执', { start, landed, frames, preDrag, dragged, reply, receipts, telemetry: await telemetry() })
})

async function configureOnBoard(page, options) {
  await openAssemblyBoard(page, base, overview, 'layout-overview')
  const snapshot = await configure(page, options)
  await expect(canvasFor(page)).toHaveAttribute('data-interaction-revision', String(snapshot.revision))
  return snapshot
}

test('AC-T8 无地形与远距弯曲下的工程实例按实际位置拾取、双击聚焦 @packed @webgl', async ({ page, context }, info) => {
  const { peer } = seed
  const [x, y, z] = peer.position
  // 实例锚点在 (65, 0, 0)。超过平直半径 16 米，下移 16² / (2 × 2) = 64 米，超过方柱全高 60 米。
  const shifted = [x, y - 64, z]
  const bend = { enabled: true, bendStart: 49, radius: 2, fadeStart: 500, fadeEnd: 1000 }
  const ground = [28, 0, -5]
  const extensionRequests = []
  page.on('request', request => {
    if (new URL(request.url()).pathname === terrainExtensionModuleUrl) extensionRequests.push(request.url())
  })
  const board = await setupBoard(page)
  const preset = page.getByLabel('取景预设')
  await expect(preset.locator('option:checked')).toHaveText('主体自动取景')
  const initial = await readScene(base, 'layout-overview')
  expect(initial.slots[0].terrain).toBeNull()
  expect(extensionRequests).toHaveLength(0)
  const { revision } = await configure(page, { focus: { enabled: true } })
  await expect(board).toHaveAttribute('data-interaction-revision', String(revision))

  const observations = []
  async function checkPlacement(view, position, miss) {
    await preset.selectOption({ label: view })
    const start = await cameraState(board)
    const [hitPoint, missPoint] = await clickPositions(board, [{ position }, { position: miss }])
    await clickAt(page, hitPoint)
    await expectPick(board, ref('placement', peer.id), [peer.id])
    await clickAt(page, missPoint)
    await expectPick(board, null, [])
    await page.mouse.dblclick(hitPoint.x, hitPoint.y)
    const center = [position[0], position[1] + 30, position[2]]
    await expect.poll(async () => (await cameraState(board)).target).toEqual(center.map(value => expect.closeTo(value, 5)))
    await expectPick(board, ref('placement', peer.id), [peer.id])
    observations.push({ view, start, hitPoint, missPoint, center, focused: await cameraState(board) })
  }
  await checkPlacement('总览', peer.position, shifted)

  const settings = await context.newPage()
  let modelId = null
  let instanceId = null
  let originalBinding
  let terrainEnabled = false
  const card = settings.locator('[data-plugin="terrain"]')
  try {
    await settings.goto(base + '/twin/plugins')
    await card.getByRole('button', { name: '启用 地形', exact: true }).click()
    terrainEnabled = true
    await expect(card.locator('.plugin-badge')).toHaveText('运行中')
    const model = await data(terrainApiPath + '/models', 'POST', { name: '视口拾取地形' })
    modelId = model.id
    const bytes = minimalGlb()
    const version = await data(`${terrainApiPath}/models/${model.id}/versions`, 'POST', {
      fileName: 'viewport-terrain.glb', fileSize: bytes.length, expectRevision: model.revision,
    })
    must(await call(base, version.uploadUrl, { method: 'PUT', body: bytes, type: 'model/gltf-binary' }), 200, '上传地形')
    const instance = await data(terrainApiPath + '/instances', 'POST', {
      name: '视口拾取地形实例', modelId: model.id, position: ground, rotation: [0, 0, 0], bend,
    })
    instanceId = instance.id
    const current = await data(terrainApiPath, 'GET')
    originalBinding = current.bindings.find(row => row.containerId === 'scene-s0')
    await data(terrainApiPath + '/containers/scene-s0', 'PUT', {
      enabled: true, instanceId,
      expectRevision: originalBinding?.revision ?? 0,
    })
    await page.bringToFront()
    await setupBoard(page)
    await expect(board).toHaveAttribute('data-first-frame-terrain', 'true')
    expect(extensionRequests.length).toBeGreaterThan(0)
    // 两个真实镜头分处旧目录的高度阈值两侧，远距实例在同一个世界坐标上。
    for (const view of ['总览', '高位']) await checkPlacement(view, shifted, peer.position)
    await preset.selectOption({ label: '总览' })
    const [groundPoint] = await clickPositions(board, [{ position: ground }])
    await clickAt(page, groundPoint)
    await expectPick(board, null, [])
    await record(info, '无地形及启用地形时的拾取与聚焦', { bend, ground, groundPoint, extensionRequests, observations })
  } finally {
    const cleanupErrors = []
    const runCleanup = async fn => { try { await fn() } catch (error) { cleanupErrors.push(error) } }
    if (terrainEnabled) {
      await runCleanup(async () => {
        const latest = await data(terrainApiPath, 'GET')
        const binding = latest.bindings.find(row => row.containerId === 'scene-s0')
        if (instanceId !== null && binding?.instanceId === instanceId) {
          const path = terrainApiPath + '/containers/scene-s0'
          if (originalBinding) {
            await data(path, 'PUT', {
              enabled: originalBinding.enabled, instanceId: originalBinding.instanceId, expectRevision: binding.revision,
            })
          } else {
            await data(path, 'DELETE', { expectRevision: binding.revision })
          }
        }
        const instance = latest.instances.find(row => row.id === instanceId)
        if (instance) {
          await data(`${terrainApiPath}/instances/${instance.id}`, 'DELETE', { expectRevision: instance.revision })
        }
        const model = latest.models.find(row => row.id === modelId)
        if (model) {
          await data(`${terrainApiPath}/models/${model.id}`, 'DELETE', { expectRevision: model.revision })
        }
      })
      await runCleanup(async () => {
        if (await card.getByRole('button', { name: '停用 地形', exact: true }).isVisible()) {
          settings.once('dialog', dialog => dialog.accept())
          await card.getByRole('button', { name: '停用 地形', exact: true }).click()
          await expect(card.locator('.plugin-badge')).toHaveText('已停用')
        }
      })
    }
    await runCleanup(() => settings.close())
    if (cleanupErrors.length) throw cleanupErrors[0]
  }
})

test('AC-B2.5 插件管理热停用，画布保持原位并恢复基础单击 @packed @smoke @webgl', async ({ page, monitor }, info) => {
  const { front, decoration } = seed
  const { revision } = await configureOnBoard(page, { rules: [ref('meta-model', front.metaModelId)], mode: 'block' })
  const board = canvasFor(page)
  const [overlap, decorativePoint] = await clickPositions(board, [front, decoration])
  await clickAt(page, overlap)
  await expectPick(board, null, [])
  await expect.poll(async () => (await telemetry()).some(row => row.event === 'pick-filtered' && row.message.includes('阻断 1'))).toBe(true)
  await expect(board).toHaveAttribute('data-interaction-revision', String(revision))
  await markCanvases(page)
  const camera = await cameraState(board)
  const identity = await documentIdentity(page)
  const settings = await page.context().newPage()
  await settings.goto(base + '/twin/plugins')
  const card = settings.locator('[data-plugin="viewport-interaction"]')
  await expect(card.locator('.plugin-badge')).toHaveText('运行中')
  settings.once('dialog', dialog => dialog.accept())
  // Hold the membership refresh so the watcher observes the real 404 first.
  const releaseLayout = Promise.withResolvers()
  await page.route('**/twin/api/formal-scene?layout=*', async route => {
    await releaseLayout.promise
    await route.continue()
  }, { times: 1 })
  monitor.expectStatus('GET', api, 404)
  try {
    await card.getByRole('button', { name: '停用 视口交互', exact: true }).click({ timeout: 8000 })
    await expect(card.locator('.plugin-badge')).toHaveText('已停用')
    // 运行态停用偏离启动装配态，卡片标出临时生效。
    await expect(card.locator('.plugin-ephemeral')).toBeVisible()
    await page.bringToFront()
    await expect(board).not.toHaveAttribute('data-interaction-revision', /.+/, { timeout: 18_000 })
  } finally { releaseLayout.resolve() }
  expect((await call(base, viewportInteractionModuleUrl)).status).toBe(404)
  expect(await readScene(base, 'layout-overview')).not.toHaveProperty('viewportInteraction')
  await clickAt(page, overlap)
  await clickAt(page, overlap)
  await expectPick(board, ref('placement', front.id), [front.id])
  await clickAt(page, decorativePoint)
  await expectPick(board, ref('placement', decoration.id), [decoration.id])
  expect(await cameraState(board)).toEqual(camera)
  expect(await documentIdentity(page)).toEqual(identity)
  await expect(board).toHaveAttribute('data-e2e-kept', 'yes')
  await expect(page.locator('dialog:visible, [role="dialog"]:visible, [role="tooltip"]:visible, [popover]:visible')).toHaveCount(0)
  await recordShot(info, '热停用后基础单击', await page.screenshot())
  await record(info, '停用后的正式大屏', { camera, identity, selection: await selected(board), plugin: await pluginState() })

  await openBoard(page, overview, base)
  await expect(board).not.toHaveAttribute('data-interaction-revision', /.+/)
  const [point] = await clickPositions(board, [front])
  await clickAt(page, point)
  await expectPick(board, ref('placement', front.id), [front.id])
})

const manager = '/twin/plugins'
const detailUrl = tab => `${manager}?plugin=viewport-interaction&tab=${tab}`
const viewportCard = page => page.locator('.plugin-card[data-plugin="viewport-interaction"]')
const configForm = page => page.locator('.viewport-config')
const configField = (scope, name) => scope.locator(`[name="${name}"]`)
const configChoice = (scope, name, value) => scope.locator(`[name="${name}"][value="${value}"]`)
const configRevision = page => configForm(page).locator('.viewport-config-revision')
const configFeedback = page => page.locator('[data-config-feedback]')

async function enterViewportDetail(page) {
  await viewportCard(page).getByRole('link', { name: '视口交互', exact: true }).click()
  await expect(page).toHaveURL(detailUrl('topology'))
  const detail = page.locator('#plugin-detail-view')
  await expect(detail.getByRole('heading', { level: 1, name: '视口交互', exact: true })).toBeVisible()
  return detail
}

async function openDetailTab(detail, name) {
  const tab = detail.getByRole('tab', { name, exact: true })
  await tab.click()
  await expect(tab).toHaveAttribute('aria-selected', 'true')
  const panel = detail.getByRole('tabpanel', { name, exact: true })
  await expect(panel).toBeVisible()
  return panel
}

async function enableViewportConfig(page, detail) {
  const state = detail.locator('#plugin-detail-state')
  await expect(state).toHaveText(/^(运行中|已停用)$/)
  if (await state.textContent() === '已停用') {
    await detail.getByRole('button', { name: '一键启用', exact: true }).click()
  }
  await expect(state).toHaveText('运行中')
  await expect(configRevision(page)).toHaveText(/^修订 \d+$/)
}

async function openViewportConfig(page) {
  await page.goto(manager)
  const detail = await enterViewportDetail(page)
  await openDetailTab(detail, '插件配置项')
  await enableViewportConfig(page, detail)
  return detail
}

test('AC-B3.1 停用卡片一键启用，专属双图可检查节点和打开大图 @packed @smoke', async ({ page, context }, info) => {
  await page.goto(manager)
  const card = viewportCard(page)
  const badge = card.locator('.plugin-badge')
  await expect(badge).toHaveText(/^(运行中|已停用)$/)
  if (await badge.textContent() === '运行中') {
    page.once('dialog', dialog => dialog.accept())
    await card.getByRole('button', { name: '停用 视口交互', exact: true }).click()
  }
  await expect(badge).toHaveText('已停用')
  const detail = await enterViewportDetail(page)
  const config = await openDetailTab(detail, '插件配置项')
  await expect(detail.locator('#plugin-detail-state')).toHaveText('已停用')
  await expect(detail.locator('#plugin-detail-toggle')).toHaveText('启用 视口交互')
  await expect(detail.locator('#plugin-detail-ephemeral')).toBeVisible()
  await expect(config.locator('#plugin-config-note')).toContainText('已停用')
  await expect(configForm(page)).toBeHidden()
  await expect(config.getByRole('button', { name: '一键启用', exact: true })).toBeEnabled()
  await enableViewportConfig(page, detail)
  // 恢复启动时的装配态后，卡片与详情不再标临时生效，详情按钮翻转为停用。
  await expect(viewportCard(page).locator('.plugin-ephemeral')).toBeHidden()
  await expect(detail.locator('#plugin-detail-ephemeral')).toBeHidden()
  await expect(detail.locator('#plugin-detail-toggle')).toHaveText('停用 视口交互')
  const { revision } = await data(defaultInstance)
  await expect(configRevision(page)).toContainText(`修订 ${revision}`)
  await expect(page).toHaveURL(detailUrl('config'))

  const diagrams = []
  for (const { tab, name, input, hub, output, label } of [
    { tab: 'topology', name: '架构拓扑', input: 'viewport-interaction-contract', hub: 'viewport-interaction',
      output: 'formal-scene', label: /视口交互/ },
    { tab: 'architecture', name: '功能架构图', input: 'curved-terrain', hub: 'skip-block',
      output: 'placement-match', label: /Skip\s*\/\s*Block/i },
  ]) {
    const panel = await openDetailTab(detail, name)
    const canvas = panel.getByRole('region', { name: `${name}画布` })
    const inspector = panel.getByRole('complementary', { name: '节点详情' })
    const node = (scope, id) => scope.locator(`[data-node-id="${id}"]`)
    const edgeIn = canvas.locator(`[data-from="${input}"][data-to="${hub}"]`)
    const edgeOut = canvas.locator(`[data-from="${hub}"][data-to="${output}"]`)
    await node(canvas, input).click()
    await expect(node(canvas, input)).toHaveAttribute('aria-pressed', 'true')
    await expect(edgeIn).toHaveAttribute('data-connected', '')
    await expect(edgeOut).not.toHaveAttribute('data-connected', '')
    const inputLabel = await inspector.locator('.plugin-node-name').innerText()
    await node(canvas, hub).focus()
    await page.keyboard.press('Enter')
    await expect(node(canvas, hub)).toHaveAttribute('aria-pressed', 'true')
    await expect(inspector.locator('.plugin-node-name')).toHaveText(label)
    await expect(inspector.locator('.plugin-node-upstream')).toContainText(inputLabel)
    await expect(edgeIn).toHaveAttribute('data-connected', '')
    await expect(edgeOut).toHaveAttribute('data-connected', '')

    const [large] = await Promise.all([
      context.waitForEvent('page'), panel.getByRole('link', { name: '新标签页查看大图' }).click(),
    ])
    await expect(large).toHaveURL(`${detailUrl(tab)}&diagram=large`)
    await expect(large.getByRole('tablist')).toBeHidden()
    await node(large, hub).click()
    await expect(node(large, hub)).toHaveAttribute('aria-pressed', 'true')
    await expect(large.locator('.plugin-node-name')).toHaveText(label)
    await expect(large.getByRole('link', { name: '返回插件详情' })).toHaveAttribute('href', detailUrl(tab))
    await recordShot(info, `viewport-interaction-${tab}-large`, await large.screenshot())
    diagrams.push({ tab, input, hub, output, node: await inspector.locator('.plugin-node-name').innerText() })
    await large.close()
  }
  await record(info, '专属图与停用配置引导', { revision, enabledFromConfig: true, diagrams })
})

const ruleRow = (page, kind, id) => configForm(page).locator(`tr[data-rule-key="${kind}:${id}"]`)
const frontRule = page => ruleRow(page, 'meta-model', seed.front.metaModelId)

async function addPickRule(page, { kind, id, name, excluded }) {
  const form = configForm(page)
  await configField(form, 'ruleKind').selectOption(kind)
  const ruleId = configField(form, 'ruleId')
  const option = ruleId.locator(`option[value="${id}"]`)
  await expect(option).toHaveCount(1)
  if (name) await expect(option).toContainText(name)
  if (excluded) await expect(ruleId.locator(`option[value="${excluded}"]`)).toHaveCount(0)
  await ruleId.selectOption(String(id))
  await form.getByRole('button', { name: '添加规则', exact: true }).click()
  await expect(ruleRow(page, kind, id)).toBeVisible()
}

const addFrontRule = page => addPickRule(page, { kind: 'meta-model', id: seed.front.metaModelId, name: seed.front.name,
  excluded: seed.decoration.metaModelId })

async function editInteractionConfig(page, mode, { enabled, ...focus }) {
  const form = configForm(page)
  await configChoice(form, 'mode', mode).check()
  await configChoice(form, 'selectionGranularity', 'tunnel').check()
  const remove = form.locator('tr[data-rule-key]').getByRole('button', { name: '删除', exact: true })
  for (let index = await remove.count(); index > 0; index--) await remove.last().click()
  await addFrontRule(page)

  await configField(form, 'focusEnabled').setChecked(enabled)
  for (const [field, value] of Object.entries(focus)) await configField(form, field).fill(String(value))

}

async function saveInteractionConfig(page, status = 200) {
  const [response] = await Promise.all([
    page.waitForResponse(response => response.url() === base + defaultInstance && response.request().method() === 'PUT'),
    configForm(page).getByRole('button', { name: '保存配置', exact: true }).click(),
  ])
  expect(response.status()).toBe(status)
  if (status === 409) {
    await expect(configFeedback(page)).toContainText('草稿已保留')
    return
  }
  const { data: snapshot } = await response.json()
  await expect(configFeedback(page)).toHaveText('配置已保存。')
  await expect(configRevision(page)).toContainText(`修订 ${snapshot.revision}`)
  return snapshot
}

async function watchOpenBoard(page, path, slots) {
  await setupBoard(page, path)
  await markCanvases(page)
  await page.evaluate(() => {
    const channel = new BroadcastChannel('tunnel-viewport-interaction')
    const { dataset } = document.documentElement
    const revisions = []
    channel.addEventListener('message', ({ data }) => {
      revisions.push(data?.revision)
      dataset.e2eConfigBroadcasts = JSON.stringify(revisions)
    })
  })
  const canvases = await Promise.all(slots.map(async slot => {
    const canvas = canvasFor(page, slot)
    return { slot, canvas, camera: await cameraState(canvas) }
  }))
  return { page, path, canvases, identity: await documentIdentity(page) }
}

async function expectHotConfig(boards, revisions) {
  await Promise.all(boards.map(async ({ page, canvases, identity }) => {
    await expect(page.locator('html')).toHaveAttribute('data-e2e-config-broadcasts', JSON.stringify(revisions))
    await Promise.all(canvases.map(async ({ canvas, camera }) => {
      await expect(canvas).toHaveAttribute('data-interaction-revision', String(revisions.at(-1)))
      await expect(canvas).toHaveAttribute('data-e2e-kept', 'yes')
      expect(await cameraState(canvas)).toEqual(camera)
    }))
    expect(await documentIdentity(page)).toEqual(identity)
  }))
}

test('AC-B3.2 提交配置与冲突草稿，已开大屏原地生效，Tab 4 查看并清理轨迹 @packed @webgl', async ({ page, context, monitor }, info) => {
  const global = await data(defaultInstance)
  const workPolicy = await data(api + '/instances','POST',{ name: '作业交互',config: { ...global.config,
    mode: 'skip',selectionGranularity: 'segment',rules: [ref('meta-model',seed.front.metaModelId)],
    focus: { ...global.config.focus,enabled: false } } })
  for (const [id,instanceId] of [['scene-s0','default'],['scene-s1',workPolicy.id]]) {
    const path = api + '/bindings/' + id
    const { binding } = await data(path)
    await data(path,'PUT',{ enabled: true,instanceId,expectRevision: binding?.revision ?? 0 })
  }
  const detail = await openViewportConfig(page)
  const stale = await context.newPage()
  await openViewportConfig(stale)
  const { revision } = await data(defaultInstance)
  await expect(configRevision(page)).toContainText(`修订 ${revision}`)
  await expect(configRevision(stale)).toContainText(`修订 ${revision}`)

  const focus = { enabled: true, doubleClickMs: 900, sizeFactor: 4.5, minDistance: 12, maxDistance: 70,
    fallbackDistance: 60, minHeightAbove: 6, transitionMs: 325 }
  const blockFocus = { ...focus, enabled: false }
  await editInteractionConfig(page, 'block', blockFocus)
  await editInteractionConfig(stale, 'skip', focus)

  const overviewPage = await context.newPage()
  const workPage = await context.newPage()
  const boards = [await watchOpenBoard(overviewPage, overview, ['screen-a']),
    await watchOpenBoard(workPage, triple, ['screen-a', 'screen-b', 'screen-c'])]
  const board = canvasFor(overviewPage)
  const work = canvasFor(workPage)
  const { rear, peer, across, front } = seed
  const [overlap, pendingPoint] = await clickPositions(board, [rear, pending])
  const [workOverlap] = await clickPositions(work, [rear])
  const configured = { selectionGranularity: 'tunnel', rules: [ref('meta-model', front.metaModelId)],
    containerOverrides: {} }

  await page.bringToFront()
  const blocking = await saveInteractionConfig(page)
  expect(blocking.revision).toBeGreaterThan(revision)
  expect(blocking.config).toEqual({ ...configured, mode: 'block', focus: blockFocus })
  await expectHotConfig(boards, [blocking.revision])

  await overviewPage.bringToFront()
  const fallback = { requested: 'tunnel', reason: 'not-segment' }
  await clickAt(overviewPage, pendingPoint)
  await expectPick(board, ref('placement', pending.id), [pending.id], fallback)
  await clickAt(overviewPage, overlap)
  await expectPick(board, null, [])

  await stale.bringToFront()
  monitor.expectStatus('PUT', defaultInstance, 409)
  await saveInteractionConfig(stale, 409)
  const draft = configForm(stale)
  await expect(configChoice(draft, 'mode', 'skip')).toBeChecked()
  await expect(configField(draft, 'focusEnabled')).toBeChecked()
  await expect(configField(draft, 'minHeightAbove')).toHaveValue(String(focus.minHeightAbove))
  await expect(frontRule(stale)).toBeVisible()
  expect(await data(api)).toMatchObject({ revision: blocking.revision, config: blocking.config })

  await stale.getByRole('button', { name: '刷新修订并保留草稿', exact: true }).click()
  await expect(configRevision(stale)).toContainText(`修订 ${blocking.revision}`)
  await expect(configChoice(draft, 'mode', 'skip')).toBeChecked()
  const skipping = await saveInteractionConfig(stale)
  expect(skipping.revision).toBe(blocking.revision + 1)
  expect(skipping.config).toEqual({ ...configured, mode: 'skip', focus })
  await expectHotConfig(boards, [blocking.revision, skipping.revision])

  await workPage.bringToFront()
  await clickAt(workPage, workOverlap)
  await clickAt(workPage, workOverlap)
  await expectPick(work, ref('segment', rear.spaceId), ids([rear, peer]))
  for (const slot of ['screen-b', 'screen-c']) await expectPick(canvasFor(workPage, slot), null, [])
  await overviewPage.bringToFront()
  await clickAt(overviewPage, overlap)
  await expectPick(board, ref('tunnel', tunnel.id), ids([rear, peer, across, front]))
  await clickAt(overviewPage, pendingPoint)
  await clickAt(overviewPage, pendingPoint)
  await expectPick(board, ref('placement', pending.id), [pending.id], fallback)
  const heldCamera = boards[0].canvases[0].camera
  await expect.poll(async () => (await cameraState(board)).target).not.toEqual(heldCamera.target)
  await expect(board).not.toHaveAttribute('data-camera-animating', 'true')
  const focused = await cameraState(board)
  expect(focused.position[1] - focused.target[1]).toBeCloseTo(focus.minHeightAbove, 5)
  expect(await cameraState(work)).toEqual(boards[1].canvases[0].camera)

  await page.bringToFront()
  const diagnostics = await openDetailTab(detail, '调试与故障诊断')
  const row = (event, container = 'scene-s0') => diagnostics.locator(
    `#plugin-events > li[data-event="${event}"][data-container-id="${container}"][data-slot-id="screen-a"]`)
  const levels = diagnostics.locator('#plugin-event-level')
  const debugFilter = row('pick-filtered')
  const hitEvent = row('pick-hit', 'scene-s1').filter({ hasText: `命中摆放 #${rear.id}，选中 segment #${rear.spaceId}。` }).first()
  const fallbackEvent = row('selection-fallback').filter({ hasText: `#${pending.id}` }).first()
  const focusEvent = row('double-click-focus').filter({ hasText: `placement #${pending.id}` })
  await expect(debugFilter.filter({ hasText: '阻断 1' })).toBeVisible()
  await expect(debugFilter.filter({ hasText: '穿透 1' })).toBeVisible()
  await expect(row('pick-filtered', 'scene-s1').first()).toBeVisible()
  await expect(hitEvent).toBeVisible()
  await expect(fallbackEvent).toContainText('not-segment')
  await expect(focusEvent).toBeVisible()
  await recordShot(info, 'viewport-interaction-live-events', await page.screenshot())

  await levels.selectOption('debug')
  await expect(hitEvent).toBeVisible()
  await expect(focusEvent).toBeVisible()
  await expect(fallbackEvent).toBeHidden()
  await levels.selectOption('warn')
  await expect(fallbackEvent).toBeVisible()
  await expect(hitEvent).toBeHidden()
  await expect(focusEvent).toBeHidden()
  await levels.selectOption('')
  await diagnostics.locator('#plugin-diagnostic-clear').click()
  await expect(diagnostics.locator('#plugin-events-feedback')).toHaveText('调试事件已清空。')
  await expect(diagnostics.locator('#plugin-events > li')).toHaveCount(0)
  expect(await telemetry()).toEqual([])

  await record(info, '配置保存、冲突、广播镜头与调试回执', { revisions: [revision, blocking.revision, skipping.revision],
    conflict: 409, config: skipping.config, boards: boards.map(({ path, canvases }) => ({ path,
      canvases: canvases.map(({ slot, camera }) => ({ slot, camera })) })), focused, levels: ['debug', 'warn'], cleared: true })
})

const measureConfig = page => page.evaluate(() => {
  const form = document.querySelector('.viewport-config, form')
  const columns = selector => getComputedStyle(form.querySelector(selector)).gridTemplateColumns.split(' ').length
  const overrides = form.querySelectorAll('.container-table').length
  const footer = form.querySelector('.form-footer')
  const save = footer.querySelector('button[type="submit"]').getBoundingClientRect()
  const footerBox = footer.getBoundingClientRect()
  const formBox = form.getBoundingClientRect()
  return {
    width: innerWidth, height: innerHeight, overflow: document.documentElement.scrollWidth - innerWidth,
    formWidth: formBox.width, formTop: formBox.top,
    globalColumns: columns('.global-fields'), configColumns: columns('.configuration-columns'),
    focusColumns: columns('.focus-fields'), focusInputs: form.querySelectorAll('.focus-fields input[type="number"]').length,
    overrides,
    saveHeight: save.height, saveInFooter: save.left >= footerBox.left && save.right <= footerBox.right && save.bottom <= footerBox.bottom,
  }
})

test('AC-B3.3 配置表单与 Open Design 同尺寸对照 @packed @smoke', async ({ page, context }, info) => {
  const draftPath = '/__e2e__/viewport-interaction-config-prototype/'
  const draftDir = new URL('../../docs/explanation/design/viewport-interaction-config-prototype/', import.meta.url)
  await context.route('**' + draftPath + '*', route => {
    const name = new URL(route.request().url()).pathname.split('/').at(-1)
    const types = { 'viewport-interaction-config.html': 'text/html', 'viewport-interaction-config.css': 'text/css' }
    if (!Object.hasOwn(types, name)) return route.abort()
    return route.fulfill({ path: fileURLToPath(new URL(name, draftDir)), contentType: types[name] + '; charset=utf-8' })
  })
  const draft = await context.newPage()
  const measurements = []
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    await Promise.all([page.setViewportSize(viewport), draft.setViewportSize(viewport)])
    await Promise.all([openViewportConfig(page), draft.goto(draftPath + 'viewport-interaction-config.html')])
    await Promise.all([settle(page), settle(draft)])
    await Promise.all([page, draft].map(target => expect(target.locator('.global-fields')).toHaveCSS('display', 'grid')))
    await Promise.all([page, draft].map(target => target.evaluate(() => scrollTo(0, 0))))
    const narrow = viewport.width === 390
    const [actual, prototype] = await Promise.all([measureConfig(page), measureConfig(draft)])
    measurements.push({ viewport, actual, prototype })
    for (const metrics of [actual, prototype]) {
      expect(metrics).toMatchObject({ ...viewport, overflow: 0, globalColumns: narrow ? 1 : 2, configColumns: narrow ? 1 : 2,
        focusColumns: narrow ? 2 : 4, focusInputs: 7, overrides: 0, saveInFooter: true })
      expect(metrics.formTop).toBeGreaterThanOrEqual(0)
      expect(metrics.formTop).toBeLessThan(viewport.height)
      expect(metrics.saveHeight).toBeGreaterThanOrEqual(narrow ? 44 : 32)
    }
    expect(Math.abs(actual.formWidth - prototype.formWidth)).toBeLessThanOrEqual(viewport.width * .1)
    for (const [target, label] of [[draft, 'open-design'], [page, 'packed']]) {
      await target.evaluate(() => scrollTo(0, 0))
      await target.mouse.move(0, 0)
      await recordShot(info, `viewport-config-${label}-${viewport.width}`, await target.screenshot())
      await target.locator('.config-heading').evaluate(element => element.scrollIntoView({ block: 'start' }))
      await recordShot(info, `viewport-config-${label}-form-${viewport.width}`, await target.screenshot())

    }
  }
  await record(info, 'Open Design 与实包配置表单度量', measurements)
})

test('AC-B3.4 资产候选、离线编辑和恢复默认配置 @packed', async ({ page, monitor }, info) => {
  const detail = await openViewportConfig(page)
  const { rear, decoration } = seed
  if (await frontRule(page).count() === 0) await addFrontRule(page)
  await addPickRule(page, { kind: 'model', id: rear.modelId })
  await addPickRule(page, { kind: 'placement', id: rear.id, name: rear.name, excluded: decoration.id })
  const online = await saveInteractionConfig(page)
  expect(online.config.rules).toEqual(expect.arrayContaining([ref('meta-model', seed.front.metaModelId),
    ref('model', rear.modelId), ref('placement', rear.id)]))
  await detail.getByRole('link', { name: '返回插件列表' }).click()
  const assets = page.locator('.plugin-card[data-plugin="assets"]')
  await expect(assets.locator('.plugin-badge')).toHaveText('运行中')
  page.once('dialog', dialog => dialog.accept())
  await assets.getByRole('button', { name: '停用 资产与空间管理', exact: true }).click()
  await expect(assets.locator('.plugin-badge')).toHaveText('已停用')

  // 资产插件停用后正式容器目录离线，实例壳加载孤儿摘要会得到 503 并静默降级。
  monitor.expectStatus('GET', api + '/orphans', 503)
  await enterViewportDetail(page)
  await openDetailTab(detail, '插件配置项')
  await expect(detail.locator('#plugin-detail-state')).toHaveText('运行中')
  await expect(configForm(page)).toContainText('资产插件离线')
  await expect(frontRule(page)).toContainText(`#${seed.front.metaModelId}`)
  await frontRule(page).getByRole('button', { name: '删除', exact: true }).click()
  const saved = await saveInteractionConfig(page)
  expect(saved.config.rules).not.toContainEqual(ref('meta-model', seed.front.metaModelId))
  expect(saved.config.rules).toEqual(expect.arrayContaining([ref('model', rear.modelId), ref('placement', rear.id)]))
  await detail.getByRole('link', { name: '返回插件列表' }).click()
  await assets.getByRole('button', { name: '启用 资产与空间管理', exact: true }).click()
  await expect(assets.locator('.plugin-badge')).toHaveText('运行中')

  await enterViewportDetail(page)
  await openDetailTab(detail, '插件配置项')
  await expect(configRevision(page)).toHaveText(`修订 ${saved.revision}`)
  page.once('dialog', dialog => dialog.accept())
  const [response] = await Promise.all([
    page.waitForResponse(response => response.url() === base + defaultInstance && response.request().method() === 'PUT'),
    configForm(page).getByRole('button', { name: '恢复默认', exact: true }).click(),
  ])
  expect(response.status()).toBe(200)
  await expect(configFeedback(page)).toHaveText('已恢复默认配置。')
  await expect(configRevision(page)).toHaveText(`修订 ${saved.revision + 1}`)
  const reset = await data(api)
  expect(reset).toMatchObject({ revision: saved.revision + 1, config: {
    mode: 'skip', selectionGranularity: 'placement', rules: [], containerOverrides: {},
    focus: { enabled: true, doubleClickMs: 500, sizeFactor: 3, minDistance: 10, maxDistance: 500,
      fallbackDistance: 100, minHeightAbove: 3, transitionMs: 200 },
  } })
  await record(info, '候选规则、离线删除与恢复默认', { revisions: [online.revision, saved.revision, reset.revision],
    kinds: online.config.rules.map(({ kind }) => kind), config: reset.config, assetPluginRestarted: true })
})

test('交互插槽换绑与停用在已开大屏保留镜头和画布 @packed @webgl', async ({ page, context }) => {
  const canvas = await setupBoard(page)
  const camera = await cameraState(canvas)
  const document = await documentIdentity(page)
  await markCanvases(page)
  const source = await data(defaultInstance)
  const instance = await data(defaultInstance + '/copy', 'POST', { name: '现场交互', expectRevision: source.revision })
  const settings = await context.newPage()
  await settings.goto(base + '/twin/scene-containers')
  await settings.locator('#container-filter').fill('scene-s0')
  await settings.locator('#container-list button').click()
  await settings.locator('#tabs').getByRole('button', { name: '视口交互' }).click()
  const panel = settings.locator('#plugin-panel')
  await panel.getByLabel('逻辑实例').selectOption({ label: instance.name })
  await panel.getByLabel('启用').check()
  async function saveBinding() {
    const [saved] = await Promise.all([
      settings.waitForResponse(response => response.url() === base + api + '/bindings/scene-s0' && response.request().method() === 'PUT'),
      panel.getByRole('button', { name: '保存绑定' }).click(),
    ])
    expect(saved.status()).toBe(200)
    return (await saved.json()).data
  }
  const binding = await saveBinding()
  await expect(canvas).toHaveAttribute('data-interaction-revision', String(binding.revision), { timeout: 8000 })
  await panel.getByLabel('启用').uncheck()
  await saveBinding()
  await expect(canvas).not.toHaveAttribute('data-interaction-revision', /.+/, { timeout: 8000 })
  expect(await cameraState(canvas)).toEqual(camera)
  expect(await documentIdentity(page)).toEqual(document)
  await expect(canvas).toHaveAttribute('data-e2e-kept', 'yes')
})

test('重命名交互实例更新修订并保留未提交的策略 @packed', async ({ page }) => {
  const row = await data(api + '/instances', 'POST', { name: '待重命名交互' })
  const path = api + '/instances/' + row.id
  await page.goto(detailUrl('config'))
  await page.getByLabel('选择实例').selectOption(row.id)
  const mode = configChoice(configForm(page), 'mode', 'block')
  await mode.check()
  await page.getByLabel('实例名称').fill('已重命名交互')
  await page.getByRole('button', { name: '重命名' }).click()
  await expect(page.getByLabel('选择实例').locator('option:checked')).toHaveText('已重命名交互')
  const renamed = await data(path)
  expect(renamed.config.mode).toBe('skip')
  await expect(configRevision(page)).toHaveText(`修订 ${renamed.revision}`)
  await expect(mode).toBeChecked()
  await configForm(page).getByRole('button', { name: '保存配置', exact: true }).click()
  await expect(configFeedback(page)).toHaveText('配置已保存。')
  expect((await data(path)).config.mode).toBe('block')
})
