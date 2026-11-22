import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { chromium } from 'playwright'

const [address, outputDir] = process.argv.slice(2)
assert.ok(address && outputDir, '请指定隔离的场景实例和截图目录。此脚本会修改场景目录。')
const base = new URL(address)
assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(base.hostname))
await mkdir(outputDir, { recursive: true })
const browser = await chromium.launch({
  headless: false, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
  args: ['--enable-unsafe-swiftshader'],
})
const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } })
page.on('pageerror', error => console.error(error.message))
try {
  const api = '/twin/api/'
  const stage = new URL('/twin/scene-stage', base)
  const slot = id => page.locator(`[data-stage-slot="screen-${id}"]`)
  const camera = id => slot(id).locator('canvas').evaluate(canvas => canvas.dataset.cameraPosition)
  const waitReady = async id => slot(id).locator('canvas[data-model-id]').waitFor()
  const responseFor = path => page.waitForResponse(response => new URL(response.url()).pathname === api + path &&
    response.request().method() === 'POST')
  await page.goto(new URL('/twin/admin', base).href)
  await page.getByRole('navigation', { name: '管理菜单' }).getByRole('link', { name: '场景大屏' }).click()
  assert.equal(new URL(page.url()).pathname, stage.pathname)
  assert.equal(await page.locator('.admin-sidebar').count(), 0)
  assert.equal(await page.getByRole('link', { name: '返回管理' }).getAttribute('href'), '/twin/admin')
  await waitReady('a')
  assert.equal(await page.locator('.stage-viewport canvas').count(), 1)
  await page.locator('#stage-layout').selectOption('dual')
  await Promise.all([waitReady('a'), waitReady('b')])
  assert.equal(await page.locator('.stage-viewport canvas').count(), 2)
  assert.notEqual(await camera('a'), await camera('b'))
  const left = await camera('a')
  const leftId = await slot('a').locator('.stage-viewport').getAttribute('data-instance-id')
  const source = slot('b').getByRole('combobox')
  const route = '**/twin/api/scene-stage/instance?*'
  let release
  let intercepted
  const delayed = new Promise(resolve => { intercepted = resolve })
  const gate = new Promise(resolve => { release = resolve })
  const hold = async request => {
    if (new URL(request.request().url()).searchParams.get('containerId') === 'tunnel-section') {
      intercepted()
      await gate
    }
    await request.continue().catch(() => {})
  }
  await page.route(route, hold)
  await source.selectOption('tunnel-section')
  await delayed
  await source.selectOption('tunnel-overview')
  await slot('b').locator('.stage-viewport[data-container-id="tunnel-overview"] canvas[data-model-id]').waitFor()
  release()
  await page.unroute(route, hold)
  await page.route(route, async request => {
    if (new URL(request.request().url()).searchParams.get('slotId') === 'screen-b') {
      await request.fulfill({ status: 503, json: { error: '右格对照加载失败' } })
    } else await request.continue()
  })
  await source.selectOption('tunnel-section')
  await slot('b').getByText('右格对照加载失败').waitFor()
  assert.equal(await camera('a'), left)
  assert.equal(await slot('a').locator('.stage-viewport').getAttribute('data-instance-id'), leftId)
  await page.unroute(route)
  await slot('b').getByRole('button', { name: '重新加载' }).click()
  await waitReady('b')
  await slot('b').getByRole('button', { name: '聚焦', exact: true }).click()
  await slot('b').getByText(/完整入镜/).waitFor()
  assert.equal(await camera('a'), left)
  await page.locator('#stage-layout').selectOption('triple')
  await Promise.all(['a', 'b', 'c'].map(waitReady))
  assert.equal(await page.locator('.stage-viewport canvas').count(), 3)
  await page.screenshot({ path: resolve(outputDir, '三格分屏.png') })
  await slot('c').getByRole('link', { name: '验证', exact: true }).click()
  const verifying = responseFor('scene-verification/runs')
  await page.locator('#scene-run').click()
  const run = await (await verifying).json()
  assert.equal(run.baseline.container.id, 'tunnel-section')
  assert.equal(run.baseline.slot.id, 'screen-c')
  await page.locator('#scene-viewport canvas[data-model-id]').waitFor()
  assert.equal(await page.locator('iframe').count(), 0)
  assert.equal(await page.locator('#scene-viewport').getAttribute('data-instance-id'), run.id)
  await page.locator('#scene-focus').click()
  await page.locator('#scene-events li[data-step="focus-landed"]').waitFor()

  await page.goto(new URL('/twin/scene-containers', base).href)
  await page.locator('#container-select').selectOption('tunnel-section')
  const catalogue = await (await page.request.get(new URL(api + 'environment-presets', base).href)).json()
  const seed = catalogue.presets.find(item => item.id === catalogue.defaultId)
  const copied = await page.request.post(new URL(api + 'environment-presets/save', base).href, {
    data: { action: 'copy', id: seed.id, expectRevision: seed.revision, name: '分屏绑定验收预设' },
  })
  assert.equal(copied.status(), 200)
  const preset = await copied.json()
  await page.reload()
  await page.locator('#container-select').selectOption('tunnel-section')
  await page.locator('#container-name').fill('验收断面容器')
  await page.locator('#container-preset').selectOption(preset.id)
  await page.locator('#container-position').fill('-28.25, 113, -1279')
  await page.locator('#container-enabled').uncheck()
  let write = responseFor('scene-stage/save')
  await page.locator('#container-save').click()
  assert.equal((await write).status(), 200)
  const presetDetail = new URL('/twin/environment-presets', base)
  presetDetail.searchParams.set('id', preset.id)
  await page.goto(presetDetail.href)
  await page.getByText('验收断面容器（已停用）', { exact: true }).waitFor()
  assert.ok(await page.locator('#env-delete').isDisabled())
  const blocked = await page.request.post(new URL(api + 'environment-presets/save', base).href, {
    data: { action: 'delete', id: preset.id, expectRevision: preset.revision },
  })
  assert.equal(blocked.status(), 409)
  await page.goto(new URL('/twin/scene-containers', base).href)
  await page.locator('#container-select').selectOption('tunnel-section')
  assert.equal(await page.locator('#container-preset').inputValue(), preset.id)
  await page.locator('#container-enabled').check()
  write = responseFor('scene-stage/save')
  await page.locator('#container-save').click()
  assert.equal((await write).status(), 200)
  await page.locator('#container-layout').selectOption('dual')
  await page.locator('#container-layout-slots [data-slot-id="screen-b"]').selectOption('tunnel-section')
  write = responseFor('scene-stage/save')
  await page.locator('#container-layout-save').click()
  assert.equal((await write).status(), 200)
  await page.locator('#container-layout-open').click()
  await waitReady('b')
  assert.equal(await slot('b').locator('.stage-viewport').getAttribute('data-container-id'), 'tunnel-section')
  await slot('b').getByText('分屏绑定验收预设', { exact: true }).waitFor()
  assert.deepEqual(JSON.parse(await camera('b')).map(Math.round), [-28, 113, -1279])
  await page.goto(new URL('/twin/scene-containers', base).href)
  await page.locator('#container-select').selectOption('tunnel-section')
  await page.locator('#container-preset').selectOption('')
  write = responseFor('scene-stage/save')
  await page.locator('#container-save').click()
  assert.equal((await write).status(), 200)
  await page.goto(presetDetail.href)
  await page.getByText('无容器引用', { exact: true }).waitFor()
  page.once('dialog', dialog => dialog.accept())
  const deletion = responseFor('environment-presets/save')
  await page.locator('#env-delete').click()
  assert.equal((await deletion).status(), 200)
  await page.getByText('预设已删除。', { exact: true }).waitFor()
  console.log('单格、双格及三格，切换竞争、右格失败恢复、容器实例验证和持久化删除守卫均通过')
} catch (error) {
  console.error('验收页面', page.url(), await page.locator('main').innerText().catch(() => '不可读'))
  throw error
} finally {
  await browser.close()
}
