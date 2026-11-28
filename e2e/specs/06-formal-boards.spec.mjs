// 06 正式大屏：空目录提示、最小模型首帧、切换视角与空间绑定同步。
import { expect, pixelDiff, record, recordShot, test } from '../harness/assertions.mjs'
import { EMPTY_MESSAGE, documentIdentity, markCanvases, openBoard, readParts } from '../harness/boards.mjs'
import { clearPlacements, ensureModel } from '../harness/seed-minimal.mjs'
import { runContext } from '../harness/run-context.mjs'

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
