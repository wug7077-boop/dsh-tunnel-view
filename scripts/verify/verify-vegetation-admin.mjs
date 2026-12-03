// Browser contract test: node scripts/verify/verify-vegetation-admin.mjs
// Uses an isolated mock server via Playwright routes; never writes a real catalog.
import assert from 'node:assert/strict'
import { readFile, mkdir } from 'node:fs/promises'
import { chromium } from 'playwright'
import { findBrowser } from '../../e2e/harness/browser.mjs'

const fixture = JSON.parse(await readFile('fixtures/vegetation/terrain.json', 'utf8'))
// 词表取插件随包发布的同一份离线文件。
const { species, schemasBySpecies } = JSON.parse(await readFile('fixtures/vegetation/editor-v1.json', 'utf8'))
const source = structuredClone(fixture.presets[0]); source.config.extraUnknown = { preserve: 'original' }
source.config.trees.controls = { customUnknown: 17 }
source.config.surface = { ...source.config.surface, presetId: 'surface-a' }
const mixPreset = structuredClone(fixture.presets[1]); mixPreset.name = '混交测试'; mixPreset.config.trees.enabled = true
const angleKey = 'paramOverrides.downAngle.1'
mixPreset.config.trees.speciesMix = [{ species: 'whiteOak', weight: 1, seed: 1, controls: { mystery: 9, [angleKey]: 61 }, lod: {} }, { species: 'redMaple', weight: 2, seed: 2, controls: {}, lod: { mysteryLod: 3 } }]
let catalog = { revision: 1, presets: [source, mixPreset], models: [{ modelId: 1, versionId: 2, sha256: 'abc', modelName: '测试模型', version: 'v1', glbUrl: '/model.glb', meshes: [{ meshNodeId: 1718569, name: '面 0', assetMeshId: 1001822, gltfNodeIndex: 71, gltfMeshIndex: 61, primitiveIndex: 0, presetId: source.id }, { meshNodeId: 1718570, name: '面 1', assetMeshId: 1001822, gltfNodeIndex: 71, gltfMeshIndex: 61, primitiveIndex: 1, presetId: null }] }], renderer: { apiMajor: 1, version: 'test', moduleUrl: '/renderer.js', textureRoot: '/textures/' }, surfacePresets: [{ id: 'surface-a', name: 'A', type: 'tron', config: {} }] }
let calls = [], posts = [], conflictNext = false
const previewStub = `export function createVegetationPreview({container,onStatus}) { const p={container,disposed:false,update:async x=>{window.previewUpdates.push(structuredClone(x));onStatus({phase:'running',source:x.source,pending:0});},setCamera:c=>window.previewCameras.push(c),dispose:()=>{p.disposed=true;window.previewDisposals++;}}; return p }`
const browser = await chromium.launch({ executablePath: findBrowser().executablePath, headless: true, args: ['--disable-gpu', '--disable-software-rasterizer'] })
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
page.setDefaultTimeout(5000)
const errors = []
page.on('pageerror', error => errors.push(error.message))
await page.addInitScript(() => { window.previewUpdates = []; window.previewCameras = []; window.previewDisposals = 0 })
await page.route('http://editor.test/**', async route => {
  const request = route.request(), url = new URL(request.url()), path = url.pathname
  calls.push({ path, method: request.method() })
  if (path === '/twin/api/vegetation/vocabulary') return route.fulfill({ json: { species, schemasBySpecies, shaders: [{ id: 'surface-b', name: '词表着色器', type: 'tron', config: { glow: 42 } }, { id: 'surface-a', name: '旧定义', type: 'tron', config: { glow: 1 } }] } })
  if (path.endsWith('/overview')) return route.fulfill({ json: { ...catalog,
    containers: [], containerBindings: [], instances: [{ id: 'default', name: '默认' }] } })
  if (path.endsWith('/meshes')) return route.fulfill({ json: { revision: catalog.revision, models: catalog.models } })
  if (path.startsWith('/twin/api/vegetation/')) {
    const body = request.postDataJSON()
    body.operation = path.endsWith('/fork') ? 'fork-and-bind' : path.endsWith('/bindings') ? 'bind'
      : { PUT: 'update', POST: 'create', DELETE: 'delete' }[request.method()]
    posts.push(body)
    if (conflictNext || body.expectRevision !== catalog.revision) { conflictNext = false; return route.fulfill({ status: 409, json: { message: '修订冲突' } }) }
    let presetId = body.presetId
    if (body.operation === 'create' || body.operation === 'fork-and-bind') { presetId = 'new-' + catalog.revision; catalog.presets.push({ id: presetId, name: body.name, config: body.config }) }
    if (body.operation === 'update') Object.assign(catalog.presets.find(p => p.id === presetId), { name: body.name, config: body.config })
    if (body.operation === 'delete') catalog.presets = catalog.presets.filter(p => p.id !== presetId)
    if (body.operation === 'bind' || body.operation === 'fork-and-bind') catalog.models[0].meshes.find(m => m.primitiveIndex === body.target.primitiveIndex).presetId = body.operation === 'bind' ? body.presetId : presetId
    return route.fulfill({ json: { revision: ++catalog.revision, id: presetId } })
  }
  if (path === '/twin/vegetation-config/preview.js') return route.fulfill({ body: previewStub, contentType: 'text/javascript' })
  if (path.startsWith('/textures/')) return route.fulfill({ status: path.includes('normal') ? 404 : 200 })
  if (path === '/twin/plugins') return route.fulfill({ contentType: 'text/html', body:
    '<meta name="viewport" content="width=device-width,initial-scale=1"><main></main><script type="module">import {mountPluginConfigPanel} from "/config-panel.js"; await mountPluginConfigPanel(document.querySelector("main"), {signal:new AbortController().signal})</script>' })
  const file = path.endsWith('vegetation-editor.js') ? 'dist/web/vegetation-editor.js' : 'dist/web/vegetation/config-panel.js'
  try { return route.fulfill({ body: await readFile(file), contentType: file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html' }) }
  catch { return route.fulfill({ status: 404 }) }
})
const click = async selector => {
  if (selector === '[data-tab="config"]' || selector === '[data-tab="preview"]') await page.locator('[data-work="presets"]').click()
  await page.locator(selector).click()
}
async function revertBranchAngle(prefix, original) {
  await click('button[data-group="advanced"]')
  const path = prefix + '.controls.' + angleKey
  const input = page.locator(`[data-st3-field="${path}"] input`)
  assert.equal(Number(await input.inputValue()), original)
  await input.fill('83')
  await input.press('Tab')
  await click('#summary')
  const revert = page.locator(`#notice [data-path="${path}"]`)
  await revert.click()
  assert.equal(await revert.count(), 0, '撤销后该叶键不再列为变更')
  await click('#dismiss')
  assert.equal(Number(await input.inputValue()), original)
}
try {
  const assetUrl = 'http://editor.test/twin/plugins?plugin=vegetation&tab=config&modelId=1&versionId=2&assetMeshId=1001822'
  await page.goto(assetUrl)
  await page.locator('#allTargets option').nth(2).waitFor({ state: 'attached' })
  const candidates = await page.locator('#assetCandidates').innerText()
  assert.match(candidates, /71\/61\/0.*已绑定/s); assert.match(candidates, /71\/61\/1.*未绑定/s)
  assert.equal(await page.locator('#allTargets').inputValue(), '')
  assert.equal(await page.locator('#bind').isDisabled(), true); assert.equal(await page.locator('#unbind').isDisabled(), true)
  assert.equal(await page.getByRole('button', { name: '复制预设并改绑此面' }).first().isDisabled(), true)
  await page.selectOption('#allTargets', { index: 1 }); assert.equal(await page.getByRole('button', { name: '复制预设并改绑此面' }).first().isEnabled(), true)
  await page.selectOption('#allTargets', { index: 0 }); assert.equal(await page.getByRole('button', { name: '复制预设并改绑此面' }).first().isDisabled(), true)
  assert.equal(posts.length, 0)
  await page.selectOption('#allTargets', { index: 2 }); assert.equal(await page.locator('#bind').isEnabled(), true)
  await click('#bind'); await page.waitForFunction(() => document.querySelector('#assetCandidates').textContent.includes('面 1 · 71/61/1 · 已绑定'))
  assert.equal(posts.at(-1).target.gltfNodeIndex, 71); assert.equal(posts.at(-1).target.gltfMeshIndex, 61); assert.equal(posts.at(-1).target.primitiveIndex, 1)
  assert.equal(catalog.models[0].meshes[0].presetId, source.id)
  await click('#unbind'); await page.waitForFunction(() => document.querySelector('#assetCandidates').textContent.includes('面 1 · 71/61/1 · 未绑定'))
  assert.equal(posts.at(-1).target.primitiveIndex, 1); assert.equal(posts.at(-1).presetId, null)
  for (const suffix of ['&gltfNodeIndex=71&gltfMeshIndex=61&primitiveIndex=5', '&gltfNodeIndex=71', '&sha256=incorrect', '&gltfNodeIndex=71&gltfMeshIndex=61&primitiveIndex=0&sha256=incorrect']) {
    await page.goto(assetUrl + suffix); await page.getByRole('heading', { name: '模型面未匹配' }).waitFor()
    await click('#dismiss'); assert.equal(await page.locator('#bind').isDisabled(), true); assert.equal(await page.locator('#unbind').isDisabled(), true)
  }
  await page.goto(assetUrl + '&gltfNodeIndex=71&gltfMeshIndex=61&primitiveIndex=1&sha256=abc')
  await page.locator('#fields input').first().waitFor({ state: 'attached' })
  assert.equal(JSON.parse(await page.locator('#allTargets').inputValue()).primitiveIndex, 1)
  await page.goto('http://editor.test/twin/plugins?plugin=vegetation&tab=config&modelId=1&versionId=2&assetMeshId=1001823&gltfNodeIndex=71&gltfMeshIndex=61&primitiveIndex=1')
  await page.getByRole('heading', { name: '模型面未匹配' }).waitFor(); await click('#dismiss')
  assert.equal(await page.locator('#bind').isDisabled(), true)
  calls = []; posts = []
  await page.goto('http://editor.test/twin/plugins?plugin=vegetation&tab=config&modelId=1&versionId=2&gltfNodeIndex=71&gltfMeshIndex=61&primitiveIndex=1')
  await page.locator('#fields input').first().waitFor({ state: 'attached' })
  assert.equal(JSON.parse(await page.locator('#allTargets').inputValue()).primitiveIndex, 1)
  assert.equal(calls.filter(x => x.path === '/twin/api/vegetation/overview').length, 1)
  assert.equal(calls.filter(x => x.path.startsWith('/textures/') || x.path.endsWith('/preview.js')).length, 0)
  await click('[data-tab="config"]')
  await page.getByLabel('预设名称', { exact: true }).fill('我的草稿')
  await click('#summary'); assert.match(await page.locator('#noticeBody').innerText(), /我的草稿/)
  await page.locator('[data-path="presetName"]').click(); assert.equal(await page.getByLabel('预设名称', { exact: true }).inputValue(), source.name)
  await click('#dismiss')
  await page.getByLabel('预设名称', { exact: true }).fill('我的草稿')
  await page.reload(); await page.locator('#fields input').first().waitFor({ state: 'attached' }); await click('[data-tab="config"]')
  assert.equal(await page.getByLabel('预设名称', { exact: true }).inputValue(), '我的草稿')
  await click('#templates'); await page.getByRole('button', { name: '复制已保存模板' }).first().waitFor()
  assert.equal(calls.filter(x => x.path === '/twin/api/vegetation/overview' && x.method === 'GET').length, 3)
  await page.getByRole('button', { name: '复制已保存模板' }).first().click()
  assert.equal(await page.getByLabel('预设名称', { exact: true }).inputValue(), source.name + ' 副本')
  await click('#save'); await click('#apply'); await page.waitForFunction(() => document.querySelector('#dirty').textContent === '已保存')
  assert.equal(posts.at(-1).operation, 'create'); assert.equal(posts.at(-1).config.extraUnknown.preserve, 'original')
  assert.deepEqual(posts.at(-1).config.trees.controls, { customUnknown: 17 })
  await page.locator('#presets button').filter({ hasText: source.name }).first().click()
  assert.equal(await page.getByLabel('预设名称', { exact: true }).inputValue(), '我的草稿')
  conflictNext = true; catalog.presets[0].name = '服务器改名'; catalog.revision++
  await click('#save'); await click('#apply'); await page.getByRole('heading', { name: '修订冲突' }).waitFor(); await click('#dismiss')
  assert.equal(await page.getByLabel('预设名称', { exact: true }).inputValue(), '我的草稿')
  await click('#save'); assert.equal(await page.locator('#noticeTitle').innerText(), '确认覆盖最新版本'); await click('#dismiss')
  await click('#save'); await click('#apply'); await page.waitForFunction(() => document.querySelector('#dirty').textContent === '已保存')
  assert.equal(posts.at(-1).operation, 'update'); assert.equal(posts.at(-1).name, '我的草稿')
  await page.locator('#presets button').filter({ hasText: '混交测试' }).click()
  await revertBranchAngle('trees.speciesMix.0', 61)
  await page.getByLabel('第 1 行权重（%）').fill('7'); await page.getByLabel('第 1 行权重（%）').press('Tab')
  await click('#summary'); await page.locator('[data-path="trees.speciesMix.0.weight"]').click(); await click('#dismiss')
  assert.equal(await page.getByLabel('第 1 行权重（%）').inputValue(), '1')
  await page.getByLabel('第 1 行权重（%）').fill('7'); await page.getByLabel('第 1 行权重（%）').press('Tab')
  await click('#save'); await click('#apply'); await page.waitForFunction(() => document.querySelector('#dirty').textContent === '已保存')
  assert.deepEqual(posts.at(-1).config.trees.speciesMix, [{ species: 'whiteOak', weight: 7, seed: 1, controls: { mystery: 9, [angleKey]: 61 }, lod: {} }, { species: 'redMaple', weight: 2, seed: 2, controls: {}, lod: { mysteryLod: 3 } }])
  await page.locator('#presets button').filter({ hasText: '我的草稿' }).first().click()
  await click('#resources'); await page.getByText(/检测完成/).waitFor(); assert.ok(calls.some(x => x.method === 'HEAD' && x.path.startsWith('/textures/'))); await click('#closeResources')
  await page.getByLabel('预设名称', { exact: true }).fill('预览草稿')
  await page.getByLabel('表面着色器预设（旧版叠加）').selectOption('surface-b')
  await page.locator('[data-st3-field="trees.enabled"] button').click()
  await page.getByLabel('随机种子', { exact: true }).fill('1234'); await page.getByLabel('随机种子', { exact: true }).press('Tab')
  await click('[data-tab="preview"]'); assert.equal(calls.filter(x => x.path.endsWith('/preview.js')).length, 0)
  await click('#openPreview'); await page.waitForFunction(() => window.previewUpdates.length === 2)
  let updates = await page.evaluate(() => window.previewUpdates)
  assert.deepEqual(updates.map(x => x.source).sort(), ['draft', 'saved']); assert.ok(updates.every(x => x.presetId === source.id)); assert.deepEqual(updates.find(x => x.source === 'draft').surfacePreset, { id: 'surface-b', name: '词表着色器', type: 'tron', config: { glow: 42 } }); assert.deepEqual(updates.find(x => x.source === 'saved').surfacePreset, { id: 'surface-a', name: 'A', type: 'tron', config: {} }); assert.notEqual(updates.find(x => x.source === 'draft').config.trees.seed, updates.find(x => x.source === 'saved').config.trees.seed)
  await page.selectOption('#camera', 'far'); assert.deepEqual(await page.evaluate(() => window.previewCameras), ['far', 'far'])
  await click('[data-tab="config"]'); assert.equal(await page.evaluate(() => window.previewDisposals), 2)
  await page.getByLabel('搜索完整参数').fill('淡出'); assert.ok(await page.locator('.parameter-hits button').count()); await page.locator('.parameter-hits button').first().click()
  await click('[data-work="meshes"]'); await page.selectOption('#allTargets', { index: 2 }); await click('#bind'); await page.waitForTimeout(300)
  assert.equal(posts.at(-1).target.primitiveIndex, 1); assert.equal(posts.at(-1).operation, 'bind')
  await page.selectOption('#allTargets', { index: 2 }); await click('#unbind'); await page.waitForTimeout(300); assert.equal(posts.at(-1).presetId, null)
  await click('[data-tab="config"]'); await click('#create')
  assert.equal(await page.getByLabel('预设名称', { exact: true }).inputValue(), '')
  await mkdir('/tmp/veg11-editor-evidence', { recursive: true })
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.screenshot({ path: '/tmp/veg11-editor-evidence/production-desktop.png' })
  await page.setViewportSize({ width: 390, height: 844 }); await page.screenshot({ path: '/tmp/veg11-editor-evidence/production-mobile.png' })
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.locator('[data-st3-field="trees.enabled"] button').click()
  const groups = await page.locator('button[data-group]').allTextContents()
  assert.deepEqual(groups.slice(0, 4).map(x => Number(x.match(/\d+/)?.[0])), [10,28,9,14])
  await revertBranchAngle('trees', 68)
  await page.getByRole('button', { name: '添加混交物种' }).click()
  await page.getByRole('button', { name: '添加物种', exact: false }).last().click()
  assert.equal(await page.locator('.st3-mix-row').count(), 2)
  await page.getByRole('button', { name: '恢复单物种' }).first().click()
  for (const label of ['草', '灌木', '岩石', '枯枝', '地表协调']) { await page.getByRole('button', { name: label, exact: true }).click(); assert.ok(await page.locator('.legacy-panel').isVisible()) }
  await page.getByRole('button', { name: '树木', exact: true }).click()
  if (process.env.VEG11_PROTOTYPE_DIR) {
    const prototype = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    await prototype.goto('file://' + process.env.VEG11_PROTOTYPE_DIR + '/index.html#new')
    await prototype.locator('#fields input').first().waitFor()
    await prototype.screenshot({ path: '/tmp/veg11-editor-evidence/prototype-desktop.png' })
    await prototype.setViewportSize({ width: 390, height: 844 }); await prototype.screenshot({ path: '/tmp/veg11-editor-evidence/prototype-mobile.png' })
    assert.equal(await prototype.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
    await prototype.close()
  }
  catalog.renderer = null
  await click('#templates'); await page.getByRole('button', { name: '复制已保存模板' }).first().waitFor(); await click('#closeTemplates')
  const probesBefore = calls.filter(x => x.path.startsWith('/textures/')).length
  await click('#resources'); assert.match(await page.locator('#resourcesStatus').innerText(), /渲染器不可用/); await click('#closeResources')
  assert.equal(calls.filter(x => x.path.startsWith('/textures/')).length, probesBefore)
  await page.locator('#presets button').filter({ hasText: '我的草稿' }).first().click()
  await page.getByLabel('预设名称', { exact: true }).fill('无渲染器仍可编辑')
  await click('[data-tab="preview"]'); await click('#openPreview'); await page.waitForFunction(() => window.previewUpdates.length === 4)
  assert.ok((await page.evaluate(() => window.previewUpdates.slice(-2))).every(x => x.renderer === null))
  assert.deepEqual(errors, [])
  console.log(JSON.stringify({ species: species.length, posts: posts.map(p => p.operation), probeRequests: calls.filter(x => x.path.startsWith('/textures/')).length, previewUpdates: updates.length, errors }))
} finally { await browser.close() }
