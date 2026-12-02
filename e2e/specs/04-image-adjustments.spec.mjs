import { expect, record, test } from '../harness/assertions.mjs'
import { documentIdentity, markCanvases, openBoard, readParts } from '../harness/boards.mjs'
import { call, ensureModel, imageSettings, must } from '../harness/seed-minimal.mjs'
import { runContext } from '../harness/run-context.mjs'

const api = '/twin/api/image-adjustments'
let base
async function request(path, method, body) {
  return must(await call(base, api + path, { method, body }), 200, path).body
}
async function slot(page, id) {
  await page.goto(base + '/twin/scene-containers')
  await page.locator('#container-filter').fill(id)
  await page.locator('#container-list button').click()
  await page.locator('#tabs').getByRole('button', { name: '图像调整' }).click()
  return page.locator('#plugin-panel')
}
async function editor(page) {
  await page.goto(base + '/twin/image-adjustments')
  await expect(page).toHaveURL(/plugins\?plugin=image-adjustments&tab=config/)
  await page.getByLabel('选择实例').selectOption('default')
  await expect(page.getByRole('button', { name: '保存绑定' })).toHaveCount(0)
}
test.beforeAll(async () => {
  base = runContext().hosts.a.origin
  await ensureModel(base)
})

test('容器插槽按名称换绑，生效设置刷新后保留 @packed @smoke', async ({ page }) => {
  const instance = await request('/instances', 'POST', { name: '柔光', bloom: true })
  const panel = await slot(page, 'scene-s0')
  await panel.getByLabel('逻辑实例').selectOption({ label: instance.name })
  await panel.getByLabel('启用').check()
  await panel.getByRole('button', { name: '保存绑定' }).click()
  await expect(panel.getByRole('status')).toHaveText('已保存。')
  const reopened = await slot(page, 'scene-s0')
  await expect(reopened.getByLabel('逻辑实例')).toHaveValue(instance.id)
  await expect(reopened).toContainText('Bloom 开')
  expect((await imageSettings(base)).containers.find(row => row.id === 'scene-s0').bloom).toBe(true)
})

test('并发实例编辑冲突保留草稿、未知容器拒绝绑定 @packed', async ({ page, monitor }) => {
  await editor(page)
  const path = '/instances/default'
  const current = await request(path)
  await request(path, 'PUT', { expectRevision: current.revision, bloom: true })
  monitor.expectStatus('PUT', api + path, 409)
  await page.getByLabel('SMAA 抗锯齿').check()
  await page.getByRole('button', { name: '保存配置' }).click()
  await expect(page.getByText('记录已更新，请重新加载后保存。')).toBeVisible()
  await expect(page.getByLabel('SMAA 抗锯齿')).toBeChecked()
  expect((await call(base, api + '/bindings/unknown', { method: 'PUT', body: { instanceId: 'default', enabled: true, expectRevision: 0 } })).status).toBe(404)
})

test('换绑和实例编辑广播后，总览与三屏保留画布原地应用设置 @packed @smoke @cross-page @webgl', async ({ page }, info) => {
  const boards = [page, await page.context().newPage()]
  for (const [index, path] of ['/twin/scene-overview', '/twin/scene-triple'].entries()) {
    await boards[index].setViewportSize({ width: 900, height: 580 })
    await openBoard(boards[index], path)
    await markCanvases(boards[index])
  }
  const before = await Promise.all(boards.map(documentIdentity))
  const admin = await page.context().newPage()
  for (const id of ['scene-s0', 'scene-s1']) {
    const panel = await slot(admin, id)
    await panel.getByLabel('逻辑实例').selectOption('default')
    await panel.getByLabel('启用').check()
    await panel.getByRole('button', { name: '保存绑定' }).click()
    await expect(panel.getByRole('status')).toHaveText('已保存。')
  }
  await editor(admin)
  await admin.getByLabel('SMAA 抗锯齿').check()
  const refreshed = boards.map(board => board.waitForResponse(async response =>
    response.url() === base + api && response.ok() && (await response.json()).containers.some(row => row.id === 'scene-s0' && row.smaa),
    { timeout: 8000 }))
  await Promise.all([admin.getByRole('button', { name: '保存配置' }).click(), ...refreshed])
  for (const [index, id] of ['scene-s0', 'scene-s1'].entries()) {
    // A background board can receive the new snapshot before its SMAA textures finish decoding.
    await boards[index].bringToFront()
    await expect.poll(async () => (await readParts(boards[index])).find(row => row.container === id)?.imageAdjustments,
      { timeout: 20000 }).toContain('"smaa":true')
    expect((await readParts(boards[index])).filter(row => row.context).every(row => row.kept)).toBe(true)
  }
  expect(await Promise.all(boards.map(documentIdentity))).toEqual(before)
  await record(info, '大屏绑定与画质实例热更新', await imageSettings(base))
})

test('绑定冲突保留换绑草稿，并在显式重新加载后展示服务器选择 @packed', async ({ page, monitor }) => {
  const path = '/bindings/scene-s2'
  const server = await request('/instances', 'POST', { name: '冲突服务器实例' })
  const draft = await request('/instances', 'POST', { name: '冲突草稿实例' })
  const current = (await request(path)).binding
  const initial = await request(path, 'PUT', { instanceId: server.id, enabled: true, expectRevision: current?.revision ?? 0 })
  const panel = await slot(page, 'scene-s2')
  await panel.getByLabel('逻辑实例').selectOption(draft.id)
  const concurrent = await request(path, 'PUT', { instanceId: server.id, enabled: false, expectRevision: initial.revision })
  monitor.expectStatus('PUT', api + path, 409)
  const save = panel.getByRole('button', { name: '保存绑定' })
  await save.click()
  await expect(panel.getByRole('status')).toContainText(`服务器绑定「${server.name}」，已停用，修订 ${concurrent.revision}`)
  await expect(panel.getByLabel('逻辑实例')).toHaveValue(draft.id)
  await expect(panel.getByLabel('启用')).toBeChecked()
  await expect(save).toBeDisabled()
  await panel.getByRole('button', { name: '重新加载服务器绑定' }).click()
  await expect(panel.getByLabel('逻辑实例')).toHaveValue(server.id)
  await expect(panel.getByLabel('启用')).not.toBeChecked()
  await expect(save).toBeEnabled()
  await panel.getByLabel('逻辑实例').selectOption(draft.id)
  await save.click()
  await expect(panel.getByRole('status')).toHaveText('已保存。')
  expect((await request(path)).binding.instanceId).toBe(draft.id)
})

test('重命名实例保留未保存画质草稿，并使用新修订保存 @packed', async ({ page }) => {
  const instance = await request('/instances', 'POST', { name: '草稿画质' })
  const path = '/instances/' + instance.id
  await editor(page)
  await page.getByLabel('选择实例').selectOption(instance.id)
  const smaa = page.getByLabel('SMAA 抗锯齿')
  await smaa.check()
  await page.getByLabel('实例名称').fill('已重命名的草稿画质')
  await page.getByRole('button', { name: '重命名' }).click()
  await expect(page.getByLabel('选择实例').locator('option:checked')).toHaveText('已重命名的草稿画质')
  expect((await request(path)).smaa).toBe(false)
  await expect(smaa).toBeChecked()
  await page.getByRole('button', { name: '保存配置' }).click()
  await expect.poll(async () => (await request(path)).smaa).toBe(true)
})
