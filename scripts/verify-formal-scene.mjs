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
page.on('pageerror', error => diagnostics.push(error.message))
page.on('console', message => {
  const url = message.location().url
  if (message.type() === 'error' && url !== new URL('/favicon.ico', base).href) diagnostics.push(message.text() + ' ' + url)
})
const part = id => page.locator('.formal-part[data-slot="screen-' + id + '"]')
const ready = id => page.locator('.formal-part[data-slot="screen-' + id + '"][data-state="ready"] canvas').waitFor({ timeout: 100000 })
const canvas = id => part(id).locator('canvas')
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
const shadowFrames = async suffix => {
  await enterFullscreen()
  const frames = {}
  const view = part('a').getByRole('combobox', { name: '取景预设' })
  for (const name of ['总览', '恩上大桥']) {
    await view.selectOption({ label: name })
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
const assertPresetPanel = async (spec, { checkShadow = false } = {}) => {
  const { environmentPreset: preset, environmentView: view, slot, shadow } = spec.baseline
  await page.locator(`[data-slot="${slot.id}"]`).getByRole('link', { name: '环境参数' }).click()
  await page.getByRole('heading', { name: preset.name, exact: true }).waitFor()
  assert.equal(new URL(page.url()).searchParams.get('id'), preset.id)
  assert.equal(await page.locator('#env-zone').inputValue(), view.zone)
  assert.equal(await page.locator('#env-theme').inputValue(), view.theme)
  assert.equal(await page.locator('#env-edit-name').inputValue(), preset.name)
  await page.getByRole('button', { name: '阴影与山影' }).click()
  const field = name => page.locator(`[data-st3-field="env.lighting.zones.${view.zone}.shadow.${name}"]`)
  for (const name of ['canvasEnabled', 'castEnabled', 'modelReceiveShadow']) {
    assert.equal(await field(name).getByRole('switch').getAttribute('aria-checked'), String(shadow[name]))
  }
  for (const name of ['near', 'far', 'left', 'right', 'bottom', 'top', 'modelShadowStrength', 'bias', 'normalBias', 'radius']) {
    assert.equal(Number(await field(name).getByRole('spinbutton').inputValue()), shadow[name], name)
  }
  assert.equal(await field('mapSize').locator('input:checked').locator('..').innerText(), String(shadow.mapSize))
  if (checkShadow) await page.locator('#env-editor').screenshot({ path: resolve(directory, '全线-阴影参数.png') })
}

try {
  await page.goto(overview)
  await ready('a')
  const overviewData = await (await page.request.get(overviewSpec)).json()
  const scene = await rendered('a', 'scene-s0', overviewData.slots[0].geometries.length)
  assert.ok(Number(scene.terrainMeshes) > 0)
  assert.equal(scene.terrainBend, 'true')
  await fit('a', 1, 1)
  await page.screenshot({ path: resolve(directory, '全线大屏-1920.png') })
  const view = part('a').getByRole('combobox', { name: '取景预设' })
  await view.selectOption({ label: '恩上大桥' })
  assert.equal(await canvas('a').getAttribute('data-terrain-bend'), 'false')
  await view.selectOption({ label: '总览' })
  assert.equal(await canvas('a').getAttribute('data-terrain-bend'), 'true')

  const onFrames = await shadowFrames('开启阴影')
  await page.route(overviewSpec, async route => {
    const response = await route.fetch()
    const json = await response.json()
    json.slots[0].baseline.shadow.castEnabled = false
    await route.fulfill({ response, json })
  })
  await page.goto(overview)
  await ready('a')
  const offFrames = await shadowFrames('关闭阴影')
  await page.unroute(overviewSpec)
  for (const name of Object.keys(onFrames)) {
    const { evidence, image } = onFrames[name]
    const off = offFrames[name]
    assert.equal(evidence.cameraPosition, off.evidence.cameraPosition)
    assert.equal(evidence.cameraTarget, off.evidence.cameraTarget)
    assert.equal(JSON.parse(evidence.shadow).enabled, true)
    assert.equal(JSON.parse(off.evidence.shadow).enabled, false)
    const count = await darkenedPixels(image, off.image)
    assert.ok(count > 30, name + '没有绘出可见阴影（像素数 ' + count + '）。')
    console.log(name + '全屏阴影变暗像素数 ' + count)
  }
  await assertPresetPanel(overviewData.slots[0], { checkShadow: true })
  await page.goto(new URL('/twin/scene-triple', base).href)
  await Promise.all(['a', 'b', 'c'].map(ready))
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
  await part('c').getByRole('button', { name: '聚焦' }).click()
  await part('c').getByText(/完整入镜/).waitFor()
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
  for (const { baseline: { slot, environmentPreset, environmentView } } of triple.slots) {
    const link = page.locator(`[data-slot="${slot.id}"]`).getByRole('link', { name: '环境参数' })
    const params = new URL(await link.getAttribute('href'), base).searchParams
    assert.equal(params.get('id'), environmentPreset.id)
    assert.equal(params.get('zone'), environmentView.zone)
  }
  await page.setViewportSize({ width: 390, height: 844 })
  await page.waitForFunction(() => innerWidth === 390)
  const mobile = await Promise.all(['a', 'b', 'c'].map(id => part(id).boundingBox()))
  assert.ok(mobile.every(box => box && box.width > 350 && box.x + box.width <= 390))
  assert.ok(mobile[0].y + mobile[0].height <= mobile[1].y && mobile[1].y + mobile[1].height <= mobile[2].y)
  await page.screenshot({ path: resolve(directory, '作业三屏-390.png'), fullPage: true })
  await assertPresetPanel(triple.slots[1])
  assert.deepEqual(diagnostics, [])
  console.log('全线和三屏绘制、原尺寸比例、三种窗口宽度、地形弯曲切换、聚焦拾取及全屏验证通过。')
} catch (error) {
  console.error('页面', page.url(), (await page.locator('main').innerText().catch(() => '')).slice(0, 2000))
  console.error(diagnostics.slice(0, 6).map(item => item.slice(0, 1500)))
  throw error
} finally {
  await browser.close()
}
