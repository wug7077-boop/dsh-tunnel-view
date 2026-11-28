import { randomUUID } from 'node:crypto'
import { expect, record, recordShot, test } from '../harness/assertions.mjs'
import { call, must } from '../harness/seed-minimal.mjs'

const editorPath = '/twin/vegetation-config'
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
    page.waitForResponse(response => new URL(response.url()).pathname === adminPath && response.request().method() === 'POST'),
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
  }, `${editorPath}/vegetation-editor.js`)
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
    await page.getByRole('navigation', { name: '管理菜单' }).getByRole('link', { name: '植被配置', exact: true }).click()
    await expect(page).toHaveURL(baseURL + editorPath)
    await expect(nameInput(page)).toBeVisible()
    await page.getByRole('button', { name: '新建空白预设' }).click()
    await expect(nameInput(page)).toHaveValue('')
    await nameInput(page).fill(name)
    const created = await confirmWrite(page, '保存预设', '确认保存')
    await expect(status(page)).toHaveText('已保存')
    const afterCreate = await read(baseURL)
    const createdPreset = afterCreate.presets.find(preset => preset.id === created.presetId)
    expect(created.revision).toBe(before.revision + 1)
    expect(afterCreate.revision).toBe(created.revision)
    expect(createdPreset).toMatchObject({ name })
    expect(createdPreset.config).toEqual(defaultConfig)

    await nameInput(page).fill(updatedName)
    await enabled(page).check()
    const updated = await confirmWrite(page, '保存预设', '确认保存')
    await expect(status(page)).toHaveText('已保存')
    const afterUpdate = await read(baseURL)
    const updatedPreset = afterUpdate.presets.find(preset => preset.id === created.presetId)
    expect(updated).toMatchObject({ presetId: created.presetId, revision: created.revision + 1 })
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
    const deletedPreset = afterDelete.presets.find(preset => preset.id === created.presetId) ?? null
    await expect(picker.getByRole('option', { name: updatedName, exact: true })).toHaveCount(0)
    await record(testInfo, '植被预设修订与窄屏', { initialRevision: before.revision, layout,
      created: { ...created, persisted: createdPreset }, updated: { ...updated, persisted: updatedPreset },
      exportRevision: exported.revision, deleted: { ...deleted, persistedRevision: afterDelete.revision, persisted: deletedPreset } })
    expect(deleted.revision).toBe(updated.revision + 1)
    expect(afterDelete.revision).toBe(deleted.revision)
    expect(deletedPreset).toBeNull()
  })
