import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { chromium } from 'playwright'

const [address, directory] = process.argv.slice(2)
assert.ok(address && directory, '请指定 DSH 地址和截图目录。')
const base = new URL(address)
await mkdir(directory, { recursive: true })
const browser = await chromium.launch({
  headless: false,
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
  args: ['--enable-unsafe-swiftshader', '--disable-renderer-backgrounding'],
})
const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } })
const diagnostics = []
const terrainModules = []
page.on('request', request => {
  if (new URL(request.url()).pathname === '/twin/terrain/assets/viewport-extension.js') terrainModules.push(request.url())
})
page.on('pageerror', error => diagnostics.push(error.message))
page.on('console', message => {
  const url = message.location().url
  if (message.type() === 'error' && url !== new URL('/favicon.ico', base).href) diagnostics.push(message.text() + ' ' + url)
})
const part = id => page.locator('.formal-part[data-slot="screen-' + id + '"]')
const ready = id => page.locator('.formal-part[data-slot="screen-' + id + '"][data-state="ready"] canvas').waitFor({ timeout: 100000 })
const canvas = id => part(id).locator('canvas')
function samePoint(actual, expected) {
  assert.ok(actual.length === 3 && expected.length === 3 &&
    actual.every((value, axis) => Math.abs(value - expected[axis]) < 1e-6),
  `镜头坐标 [${actual}] 与期望 [${expected}] 不一致。`)
}
async function chooseView(name, slot) {
  await page.getByRole('combobox', { name: '取景预设' }).selectOption({ label: name })
  const expected = name === '主体自动取景'
    ? JSON.parse(await canvas('a').getAttribute('data-bounds-center'))
    : slot.cameras.find(camera => camera.name === name).target
  await page.waitForFunction(point => {
    const current = JSON.parse(document.querySelector('.formal-part[data-slot="screen-a"] canvas').dataset.cameraTarget)
    return current.every((value, axis) => Math.abs(value - point[axis]) < 1e-6)
  }, expected)
}
const fit = async (id, width, height, x = 0, y = 0) => {
  const values = await part(id).evaluate(element => {
    const board = element.parentNode.getBoundingClientRect()
    const slot = element.getBoundingClientRect()
    return [(slot.left - board.left) / board.width, (slot.top - board.top) / board.height,
      slot.width / board.width, slot.height / board.height]
  })
  assert.ok([x, y, width, height].every((value, i) => Math.abs(value - values[i]) < .004), values.join(','))
  await canvas(id).evaluate(element => {
    const { width, height } = element.getBoundingClientRect()
    if (Math.abs(width / height - Number(element.dataset.aspect)) > .02) throw Error('画布与镜头宽高比不一致')
  })
}
const rendered = async (id, container, count) => {
  assert.equal(await part(id).getAttribute('data-container'), container)
  const evidence = await canvas(id).evaluate(element => element.dataset)
  assert.equal(Number(evidence.mountedCount), count)
  assert.ok(Number(evidence.triangles) > 0)
  return evidence
}
const overview = new URL('/twin/scene-overview', base).href
const overviewSpec = new URL('/twin/api/formal-scene?layout=layout-overview', base).href
const enterFullscreen = async () => {
  const button = page.locator('#formal-fullscreen')
  await page.bringToFront()
  await page.waitForFunction(() => document.hasFocus())
  await button.click()
  await page.waitForFunction(() => document.fullscreenElement?.id === 'formal-shell')
  await page.getByRole('button', { name: '退出全屏' }).waitFor()
}
const exitFullscreen = async () => {
  await page.getByRole('button', { name: '退出全屏' }).click()
  await page.waitForFunction(() => document.fullscreenElement === null)
}
const shadowFrames = async (suffix, slot) => {
  await enterFullscreen()
  const frames = {}
  for (const name of [slot.terrain ? '总览' : '主体自动取景', '恩上大桥']) {
    // 自动取景沿当前镜头方向框住主体。两组截图统一从同一角度进入。
    if (name === '主体自动取景') await chooseView('总览', slot)
    await chooseView(name, slot)
    frames[name] = {
      evidence: await canvas('a').evaluate(element => ({ ...element.dataset })),
      image: await canvas('a').screenshot({ path: resolve(directory, name + '-' + suffix + '.png') }),
    }
  }
  await exitFullscreen()
  return frames
}
const darkenedPixels = (on, off) => page.evaluate(async frames => {
  const [dark, light] = await Promise.all(frames.map(async data => {
    const response = await fetch('data:image/png;base64,' + data)
    const image = await createImageBitmap(await response.blob())
    const surface = new OffscreenCanvas(image.width, image.height)
    const context = surface.getContext('2d')
    context.drawImage(image, 0, 0)
    image.close()
    return context.getImageData(0, 0, surface.width, surface.height)
  }))
  if (dark.width !== light.width || dark.height !== light.height) throw new Error('阴影对照截图尺寸不同。')
  let count = 0
  for (let i = 0; i < dark.data.length; i += 4) {
    const delta = light.data[i] - dark.data[i] + light.data[i + 1] - dark.data[i + 1] + light.data[i + 2] - dark.data[i + 2]
    if (delta > 12) count++
  }
  return count
}, [on, off].map(image => image.toString('base64')))
const assertDisplayChrome = async () => {
  const display = page.locator('#formal-shell')
  for (const label of ['环境参数', '聚焦']) {
    assert.equal(await display.getByText(label, { exact: true }).count(), 0)
  }
  assert.equal(await display.getByText('/twin/scene-overview', { exact: true }).count(), 0)
  assert.equal(await display.getByText(/已加载 .* 个摆放/).count(), 0)
}

try {
  await page.goto(overview)
  await ready('a')
  const overviewData = await (await page.request.get(overviewSpec)).json()
  const scene = await rendered('a', 'scene-s0', overviewData.slots[0].geometries.length)
  const slot = overviewData.slots[0]
  assert.equal(Number(scene.terrainMeshes) > 0, Boolean(slot.terrain))
  assert.equal(terrainModules.length > 0, Boolean(slot.terrain))
  const view = page.getByRole('combobox', { name: '取景预设' })
  if (!slot.terrain) {
    assert.equal(slot.autoFrame, true)
    assert.equal(slot.geometries.some(row => row.assetSource === 'terrain'), false)
    assert.equal(await view.locator('option:checked').textContent(), '主体自动取景')
    samePoint(JSON.parse(scene.cameraTarget), JSON.parse(scene.boundsCenter))
  }
  await fit('a', 1, 1)
  await page.screenshot({ path: resolve(directory, '全线大屏-1920.png') })
  await assertDisplayChrome()
  assert.equal(await page.getByRole('heading', { name: '全线纵览', exact: true }).count(), 0)
  const [control, viewport] = await Promise.all([view.boundingBox(), canvas('a').boundingBox()])
  assert.ok(control && viewport && control.width >= 250 && control.y + control.height <= viewport.y)
  await chooseView('恩上大桥', slot)
  await chooseView('总览', slot)
  if (!slot.terrain) await chooseView('主体自动取景', slot)

  const onFrames = await shadowFrames('开启阴影', slot)
  await page.route(overviewSpec, async route => {
    const response = await route.fetch()
    const json = await response.json()
    json.slots[0].baseline.shadow.castEnabled = false
    await route.fulfill({ response, json })
  })
  await page.goto(overview)
  await ready('a')
  const offFrames = await shadowFrames('关闭阴影', slot)
  await page.unroute(overviewSpec)
  for (const name of Object.keys(onFrames)) {
    const { evidence, image } = onFrames[name]
    const off = offFrames[name]
    samePoint(JSON.parse(evidence.cameraPosition), JSON.parse(off.evidence.cameraPosition))
    samePoint(JSON.parse(evidence.cameraTarget), JSON.parse(off.evidence.cameraTarget))
    assert.equal(JSON.parse(evidence.shadow).enabled, true)
    assert.equal(JSON.parse(off.evidence.shadow).enabled, false)
    const count = await darkenedPixels(image, off.image)
    assert.ok(count > 30, name + '没有绘出可见阴影（像素数 ' + count + '）。')
    console.log(name + '全屏阴影变暗像素数 ' + count)
  }
  await page.goto(new URL('/twin/scene-triple', base).href)
  await Promise.all(['a', 'b', 'c'].map(ready))
  await assertDisplayChrome()
  const triple = await (await page.request.get(new URL('/twin/api/formal-scene?layout=layout-work', base).href)).json()
  for (const [index, id] of ['a', 'b', 'c'].entries()) {
    await rendered(id, 'scene-s' + (index + 1), triple.slots[index].geometries.length)
  }
  assert.equal(await part('b').getAttribute('data-subject'), '5117')
  assert.equal(await part('c').getAttribute('data-subject'), '8034')
  for (const [width, height] of [[1920, 1080], [2560, 1080], [1024, 768]]) {
    await page.setViewportSize({ width, height })
    await page.waitForFunction(expected => window.innerWidth === expected, width)
    await page.locator('#formal-board').evaluate(element => new Promise(resolve => {
      requestAnimationFrame(() => requestAnimationFrame(resolve))
    }))
    await fit('a', 2 / 3, 1)
    await fit('b', 1 / 3, 1 / 2, 2 / 3)
    await fit('c', 1 / 3, 1 / 2, 2 / 3, 1 / 2)
    if (width === 2560) await page.screenshot({ path: resolve(directory, '作业三屏-2560.png') })
  }
  const bounds = await canvas('c').boundingBox()
  for (const y of [0.5, 0.45, 0.55, 0.4, 0.6]) {
    if (await part('c').getAttribute('data-picked-model')) break
    await page.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height * y)
  }
  assert.equal(await part('c').getAttribute('data-picked-model'), '7497')
  assert.equal(await part('c').getAttribute('data-picked-version'), '7500')
  await enterFullscreen()
  await fit('a', 2 / 3, 1)
  await exitFullscreen()
  for (const { baseline: { slot }, cameras } of triple.slots) {
    const select = page.locator(`#formal-camera-controls select[data-slot="${slot.id}"]`)
    assert.equal(await select.count(), Number(cameras.length > 0))
  }
  await page.setViewportSize({ width: 390, height: 844 })
  await page.waitForFunction(() => innerWidth === 390)
  const mobile = await Promise.all(['a', 'b', 'c'].map(id => part(id).boundingBox()))
  assert.ok(mobile.every(box => box && box.width > 350 && box.x + box.width <= 390))
  assert.ok(mobile[0].y + mobile[0].height <= mobile[1].y && mobile[1].y + mobile[1].height <= mobile[2].y)
  await page.screenshot({ path: resolve(directory, '作业三屏-390.png'), fullPage: true })
  assert.deepEqual(diagnostics, [])
  console.log('全线和三屏绘制、容器地形与初始取景、顶部视角、阴影像素、多尺寸、拾取及全屏验证通过。')
} catch (error) {
  console.error('页面', page.url(), (await page.locator('main').innerText().catch(() => '')).slice(0, 2000))
  console.error(diagnostics.slice(0, 6).map(item => item.slice(0, 1500)))
  throw error
} finally {
  await browser.close()
}
