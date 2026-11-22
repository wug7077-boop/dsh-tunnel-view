import assert from 'node:assert/strict'
import { chromium } from 'playwright'

const [origin, modelFile] = process.argv.slice(2)
assert.ok(origin && modelFile, '请指定独立 DSH 实例和验收 GLB 文件。')
const base = new URL(origin)
assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(base.hostname))
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE })
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } })
page.on('pageerror', error => console.error(error.message))
const suffix = Date.now().toString(36)
const templateName = '验收元模型-' + suffix
const prefix = 'arch-' + suffix
const api = async (path, method = 'GET', data) => {
  const response = await page.request.fetch(new URL('/twin/api/' + path, base).href, { method, data })
  const body = await response.json()
  assert.equal(body.code, 0, response.status() + ' ' + body.message)
  return body.data
}
try {
  await page.goto(new URL('/twin/meta-models', base).href)
  await page.getByRole('button', { name: '新建元模型' }).click()
  const create = page.getByRole('dialog')
  await create.getByPlaceholder('元模型名称（如：摄像机）').fill(templateName)
  await create.getByPlaceholder('如：摄像机', { exact: true }).fill(prefix)
  await create.locator('input[type=file]').setInputFiles(modelFile)
  await create.getByRole('button', { name: /确\s*定/ }).click()
  const link = page.getByRole('link', { name: templateName, exact: true })
  await link.click()
  await page.getByRole('tab', { name: '实例管理' }).click()
  await page.getByRole('button', { name: /批量添加/ }).click()
  const batch = page.getByRole('dialog')
  await batch.locator('input[type=number]').fill('2')
  await batch.getByRole('button', { name: /确\s*定/ }).click()
  await page.getByText(prefix + '-2', { exact: true }).first().waitFor()
  const template = (await api('meta-models')).find(item => item.name === templateName)
  const detail = await api('meta-models/' + template.id)
  assert.ok(detail.currentVersion?.sha256)
  assert.equal(detail.instances.length, 2)
  assert.notEqual(detail.instances[0].id, detail.instances[1].id)
  assert.equal(detail.instances[0].modelId, detail.instances[1].modelId)
  const meshes = await api('models/' + detail.currentVersion.modelId + '/meshes')
  assert.ok(meshes.length > 0)
  await page.getByRole('tab', { name: '模块定义' }).click()
  await page.getByPlaceholder('如 lampHead（禁中文/空格）').fill('archBody')
  await page.getByPlaceholder('如 灯头').fill('拱圈主体')
  const pick = page.getByRole('combobox', { name: 'mesh 映射' })
  await pick.fill(String(meshes[0].id))
  await pick.press('Enter')
  await page.getByRole('button', { name: '创建模块' }).click()
  await page.getByRole('cell', { name: '拱圈主体', exact: true }).waitFor()
  await page.reload()
  await page.getByRole('tab', { name: '模块定义' }).click()
  await page.getByRole('cell', { name: '拱圈主体', exact: true }).waitFor()
  const modules = await api('meta-models/' + template.id + '/modules')
  assert.equal(modules[0].resourceVersionId, detail.currentVersion.id)
  assert.deepEqual(modules[0].meshPaths, [meshes[0].nodePath])
  console.log('元模型、真实 GLB 上传发布、模块保存和批量实例已通过浏览器验证')
} catch (error) {
  console.error('验收页面', page.url(), (await page.locator('main').innerText().catch(() => '')).slice(0, 2500))
  throw error
} finally {
  await browser.close()
}
