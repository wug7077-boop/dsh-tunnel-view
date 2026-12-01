import { fileURLToPath } from 'node:url'
import { expect, record, recordShot, settle, test } from '../harness/assertions.mjs'
import { minimalGlb } from '../harness/seed-minimal.mjs'

const api = '/twin/api/terrain'
const read = async page => page.evaluate(async path => {
  const response = await fetch(path)
  const result = await response.json()
  if (!response.ok) throw new Error(result.message)
  return result.data
}, api)

test('地形插件管理、版本、容器与双尺寸配置面板 @packed', async ({ page, context, monitor }, info) => {
  test.setTimeout(120_000)
  const detail = page.locator('#plugin-detail-view')
  const panel = page.locator('.terrain-config')
  const events = []
  const observer = await context.newPage()
  await observer.goto('/twin/plugins')
  await observer.evaluate(() => {
    window.terrainMessages = []
    window.terrainChannel = new BroadcastChannel('tunnel-terrain')
    window.terrainChannel.onmessage = event => window.terrainMessages.push(event.data)
  })
  page.on('dialog', dialog => dialog.accept())
  await page.goto('/twin/plugins?plugin=terrain&tab=config')
  await detail.getByRole('button', { name: '一键启用' }).click()
  await expect(detail.locator('#plugin-detail-state')).toHaveText('运行中')
  await expect(panel).toBeVisible()
  await expect.poll(() => observer.evaluate(() => window.terrainMessages.length)).toBeGreaterThanOrEqual(1)
  events.push({ step: '启用', messages: await observer.evaluate(() => window.terrainMessages) })

  for (const name of ['架构拓扑', '功能架构图', '插件配置项', '调试与故障诊断']) {
    const tab = detail.getByRole('tab', { name, exact: true })
    await tab.click()
    await expect(tab).toHaveAttribute('aria-selected', 'true')
    await expect(detail.getByRole('tabpanel', { name })).toBeVisible()
  }
  await detail.getByRole('tab', { name: '插件配置项' }).click()
  await expect(panel).toBeVisible()

  await panel.getByLabel('模型名称').fill('实包验收地形')
  await panel.getByRole('button', { name: '新建模型' }).click()
  await expect(panel.getByRole('heading', { name: '实包验收地形' })).toBeVisible()
  const file = { name: 'terrain.glb', mimeType: 'model/gltf-binary', buffer: minimalGlb() }
  for (const version of ['v1', 'v2']) {
    await panel.getByLabel('版本号').fill(version)
    await panel.getByLabel('GLB 文件').setInputFiles(file)
    await panel.getByRole('button', { name: '上传版本' }).click()
    await expect.poll(async () => (await read(page)).versions.some(row => row.version === version && row.sha256 !== null)).toBe(true)
    await expect(panel.locator('.terrain-version').filter({ hasText: version })).toBeVisible()
  }
  let snapshot = await read(page)
  const model = snapshot.models.find(row => row.name === '实包验收地形')
  const first = snapshot.versions.find(row => row.modelId === model.id && row.version === 'v1')
  const second = snapshot.versions.find(row => row.modelId === model.id && row.version === 'v2')
  expect(model.currentVersionId).toBe(second.id)
  const download = await page.request.get(`${api}/assets/${first.id}`)
  expect(download.status()).toBe(200)
  expect(download.headers()['cache-control']).toContain('no-store')
  expect(download.headers()['content-type']).toContain('model/gltf-binary')
  expect(await download.body()).toEqual(file.buffer)
  await panel.getByRole('button', { name: '设为当前版本' }).click()
  await expect.poll(async () => (await read(page)).models.find(row => row.id === model.id).currentVersionId).toBe(first.id)
  await expect(panel.locator('.terrain-version').filter({ hasText: 'v2' }).getByRole('button', { name: '设为当前版本' })).toBeVisible()

  const form = panel.locator('form[data-container]').first()
  const containerId = await form.getAttribute('data-container')
  expect(containerId).toBeTruthy()
  await form.getByLabel('启用地形').check()
  await form.getByLabel('地形模型').selectOption(String(model.id))
  await form.getByRole('button', { name: '保存容器配置' }).click()
  await expect.poll(async () => (await read(page)).bindings.find(row => row.containerId === containerId)?.modelId).toBe(model.id)
  await expect(panel.locator('[data-status]')).toHaveText('容器地形配置已保存。')

  const draftPath = '/__e2e__/terrain-prototype/'
  const draftDir = new URL('../../docs/explanation/design/terrain-config-panel-prototype/', import.meta.url)
  await context.route('**' + draftPath + '*', route => {
    const name = new URL(route.request().url()).pathname.split('/').at(-1)
    const types = { 'index.html': 'text/html', 'style.css': 'text/css' }
    if (!Object.hasOwn(types, name)) return route.abort()
    return route.fulfill({ path: fileURLToPath(new URL(name, draftDir)), contentType: types[name] + '; charset=utf-8' })
  })
  const draft = await context.newPage()
  await draft.goto(draftPath + 'index.html')
  const metrics = []
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    await Promise.all([page.setViewportSize(viewport), draft.setViewportSize(viewport)])
    await Promise.all([settle(page), settle(draft)])
    for (const [name, target] of [['actual', page], ['prototype', draft]]) {
      const result = await target.evaluate(() => ({
        width: innerWidth,
        overflow: document.documentElement.scrollWidth - innerWidth,
        checks: [...document.querySelectorAll('.terrain-check')].map(label => {
          const input = label.querySelector('input').getBoundingClientRect()
          const range = document.createRange()
          range.selectNodeContents([...label.childNodes].find(node => node.nodeType === Node.TEXT_NODE && node.textContent.trim()))
          const text = range.getBoundingClientRect()
          return { width: input.width, deltaY: Math.abs((input.top + input.bottom - text.top - text.bottom) / 2) }
        }),
      }))
      expect(result.width).toBe(viewport.width)
      expect(result.overflow).toBeLessThanOrEqual(0)
      expect(result.checks.length).toBeGreaterThan(0)
      for (const check of result.checks) {
        expect(check.width).toBeLessThanOrEqual(20)
        expect(check.deltaY).toBeLessThan(10)
      }
      metrics.push({ viewport, name, ...result })
      await recordShot(info, `terrain-${name}-${viewport.width}`, await target.screenshot({ fullPage: true }))
    }
  }
  await draft.close()
  await record(info, '地形面板同尺寸布局', metrics)

  monitor.expectStatus('DELETE', `${api}/models/${model.id}`, 409)
  await panel.getByRole('button', { name: '删除模型' }).click()
  await expect(panel.locator('[data-status]')).toContainText('绑定')
  expect((await read(page)).models.some(row => row.id === model.id)).toBe(true)
  await panel.getByRole('button', { name: '刷新配置' }).click()
  const binding = panel.locator(`form[data-container="${containerId}"]`)
  await binding.getByLabel('启用地形').uncheck()
  await binding.getByLabel('地形模型').selectOption('')
  await binding.getByRole('button', { name: '保存容器配置' }).click()
  await expect.poll(async () => (await read(page)).bindings.find(row => row.containerId === containerId)?.modelId).toBeNull()
  await expect(panel.locator('[data-status]')).toHaveText('容器地形配置已保存。')
  await panel.getByRole('button', { name: '删除模型' }).click()
  await expect.poll(async () => (await read(page)).models.some(row => row.id === model.id)).toBe(false)

  const messageCount = await observer.evaluate(() => window.terrainMessages.length)
  expect(messageCount).toBeGreaterThan(1)
  await page.getByRole('link', { name: '返回插件列表' }).click()
  const card = page.locator('[data-plugin="terrain"]')
  await card.getByRole('button', { name: '停用 地形' }).click()
  await expect(card.getByRole('button', { name: '启用 地形' })).toBeVisible()
  await expect.poll(() => observer.evaluate(() => window.terrainMessages.length)).toBeGreaterThan(messageCount)
  events.push({ step: '停用', messages: await observer.evaluate(() => window.terrainMessages) })
  await record(info, '地形版本、容器和启停广播', { modelId: model.id, first: first.id, second: second.id, containerId, events })
})
