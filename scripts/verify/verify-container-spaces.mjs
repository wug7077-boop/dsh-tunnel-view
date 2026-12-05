import assert from 'node:assert/strict'
import { chromium } from 'playwright'

const [address] = process.argv.slice(2)
assert.ok(address, '请提供隔离 DSH 实例地址。此脚本会保存测试空间绑定。')
const base = new URL(address)
assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(base.hostname))
const route = path => new URL(path, base).href
const binding = route('/twin/api/formal-scene/containers')
const scene = route('/twin/api/formal-scene?layout=layout-work')
const browser = await chromium.launch({ headless: false, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  args: ['--enable-unsafe-swiftshader', '--disable-renderer-backgrounding'] })
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  const setting = route('/twin/scene-containers?container=scene-s2')
  const get = async url => {
    const response = await page.request.get(url)
    assert.ok(response.ok(), await response.text())
    return response.json()
  }
  const selectedSlot = spec => spec.slots.find(slot => slot.baseline.container.id === 'scene-s2')
  const savedBefore = await get(binding)
  assert.equal(savedBefore.containers.find(item => item.id === 'scene-s2').usesOriginal, true)
  const original = selectedSlot(await get(scene))
  const segment = (await get(route('/twin/api/spaces/6830'))).data
  const placementIds = new Set(segment.placements.map(item => item.id))
  await page.goto(setting)
  await page.locator('#container-list button[aria-pressed="true"]').waitFor()
  const originalRange = page.getByLabel('沿用原场景范围')
  const nodes = page.locator('#container-space')
  const chosen = nodes.locator('.space-row[data-id="6830"]')
  assert.ok(await originalRange.isChecked())
  assert.match(await chosen.getAttribute('title'), /田东隧道.+右线/)
  const invalid = await page.request.post(binding, { data: { id: 'scene-s2', spaceIds: [2147483647], expectRevision: savedBefore.revision } })
  assert.equal(invalid.status(), 400)
  // 不传编号表示恢复原场景范围，否则改为显式选择空间节点。
  const save = async value => {
    const pending = page.waitForResponse(response => response.url() === binding && response.request().method() === 'POST')
    if (value) {
      await originalRange.uncheck()
      // 树上按编号搜到节点，再点它的复选框。
      await page.getByLabel('搜索空间').fill(value)
      await nodes.locator(`.space-row[data-id="${value}"] .space-box`).click()
    } else await originalRange.check()
    await page.getByRole('button', { name: '保存空间绑定' }).click()
    assert.ok((await pending).ok())
    await page.getByText('已保存空间绑定。可打开对应正式场景查看。').waitFor()
  }
  const pendingDisplay = page.waitForEvent('popup')
  await page.getByRole('link', { name: '查看正式场景' }).click()
  const display = await pendingDisplay
  await display.waitForURL(route('/twin/scene-triple'))
  const canvas = display.locator('[data-container="scene-s2"][data-state="ready"] canvas')
  await canvas.waitFor({ timeout: 90000 })
  const beforeCount = Number(await canvas.getAttribute('data-mounted-count'))
  assert.equal(beforeCount, original.geometries.length)
  await page.bringToFront()
  await save('6830')
  await page.reload()
  await nodes.locator('.space-row[data-state="on"]').waitFor()
  assert.deepEqual(await nodes.locator('.space-row[data-state="on"]').evaluateAll(rows => rows.map(row => row.dataset.id)), ['6830'])
  assert.equal(await originalRange.isChecked(), false)
  await page.locator('#container-hit-summary').filter({ hasText: /共 \d+ 个模型/ }).waitFor()
  const changed = selectedSlot(await get(scene))
  assert.ok(changed.geometries.length > 0)
  assert.ok(changed.geometries.every(item => placementIds.has(item.placementId)))
  assert.notDeepEqual(changed.geometries.map(item => item.placementId), original.geometries.map(item => item.placementId))
  // 页面汇总的摆放实例数与正式场景实际加载的摆放对得上；原场景的历史资产没有摆放编号，不计入。
  const summaryText = await page.locator('#container-hit-summary').textContent()
  const hitTotal = Number((summaryText.match(/共 \d+ 个模型、(\d+) 个摆放实例/) ?? [])[1])
  assert.equal(hitTotal, changed.geometries.filter(item => item.placementId !== undefined).length)
  const stale = await page.request.post(binding, { data: { id: 'scene-s2', spaceIds: null, expectRevision: savedBefore.revision } })
  assert.equal(stale.status(), 409)
  await display.waitForFunction(count => {
    const canvas = document.querySelector('[data-container="scene-s2"][data-state="ready"] canvas')
    return Number(canvas?.dataset.mountedCount) === count
  }, changed.geometries.length, { timeout: 90000 })
  await display.close()
  await page.goto(setting)
  await save()
  const restored = selectedSlot(await get(scene))
  assert.deepEqual(restored.geometries.map(item => item.placementId), original.geometries.map(item => item.placementId))
  const configuration = await get(binding)
  const updated = await page.request.post(binding, {
    data: { id: 'scene-s0', spaceIds: [4983], expectRevision: configuration.revision },
  })
  assert.ok(updated.ok())
  const overview = await get(route('/twin/api/formal-scene?layout=layout-overview'))
  const fixed = overview.slots[0].geometries.filter(item => item.placementId === undefined)
  assert.equal(fixed.length, overview.slots[0].terrain ? 1 : 0)
  assert.ok(fixed.every(item => item.assetSource === 'terrain'))
  const revision = (await updated.json()).revision
  assert.ok((await page.request.post(binding, { data: { id: 'scene-s0', spaceIds: null, expectRevision: revision } })).ok())
  console.log('空间绑定、命中清单、正式场景快捷入口、已打开的三屏同步及左线范围过滤通过。')
} finally {
  await browser.close()
}
