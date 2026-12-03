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

test('植被配置页的 ESM 命名导出提供十个编辑器方法且没有全局变量 @packed @smoke', async ({ page }, testInfo) => {
  expect((await page.goto(editorPath)).status()).toBe(200)
  await expect(nameInput(page)).toBeVisible()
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

test('同号植被模型按来源选择绑定并保留离线地形只读状态 @packed', async ({ page, baseURL }, testInfo) => {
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
  await page.route('**/instances/default/meshes', route => route.fulfill({ json: mock }))
  await page.route('**/instances/default/bindings', route => {
    writes.push(route.request().postDataJSON())
    return route.fulfill({ json: { revision: mock.revision + 1 } })
  })
  await page.goto(`${editorPath}&assetSource=terrain&modelId=1&versionId=2&gltfNodeIndex=0&gltfMeshIndex=0&primitiveIndex=0`)
  await expect(page.locator('#allTargets')).toHaveValue(/"assetSource":"terrain"/)
  await expect(page.locator('#bindingAvailability')).toHaveText('地形插件未启用，暂不可预览或新建地形绑定')
  await expect(page.locator('#bind')).toBeDisabled()
  await expect(page.locator('#unbind')).toBeDisabled()
  await expect(page.locator('#refs .ref').filter({ hasText: '地形模型' }).getByRole('button')).toBeDisabled()
  await page.getByRole('button', { name: '预设库与 3D 预览' }).click()
  await page.getByRole('button', { name: '真实预览' }).click()
  await page.locator('#targets').selectOption(await page.locator('#targets option').filter({ hasText: '地形 · 地形模型' }).getAttribute('value'))
  await expect(page.locator('#previewAvailability')).toHaveText('地形插件未启用，暂不可预览或新建地形绑定')
  await expect(page.locator('#openPreview')).toBeDisabled()
  await recordShot(testInfo, 'offline-terrain-preview', await page.screenshot())
  await page.getByRole('button', { name: '植被实例与容器 Mesh 绑定', exact: true }).click()
  await page.locator('#allTargets').selectOption(await page.locator('#allTargets option').filter({ hasText: '资产模型' }).getAttribute('value'))
  await expect(page.locator('#bind')).toBeEnabled()
  await page.locator('#bind').click()
  await expect.poll(() => writes.length).toBe(1)
  expect(writes[0].target).toMatchObject({ assetSource: 'assets', modelId: 1, versionId: 2, gltfNodeIndex: 0, gltfMeshIndex: 0, primitiveIndex: 0 })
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
  await record(testInfo, '双来源同号选择', { offlineTerrainReadOnly: true, postedTargets: writes.map(write => write.target) })
  await recordShot(testInfo, 'same-id-source-selection', await page.screenshot())
})

test('Open Design 对照两个植被工作区在桌面与窄屏均无横向溢出和卡片重叠 @packed', async ({ baseURL }, info) => {
  const { stdout } = await promisify(execFile)(process.execPath, ['scripts/verify/verify-open-design.mjs', baseURL,
    new URL('../../docs/explanation/design/vegetation-plugin-prototype/index.html', import.meta.url).href,
    info.outputPath('vegetation-parity')], { env: { ...process.env, PLAYWRIGHT_CHROMIUM_EXECUTABLE: findBrowser().executablePath } })
  await record(info, '双工作区尺寸', stdout)
})

test('预设保存冲突保留草稿，标签切换中止目录恢复请求 @packed', async ({ page, monitor }) => {
  let recovery = false
  const loaded = Promise.withResolvers()
  let finishRecovery
  await page.route('**/twin/api/vegetation/overview', async route => {
    if (recovery) {
      loaded.resolve()
      await new Promise(resolve => { finishRecovery = resolve })
      await route.abort().catch(() => {})
    } else await route.continue()
  })
  await page.route('**/twin/api/vegetation/presets/*', route => {
    monitor.expectStatus('PUT', new URL(route.request().url()).pathname, 409)
    recovery = true
    return route.fulfill({ status: 409, json: { message: '修订冲突' } })
  })
  await page.goto(editorPath)
  await nameInput(page).fill('冲突后保留的预设草稿')
  await page.getByRole('button', { name: '保存预设' }).click()
  await page.getByRole('button', { name: '确认保存' }).click()
  await loaded.promise
  await page.getByRole('tab', { name: '拓扑', exact: false }).click()
  finishRecovery()
  recovery = false
  await page.getByRole('tab', { name: '插件配置项' }).click()
  await expect(nameInput(page)).toHaveValue('冲突后保留的预设草稿')
  await expect(status(page)).toContainText('未保存')
})

test('旧深链保留容器筛选，具名植被实例可新建、改名和删除 @packed', async ({ page, baseURL }) => {
  const path = '/twin/vegetation-config/?source=mesh&container=scene-s2&instance=default&plugin=other&tab=debug'
  const redirect = await page.request.get(path, { maxRedirects: 0 })
  expect(redirect.status()).toBe(302)
  await page.goto(path)
  await expect(page).toHaveURL(baseURL + editorPath + '&source=mesh&container=scene-s2&instance=default')
  const workspace = page.locator('#meshWorkspace')
  await expect(workspace).toBeVisible()
  await expect(workspace.getByLabel('容器筛选')).toHaveValue('scene-s2')
  await expect(workspace.getByRole('button', { name: '删除实例' })).toBeDisabled()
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
