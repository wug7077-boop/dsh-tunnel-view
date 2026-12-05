import { fileURLToPath } from 'node:url'
import { expect, record, recordShot, settle, test } from '../harness/assertions.mjs'
import { documentIdentity, screenPositions } from '../harness/boards.mjs'
import { ensureModel, minimalGlb } from '../harness/seed-minimal.mjs'

const api = '/twin/api/terrain'
const admin = '/twin/api/vegetation/admin'
const layoutPath = '/twin/api/formal-scene?layout=layout-overview'
const readLayout = async page => (await page.request.get(layoutPath)).json()
const read = async page => page.evaluate(async path => {
  const response = await fetch(path)
  const result = await response.json()
  if (!response.ok) throw new Error(result.message)
  return result.data
}, api)

const subjectBounds = canvas => canvas.evaluate(({ dataset }) => ({
  min: JSON.parse(dataset.boundsMin), max: JSON.parse(dataset.boundsMax),
  center: JSON.parse(dataset.boundsCenter), target: JSON.parse(dataset.cameraTarget),
}))
const expectAutoFrame = bounds => bounds.center.forEach((value, axis) =>
  expect(bounds.target[axis]).toBeCloseTo(value, 6))

// 统计上传的自发光绿色 GLB 在两个世界坐标投影附近的像素。截图来自实际大屏。
async function groundPixels(canvas, positions, info, name) {
  const points = await screenPositions(canvas, positions)
  const image = await canvas.screenshot()
  await recordShot(info, name, image)
  return canvas.evaluate(async (_, { png, points }) => {
    const response = await fetch('data:image/png;base64,' + png)
    const bitmap = await createImageBitmap(await response.blob())
    const { width, height } = bitmap
    const ctx = new OffscreenCanvas(width, height).getContext('2d')
    ctx.drawImage(bitmap, 0, 0)
    bitmap.close()
    const radius = 12
    return points.map(point => {
      const x = Math.round(point.x * width), y = Math.round(point.y * height)
      const { data } = ctx.getImageData(x - radius, y - radius, radius * 2 + 1, radius * 2 + 1)
      let green = 0
      for (let i = 0; i < data.length; i += 4) {
        if (data[i + 1] > 85 && data[i + 1] - Math.max(data[i], data[i + 2]) > 35) green++
      }
      return green
    })
  }, { png: image.toString('base64'), points })
}

async function selectPrimitive(editor, model, version, source) {
  const select = editor.getByRole('combobox', { name: '模型面', exact: true })
  const valueOf = () => select.locator('option').evaluateAll((options, match) =>
    options.find(option => {
      if (!option.value) return false
      const target = JSON.parse(option.value)
      return target.assetSource === match.source && target.modelId === match.modelId && target.versionId === match.versionId
    })?.value, { source, modelId: model.id, versionId: version.id })
  await expect.poll(valueOf, { message: `植被管理页应列出 ${source} ${model.id}/${version.id} 的 primitive` }).toBeTruthy()
  const value = await valueOf()
  await select.selectOption(value)
  if (source === 'terrain') await expect(select.locator('option:checked')).toContainText('地形')
  return JSON.parse(value)
}

async function bindPrimitive(editor, target, presetId) {
  const [response] = await Promise.all([
    editor.waitForResponse(res => new URL(res.url()).pathname === '/twin/api/vegetation/instances/default/bindings' && res.request().method() === 'PUT'),
    editor.getByRole('button', { name: presetId === null ? '解绑' : '绑定当前预设', exact: true }).click(),
  ])
  expect(response.request().postDataJSON()).toMatchObject({ target, presetId })
  expect(response.status()).toBe(200)
  const option = editor.getByRole('combobox', { name: '模型面', exact: true }).locator('option:checked')
  await expect(option).toContainText(presetId === null ? '未绑定' : '已绑定')
}

async function renderedCovers(canvas, count) {
  const covers = () => canvas.evaluate(({ dataset }) => (JSON.parse(dataset.vegetation || '{}').covers ?? [])
    .map(({ meshNodeId, slots, errors }) => ({ meshNodeId, slots, errors })))
  await expect.poll(covers, { timeout: 30_000, message: '等待已绑定的植被覆盖挂载并实际绘制' }).toHaveLength(count)
  return covers()
}

test('地形动态启停、远距绘制、植被双源绑定与双尺寸配置面板 @packed @webgl', async ({ page, baseURL, context, monitor }, info) => {
  test.setTimeout(300_000)
  const { model: engineering, placement } = await ensureModel(baseURL)
  const detail = page.locator('#plugin-detail-view')
  const panel = page.locator('.terrain-config')
  const events = []
  const observer = await context.newPage()
  const extensionRequests = []
  observer.on('request', req => {
    if (new URL(req.url()).pathname === '/twin/terrain/assets/viewport-extension.js') extensionRequests.push(req.url())
  })
  await observer.goto('/twin/scene-overview')
  const board = observer.locator('.formal-part[data-container="scene-s0"]')
  const viewport = board.locator('.formal-viewport')
  const canvas = board.locator('canvas')
  const openedDocument = await documentIdentity(observer)
  const camera = observer.getByLabel('取景预设')
  await expect(camera.locator('option:checked')).toHaveText('主体自动取景')
  await expect(board).toHaveAttribute('data-state', 'ready', { timeout: 60_000 })
  const originalBounds = await subjectBounds(canvas)
  expectAutoFrame(originalBounds)
  await expect(canvas).toHaveAttribute('data-terrain-meshes', '0')
  expect(extensionRequests).toHaveLength(0)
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
  const modelCard = panel.locator('article').filter({ has: page.getByRole('heading', { name: '实包验收地形', exact: true }) })
  await expect(modelCard).toBeVisible()
  const file = { name: 'terrain.glb', mimeType: 'model/gltf-binary',
    buffer: minimalGlb({ name: '地形见证', emissiveFactor: [0, 1, 0],
      pbrMetallicRoughness: { baseColorFactor: [0, 1, 0, 1], metallicFactor: 0 }, doubleSided: true }) }
  for (const version of ['v1', 'v2']) {
    await modelCard.getByLabel('版本号').fill(version)
    await modelCard.getByLabel('GLB 文件').setInputFiles(file)
    await modelCard.getByRole('button', { name: '上传版本' }).click()
    await expect.poll(async () => (await read(page)).versions.some(row => row.version === version && row.sha256 !== null)).toBe(true)
    await expect(modelCard.locator('.terrain-version').filter({ hasText: version })).toBeVisible()
  }
  let snapshot = await read(page)
  const model = snapshot.models.find(row => row.name === '实包验收地形')
  const first = snapshot.versions.find(row => row.modelId === model.id && row.version === 'v1')
  const second = snapshot.versions.find(row => row.modelId === model.id && row.version === 'v2')
  expect(model.currentVersionId).toBe(second.id)
  const download = await page.request.get(`${api}/assets/${first.id}`)
  expect(download.status()).toBe(200)
  expect(download.headers()['cache-control']).toBe('private, no-cache')
  expect(download.headers()['content-type']).toContain('model/gltf-binary')
  expect(await download.body()).toEqual(file.buffer)
  for (const [path, version] of [
    [api + '/assets/', first],
    ['/twin/api/model-versions/assets/', engineering.currentVersion],
  ]) {
    const cached = await page.request.get(path + version.id, { headers: { 'if-none-match': '"' + version.sha256 + '"' } })
    expect(cached.status()).toBe(304)
    expect(await cached.body()).toHaveLength(0)
  }
  await modelCard.getByRole('button', { name: '设为当前版本' }).click()
  await expect.poll(async () => (await read(page)).models.find(row => row.id === model.id).currentVersionId).toBe(first.id)
  await expect(modelCard.locator('.terrain-version').filter({ hasText: 'v2' }).getByRole('button', { name: '设为当前版本' })).toBeVisible()

  await expect(panel.locator('form[data-container]')).toHaveCount(0)
  const containerId = 'scene-s0'
  const form = panel.locator('form[data-instance="default"]')
  await form.getByLabel('实例名称').fill('总览远山')
  await form.getByLabel('地形模型').selectOption(String(model.id))
  const layout = await readLayout(page)
  expect(layout.slots[0].autoFrame).toBe(true)
  expect(layout.slots[0].geometries.some(row => row.placementId === placement.id)).toBe(true)
  const [x, y, z] = layout.slots[0].baseline.camera.target
  const radius = 450
  await form.getByLabel('位置 X, Y, Z').fill([x, y, z].join(','))
  await form.getByLabel('启用弯曲').uncheck()
  await form.getByLabel('起始距离').fill('0')
  await form.getByLabel('曲率半径').fill(String(radius))
  await form.getByRole('button', { name: '保存实例' }).click()
  await expect(panel.locator('[data-status]')).toHaveText('地形实例已保存。')
  const slotPage = await context.newPage()
  const openSlot = async () => {
    await slotPage.goto('/twin/scene-containers?container=' + containerId)
    await slotPage.getByRole('button', { name: '地形', exact: true }).click()
  }
  await openSlot()
  const slot = slotPage.locator('#plugin-panel')
  await slot.getByLabel('地形实例').selectOption({ label: '总览远山' })
  await slot.getByLabel('启用地形').check()
  await slot.getByRole('button', { name: '保存地形绑定' }).click()
  await expect.poll(async () => (await read(page)).bindings.find(row => row.containerId === containerId)?.instanceId).toBe('default')

  await expect(board).toHaveAttribute('data-state', 'ready', { timeout: 60_000 })
  await expect(camera.locator('option:checked')).toHaveText('总览')
  await expect(canvas).toHaveAttribute('data-first-frame-terrain', 'true')
  expect(Number(await canvas.getAttribute('data-first-frame-triangles'))).toBeGreaterThan(0)
  expect(extensionRequests).toHaveLength(1)
  const activeLayout = await readLayout(page)
  const terrainAsset = activeLayout.slots[0].geometries.find(row => row.assetSource === 'terrain')
  expect(terrainAsset).toMatchObject({ assetKey: first.sha256, versionId: first.id })
  expect(terrainAsset).not.toHaveProperty('placementId')
  expect(activeLayout.assets[first.sha256].url).toBe(api + '/assets/' + first.id)

  const positions = [[x, y, z], [x, y - (x * x + z * z) / (2 * radius), z]]
  const flat = await groundPixels(canvas, positions, info, '地形-平直')
  const flatBounds = await subjectBounds(canvas)
  const flatInstance = await viewport.getAttribute('data-instance-id')
  await form.getByLabel('启用弯曲').check()
  await form.getByRole('button', { name: '保存实例' }).click()
  await expect(viewport).not.toHaveAttribute('data-instance-id', flatInstance)
  await expect(board).toHaveAttribute('data-state', 'ready', { timeout: 60_000 })
  const bent = await groundPixels(canvas, positions, info, '地形-远距弯曲')
  expect(flat[0]).toBeGreaterThan(5)
  expect(flat[1]).toBe(0)
  expect(bent[0]).toBe(0)
  expect(bent[1]).toBeGreaterThan(5)
  const bentBounds = await subjectBounds(canvas)
  for (const bound of ['min', 'max']) {
    expect(bentBounds[bound][0]).toBeCloseTo(flatBounds[bound][0], 5)
    expect(bentBounds[bound][2]).toBeCloseTo(flatBounds[bound][2], 5)
    expect(bentBounds[bound][1]).toBeLessThan(flatBounds[bound][1] - 1)
  }
  await record(info, '弯曲前后地形原位与下弯位置像素、工程主体包围盒', { positions, flat, bent, flatBounds, bentBounds })

  const editor = await context.newPage()
  await editor.goto('/twin/plugins?plugin=vegetation&tab=config')
  // 共用现有预设，避免为闭环引入无关的预设编辑动作。
  const catalog = await (await editor.request.get(admin)).json()
  const preset = catalog.presets.find(row => row.config.enabled)
  expect(preset).toBeDefined()
  await editor.locator('#presets').getByText(preset.name, { exact: true }).click()
  await editor.getByRole('button', { name: '植被实例与容器 Mesh 绑定', exact: true }).click()
  const assetTarget = await selectPrimitive(editor, engineering, engineering.currentVersion, 'assets')
  const groundTarget = await selectPrimitive(editor, model, first, 'terrain')
  await editor.getByLabel('容器筛选').selectOption(containerId)
  const meshRow = (source, id) => editor.locator(`#meshRows [data-source="${source}"][data-model="${id}"]`).first()
  const engineeringRow = meshRow('assets', engineering.id)
  const terrainRow = meshRow('terrain', model.id)
  const otherPreset = catalog.presets.find(row => row.id !== preset.id)
  const selected = [engineeringRow, terrainRow]
  for (const [index, row] of selected.entries()) {
    await row.getByRole('checkbox').check()
    await row.getByRole('combobox').selectOption(index === 0 ? preset.id : otherPreset.id)
  }
  const batchResponse = editor.waitForResponse(r => new URL(r.url()).pathname.endsWith('/bindings/batch') && r.request().method() === 'POST')
  await editor.getByRole('button', { name: '绑定所选面' }).click()
  expect((await batchResponse).status()).toBe(200)
  await selectPrimitive(editor, model, first, 'terrain')
  await bindPrimitive(editor, groundTarget, preset.id)
  await editor.getByRole('button', { name: '预设库与 3D 预览' }).click()
  await editor.getByRole('button', { name: '真实预览' }).click()
  const previewTarget = editor.getByRole('combobox', { name: '目标面', exact: true })
  const option = previewTarget.locator('option').filter({ hasText: model.name }).first()
  await previewTarget.selectOption(await option.getAttribute('value'))
  await editor.getByRole('button', { name: '开启 / 更新比较' }).click()
  for (const id of ['saved', 'draft']) {
    await expect(editor.locator('#' + id + 'Status')).toContainText('running', { timeout: 60_000 })
    await expect(editor.locator('#' + id + 'Canvas canvas')).toBeVisible()
  }
  await editor.getByRole('button', { name: '配置参数' }).click()
  await expect(editor.locator('#savedCanvas canvas, #draftCanvas canvas')).toHaveCount(0)
  const assetKey = `assets:${engineering.id}/${engineering.currentVersion.id}`
  const terrainKey = `terrain:${model.id}/${first.id}`
  const bound = await readLayout(page)
  for (const key of [assetKey, terrainKey]) {
    const input = bound.vegetationInputs[key]
    expect(input.meshes.some(mesh => mesh.presetId === preset.id)).toBe(true)
    expect(bound.slots[0].geometries.find(row => row.modelId === input.modelId && row.versionId === input.versionId &&
      (row.assetSource ?? 'assets') === (input.assetSource ?? 'assets'))?.vegetationEnabled).toBe(true)
  }

  // 两个版本的 GLB 字节相同，只切换发布版本也应替换视口。
  const oldInstance = await viewport.getAttribute('data-instance-id')
  await modelCard.locator('.terrain-version').filter({ hasText: 'v2' }).getByRole('button', { name: '设为当前版本' }).click()
  await expect(viewport).not.toHaveAttribute('data-instance-id', oldInstance, { timeout: 60_000 })
  await expect(board).toHaveAttribute('data-state', 'ready', { timeout: 60_000 })
  await expect(canvas).toHaveAttribute('data-first-frame-terrain', 'true')
  const switched = await readLayout(page)
  expect(switched.slots[0].geometries.find(row => row.assetSource === 'terrain').versionId).toBe(second.id)
  expect(switched.vegetationInputs[terrainKey]).toBeUndefined()
  expect(switched.vegetationInputs[assetKey]).toBeDefined()
  const secondInstance = await viewport.getAttribute('data-instance-id')
  await modelCard.locator('.terrain-version').filter({ hasText: 'v1' }).getByRole('button', { name: '设为当前版本' }).click()
  await expect.poll(async () => {
    const instanceId = await viewport.getAttribute('data-instance-id')
    return { instanceId, replaced: Boolean(instanceId && instanceId !== secondInstance),
      state: await board.getAttribute('data-state'),
      versionId: (await readLayout(page)).vegetationInputs[terrainKey]?.versionId }
  }, { timeout: 60_000, message: '等待替换地形视口 ' + secondInstance + ' 并恢复版本 ' + first.id })
    .toMatchObject({ replaced: true, state: 'ready', versionId: first.id })
  const activeCovers = await renderedCovers(canvas, 2)

  await page.getByRole('link', { name: '返回插件列表' }).click()
  const card = page.locator('[data-plugin="terrain"]')
  await card.getByRole('button', { name: '停用 地形' }).click()
  await expect(camera.locator('option:checked')).toHaveText('主体自动取景')
  await expect(board.locator('canvas[data-first-frame-terrain="true"]')).toHaveCount(0)
  await expect(board).toHaveAttribute('data-state', 'ready', { timeout: 60_000 })
  await expect(canvas).toHaveAttribute('data-terrain-meshes', '0')
  const restoredBounds = await subjectBounds(canvas)
  expectAutoFrame(restoredBounds)
  expect(restoredBounds.center).toEqual(originalBounds.center)
  expect(await documentIdentity(observer)).toEqual(openedDocument)
  const stopped = await readLayout(page)
  expect(stopped.slots[0]).toMatchObject({ terrain: null, autoFrame: true })
  expect(stopped.vegetationInputs[assetKey].meshes.some(mesh => mesh.presetId === preset.id)).toBe(true)
  expect(stopped.vegetationInputs[terrainKey]).toBeUndefined()
  await editor.reload()
  await editor.getByRole('button', { name: '植被实例与容器 Mesh 绑定', exact: true }).click()
  const containerFilter = editor.getByLabel('容器筛选')
  await expect(containerFilter).toHaveValue(containerId)
  await expect(editor.locator('#meshNotices')).toContainText('全部模型（含历史绑定）')
  await containerFilter.selectOption({ label: '全部模型（含历史绑定）' })
  await selectPrimitive(editor, model, first, 'terrain')
  await expect(editor.getByRole('button', { name: '绑定当前预设', exact: true })).toBeDisabled()
  await expect(editor.getByRole('button', { name: '解绑', exact: true })).toBeEnabled()
  await expect(editor.locator('#bindingAvailability')).toContainText('地形插件未启用')
  await editor.getByRole('button', { name: '预设库与 3D 预览' }).click()
  await editor.getByRole('button', { name: '真实预览', exact: true }).click()
  const preview = editor.getByRole('combobox', { name: '目标面', exact: true })
  const terrainOption = preview.locator('option').filter({ hasText: '实包验收地形' })
  await preview.selectOption(await terrainOption.getAttribute('value'))
  await expect(editor.getByRole('button', { name: '开启 / 更新比较' })).toBeDisabled()
  await expect(editor.locator('#previewAvailability')).toContainText('地形插件未启用')
  const remainingCovers = await renderedCovers(canvas, 1)
  await record(info, '地形停用后原大屏与植被绑定', {
    document: openedDocument, originalBounds, restoredBounds, active: [assetKey, terrainKey], offline: Object.keys(stopped.vegetationInputs),
    activeCovers, remainingCovers,
  })
  await card.getByRole('button', { name: '启用 地形' }).click()
  await expect.poll(async () => (await readLayout(page)).terrainState.online).toBe(true)
  // Restoring the viewport also rebuilds the two vegetation covers and uploads their textures.
  await expect(canvas).toHaveAttribute('data-first-frame-terrain', 'true', { timeout: 30_000 })
  await expect(board).toHaveAttribute('data-state', 'ready', { timeout: 60_000 })
  await page.goto('/twin/plugins?plugin=terrain&tab=config')
  await expect(panel).toBeVisible()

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
  await modelCard.getByRole('button', { name: '删除模型' }).click()
  await expect(panel.locator('[data-status]')).toContainText('实例引用：总览远山')
  await openSlot()
  await slot.getByLabel('地形实例').selectOption('')
  await slot.getByRole('button', { name: '保存地形绑定' }).click()
  await expect.poll(async () => (await read(page)).bindings.some(row => row.containerId === containerId)).toBe(false)
  await expect(camera.locator('option:checked')).toHaveText('主体自动取景')
  await expect(board.locator('canvas[data-first-frame-terrain="true"]')).toHaveCount(0)
  await slotPage.close()
  await form.getByRole('button', { name: '删除实例' }).click()
  await expect(form).toHaveCount(0)
  // 解除容器引用后，只剩地形 primitive 的植被绑定仍然阻止删除。
  monitor.expectStatus('DELETE', `${api}/models/${model.id}`, 409)
  const [guard] = await Promise.all([
    page.waitForResponse(res => res.request().method() === 'DELETE' && new URL(res.url()).pathname === `${api}/models/${model.id}`),
    modelCard.getByRole('button', { name: '删除模型' }).click(),
  ])
  expect(guard.status()).toBe(409)
  await expect(panel.locator('[data-status]')).toContainText('植被绑定')
  expect((await read(page)).models.some(row => row.id === model.id)).toBe(true)
  await editor.reload()
  await editor.getByRole('button', { name: '植被实例与容器 Mesh 绑定', exact: true }).click()
  await selectPrimitive(editor, model, first, 'terrain')
  await bindPrimitive(editor, groundTarget, null)
  await selectPrimitive(editor, engineering, engineering.currentVersion, 'assets')
  await bindPrimitive(editor, assetTarget, null)
  await editor.close()
  await modelCard.getByRole('button', { name: '删除模型' }).click()
  await expect.poll(async () => (await read(page)).models.some(row => row.id === model.id)).toBe(false)

  const messageCount = await observer.evaluate(() => window.terrainMessages.length)
  expect(messageCount).toBeGreaterThan(1)
  await page.getByRole('link', { name: '返回插件列表' }).click()
  await Promise.all([
    observer.waitForFunction(start => window.terrainMessages.slice(start).some(
      message => message.type === 'plugin-state-changed' && message.pluginId === 'terrain'
    ), messageCount, { timeout: 30_000 }),
    card.getByRole('button', { name: '停用 地形' }).click(),
  ])
  await expect(card.getByRole('button', { name: '启用 地形' })).toBeVisible()
  await expect.poll(() => observer.evaluate(() => window.terrainMessages.length), { timeout: 30_000 }).toBeGreaterThan(messageCount)
  events.push({ step: '停用', messages: await observer.evaluate(() => window.terrainMessages) })
  await record(info, '地形版本、容器和启停广播', { modelId: model.id, first: first.id, second: second.id, containerId, events })
})

test('正式视口主画布的深度、透射、后处理与上下文恢复 @packed @webgl', async ({ page }, info) => {
  await page.route('**/__depth-test', route => route.fulfill({ contentType: 'text/html', body:
    '<!doctype html><body><div id="view" style="width:256px;height:180px"></div></body>' }))
  await page.goto('/__depth-test')
  const bytes = Array.from(minimalGlb())
  const result = await page.evaluate(async ({ bytes, viewportUrl, threeUrl }) => {
    const { createSceneContainerInstance } = await import(viewportUrl)
    const { MeshPhysicalMaterial } = await import(threeUrl)
    const pose = { position: [0, 30, 92], target: [0, 30, 0] }
    const model = { id: 'test-model', position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] }
    const probe = document.createElement('canvas').getContext('webgl2', { alpha: true, antialias: false })
    const canUseD32F = Boolean(probe.getExtension('EXT_clip_control')) && probe.getParameter(probe.SAMPLES) === 0
      && [probe.RED_BITS, probe.GREEN_BITS, probe.BLUE_BITS, probe.ALPHA_BITS].every(c => probe.getParameter(c) === 8)
      && [probe.RGBA8, probe.DEPTH_COMPONENT32F].every(format =>
        probe.getInternalformatParameter(probe.RENDERBUFFER, format, probe.SAMPLES).includes(4))
    probe.getExtension('WEBGL_lose_context')?.loseContext()
    async function run(disableReversedDepth) {
      const original = WebGL2RenderingContext.prototype.getExtension
      if (disableReversedDepth) WebGL2RenderingContext.prototype.getExtension = function (name) {
        return name === 'EXT_clip_control' ? null : original.call(this, name)
      }
      let core, mainDepth, instance
      try {
        instance = createSceneContainerInstance(document.querySelector('#view'), {
          id: 'depth-test', baseline: { container: { id: 'view' }, slot: { id: 'test', containerId: 'view' }, model, camera: pose,
            background: { mode: 'gradient', centerColor: '#ffffff', edgeColor: '#eeeeee', centerX: 50, centerY: 50 } },
          geometries: [{ ...model, assetKey: 'box', placementId: 1, modelId: 1, versionId: 1, vegetationEnabled: true,
            transform: { upAxis: 'y', forwardAxis: 'z' } }], vegetationInputs: {},
          assetBuffer: async () => Uint8Array.from(bytes).buffer,
          onGltfParsed(gltf) {
            gltf.scene.traverse(mesh => {
              if (!mesh.isMesh) return
              mesh.material.dispose()
              mesh.material = new MeshPhysicalMaterial({ transmission: 0.12, emissive: 0x00ff00, color: 0x004400 })
            })
          },
          modelExtension: {
            placementIds: new Set(), onInit(viewport) { core = viewport },
            attach(root) {
              root.traverse(mesh => {
                if (!mesh.isMesh) return
                mesh.onBeforeRender = renderer => {
                  if (renderer.getRenderTarget()) return
                  const gl = renderer.getContext()
                  mainDepth = [gl.getParameter(gl.DEPTH_BITS), gl.getParameter(gl.SAMPLES)]
                }
              })
            }, beforeDraw() {}, onContextLost() {}, onContextRestored() {}, dispose() {},
          },
        }, () => { throw Error('正式绘制上下文提前中断') })
        await instance.mount()
        const { renderer, canvas } = core, gl = renderer.getContext()
        const read = (x, y) => {
          const px = new Uint8Array(4)
          gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px)
          return [...px]
        }
        const sample = () => {
          core.draw()
          return { mainDepth, center: read(canvas.width >> 1, canvas.height >> 1), corner: read(0, 0),
            screen: gl.getParameter(gl.FRAMEBUFFER_BINDING) === null, error: gl.getError(),
            transmission: renderer.renderLists.get(core.scene, 0).transmissive.length }
        }
        const plain = sample()
        instance.setImageAdjustments({ bloom: true })
        const bloom = sample()
        const extension = gl.getExtension('WEBGL_lose_context')
        let recovery
        if (extension) {
          const lost = new Promise(resolve => canvas.addEventListener('webglcontextlost', resolve, { once: true }))
          const restored = new Promise(resolve => canvas.addEventListener('webglcontextrestored', resolve, { once: true }))
          extension.loseContext()
          await lost
          await new Promise(resolve => setTimeout(resolve, 100))
          extension.restoreContext()
          await restored
          recovery = sample()
        }
        return { restored: canvas.dataset.contextState, reversed: renderer.capabilities.reversedDepthBuffer,
          log: renderer.capabilities.logarithmicDepthBuffer, screenSamples: gl.getParameter(gl.SAMPLES),
          bloomActive: JSON.parse(canvas.dataset.imageAdjustments).bloom, plain, bloom, recovery }
      } finally {
        instance?.dispose()
        WebGL2RenderingContext.prototype.getExtension = original
      }
    }
    return { canUseD32F, native: await run(false), fallback: await run(true) }
  }, { bytes, viewportUrl: '/twin/formal-scene/assets/scene-viewport.js', threeUrl: '/twin/formal-scene/assets/three.module.min.js' })
  await record(info, 'depth-output', result)
  expect(result.native).toMatchObject({ reversed: result.canUseD32F, log: !result.canUseD32F, bloomActive: true })
  expect(result.fallback).toMatchObject({ reversed: false, log: true, bloomActive: true })
  for (const variant of [result.native, result.fallback]) {
    if (variant.recovery) expect(variant.restored).toBe('restored')
    expect(variant.plain.corner[3]).toBe(0)
    for (const sample of [variant.plain, variant.bloom, variant.recovery].filter(Boolean)) {
      expect(sample).toMatchObject({ screen: true, error: 0, transmission: 1 })
      if (variant.reversed) expect(sample.mainDepth).toEqual([32, 4])
      else expect(sample.mainDepth[1]).toBe(variant.screenSamples)
      expect(sample.center[1] - Math.max(sample.center[0], sample.center[2])).toBeGreaterThan(80)
    }
  }
})
