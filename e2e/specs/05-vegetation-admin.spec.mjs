import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { findBrowser } from '../harness/browser.mjs'
import { randomUUID } from 'node:crypto'
import { expect, record, recordShot, test } from '../harness/assertions.mjs'
import { call, must } from '../harness/seed-minimal.mjs'

const editorPath = '/twin/plugins?plugin=vegetation&tab=config'
const adminPath = '/twin/api/vegetation/admin'
const methods = ['applyConfigChanges', 'configure', 'createDraftStore', 'diff', 'draw', 'equalValues',
  'initial', 'prepare', 'resources', 'validate']
const nameInput = page => page.getByRole('textbox', { name: '预设名称', exact: true })
const enabled = page => page.getByRole('checkbox', { name: '启用植被预设', exact: true })
const status = page => page.locator('#dirty')
const read = async (origin, path = adminPath) => must(await call(origin, path), 200, path).body

async function confirmWrite(page, action, confirmation) {
  await page.getByRole('button', { name: action, exact: true }).click()
  const [response] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname.startsWith('/twin/api/vegetation/presets') && response.request().method() !== 'GET'),
    page.getByRole('dialog').getByRole('button', { name: confirmation, exact: true }).click(),
  ])
  expect(response.status()).toBe(200)
  return response.json()
}

test('植被配置页的 ESM 命名导出提供十个编辑器方法且没有全局变量 @packed @smoke', async ({ page, monitor }, testInfo) => {
  await page.goto('/twin/plugins')
  await expect(page.locator('[data-plugin="vegetation"]').first()).toBeVisible()
  expect(await page.locator('link[rel="icon"]').getAttribute('href')).toMatch(/^data:image\/svg/)
  expect(monitor.state.consoleErrors).toEqual([])
  expect((await page.goto(editorPath)).status()).toBe(200)
  await expect(nameInput(page)).toBeVisible()
  expect(await page.locator('[data-tab="config"]').count()).toBe(2)
  await page.locator('.veg-workspace').locator('[data-tab="config"]').click()
  await expect(page.locator('#config')).toBeVisible()
  const contract = await page.evaluate(async path => {
    const { vegEditor } = await import(path)
    return {
      globalIsUndefined: window.vegEditor === undefined,
      methodTypes: Object.fromEntries(Object.keys(vegEditor ?? {}).map(name => [name, typeof vegEditor[name]])),
    }
  }, '/twin/vegetation-config/vegetation-editor.js')
  await record(testInfo, '植被编辑器导出', contract)
  expect(contract.globalIsUndefined).toBe(true)
  expect(contract.methodTypes).toEqual(Object.fromEntries(methods.map(name => [name, 'function'])))
})

test('刷新恢复未保存的新预设名称与启用状态，已保存目录的修订保持原值 @packed @smoke', async ({ page, baseURL }, testInfo) => {
  const before = await read(baseURL)
  const draftName = 'E2E 未保存的植被预设'
  await page.goto(editorPath)
  await expect(nameInput(page)).toBeVisible()
  await page.getByRole('button', { name: '新建空白预设' }).click()
  await expect(nameInput(page)).toHaveValue('')
  await expect(enabled(page)).not.toBeChecked()
  await nameInput(page).fill(draftName)
  await enabled(page).check()
  await expect(status(page)).toHaveText('草稿 · 未保存')

  page.once('dialog', dialog => dialog.type() === 'beforeunload' ? dialog.accept() : dialog.dismiss())
  await page.reload()
  await expect(nameInput(page)).toHaveValue(draftName)
  await expect(enabled(page)).toBeChecked()
  await expect(status(page)).toHaveText('草稿 · 未保存')
  const after = await read(baseURL)
  const savedDraft = after.presets.find(preset => preset.name === draftName) ?? null
  await record(testInfo, '草稿刷新回读', { draftName, enabled: await enabled(page).isChecked(),
    beforeRevision: before.revision, afterRevision: after.revision, savedDraft })
  await recordShot(testInfo, 'draft-after-reload', await page.screenshot())
  expect(after.revision).toBe(before.revision)
  expect(savedDraft).toBeNull()
})

test('390px 工作台可新建、选择、编辑和删除植被预设，每次保存均推进目录修订 @packed @smoke @cross-page',
  async ({ page, baseURL }, testInfo) => {
    const before = await read(baseURL)
    const { defaultConfig } = await read(baseURL, '/twin/api/vegetation/vocabulary')
    const name = `E2E 植被 ${randomUUID().slice(0, 8)}`
    const updatedName = `${name} 已编辑`
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto('/twin/meta-models')
    await page.getByRole('button', { name: '页面导航' }).click()
    const navigation = page.getByRole('navigation', { name: '管理菜单' })
    await expect(navigation.getByRole('link', { name: /植被配置|网格绑定/ })).toHaveCount(0)
    await page.goto('/twin/vegetation-config')
    await expect(page).toHaveURL(baseURL + editorPath)
    await expect(nameInput(page)).toBeVisible()
    await page.getByRole('button', { name: '新建空白预设' }).click()
    await expect(nameInput(page)).toHaveValue('')
    await nameInput(page).fill(name)
    const created = await confirmWrite(page, '保存预设', '确认保存')
    await expect(status(page)).toHaveText('已保存')
    const afterCreate = await read(baseURL)
    const createdPreset = afterCreate.presets.find(preset => preset.id === created.id)
    expect(created.revision).toBe(before.revision + 1)
    expect(afterCreate.revision).toBe(created.revision)
    expect(createdPreset).toMatchObject({ name })
    expect(createdPreset.config).toEqual(defaultConfig)

    await nameInput(page).fill(updatedName)
    await enabled(page).check()
    const updated = await confirmWrite(page, '保存预设', '确认保存')
    await expect(status(page)).toHaveText('已保存')
    const afterUpdate = await read(baseURL)
    const updatedPreset = afterUpdate.presets.find(preset => preset.id === created.id)
    expect(updated).toMatchObject({ id: created.id, revision: created.revision + 1 })
    expect(afterUpdate.revision).toBe(updated.revision)
    expect(updatedPreset).toMatchObject({ name: updatedName })
    expect(updatedPreset.config).toEqual({ ...defaultConfig, enabled: true })
    const exported = await read(baseURL, `${adminPath}/export`)
    expect(exported).toMatchObject({ revision: updated.revision, vegetationPresets: expect.arrayContaining([updatedPreset]) })

    await page.reload()
    await expect(nameInput(page)).toHaveValue(updatedName)
    await expect(enabled(page)).toBeChecked()
    await page.getByRole('button', { name: '新建空白预设' }).click()
    await expect(nameInput(page)).toHaveValue('')
    const picker = page.getByRole('combobox', { name: '选择预设' })
    await expect(picker).toBeVisible()
    await picker.selectOption({ label: updatedName })
    await expect(nameInput(page)).toHaveValue(updatedName)
    await expect(enabled(page)).toBeChecked()
    const layout = await page.evaluate(() => ({ width: innerWidth, height: innerHeight, scrollWidth: document.documentElement.scrollWidth }))
    expect(layout.scrollWidth).toBeLessThanOrEqual(layout.width)
    await recordShot(testInfo, 'narrow-preset-selected', await page.screenshot())

    const deleted = await confirmWrite(page, '删除', '确认')
    const afterDelete = await read(baseURL)
    const deletedPreset = afterDelete.presets.find(preset => preset.id === created.id) ?? null
    await expect(picker.getByRole('option', { name: updatedName, exact: true })).toHaveCount(0)
    await record(testInfo, '植被预设修订与窄屏', { initialRevision: before.revision, layout,
      created: { ...created, persisted: createdPreset }, updated: { ...updated, persisted: updatedPreset },
      exportRevision: exported.revision, deleted: { ...deleted, persistedRevision: afterDelete.revision, persisted: deletedPreset } })
    expect(deleted.revision).toBe(updated.revision + 1)
    expect(afterDelete.revision).toBe(deleted.revision)
    expect(deletedPreset).toBeNull()
  })

test('同号植被模型按来源选择绑定并支持离线地形解绑 @packed', async ({ page, baseURL }, testInfo) => {
  const catalog = await read(baseURL)
  const { defaultConfig } = await read(baseURL, '/twin/api/vegetation/vocabulary')
  const presetId = 'e2e-source-preset'
  const mesh = { meshNodeId: 1, name: '同号面', gltfNodeIndex: 0, gltfMeshIndex: 0, primitiveIndex: 0,
    presetId, materialPresetId: null, bindingSource: 'explicit' }
  const model = { modelId: 1, versionId: 2, version: 'v1', sha256: 'a'.repeat(64), meshes: [mesh] }
  const mock = { ...catalog, presets: [{ id: presetId, name: '同号绑定预设', config: defaultConfig }], models: [
    { ...model, modelName: '资产模型', glbUrl: '/assets.glb' },
    { ...model, modelName: '地形模型', assetSource: 'terrain', glbUrl: null },
  ] }
  const writes = []
  const overview = await read(baseURL, '/twin/api/vegetation/overview')
  await page.route('**/vegetation/overview', route => route.fulfill({ json: { ...overview, presets: mock.presets, terrainOnline: mock.terrainOnline } }))
  const historical = { ...model, modelName: '旧摘要模型', modelId: 3, sha256: 'c'.repeat(64) }
  await page.route('**/instances/default/meshes', route => route.fulfill({ json: { ...mock, staleBindings: [historical] } }))
  mock.models.push({ ...historical, modelName: '当前摘要模型', glbUrl: '/changed.glb',
    sha256: 'd'.repeat(64), meshes: [{ ...mesh, presetId: null }], bindingConflict: true })
  const batches = []
  await page.route('**/bindings/batch', route => {
    batches.push(route.request().postDataJSON())
    return route.fulfill({ json: { revision: mock.revision + 1 } })
  })
  await page.route('**/instances/default/bindings', route => {
    writes.push(route.request().postDataJSON())
    return route.fulfill({ json: { revision: mock.revision + 1 } })
  })
  await page.goto(`${editorPath}&assetSource=terrain&modelId=1&versionId=2&gltfNodeIndex=0&gltfMeshIndex=0&primitiveIndex=0`)
  await expect(page.locator('#allTargets')).toHaveValue(/"assetSource":"terrain"/)
  await expect(page.locator('#bindingAvailability')).toHaveText('地形插件未启用，可解绑清理历史绑定')
  const staleRow = page.locator('.veg-mesh').filter({ hasText: '旧摘要模型' })
  const offlineRow = page.locator('.veg-mesh').filter({ hasText: '地形模型' })
  for (const row of [staleRow, offlineRow]) {
    await expect(row.getByRole('combobox')).toBeDisabled()
    await row.getByRole('checkbox').check()
  }
  await expect(page.locator('#batchBind')).toBeDisabled()
  await page.locator('#batchUnbind').click()
  await expect.poll(() => batches.length).toBe(1)
  expect(batches[0].bindings).toEqual(expect.arrayContaining([model, historical].map(m =>
    expect.objectContaining({ target: expect.objectContaining({ sha256: m.sha256 }), presetId: null }))))
  await expect(page.locator('#bind')).toBeDisabled()
  await expect(page.locator('#unbind')).toBeEnabled()
  await page.locator('#unbind').click()
  await expect.poll(() => writes.length).toBe(1)
  expect(writes.shift()).toMatchObject({ presetId: null, target: { assetSource: 'terrain', sha256: model.sha256 } })
  await expect(page.locator('#refs .ref').filter({ hasText: '地形模型' }).getByRole('button')).toBeDisabled()
  await page.getByRole('button', { name: '预设库与 3D 预览' }).click()
  await page.getByRole('button', { name: '真实预览' }).click()
  await page.locator('#targets').selectOption(await page.locator('#targets option').filter({ hasText: '地形 · 地形模型' }).getAttribute('value'))
  await expect(page.locator('#previewAvailability')).toHaveText('地形插件未启用，可解绑清理历史绑定')
  await expect(page.locator('#openPreview')).toBeDisabled()
  await recordShot(testInfo, 'offline-terrain-preview', await page.screenshot())
  await page.getByRole('button', { name: '植被实例与容器 Mesh 绑定', exact: true }).click()
  const picker = page.locator('#allTargets')
  await picker.selectOption(await picker.locator('option').filter({ hasText: '当前摘要模型' }).getAttribute('value'))
  await expect(page.locator('#bind')).toBeDisabled()
  await expect(page.locator('#bindingAvailability')).toContainText('其他实例')
  await page.locator('#allTargets').selectOption(await page.locator('#allTargets option').filter({ hasText: '资产模型' }).getAttribute('value'))
  await expect(page.locator('#bind')).toBeEnabled()
  await page.locator('#bind').click()
  await expect.poll(() => writes.length).toBe(1)
  expect(writes[0].target).toMatchObject({ assetSource: 'assets', modelId: 1, versionId: 2, gltfNodeIndex: 0, gltfMeshIndex: 0, primitiveIndex: 0 })
  await picker.selectOption(await picker.locator('option').filter({ hasText: '地形模型' }).getAttribute('value'))
  mock.terrainOnline = true
  await page.reload()
  await expect(page.locator('#bindingAvailability')).toHaveText('该地形版本当前未发布（已切换版本或模型已删除），暂不可预览或新建绑定，可解绑清理历史绑定')
  await expect(page.locator('#bind')).toBeDisabled()
  await expect(page.locator('#unbind')).toBeEnabled()
  mock.models[1].glbUrl = '/terrain.glb'
  await page.reload()
  await page.locator('#bind').click()
  await expect.poll(() => writes.length).toBe(2)
  expect(writes[1].target).toMatchObject({ assetSource: 'terrain', modelId: 1, versionId: 2, gltfNodeIndex: 0, gltfMeshIndex: 0, primitiveIndex: 0 })
  await record(testInfo, '双来源同号选择', { offlineTerrainCleanup: true, postedTargets: writes.map(write => write.target) })
  await recordShot(testInfo, 'same-id-source-selection', await page.screenshot())
})

test('精确植被深链在拓扑往返后保留新选的图元和预设 @packed', async ({ page, baseURL }) => {
  const { models } = await read(baseURL, '/twin/api/vegetation/instances/default/meshes')
  const model = models.find(m => m.meshes.some(mesh => mesh.gltfNodeIndex === 48 && mesh.gltfMeshIndex === 38))
  const precise = { assetSource: model.assetSource ?? 'assets', modelId: model.modelId, versionId: model.versionId,
    sha256: model.sha256, gltfNodeIndex: 48, gltfMeshIndex: 38, primitiveIndex: 0 }
  const roundTrip = async () => {
    await page.getByRole('tab', { name: '拓扑', exact: false }).click()
    await page.getByRole('tab', { name: '插件配置项' }).click()
  }
  await page.goto(editorPath + '&' + new URLSearchParams({ source: 'mesh', ...precise }))
  const mesh = page.locator('#allTargets')
  await expect(mesh).toHaveValue(JSON.stringify(precise))
  const next = JSON.stringify({ ...precise, primitiveIndex: 1 })
  await mesh.selectOption(next)
  await roundTrip()
  await expect(mesh).toHaveValue(next)

  const { presets: [first, another] } = await read(baseURL, '/twin/api/vegetation/presets')
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto(editorPath + '&' + new URLSearchParams({ source: 'presets', preset: first.id }))
  const preset = page.locator('#pick')
  await expect(preset).toHaveValue(first.id)
  await preset.selectOption(another.id)
  await roundTrip()
  await expect(preset).toHaveValue(another.id)
})

test('Open Design 对照两个植被工作区在桌面与窄屏均无横向溢出和卡片重叠 @packed', async ({ baseURL }, info) => {
  const { stdout } = await promisify(execFile)(process.execPath, ['scripts/verify/verify-open-design.mjs', baseURL,
    new URL('../../docs/explanation/design/vegetation-plugin-prototype/index.html', import.meta.url).href,
    info.outputPath('vegetation-parity')], { env: { ...process.env, PLAYWRIGHT_CHROMIUM_EXECUTABLE: findBrowser().executablePath } })
  await record(info, '双工作区尺寸', stdout)
})

test('预设保存冲突保留草稿，标签切换中止目录恢复请求 @packed', async ({ page, monitor }) => {
  await page.route('**/twin/api/vegetation/presets/*', route => {
    monitor.expectStatus('PUT', new URL(route.request().url()).pathname, 409)
    return route.fulfill({ status: 409, json: { message: '修订冲突' } })
  }, { times: 1 })
  await page.goto(editorPath)
  await nameInput(page).fill('冲突后保留的预设草稿')
  await page.getByRole('button', { name: '保存预设' }).click()
  const overviewPath = '/twin/api/vegetation/overview'
  const releaseRecovery = Promise.withResolvers()
  await page.route('**' + overviewPath, async route => {
    await releaseRecovery.promise
    await route.continue().catch(() => {})
  }, { times: 1 })
  try {
    const [recovery] = await Promise.all([
      page.waitForRequest(request => new URL(request.url()).pathname === overviewPath, { timeout: 10000 }),
      page.getByRole('button', { name: '确认保存' }).click(),
    ])
    const [confirmation, failed] = await Promise.all([
      page.waitForEvent('dialog', { timeout: 5000 }).then(async dialog => {
        await dialog.accept()
        return dialog
      }),
      page.waitForEvent('requestfailed', { predicate: request => request === recovery, timeout: 5000 }),
      page.getByRole('tab', { name: '拓扑', exact: false }).click(),
    ])
    expect(confirmation.type()).toBe('confirm')
    expect(confirmation.message()).toContain('未保存的修改')
    expect(failed.failure()?.errorText).toBe('net::ERR_ABORTED')
    await expect(page.locator('.veg-workspace')).toHaveCount(0)
  } finally {
    releaseRecovery.resolve()
  }
  await page.getByRole('tab', { name: '插件配置项' }).click()
  await expect(nameInput(page)).toHaveValue('冲突后保留的预设草稿')
  await expect(status(page)).toContainText('未保存')
})

test('旧深链保留容器筛选，具名植被实例可新建、改名和删除 @packed', async ({ page, baseURL }) => {
  const path = '/twin/vegetation-config/?source=mesh&container=scene-s2&instance=default&plugin=other&tab=debug'
  for (const redirectPath of ['/twin/vegetation-config', '/twin/vegetation-config/']) {
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
      const denied = await page.request.fetch(redirectPath, { method })
      expect(denied.status()).toBe(405)
      expect(denied.headers()).toMatchObject({ 'cache-control': 'no-store', allow: 'GET, HEAD' })
      expect(await denied.text()).toBe('')
    }
  }
  const redirect = await page.request.get(path, { maxRedirects: 0 })
  expect(redirect.status()).toBe(302)
  await page.goto(path)
  await expect(page).toHaveURL(baseURL + editorPath + '&source=mesh&container=scene-s2&instance=default')
  const workspace = page.locator('#meshWorkspace')
  await expect(workspace).toBeVisible()
  await expect(workspace.getByLabel('容器筛选')).toHaveValue('scene-s2')
  await expect(workspace.getByRole('button', { name: '删除实例' })).toBeDisabled()
  await workspace.getByLabel('容器筛选').selectOption('scene-s1')
  await expect(page).toHaveURL(/container=scene-s1/)
  await page.getByRole('tab', { name: '拓扑', exact: false }).click()
  expect(new URL(page.url()).searchParams.has('container')).toBe(false)
  await page.getByRole('tab', { name: '插件配置项' }).click()
  await expect(workspace.getByLabel('容器筛选')).toHaveValue('scene-s1')
  const name = 'E2E 实例 ' + randomUUID()
  const selected = workspace.getByLabel('已有方案')
  await workspace.getByLabel('方案名称').fill(name)
  await workspace.getByRole('button', { name: '新建', exact: true }).click()
  await expect(selected.locator('option:checked')).toHaveText(name)
  await workspace.getByLabel('方案名称').fill(name + ' 改名')
  await workspace.getByRole('button', { name: '重命名' }).click()
  await expect(selected.locator('option:checked')).toHaveText(name + ' 改名')
  page.once('dialog', dialog => dialog.accept())
  await workspace.getByRole('button', { name: '删除实例' }).click()
  await expect(selected).toHaveValue('default')
  await expect(selected.getByRole('option', { name: name + ' 改名' })).toHaveCount(0)
})

test('初次读取失败后可重试，加载期间编辑控件不可操作 @packed', async ({ page, monitor }) => {
  const started = Promise.withResolvers(), release = Promise.withResolvers()
  const path = '/twin/api/vegetation/overview'
  monitor.expectStatus('GET', path, 503)
  await page.route('**' + path, async route => {
    started.resolve()
    await release.promise
    await route.fulfill({ status: 503, json: { message: '目录暂不可用' } })
  }, { times: 1 })
  await page.goto(editorPath)
  await started.promise
  await expect(page.locator('.veg-workspace')).toHaveJSProperty('inert', true)
  release.resolve()
  await page.getByRole('button', { name: '重新加载植被配置' }).click()
  await expect(page.locator('.veg-workspace')).toHaveJSProperty('inert', false)
  await page.locator('#create').click()
  await expect(nameInput(page)).toHaveValue('')
})

test('关闭模板后容器切换保留新目录，实例切换失败保留原写入身份 @packed', async ({ page, baseURL, monitor }) => {
  const overview = await read(baseURL, '/twin/api/vegetation/overview')
  const { models } = await read(baseURL, '/twin/api/vegetation/instances/default/meshes')
  const row = models.find(m => m.meshes.length)
  const started = Promise.withResolvers(), release = Promise.withResolvers()
  const path = '/twin/api/vegetation/instances/'
  let hold = false, fail = false
  await page.route('**/vegetation/overview', route => route.fulfill({ json: {
    ...overview, instances: [...overview.instances, { id: 'second', name: '第二实例' }],
  } }))
  await page.route('**/instances/*/meshes*', async route => {
    const url = new URL(route.request().url())
    if (hold) {
      hold = false
      started.resolve()
      await release.promise
    }
    if (fail) {
      monitor.expectStatus('GET', url.pathname + url.search, 503)
      return route.fulfill({ status: 503, json: { message: '读取失败' } })
    }
    const modelName = url.searchParams.get('containerId')
    return route.fulfill({ json: { revision: overview.revision, models: [{ ...row, glbUrl: '/fixture.glb', modelName }] } })
  })
  await page.goto(editorPath + '&container=scene-s2')
  await expect(nameInput(page)).toBeVisible()
  hold = true
  await page.locator('#templates').click()
  await started.promise
  await page.locator('#closeTemplates').click()
  await page.locator('[data-work="meshes"]').click()
  await page.locator('#container').selectOption('scene-s1')
  await expect(page.locator('.veg-mesh').first()).toContainText('scene-s1')
  release.resolve()
  await expect(page.locator('.veg-mesh').first()).toContainText('scene-s1')
  const pick = page.locator('.veg-mesh input').first()
  await pick.check()
  fail = true
  await page.locator('#instance').selectOption('second')
  await expect(page.locator('#instanceStatus')).toContainText('刷新失败')
  await expect(page.locator('#instance')).toHaveValue('default')
  fail = false
  await page.route('**/bindings/batch', route => route.fulfill({ json: { revision: overview.revision + 1 } }))
  const sent = page.waitForRequest(req => req.url().endsWith('/bindings/batch'))
  await page.locator('#batchBind').click()
  const write = await sent
  expect(new URL(write.url()).pathname).toBe(path + 'default/bindings/batch')
  expect(write.postDataJSON().expectRevision).toBe(overview.revision)
})

test('模板刷新卸载后不更新已移除的列表，已提交写入在卸载后广播修订 @packed', async ({ page, baseURL }) => {
  await page.goto(editorPath)
  await expect(nameInput(page)).toBeVisible()
  const pending = Promise.withResolvers(), release = Promise.withResolvers()
  await page.route('**/instances/default/meshes', async route => {
    pending.resolve()
    await release.promise
    await route.abort().catch(() => {})
  }, { times: 1 })
  await page.locator('#templates').click()
  await pending.promise
  const detached = await page.locator('#templateList').elementHandle()
  const before = await detached.textContent()
  // The modal blocks direct pointer navigation. Browser history can still leave the panel.
  await page.evaluate(() => {
    history.pushState(null, '', '/twin/plugins?plugin=vegetation&tab=topology')
    dispatchEvent(new PopStateEvent('popstate'))
  })
  await expect(page.locator('.veg-workspace')).toHaveCount(0)
  release.resolve()
  await page.getByRole('tab', { name: '插件配置项' }).click()
  await expect(nameInput(page)).toBeVisible()
  expect(await detached.textContent()).toBe(before)
  const committed = Promise.withResolvers(), deliver = Promise.withResolvers()
  await page.route('**/vegetation/instances', async route => {
    const response = await route.fetch()
    committed.resolve(await response.json())
    await deliver.promise
    await route.fulfill({ response })
  })
  await page.evaluate(() => {
    window.revisions = []
    window.revisionListener = new BroadcastChannel('tunnel-vegetation')
    window.revisionListener.onmessage = e => window.revisions.push(e.data.revision)
  })
  await page.locator('[data-work="meshes"]').click()
  await page.locator('#instanceName').fill('延迟确认 ' + randomUUID())
  await page.locator('[data-op="create"]').click()
  const saved = await committed.promise
  try {
    await page.getByRole('tab', { name: '拓扑', exact: false }).click()
    await expect(page.locator('.veg-workspace')).toHaveCount(0)
    deliver.resolve()
    await expect.poll(() => page.evaluate(() => window.revisions)).toEqual([saved.revision])
  } finally {
    deliver.resolve()
    must(await call(baseURL, '/twin/api/vegetation/instances/' + saved.id,
      { method: 'DELETE', body: { expectRevision: saved.revision } }), 200, '清理延迟写入的实例')
  }
})
