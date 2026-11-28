// 06 正式大屏：空目录提示、最小模型首帧、切换视角、空间绑定同步与 Assembly 视口操作。
import { expect, pixelDiff, record, recordShot, test } from '../harness/assertions.mjs'
import { EMPTY_MESSAGE, documentIdentity, markCanvases, openBoard, readParts } from '../harness/boards.mjs'
import { bindSpaces, call, clearPlacements, ensureModel, lineSnapshot, must, readBindings } from '../harness/seed-minimal.mjs'
import { runContext } from '../harness/run-context.mjs'
import { formalViewportModuleUrl } from 'dsh-tunnel-view/formal-scene-contract'

const bindingPath = '/twin/api/formal-scene/containers'
const leaf = path => path.split('/').pop()
// 空目录时画布上的相机位置；切换视角后它应改写。
const cameraOf = page => page.locator('.formal-part canvas').first().evaluate(canvas => canvas.dataset.cameraPosition)

let base

test.beforeAll(async () => {
  base = (await runContext()).hosts.a.origin
  // 先回到没有可绘模型的空目录。
  await clearPlacements(base)
})

test('空目录：总览与三屏都显示无可绘模型 @packed', async ({ page }, testInfo) => {
  for (const path of ['/twin/scene-overview', '/twin/scene-triple']) {
    expect((await openBoard(page, path)).status()).toBe(200)
    const parts = await readParts(page)
    await recordShot(testInfo, `empty-${leaf(path)}`, await page.screenshot())
    expect(parts.map(part => [part.container, part.state, part.error, part.context]), path)
      .toEqual(parts.map(part => [part.container, 'error', EMPTY_MESSAGE, null]))
    expect(parts.length, path).toBeGreaterThan(0)
  }
})

test('发布并绑定最小模型后，s0 与 s1 以 WebGL2 就绪且三角形数大于零 @packed @smoke @webgl', async ({ page }, testInfo) => {
  const { model, placement } = await ensureModel(base)
  const parts = []
  for (const [path, container] of [['/twin/scene-overview', 'scene-s0'], ['/twin/scene-triple', 'scene-s1']]) {
    await openBoard(page, path)
    const slot = page.locator(`.formal-part[data-container="${container}"]`)
    await expect(slot).toHaveAttribute('data-state', 'ready', { timeout: 60_000 })
    parts.push({ path, ...((await readParts(page)).find(part => part.container === container)) })
    await recordShot(testInfo, `ready-${leaf(path)}`, await page.screenshot())
  }
  await record(testInfo, '分格状态', { model: { id: model.id, name: model.name }, placement: { id: placement.id, spaceId: placement.spaceId }, parts })
  for (const part of parts) {
    expect(part.context, part.path).toBe('webgl2')
    expect(part.contextLost, part.path).toBe(false)
    expect(Number(part.metrics.triangles), part.path).toBeGreaterThan(0)
    expect(Number(part.metrics.mountedCount), part.path).toBe(1)
  }
})

test('切换视角在原画布出现可观察的画面变化 @packed @webgl', async ({ page, browser }, testInfo) => {
  // 前面的用例失败后 Playwright 会换新的工作进程，beforeAll 随之重跑并清空摆放，所以这里自己备好模型。
  await ensureModel(base)
  await openBoard(page, '/twin/scene-overview')
  await expect(page.locator('.formal-part[data-container="scene-s0"]')).toHaveAttribute('data-state', 'ready', { timeout: 60_000 })
  await markCanvases(page)
  const identity = await documentIdentity(page)
  const select = page.locator('#formal-camera-controls select').first()
  const options = await select.locator('option').allTextContents()
  expect(options.length).toBeGreaterThan(1)
  const current = Number(await select.inputValue())
  const next = (current + 1) % options.length
  const camera = await cameraOf(page)
  // 只比较原画布范围内的画面：画布外的控件（下拉框自己就会变）变了，不能算作画布内容变了。画布没有可见范围就无从比较。
  const canvas = page.locator('.formal-part canvas').first()
  const box = await canvas.boundingBox()
  expect(box, '总览画布在页面里应有可见范围').not.toBeNull()
  const before = await page.screenshot({ clip: box })
  await recordShot(testInfo, 'camera-before', await page.screenshot())
  await select.selectOption({ index: next })
  await page.waitForFunction(previous => document.querySelector('.formal-part canvas').dataset.cameraPosition !== previous, camera)
  await page.waitForTimeout(1500)
  // 画布的位置和尺寸没变，前后两张画布截图才逐像素可比。
  expect(await canvas.boundingBox()).toEqual(box)
  const after = await page.screenshot({ clip: box })
  await recordShot(testInfo, `camera-${leaf(options[next])}`, await page.screenshot())
  await recordShot(testInfo, 'canvas-before', before)
  await recordShot(testInfo, `canvas-${leaf(options[next])}`, after)
  const part = (await readParts(page))[0]
  const diff = await pixelDiff(browser, before, after)
  await record(testInfo, '切换视角', { from: options[current], to: options[next], canvas: box, diff, part })
  expect(Number(await select.inputValue())).toBe(next)
  expect(Number(part.metrics.triangles)).toBeGreaterThan(0)
  expect(await documentIdentity(page)).toEqual(identity)
  expect(part.kept).toBe(true)
  expect(part.state).toBe('ready')
  expect(diff.count).toBeGreaterThan(100)
})

test('在场景容器页更新空间绑定后，已打开的三屏 s2 就绪 @packed @webgl', async ({ page }, testInfo) => {
  const { placement } = await ensureModel(base)
  await openBoard(page, '/twin/scene-triple')
  const identity = await documentIdentity(page)
  const slot = page.locator('.formal-part[data-container="scene-s2"]')
  await expect(slot).toHaveAttribute('data-state', 'error')
  // 绑定在场景容器页保存，保存通知经浏览器广播到已打开的大屏。
  const settings = await page.context().newPage()
  await settings.goto(base + '/twin/scene-containers?container=scene-s2')
  const nodes = settings.getByLabel('空间节点')
  const save = async value => {
    const pending = settings.waitForResponse(response =>
      response.url() === base + bindingPath && response.request().method() === 'POST')
    await nodes.selectOption(value)
    await settings.getByRole('button', { name: '保存空间绑定' }).click()
    return pending
  }
  expect((await save(String(placement.spaceId))).status()).toBe(200)
  await expect(settings.getByText('已保存空间绑定。可打开对应正式场景查看。')).toBeVisible()
  await expect(slot).toHaveAttribute('data-state', 'ready', { timeout: 60_000 })
  const bound = (await readParts(page)).find(part => part.container === 'scene-s2')
  await recordShot(testInfo, 'triple-s2-bound', await page.screenshot())
  // 还原为原始空间范围，已打开的三屏随之回到空目录提示。
  expect((await save('')).status()).toBe(200)
  await expect(slot).toHaveAttribute('data-state', 'error', { timeout: 60_000 })
  await record(testInfo, '空间绑定同步', { spaceId: placement.spaceId, bound, restored: (await readParts(page)).find(part => part.container === 'scene-s2') })
  expect(await documentIdentity(page)).toEqual(identity)
  expect(bound.context).toBe('webgl2')
  expect(Number(bound.metrics.triangles)).toBeGreaterThan(0)
  expect(Number(bound.metrics.mountedCount)).toBe(1)
})

const placementPath = '/twin/api/spaces/placements'
const ref = (kind, id) => ({ kind, id })
const canvasFor = (page, slotId) => page.locator(`.formal-part[data-slot="${slotId}"] canvas`)
const canvasState = canvas => canvas.evaluate(({ dataset }) => ({
  camera: { position: JSON.parse(dataset.cameraPosition), target: JSON.parse(dataset.cameraTarget) },
  selected: JSON.parse(dataset.selectedPlacementIds ?? '[]'),
}))
const operate = (page, layoutId, slotId, action, object) => page.evaluate(async ({ path, command }) => {
  const { operateFormalViewport } = await import(path)
  return operateFormalViewport(command)
}, { path: formalViewportModuleUrl, command: { viewport: { layoutId, slotId }, action, object } })

// 用已知 GLB 的中心和浏览器记下的相机位姿确定每次摆放所在的像素区域。
const screenPositions = (canvas, positions) => canvas.evaluate(async (element, { threeUrl, positions }) => {
  const { PerspectiveCamera, Vector3 } = await import(threeUrl)
  const { cameraPosition, cameraTarget, verticalFov, aspect } = element.dataset
  const camera = new PerspectiveCamera(Number(verticalFov), Number(aspect))
  camera.position.fromArray(JSON.parse(cameraPosition))
  camera.lookAt(new Vector3().fromArray(JSON.parse(cameraTarget)))
  camera.updateMatrixWorld()
  return positions.map(([x, y, z]) => {
    const point = new Vector3(x, y + 30, z).project(camera)
    return { x: (1 + point.x) / 2, y: (1 - point.y) / 2 }
  })
}, { positions, threeUrl: '/twin/formal-scene/assets/three.module.min.js' })

// 统计实际画布新增的青色像素，只接受颜色接近旧描边且确与无选中画面不同的像素。
const outlinePixels = (page, before, after, cuts) => page.evaluate(async ({ a, b, cuts }) => {
  const read = async encoded => {
    const png = new Blob([Uint8Array.from(atob(encoded), char => char.charCodeAt(0))], { type: 'image/png' })
    const bitmap = await createImageBitmap(png)
    const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d')
    context.drawImage(bitmap, 0, 0)
    bitmap.close()
    return context.getImageData(0, 0, context.canvas.width, context.canvas.height)
  }
  const [initial, next] = await Promise.all([read(a), read(b)])
  if (initial.width !== next.width || initial.height !== next.height) throw new Error('画布尺寸不同。')
  const counts = Array(cuts.length + 1).fill(0)
  for (let i = 0; i < next.data.length; i += 4) {
    const red = next.data[i], green = next.data[i + 1], blue = next.data[i + 2]
    if (red > 120 || green < 167 || blue < 219 || blue - green < 25) continue
    if (initial.data[i] === red && initial.data[i + 1] === green && initial.data[i + 2] === blue) continue
    const x = (i / 4 % next.width) / next.width
    counts[cuts.filter(cut => x >= cut).length]++
  }
  return counts
}, { a: before.toString('base64'), b: after.toString('base64'), cuts })

async function checkPixels(page, canvas, clear, cuts, visible, label) {
  const shot = await canvas.screenshot()
  const pixels = await outlinePixels(page, clear, shot, cuts)
  for (const [i, shown] of visible.entries()) {
    if (shown) expect(pixels[i], `${label} 区域 ${i}`).toBeGreaterThan(18)
    else expect(pixels[i], `${label} 区域 ${i}`).toBe(0)
  }
  return { shot, pixels }
}

test('AC3：全线与作业三屏按摆放描边、换选、清除并在指定格聚焦 @packed @webgl', async ({ page, browser }, testInfo) => {
  const { model, placement: first } = await ensureModel(base)
  const [segment, otherSegment] = lineSnapshot().segments.map(row => row.tagId)
  const original = (await readBindings(base)).containers
  const created = []
  const rebound = []
  const evidence = {}

  async function place(spaceId, name, position, rotation) {
    const saved = must(await call(base, placementPath, { method: 'POST', body: {
      name, modelId: model.id, spaceId, anchor: { kind: 'world', position, rotation },
    } }), 200, '创建测试摆放').body.data
    created.push(saved)
    return saved
  }

  try {
    const second = await place(segment, '同段第二次摆放', [214, 70, 270], [0, Math.PI / 4, 0])
    const other = await place(otherSegment, '另一段摆放', [-36, 70, 338], [0, 0, 0])
    const members = [first.id, second.id]
    const target = ref('segment', segment)
    const positions = [other, first, second].map(row => row.positioning.position)
    for (const [id, ids] of [
      ['scene-s0', [segment, otherSegment]], ['scene-s1', [segment]],
      ['scene-s2', [segment, otherSegment]], ['scene-s3', [otherSegment]],
    ]) {
      must(await bindSpaces(base, id, ids), 200, '绑定 ' + id)
      rebound.push(id)
    }

    await openBoard(page, '/twin/scene-overview')
    await page.getByLabel('取景预设').selectOption({ label: '恩上大桥' })
    const overview = canvasFor(page, 'screen-a')
    const overviewInitial = await canvasState(overview)
    const overviewClear = await overview.screenshot()
    const [left, middle, right] = await screenPositions(overview, positions)
    expect(left.x).toBeLessThan(middle.x)
    expect(middle.x).toBeLessThan(right.x)
    const cuts = [(left.x + middle.x) / 2, (middle.x + right.x) / 2]
    const reviewOverview = async (action, object, ids, label, visible) => {
      const receipt = await operate(page, 'layout-overview', 'screen-a', action, object)
      expect(receipt).toMatchObject({ status: 'applied', containerId: 'scene-s0', placementIds: ids,
        drawnPlacementIds: ids, camera: overviewInitial.camera })
      const { shot, pixels } = await checkPixels(page, overview, overviewClear, cuts, visible, label)
      await recordShot(testInfo, '全线-' + label, shot)
      return { receipt, pixels }
    }
    evidence.segment = await reviewOverview('select', target, members, '段成员', [false, true, true])
    evidence.first = await reviewOverview('select', ref('placement', first.id), [first.id], '第一次摆放', [false, true, false])
    evidence.second = await reviewOverview('select', ref('placement', second.id), [second.id], '第二次摆放', [false, false, true])
    evidence.cleared = await reviewOverview('clear', undefined, [], '清除', [false, false, false])

    // 原生拾取沿用同一摆放身份，点击空白清除时镜头也保持原位。
    const box = await overview.boundingBox()
    await overview.click({ position: { x: box.width * middle.x, y: box.height * middle.y } })
    await expect(overview).toHaveAttribute('data-selected-placement-ids', JSON.stringify([first.id]))
    await expect(page.locator('.formal-part')).toHaveAttribute('data-picked-placement', String(first.id))
    await overview.click({ position: { x: 20, y: 20 } })
    await expect(overview).toHaveAttribute('data-selected-placement-ids', '[]')
    expect((await canvasState(overview)).camera).toEqual(overviewInitial.camera)

    await openBoard(page, '/twin/scene-triple')
    const [leftSlot, middleSlot, rightSlot] = ['screen-a', 'screen-b', 'screen-c'].map(id => canvasFor(page, id))
    expect((await readParts(page)).map(part => [part.state, part.context])).toEqual(Array(3).fill(['ready', 'webgl2']))
    const triple = (slot, action, object) => operate(page, 'layout-work', slot, action, object)
    expect((await triple('screen-a', 'select', ref('placement', first.id))).status).toBe('applied')
    expect((await triple('screen-c', 'select', ref('placement', other.id))).status).toBe('applied')
    const siblingStates = await Promise.all([leftSlot, rightSlot].map(canvasState))
    const leftBefore = await leftSlot.screenshot()
    const rightBefore = await rightSlot.screenshot()
    const middleBefore = await canvasState(middleSlot)
    const middleClear = await middleSlot.screenshot()
    const [slotLeft, slotMiddle, slotRight] = await screenPositions(middleSlot, positions)
    expect(slotLeft.x).toBeLessThan(slotMiddle.x)
    expect(slotMiddle.x).toBeLessThan(slotRight.x)
    const slotCuts = [(slotLeft.x + slotMiddle.x) / 2, (slotMiddle.x + slotRight.x) / 2]
    const tripleSelections = []
    for (const [action, object, ids, visible, label] of [
      ['select', ref('placement', first.id), [first.id], [false, true, false], '第一次摆放'],
      ['select', ref('placement', second.id), [second.id], [false, false, true], '第二次摆放'],
      ['clear', undefined, [], [false, false, false], '清除'],
    ]) {
      const receipt = await triple('screen-b', action, object)
      expect(receipt).toMatchObject({ status: 'applied', placementIds: ids, drawnPlacementIds: ids, camera: middleBefore.camera })
      const { shot, pixels } = await checkPixels(page, middleSlot, middleClear, slotCuts, visible, label)
      await recordShot(testInfo, '三屏-' + label, shot)
      tripleSelections.push({ receipt, pixels })
    }

    const focused = await triple('screen-b', 'focus', target)
    expect(focused).toMatchObject({ status: 'applied', viewport: { layoutId: 'layout-work', slotId: 'screen-b' },
      containerId: 'scene-s2', action: 'focus', object: target, placementIds: members, drawnPlacementIds: members })
    expect(focused.camera.position).not.toEqual(middleBefore.camera.position)
    expect(focused.camera.target).not.toEqual(middleBefore.camera.target)
    // 旋转 45° 的第二次摆放在水平轴上覆盖 ±15√2，聚焦只取同段两次摆放的并集。
    const halfWidth = 15 * Math.SQRT2
    const expectedCenter = [(84 - 15 + 214 + halfWidth) / 2, 100, (270 - halfWidth + 300 + 15) / 2]
    for (const [index, coordinate] of expectedCenter.entries()) expect(focused.camera.target[index]).toBeCloseTo(coordinate, 4)
    expect(await canvasState(middleSlot)).toEqual({ camera: focused.camera, selected: members })
    const middleFocused = await middleSlot.screenshot()
    await recordShot(testInfo, '三屏-同段聚焦', await page.screenshot())
    expect((await outlinePixels(page, middleClear, middleFocused, []))[0]).toBeGreaterThan(18)

    const outside = await triple('screen-c', 'select', ref('placement', first.id))
    expect(outside).toMatchObject({ status: 'outside-viewport', containerId: 'scene-s3' })
    const wrongLayout = await operate(page, 'layout-overview', 'screen-a', 'clear')
    expect(wrongLayout.status).toBe('unavailable')
    expect(await Promise.all([leftSlot, rightSlot].map(canvasState))).toEqual(siblingStates)
    expect((await pixelDiff(browser, leftBefore, await leftSlot.screenshot())).count).toBe(0)
    expect((await pixelDiff(browser, rightBefore, await rightSlot.screenshot())).count).toBe(0)
    await record(testInfo, 'AC3 视口回执与边线像素', { ...evidence, tripleSelections, focused, outside, wrongLayout, siblingStates })
  } finally {
    for (const id of rebound) {
      const row = original.find(row => row.id === id)
      must(await bindSpaces(base, id, row.usesOriginal ? null : row.spaceIds), 200, '恢复 ' + id)
    }
    for (const row of created) {
      must(await call(base, `${placementPath}/${row.id}`, { method: 'DELETE', body: { expectRevision: row.revision } }), 200, '清理测试摆放')
    }
  }
})
