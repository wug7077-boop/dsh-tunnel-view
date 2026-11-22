import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import { chromium } from 'playwright'

const [address, outputDir] = process.argv.slice(2)
assert.ok(address && outputDir, '请传入隔离验证实例的地址和截图目录。此脚本会创建测试预设。')
const base = new URL(address)
assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(base.hostname))
const output = resolve(outputDir)
await mkdir(output, { recursive: true })
const browser = await chromium.launch({
  headless: false,
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
  args: ['--enable-unsafe-swiftshader'],
})
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 1040 } })
  const second = await browser.newPage()
  const address = new URL('/twin/environment-presets', base).href
  const name = '验收环境-' + Date.now()
  const save = async (target, expectedStatus = 200) => {
    const wait = target.waitForResponse(response => new URL(response.url()).pathname === '/twin/api/environment-presets/save')
    await target.locator('#env-save').click()
    const response = await wait
    assert.equal(response.status(), expectedStatus)
    return response.json()
  }
  await page.goto(address)
  await page.locator('#env-new:not([hidden])').click()
  await page.locator('#env-edit-name').fill(name)
  await page.locator('#env-edit-sun').fill('2')
  await page.locator('#env-edit-fog').fill('80')
  const created = await save(page)
  assert.equal(created.revision, 1)
  await page.getByRole('heading', { name, exact: true }).waitFor()
  await second.goto(page.url())
  await second.locator('#env-edit:not([hidden])').click()
  await second.locator('#env-edit-name').fill(name + ' 旧草稿')
  await page.locator('#env-edit:not([hidden])').click()
  await page.locator('#env-edit-name').fill(name + ' 已重命名')
  const renamed = await save(page)
  assert.equal(renamed.id, created.id)
  assert.equal(renamed.revision, 2)
  await save(second, 409)
  assert.equal(await second.locator('#env-edit-name').inputValue(), name + ' 旧草稿')
  await second.getByText(/草稿未保存/).waitFor()
  second.once('dialog', dialog => dialog.dismiss())
  await second.locator('#env-list button').first().click()
  assert.equal(await second.locator('#env-edit-name').inputValue(), name + ' 旧草稿')
  await page.getByRole('heading', { name: renamed.name, exact: true }).waitFor()
  const copyResult = page.waitForResponse(response => new URL(response.url()).pathname === '/twin/api/environment-presets/save')
  await page.locator('#env-copy').click()
  const copied = await (await copyResult).json()
  assert.notEqual(copied.id, renamed.id)
  assert.equal(copied.revision, 1)
  await page.getByRole('heading', { name: copied.name, exact: true }).waitFor()
  await page.locator('#env-edit').click()
  await page.screenshot({ path: resolve(output, '环境预设编辑.png'), fullPage: true })
  await page.locator('#env-cancel').click()
  await page.getByRole('link', { name: '在场景中预览' }).click()
  assert.equal(new URL(page.url()).searchParams.get('presetRevision'), String(copied.revision))
  const preview = page.waitForResponse(response => new URL(response.url()).pathname === '/twin/api/scene-verification/runs' &&
    response.request().method() === 'POST')
  await page.locator('#scene-run').click()
  const run = await (await preview).json()
  await page.locator(`#scene-viewport[data-run-id="${run.id}"] canvas[data-model-id]`).waitFor()
  assert.equal(run.baseline.environmentPreset.id, copied.id)
  assert.equal(run.baseline.environmentPreset.revision, copied.revision)
  assert.equal(run.baseline.lighting.directional.intensity, 2)
  assert.equal(run.baseline.fog.start, 80)
  console.log('新建、重命名、修订冲突保留草稿、复制和场景预览通过')
} finally {
  await browser.close()
}
