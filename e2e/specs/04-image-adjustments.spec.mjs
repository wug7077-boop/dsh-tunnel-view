// 04 图像调整：UI 保存与刷新回读、旧修订与未知容器的拒绝、已打开的总览与三屏就地重读新设置。
import { expect, record, recordShot, test } from '../harness/assertions.mjs'
import { documentIdentity, markCanvases, openBoard, readParts } from '../harness/boards.mjs'
import { call, ensureModel, imageSettings, saveImageSettings } from '../harness/seed-minimal.mjs'
import { runContext } from '../harness/run-context.mjs'

const settingsPath = '/twin/api/image-adjustments'
const isSettings = (response, method) =>
  new URL(response.url()).pathname === settingsPath && response.request().method() === method

let base

/** 把各容器的图像调整还原为关闭：用例之间不靠先后顺序。 */
async function resetSettings() {
  for (const row of (await imageSettings(base)).containers.filter(row => row.smaa || row.bloom)) {
    await saveImageSettings(base, row.id, { smaa: false, bloom: false })
  }
}

/** 打开图像调整页并选中容器。 */
async function openEditor(page, containerId) {
  await page.goto(base + '/twin/image-adjustments')
  await page.locator('#image-container:not([disabled])').waitFor()
  await page.locator('#image-container').selectOption(containerId)
}

test.beforeAll(async () => {
  base = (await runContext()).hosts.a.origin
  // 大屏先要有画布，才谈得上在原画布上重读设置。
  await ensureModel(base)
})
test.beforeEach(resetSettings)
test.afterAll(resetSettings)

test('UI 保存 SMAA 与 Bloom 后，刷新回读同一容器的新值和修订 @packed @smoke', async ({ page }, testInfo) => {
  const before = await imageSettings(base)
  const target = before.containers[0]
  await openEditor(page, target.id)
  await expect(page.locator('#effect-smaa')).not.toBeChecked()
  await expect(page.locator('#effect-bloom')).not.toBeChecked()
  await page.locator('#effect-smaa').check()
  await page.locator('#effect-bloom').check()
  const saving = page.waitForResponse(response => isSettings(response, 'POST'))
  await page.locator('#image-save').click()
  expect((await saving).status()).toBe(200)
  await expect(page.locator('#image-status')).toHaveText('已保存。')
  const after = await imageSettings(base)
  await record(testInfo, '保存回读', { before, after })
  expect(after.revision).toBe(before.revision + 1)
  expect(after.containers.find(row => row.id === target.id)).toMatchObject({ smaa: true, bloom: true })
  await page.reload()
  await page.locator('#image-container:not([disabled])').waitFor()
  await page.locator('#image-container').selectOption(target.id)
  await expect(page.locator('#effect-smaa')).toBeChecked()
  await expect(page.locator('#effect-bloom')).toBeChecked()
  await recordShot(testInfo, 'saved-and-reloaded', await page.screenshot())
})

test('旧修订提交返回 409、未知容器返回 404，两次拒绝后已存配置保持原值 @packed', async ({ page, monitor }, testInfo) => {
  const target = (await imageSettings(base)).containers.find(row => !row.smaa)
  // 这个编辑页停在修订 N；另一处随后按修订 N 保存了同一容器。
  await openEditor(page, target.id)
  const elsewhere = await saveImageSettings(base, target.id, { smaa: true, bloom: target.bloom })
  monitor.expectStatus('POST', settingsPath, 409)
  await page.locator('#effect-bloom').check()
  const saving = page.waitForResponse(response => isSettings(response, 'POST'))
  await page.locator('#image-save').click()
  const stale = await saving
  await expect(page.locator('#image-status')).toHaveText('设置已在别处更新。已保留本页改动，请核对后再保存。')
  await expect(page.locator('#effect-bloom')).toBeChecked()
  const afterStale = await imageSettings(base)
  const unknown = await call(base, settingsPath, { method: 'POST',
    body: { containerId: 'scene-none', revision: afterStale.revision, smaa: true, bloom: true } })
  const afterUnknown = await imageSettings(base)
  await record(testInfo, '两次拒绝', { stale: { status: stale.status(), body: await stale.json() },
    unknown: { status: unknown.status, body: unknown.body }, saved: elsewhere, afterStale, afterUnknown })
  expect(stale.status()).toBe(409)
  expect(await stale.json()).toMatchObject({ message: '图像调整已更新，请重新加载后保存。' })
  expect(unknown).toMatchObject({ status: 404, body: { message: '找不到正式场景容器。' } })
  expect(afterStale).toEqual(elsewhere)
  expect(afterUnknown).toEqual(elsewhere)
  // 拒绝之后页面仍可按最新修订继续保存。
  const resaving = page.waitForResponse(response => isSettings(response, 'POST'))
  await page.locator('#image-save').click()
  expect((await resaving).status()).toBe(200)
})

test('预先打开的总览与三屏重读新设置，页面与已有画布身份不变 @packed @smoke @cross-page @webgl',
  async ({ page }, testInfo) => {
    const overview = page, triple = await page.context().newPage()
    const boards = [overview, triple]
    await openBoard(overview, '/twin/scene-overview')
    await openBoard(triple, '/twin/scene-triple')
    // 定时读取每 15 秒一次：先等这一轮过去，随后的读取才能归因于保存通知。
    const readyAt = Date.now()
    await Promise.all(boards.map(board => board.waitForResponse(
      response => isSettings(response, 'GET') && Date.now() - readyAt > 500, { timeout: 30_000 })))
    await Promise.all(boards.map(markCanvases))
    const identities = await Promise.all(boards.map(documentIdentity))
    const editor = await page.context().newPage()
    await openEditor(editor, 'scene-s0')
    const rows = []
    for (const [containerId, effect] of [['scene-s0', 'smaa'], ['scene-s1', 'bloom']]) {
      const reading = boards.map(board => board.waitForResponse(response => isSettings(response, 'GET'), { timeout: 8000 }))
      await editor.locator('#image-container').selectOption(containerId)
      await editor.locator(`#effect-${effect}`).check()
      const saving = editor.waitForResponse(response => isSettings(response, 'POST'))
      await editor.locator('#image-save').click()
      const saved = await saving, snapshot = await saved.json()
      // 重读到的修订只在这次保存之后存在：以此把重读归因于保存通知，而不比较两个请求的时间戳。
      const reread = []
      for (const pending of reading) {
        const response = await pending
        reread.push({ status: response.status(), revision: (await response.json()).revision })
      }
      rows.push({ containerId, effect, saveStatus: saved.status(), savedRevision: snapshot.revision, reread })
    }
    await overview.waitForFunction(() => JSON.parse(document.querySelector('[data-container="scene-s0"] canvas').dataset.imageAdjustments).smaa,
      null, { timeout: 10_000 })
    await triple.waitForFunction(() => JSON.parse(document.querySelector('[data-container="scene-s1"] canvas').dataset.imageAdjustments).bloom,
      null, { timeout: 10_000 })
    const after = await Promise.all(boards.map(documentIdentity))
    const parts = await Promise.all(boards.map(readParts))
    await record(testInfo, '就地重读', { rows, identities: { before: identities, after }, parts })
    await recordShot(testInfo, 'overview-smaa-on', await overview.screenshot())
    await recordShot(testInfo, 'triple-bloom-on', await triple.screenshot())
    expect(after).toEqual(identities)
    // 每次保存后 8 秒内短于 15 秒的定时读取间隔，两块大屏各重读一次，读到的都是保存后的修订。
    for (const row of rows) {
      expect(row.saveStatus).toBe(200)
      expect(row.reread.map(read => [read.status, read.revision]))
        .toEqual(boards.map(() => [200, row.savedRevision]))
    }
    for (const part of parts.flat().filter(part => part.context)) {
      expect(part.state, part.container).toBe('ready')
      expect(part.kept, part.container).toBe(true)
    }
    expect(parts.flat().find(part => part.container === 'scene-s0').imageAdjustments).toBe('{"smaa":true,"bloom":false}')
    expect(parts.flat().find(part => part.container === 'scene-s1').imageAdjustments).toBe('{"smaa":false,"bloom":true}')
  })
