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
page.on('console', message => { if (message.type() === 'error') diagnostics.push(message.text() + ' ' + message.location().url) })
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
try {
  await page.goto(new URL('/twin/scene-overview', base).href)
  await ready('a')
  const scene = await rendered('a', 'scene-s0', 3669)
  assert.ok(Number(scene.terrainMeshes) > 0)
  assert.equal(scene.terrainBend, 'true')
  await fit('a', 1, 1)
  await page.screenshot({ path: resolve(directory, '全线大屏-1920.png') })
  const view = part('a').getByRole('combobox', { name: '取景预设' })
  await view.selectOption({ label: '恩上大桥' })
  assert.equal(await canvas('a').getAttribute('data-terrain-bend'), 'false')
  await view.selectOption({ label: '总览' })
  assert.equal(await canvas('a').getAttribute('data-terrain-bend'), 'true')

  await page.getByRole('link', { name: '作业三屏' }).click()
  await Promise.all(['a', 'b', 'c'].map(ready))
  await rendered('a', 'scene-s1', 3664)
  await rendered('b', 'scene-s2', 16)
  await rendered('c', 'scene-s3', 1)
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
  await page.getByRole('button', { name: '全屏', exact: true }).click()
  await page.getByRole('button', { name: '退出全屏' }).waitFor()
  await fit('a', 2 / 3, 1)
  await page.getByRole('button', { name: '退出全屏' }).click()
  assert.equal(await page.evaluate(() => document.fullscreenElement), null)
  assert.deepEqual(diagnostics, [])
  console.log('全线和三屏绘制、原尺寸比例、三种窗口宽度、地形弯曲切换、聚焦拾取及全屏验证通过。')
} catch (error) {
  console.error('页面', page.url(), (await page.locator('main').innerText().catch(() => '')).slice(0, 2000))
  console.error(diagnostics.slice(0, 6).map(item => item.slice(0, 1500)))
  throw error
} finally {
  await browser.close()
}
