import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { assertLoopbackUrl } from './verify-seedthree-packages-lib.mjs'

/**
 * Run with an already authenticated Playwright page on a disposable loopback DSH profile.
 * Save and reload a unique white-oak preset through the protected management menu.
 */
async function verifyMenuSave(page, origin, name) {
  const base = new URL(origin)
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname))
  const api = new URL('/twin/api/vegetation/admin', base).href
  const read = async path => {
    const response = await page.request.get(path)
    assert.equal(response.status(), 200)
    return response.json()
  }
  const before = await read(api)
  const vocabulary = await read(new URL('/twin/api/vegetation/vocabulary', base).href)
  await page.goto(new URL('/twin/models', base).href)
  const link = page.locator('#admin-menu').getByRole('link', { name: '插件管理', exact: true })
  if (!await link.isVisible()) await page.locator('#admin-menu-toggle').click()
  await link.click()
  await page.locator('[data-plugin="vegetation"] .plugin-card-link').click()
  await page.getByRole('tab', { name: '配置项' }).click()
  await page.locator('#presets button').first().waitFor()
  await page.locator('#create').click()
  const input = page.getByLabel('预设名称', { exact: true })
  assert.equal(await input.inputValue(), '')

  async function save(nextName, operation) {
    await input.fill(nextName)
    await page.locator('#save').click()
    const [reply] = await Promise.all([
      page.waitForResponse(response => response.url().startsWith(new URL('/twin/api/vegetation/presets', base).href) && response.request().method() === (operation === 'create' ? 'POST' : 'PUT')),
      page.locator('#apply').click(),
    ])
    assert.equal(reply.status(), 200)
    await page.waitForFunction(() => document.querySelector('#dirty')?.textContent === '已保存')
    return reply.json()
  }

  const created = await save(name, 'create')
  assert.ok(created.id)
  assert.equal(created.revision, before.revision + 1)
  assert.deepEqual((await read(api)).presets.find(p => p.id === created.id).config, vocabulary.defaultConfig)
  const updatedName = name + ' 已修改'
  const updated = await save(updatedName, 'update')
  assert.equal(updated.revision, created.revision + 1)
  await page.reload()
  await page.locator('#presets button').filter({ hasText: updatedName }).click()
  assert.equal(await input.inputValue(), updatedName)
  const exported = await read(api + '/export')
  assert.equal(exported.revision, updated.revision)
  const saved = exported.vegetationPresets.find(p => p.id === created.id)
  assert.equal(saved.name, updatedName)
  assert.deepEqual(saved.config, vocabulary.defaultConfig)
  return { presetId: created.id, createdRevision: created.revision, updatedRevision: updated.revision,
    name: saved.name, species: saved.config.trees.species, enabled: saved.config.enabled }
}

const [address, output] = process.argv.slice(2)
if (!address || !output || !process.env.VEGETATION_ADMIN_LOGIN_URL) {
  throw Error('Set VEGETATION_ADMIN_LOGIN_URL for an isolated profile and pass <loopback-origin> <evidence-directory>.')
}
const base = assertLoopbackUrl(address).origin
const login = assertLoopbackUrl(process.env.VEGETATION_ADMIN_LOGIN_URL)
assert.equal(login.origin, base)
const name = 'AC2 白橡树 ' + randomUUID()
const api = base + '/twin/api/vegetation/admin'
await mkdir(output, { recursive: true })
const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
  args: ['--disable-gpu', '--disable-software-rasterizer'] })
let context
try {
  context = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  const auth = await context.request.get(login.href, { maxRedirects: 0 }).catch(() => { throw Error('Login bootstrap failed') })
  assert.ok(auth.status() < 400)
  const page = await context.newPage()
  const downloaded = []
  page.on('request', req => { if (/\/seedthree\/|\/preview\.js$/.test(new URL(req.url()).pathname)) downloaded.push(req.url()) })
  const report = await verifyMenuSave(page, base, name)
  for (const [view, width, height] of [['desktop', 1440, 900], ['mobile', 390, 844]]) {
    await page.setViewportSize({ width, height })
    await page.screenshot({ path: join(output, view + '.png') })
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), view)
  }
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(base + '/twin/models#/mesh-manager?modelId=1&versionId=9779')
  const terrain = page.locator('tr[data-row-key="1001822"]')
  const next = page.locator('.ant-pagination-next')
  await page.locator('tr[data-row-key]').first().waitFor()
  while (!(await terrain.count()) && await next.count() && await next.getAttribute('aria-disabled') !== 'true') {
    const previous = await page.locator('tr[data-row-key]').first().getAttribute('data-row-key')
    await next.click()
    await page.waitForFunction(old => document.querySelector('tr[data-row-key]')?.dataset.rowKey !== old, previous)
  }
  await terrain.waitFor()
  assert.equal(await terrain.getByRole('link', { name: '植被绑定' }).count(), 0)
  await terrain.getByRole('combobox').click()
  await page.getByText('节点 71 · primitive 1', { exact: true }).last().click()
  const link = terrain.getByRole('link', { name: '植被绑定' })
  const href = new URL(await link.getAttribute('href'), base)
  assert.equal(href.searchParams.get('assetMeshId'), '1001822')
  assert.equal(href.searchParams.get('gltfNodeIndex'), '71')
  assert.equal(href.searchParams.get('gltfMeshIndex'), '61')
  assert.equal(href.searchParams.get('primitiveIndex'), '1')
  await link.click()
  await page.waitForFunction(() => Boolean(document.querySelector('#allTargets')?.value))
  const selected = await page.locator('#allTargets').inputValue()
  assert.equal(JSON.parse(selected).primitiveIndex, 1)
  assert.deepEqual(downloaded, [])
  await writeFile(join(output, 'report.json'), JSON.stringify({ ...report, selected, rendererRequests: downloaded }, null, 2))
} finally {
  try {
    if (context) {
      const response = await context.request.get(api)
      if (response.ok()) {
        const catalog = await response.json()
        const own = catalog.presets.find(p => p.name === name || p.name === name + ' 已修改')
        if (own) {
          const removed = await context.request.post(api, { data: { operation: 'delete', presetId: own.id, expectRevision: catalog.revision } })
          assert.ok(removed.ok(), 'Temporary preset cleanup failed')
        }
      }
    }
  } finally { await browser.close() }
}
