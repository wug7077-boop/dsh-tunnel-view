// AC-B2：默认 bundle、真实 WebGL 点击、聚焦运镜与工具打断、插件管理热停用。
import { viewportInteractionModuleUrl, viewportInteractionPath } from 'dsh-tunnel-view/viewport-interaction-contract'
import { expect, record, recordShot, test } from '../harness/assertions.mjs'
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
const ref = (kind, id) => ({ kind, id })
const ids = entries => entries.map(row => row.id).sort((a, b) => a - b)
const world = position => ({ kind: 'world', position, rotation: [0, 0, 0] })
const { initialCamera, pending, terrain } = viewportFixture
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
  const { revision, config } = await data(api)
  const next = await data(api, 'PUT', { expectRevision: revision, config: {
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
  expect(scene.viewportInteraction).toEqual({ revision: snapshot.revision, config: snapshot.config, moduleUrl: viewportInteractionModuleUrl })
  const response = must(await call(base, viewportInteractionModuleUrl), 200, '浏览器模块')
  const bytes = await readTarEntry(context.tarballs.main.path, 'package/dist/web/viewport-extension.js')
  expect(response.headers.get('content-type')).toContain('application/javascript')
  expect(response.bytes.equals(bytes)).toBe(true)
  const geometries = scene.slots[0].geometries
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
  const { rear, peer, across, front, decoration, groundPlacement } = seed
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
    ['tunnel', tunnel.id, [rear, peer, across, front, groundPlacement]],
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
  await configure(settings, { rules, containerOverrides: { 'scene-s1': { selectionGranularity: 'segment' } }, focus: { enabled: false } })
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

test('AC-B2.4 双击配对、近侧抬升与限距、弯曲校正、拖拽及真实工具打断 @packed @webgl', async ({ page, context: browserContext }, info) => {
  const { front, rear, peer } = seed
  const config = await configureOnBoard(page, { focus: { enabled: true, maxDistance: 45 } })
  const board = canvasFor(page)
  const start = await cameraState(board)
  const [a, b] = await clickPositions(board, [front, peer])
  const samples = await trackAnimation(board)
  const beginPair = async point => {
    await clickAt(page, point)
    await clickAt(page, point)
  }
  const viewSelect = page.getByLabel('取景预设')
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
  await expect(board).toHaveAttribute('data-terrain-bend', 'true')
  await expect(board).not.toHaveAttribute('data-camera-animating', 'true')
  const landed = await cameraState(board)
  const frames = await samples()
  expect(frames.some(frame => frame.running && frame.position[2] < start.position[2] && frame.position[2] > landed.position[2])).toBe(true)
  const y = 30 - (115 ** 2 + 15 ** 2 + 85 ** 2) / (4 * terrain.radius)
  expect(landed.target[0]).toBeCloseTo(0, 5)
  expect(landed.target[1]).toBeCloseTo(y, 5)
  expect(landed.target[2]).toBeCloseTo(55, 5)
  expect(landed.position[1] - landed.target[1]).toBeCloseTo(3, 5)
  expect(landed.position[2] - landed.target[2]).toBeCloseTo(165 / Math.hypot(165, y - 10) * 45, 5)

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
  await page.bringToFront()
  await resetCamera()
  await beginPair(a)
  await expect(board).toHaveAttribute('data-camera-animating', 'true')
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
  monitor.expectStatus('GET', api, 404)
  await card.getByRole('button', { name: '停用 视口交互', exact: true }).click({ timeout: 8000 })
  await expect(card.locator('.plugin-badge')).toHaveText('已停用')
  // 不发配置广播，前台轮询或恢复可见时的读取须检测到真实 404。
  await page.bringToFront()
  await expect(board).not.toHaveAttribute('data-interaction-revision', /.+/, { timeout: 18_000 })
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
