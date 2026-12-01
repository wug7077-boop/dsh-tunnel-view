#!/usr/bin/env node
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { chromium } from 'playwright'
import { assertLoopbackUrl, sha256 } from './verify-seedthree-packages-lib.mjs'

const { values } = parseArgs({ options: {
  base: { type: 'string' }, host: { type: 'string' }, renderer: { type: 'string' },
  prototype: { type: 'string' }, evidence: { type: 'string' }, help: { type: 'boolean' },
} })
if (values.help || !values.base || !values.host || !values.evidence) {
  console.log('VEGETATION_ADMIN_LOGIN_URL=<private URL> node scripts/verify/verify-vegetation-admin-packed.mjs --base http://127.0.0.1:PORT --host HOST.tgz [--renderer RENDERER.tgz] --evidence DIR [--prototype approved.zip|index.html]')
  console.log('Use an isolated DSH profile with the published scene-s0 models. Test presets are removed after the run. Without --renderer, the script verifies editing and resource detection on a renderer-free profile.')
  process.exit(values.help ? 0 : 2)
}
const base = assertLoopbackUrl(values.base, 'base').origin
const login = process.env.VEGETATION_ADMIN_LOGIN_URL
if (!login || assertLoopbackUrl(login, 'login').origin !== base) throw Error('Set VEGETATION_ADMIN_LOGIN_URL for this profile.')
const exec = promisify(execFile)
const root = '/twin/vegetation-config'
const admin = '/twin/api/vegetation/admin'
const viewport = { width: 1440, height: 900 }
const prefix = 'AC2-' + randomUUID()
const angleKey = 'paramOverrides.downAngle.1'
const groups = ['shape', 'advanced', 'material', 'lod']
const elements = { grass: '草', shrubs: '灌木', rocks: '岩石', fallenLimbs: '枯枝' }
await mkdir(values.evidence, { recursive: true })
const out = await mkdtemp(join(resolve(values.evidence), 'editor-'))
await mkdir(join(out, 'records'))
const records = { saves: [], reads: [], exports: [] }
const report = { base, startedAt: new Date().toISOString(), archives: {}, assets: {}, records, cases: [], errors: [], ok: false }
const dump = (name, value) => writeFile(join(out, name), JSON.stringify(value, null, 2) + '\n')
console.log(out)
let browser, context, page, vocabulary, initial
let forkName
const requests = []
const posts = []
const own = new Set()
const field = (p, path) => p.locator('[data-st3-field="' + path + '"]')
const number = (p, path) => field(p, path).getByRole('spinbutton')
const nameInput = p => p.getByLabel('预设名称', { exact: true })
const click = (p, selector) => p.locator(selector).click()
const group = (p, key) => click(p, 'button[data-group="' + key + '"]')
const topic = (p, key) => click(p, 'button[data-topic="' + key + '"]')

async function read(path = admin) {
  const response = await context.request.get(base + path)
  assert.equal(response.status(), 200, path)
  if (path === admin + '/export') {
    const file = 'records/export-' + (records.exports.length + 1) + '.json'
    const bytes = await response.body()
    await writeFile(join(out, file), bytes)
    records.exports.push({ file, sha256: sha256(bytes) })
  }
  return response.json()
}
async function write(operation) {
  const catalog = await read()
  const response = await context.request.post(base + admin, {
    headers: { Origin: base }, data: { ...operation, expectRevision: catalog.revision },
  })
  const result = await response.json()
  assert.equal(response.status(), 200, operation.operation + ': ' + (result.message || ''))
  if (operation.operation === 'create') own.add(result.presetId)
  return result
}
async function ready(p) {
  await p.locator('#fields input').first().waitFor({ state: 'attached' })
}
async function openEditor() {
  await page.goto(base + root)
  await ready(page)
}
async function blank(p) {
  await click(p, '#create')
  await p.waitForFunction(() => document.querySelector('#title')?.textContent === '新建空白预设')
  assert.equal(await nameInput(p).inputValue(), '')
}
async function edit(input, value) {
  await input.fill(String(value))
  await input.press('Tab')
  assert.equal(Number(await input.inputValue()), value)
}
async function toggle(p, label, enabled) {
  const control = p.getByRole('switch', { name: label, exact: true })
  if ((await control.getAttribute('aria-checked') === 'true') !== enabled) await control.click()
  assert.equal(await control.getAttribute('aria-checked'), String(enabled), label)
}
async function choose(p, box, text) {
  await box.click()
  const option = p.locator('.ant-select-dropdown:visible .ant-select-item-option-content')
    .filter({ hasText: typeof text === 'string' ? new RegExp('^' + text.replace(/[.*+?^$()|[\]\\]/g, '\\$&') + '$') : text }).first()
  // Ant Select virtualizes long lists. Keyboard navigation makes distant options available.
  for (let index = 0; !await option.count() && index <= vocabulary.species.length; index++) await box.press('ArrowDown')
  await option.click()
}
async function save(expected = 200, inspect, p = page) {
  await click(p, '#save')
  await p.locator('#notice[open]').waitFor()
  if (inspect) await inspect()
  const [response] = await Promise.all([
    p.waitForResponse(r => r.url() === base + admin && r.request().method() === 'POST'),
    click(p, '#apply'),
  ])
  const record = await response.json()
  assert.equal(response.status(), expected, record.message)
  const request = response.request().postDataJSON()
  const file = 'records/save-' + (records.saves.length + 1) + '.json'
  await dump(file, { request, response: record, status: response.status() })
  records.saves.push({ file, operation: request.operation, status: response.status() })
  if (request.operation === 'create' && record.presetId) own.add(record.presetId)
  if (expected === 200) await p.waitForFunction(() => document.querySelector('#dirty')?.textContent === '已保存')
  return record
}
async function preset(id) {
  const row = (await read()).presets.find(p => p.id === id)
  assert.ok(row, id)
  const file = 'records/preset-' + id + '-read-' + (records.reads.length + 1) + '.json'
  await dump(file, row)
  records.reads.push({ file, presetId: id })
  return row
}
async function selectSaved(name, p = page) {
  await p.locator('#presets .preset').filter({ has: p.getByText(name, { exact: true }) }).click()
  await p.waitForFunction(n => document.querySelector('#title')?.textContent === n, name)
}
async function runCase(name, action) {
  const item = { name, ok: false }
  report.cases.push(item)
  try {
    item.observed = await action()
    item.ok = true
  } catch (error) {
    item.error = error.stack
    console.error(name + ': ' + error.message)
    await page?.screenshot({ path: join(out, 'failure-' + report.cases.length + '.png'), timeout: 4000 }).catch(() => {})
  }
  await dump('report.json', report)
}
async function tarBytes(archive, member) {
  return (await exec('tar', ['-xOzf', archive, member], { encoding: 'buffer', maxBuffer: 24 * 1024 * 1024 })).stdout
}
async function provenance() {
  const resources = await page.locator('script[src], link[rel="stylesheet"]').evaluateAll(nodes =>
    nodes.map(node => new URL(node.src || node.href).pathname).filter(path => path.startsWith('/twin/vegetation-config/')))
  assert.ok(resources.some(path => path.endsWith('/vegetation-editor.js')))
  assert.ok(resources.some(path => path.endsWith('/vegetation-admin.js')))
  for (const path of resources) {
    const file = path.split('/').at(-1)
    const member = (file === 'vegetation-editor.js' ? 'package/dist/web/' : 'package/web/') + file
    const response = await context.request.get(base + path)
    assert.equal(response.status(), 200)
    const digest = sha256(await response.body())
    assert.equal(digest, sha256(await tarBytes(values.host, member)), member)
    report.assets[path] = { member, sha256: digest }
  }
  const meshes = initial.models.flatMap(model => model.meshes)
  const counts = { presets: initial.presets.length, models: initial.models.length, faces: meshes.length,
    bindings: meshes.filter(mesh => mesh.presetId != null).length }
  assert.deepEqual(counts, { presets: 5, models: 2, faces: 269, bindings: 7 }, 'isolated scene-s0 source catalog')
  return { revision: initial.revision, ...counts, renderer: initial.renderer?.version ?? null }
}

async function revisitFromAnotherTab() {
  const oldName = prefix + ' 已读'
  const newName = prefix + ' 另一标签页已更新'
  const config = structuredClone(vocabulary.defaultConfig)
  config.trees.enabled = true
  const { presetId } = await write({ operation: 'create', name: oldName, config })
  await openEditor()
  await selectSaved(oldName)
  const writer = await context.newPage()
  try {
    await writer.goto(base + root)
    await ready(writer)
    await selectSaved(oldName, writer)
    await nameInput(writer).fill(newName)
    await edit(writer.getByLabel('随机种子', { exact: true }), 71)
    await save(200, undefined, writer)
  } finally { await writer.close() }
  await click(page, '#templates')
  await page.locator('#templateList').getByText(newName, { exact: true }).waitFor()
  await click(page, '#closeTemplates')
  assert.equal(await page.locator('#title').innerText(), newName)
  assert.equal(await nameInput(page).inputValue(), newName, 'a clean form must follow the refreshed server name')
  assert.equal(Number(await page.getByLabel('随机种子', { exact: true }).inputValue()), 71)
  assert.equal(await page.locator('#dirty').innerText(), '已保存')
  await page.reload()
  await ready(page)
  assert.equal(await page.locator('#title').innerText(), newName)
  assert.equal(await nameInput(page).inputValue(), newName)
  await click(page, '#save')
  assert.equal(await page.locator('#noticeTitle').innerText(), '保存共享预设')
  await click(page, '#dismiss')

  await blank(page)
  const pending = prefix + ' 未保存的新草稿'
  await nameInput(page).fill(pending)
  await page.reload()
  await ready(page)
  assert.equal(await nameInput(page).inputValue(), pending, 'restore an unsaved new draft without assigning a preset id')
  assert.ok(!(await read()).presets.some(p => p.name === pending))
  await selectSaved(newName)
  await page.locator('#presets .preset').filter({ hasText: pending }).click()
  assert.equal(await nameInput(page).inputValue(), pending)
  await click(page, '#undo')
  assert.equal(await nameInput(page).inputValue(), '')
  assert.equal(await page.evaluate(() => dispatchEvent(new Event('beforeunload', { cancelable: true }))), true)
  assert.equal(await page.locator('#presets .preset').filter({ hasText: pending }).count(), 0)
  return { presetId, newName, seed: 71, newDraftRestored: true }
}
async function geometry(p) {
  await p.evaluate(() => { document.activeElement?.blur(); scrollTo(0, 0) })
  return p.evaluate(() => {
    const box = selector => {
      const node = document.querySelector(selector)
      const r = node.getBoundingClientRect()
      return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) }
    }
    return { width: innerWidth, height: innerHeight, scrollWidth: document.documentElement.scrollWidth,
      library: box('.library'), editor: box('.editor'), picker: box('#pick'), sidebar: box('.admin-sidebar'),
      columns: getComputedStyle(document.querySelector('.layout')).gridTemplateColumns,
      background: getComputedStyle(document.body).backgroundColor }
  })
}
async function compareLayout(reference) {
  await blank(page)
  for (const p of [page, reference]) {
    assert.equal(await nameInput(p).inputValue(), '')
    assert.equal(await field(p, 'trees.enabled').getByRole('switch').getAttribute('aria-checked'), 'false')
  }
  const rows = []
  for (const size of [viewport, { width: 390, height: 844 }]) {
    const pair = {}
    for (const [label, p] of [['prototype', reference], ['packed', page]]) {
      await p.setViewportSize(size)
      const observed = await geometry(p)
      assert.equal(observed.scrollWidth, size.width)
      assert.equal(observed.picker.width > 0, size.width < 720)
      const screenshot = label + '-' + size.width + 'x' + size.height + '.png'
      await p.screenshot({ path: join(out, screenshot), animations: 'disabled' })
      pair[label] = { ...observed, screenshot }
    }
    assert.equal(pair.packed.columns, pair.prototype.columns)
    assert.equal(pair.packed.editor.x, pair.prototype.editor.x)
    assert.equal(pair.packed.library.width, pair.prototype.library.width)
    assert.equal(pair.packed.background, pair.prototype.background)
    rows.push(pair)
  }
  await page.setViewportSize(viewport)
  await reference.setViewportSize(viewport)
  return rows
}

function expectedPaths(schema) {
  const paths = Object.fromEntries(groups.map(key => [key, []]))
  for (const source of ['shape', 'advanced', 'lod', 'global']) for (const desc of schema[source]) {
    const key = desc.key ?? desc.path
    if (!key || key === 'seed' || (desc.temperateOnly && schema.biome !== 'temperate')) continue
    const group = source !== 'global' ? source : ['showLeaves', 'tileWorldSize'].includes(key) ? 'lod' : 'material'
    paths[group].push((source === 'lod' ? 'trees.lod.' : 'trees.controls.') + key)
  }
  return paths
}
async function fieldsFor(p, species) {
  const note = p.locator('[data-testid="st3-species-note"]')
  if (!(await note.innerText()).includes(species.latin)) {
    await choose(p, field(p, 'trees.species').getByRole('combobox'), species.name)
  }
  await p.waitForFunction(latin => document.querySelector('[data-testid="st3-species-note"]')?.textContent.includes(latin), species.latin)
  const schema = vocabulary.schemasBySpecies[species.key]
  const descriptors = new Map()
  for (const name of ['shape', 'advanced', 'global', 'lod']) {
    for (const desc of schema[name]) {
      descriptors.set((name === 'lod' ? 'trees.lod.' : 'trees.controls.') + (desc.key ?? desc.path), desc)
    }
  }
  const fields = {}
  for (const key of groups) {
    await group(p, key)
    await p.locator('[data-group-panel="' + key + '"]').waitFor()
    const rows = await p.locator('[data-group-panel="' + key + '"] [data-st3-field]:visible').evaluateAll(nodes => nodes.map(n => {
      const spin = n.querySelector('[role="spinbutton"]')
      const toggle = n.querySelector('[role="switch"]')
      const color = n.querySelector('.ant-color-picker-color-block-inner')
      let value, bounds
      if (spin) {
        value = Number(spin.value)
        bounds = [spin.getAttribute('aria-valuemin'), spin.getAttribute('aria-valuemax'), spin.step].map(Number)
      } else if (toggle) value = toggle.getAttribute('aria-checked') === 'true'
      else if (color) {
        const rgb = getComputedStyle(color).backgroundColor.match(/\d+/g).map(Number)
        value = rgb[0] * 65536 + rgb[1] * 256 + rgb[2]
      } else value = n.querySelector('[title]')?.title
      return { path: n.dataset.st3Field, name: n.querySelector('.st3-control-name, .st3-field-label')?.textContent, value, bounds }
    }))
    for (const row of rows) {
      const desc = descriptors.get(row.path)
      assert.ok(desc, species.key + '/' + row.path)
      assert.equal(row.name, desc.name, row.path)
      if (row.bounds) {
        assert.deepEqual(row.bounds, [desc.min, desc.max, desc.step], row.path)
        const digits = String(desc.step).split('.')[1]?.length ?? 0
        assert.equal(row.value, Number(desc.default.toFixed(digits)), species.key + '/' + row.path)
      } else if (desc.options) {
        assert.equal(desc.options[row.value], desc.default, row.path)
      } else assert.equal(row.value, desc.default, row.path)
    }
    fields[key] = rows.map(row => row.path)
  }
  return fields
}
async function compareSpecies(reference) {
  await openEditor()
  await blank(page)
  await toggle(page, '启用树木', true)
  await toggle(reference, '启用树木', true)
  assert.equal(vocabulary.species.length, 20)
  const matrix = {}, counts = {}
  for (const species of vocabulary.species) {
    const paths = await fieldsFor(page, species)
    assert.deepEqual(paths, expectedPaths(vocabulary.schemasBySpecies[species.key]), species.key)
    matrix[species.key] = paths
    counts[species.key] = groups.map(group => paths[group].length)
    if (['whiteOak', 'redMaple', 'saguaro'].includes(species.key)) {
      assert.deepEqual(paths, await fieldsFor(reference, species), species.key + ' against Open Design')
    }
  }
  assert.deepEqual(counts.whiteOak, [10, 28, 9, 14])
  assert.deepEqual(counts.redMaple, counts.whiteOak)
  assert.deepEqual(counts.saguaro, [10, 10, 4, 10])
  await dump('field-paths.json', matrix)
  return counts
}

async function revertAngle(prefix, original) {
  await group(page, 'advanced')
  const path = prefix + '.controls.' + angleKey
  const input = number(page, path)
  assert.equal(Number(await input.inputValue()), original)
  await edit(input, 83)
  await click(page, '#summary')
  const change = page.locator('#notice [data-path="' + path + '"]')
  await change.click()
  assert.equal(await change.count(), 0, path + ' must leave the diff')
  await click(page, '#dismiss')
  assert.equal(Number(await input.inputValue()), original)
}
async function editTrees() {
  await openEditor()
  await blank(page)
  const defaults = vocabulary.defaultConfig
  const name = prefix + ' 混交'
  await nameInput(page).fill(name)
  await toggle(page, '启用树木', true)
  await revertAngle('trees', 68)
  const search = page.getByLabel('搜索完整参数')
  await search.fill(angleKey)
  await page.locator('.parameter-hits button').filter({ hasText: 'trees.controls.' + angleKey }).first().click()
  const angle = number(page, 'trees.controls.' + angleKey)
  await angle.waitFor()
  assert.equal(await page.locator('button[data-group="advanced"]').getAttribute('aria-selected'), 'true')
  await edit(angle, 61)
  await page.getByRole('button', { name: '添加混交物种', exact: true }).click()
  await page.getByRole('button', { name: /添加物种/ }).click()
  assert.equal(await page.locator('.st3-mix-row').count(), 2)
  await page.getByRole('button', { name: '随机', exact: true }).click()
  await edit(page.getByLabel('第 2 行权重（%）'), 7)
  await edit(page.getByLabel('第 2 行种子', { exact: true }), 77)
  await group(page, 'shape')
  await edit(number(page, 'trees.speciesMix.1.controls.height'), 17)
  await group(page, 'lod')
  await edit(number(page, 'trees.speciesMix.1.lod.meshQuality'), 0.9)
  const id = (await save()).presetId
  const expected = structuredClone(defaults)
  Object.assign(expected.trees, { enabled: true, mixMode: 'random', controls: { [angleKey]: 61 },
    speciesMix: [
      { species: 'whiteOak', weight: 1, seed: 1, controls: { [angleKey]: 61 }, lod: {} },
      { species: 'redMaple', weight: 7, seed: 77, controls: { height: 17 }, lod: { meshQuality: 0.9 } },
    ] })
  assert.deepEqual((await preset(id)).config, expected, 'first save must preserve all sparse dictionaries')

  // Put the test-only extensions in a second saved record. Both active rows then have a real saved baseline.
  expected.trees.speciesMix[0].controls.futureControl = false
  expected.unknownExtension = { revision: 0, fields: [false, null, 'retained'] }
  const copyName = prefix + ' 兼容'
  const copy = await write({ operation: 'create', name: copyName, config: expected })
  await openEditor()
  await selectSaved(copyName)
  await revertAngle('trees.speciesMix.0', 61)
  await page.locator('.st3-mix-row').nth(1).locator('.st3-mix-row-note').click()
  await revertAngle('trees.speciesMix.1', 48)
  await edit(page.getByLabel('第 2 行权重（%）'), 11)
  const dirty = await page.evaluate(() => !dispatchEvent(new Event('beforeunload', { cancelable: true })))
  assert.ok(dirty, 'unsaved draft must guard navigation')
  await page.reload()
  await ready(page)
  await selectSaved(copyName)
  assert.equal(Number(await page.getByLabel('第 2 行权重（%）').inputValue()), 11)
  const savedBefore = await preset(copy.presetId)
  assert.equal(savedBefore.config.trees.speciesMix[1].weight, 7)
  await write({ operation: 'update', presetId: copy.presetId, config: savedBefore.config, name: copyName + '（另一编辑者）' })
  await save(409)
  await page.getByRole('heading', { name: '修订冲突' }).waitFor()
  await click(page, '#dismiss')
  assert.equal(Number(await page.getByLabel('第 2 行权重（%）').inputValue()), 11)
  await save(200, async () => assert.equal(await page.locator('#noticeTitle').innerText(), '确认覆盖最新版本'))
  expected.trees.speciesMix[1].weight = 11
  assert.deepEqual((await preset(copy.presetId)).config, expected)
  return { selected: ['whiteOak', 'redMaple'], angleKey, id, copyId: copy.presetId,
    topLevel: expected.trees.controls, retained: expected.trees.speciesMix, guarded: dirty, conflictStatus: 409 }
}

async function restoreFirstSpecies() {
  const name = prefix + ' 稀疏混交'
  const config = structuredClone(vocabulary.defaultConfig)
  const first = { species: 'whiteOak', seed: 37, controls: { height: 12, futureControl: false }, lod: {},
    rowExtension: { levels: [0, null] } }
  const others = vocabulary.species.filter(row => row.key !== first.species).map(({ key }) => ({ species: key }))
  assert.equal(others.length, 19)
  others[0].unknownRowKey = 'keep'
  const rows = [first, ...others]
  Object.assign(config.trees, { enabled: true, species: 'redMaple', seed: 87, controls: { [angleKey]: 83 },
    lod: { staleLodKey: 19 }, speciesMix: rows })
  const { presetId } = await write({ operation: 'create', name, config })
  await openEditor()
  await selectSaved(name)
  const mix = page.locator('.st3-mix-row')
  assert.equal(await mix.count(), 20)
  await page.getByRole('button', { name: /添加物种/ }).click()
  assert.equal(await mix.count(), 21, 'an exhausted catalog allows another white oak')
  assert.equal(await mix.last().getAttribute('data-active'), 'true')
  assert.equal(await page.getByLabel('第 21 行种子', { exact: true }).inputValue(), '87')
  await page.getByRole('button', { name: '删除第 3 行', exact: true }).click()
  assert.equal(await mix.count(), 20)
  assert.equal(await mix.last().getAttribute('data-active'), 'true', 'removing another row clamps the active index')
  await edit(page.getByLabel('第 2 行种子', { exact: true }), 67)
  await save()
  const expectedRows = [first, { ...others[0], seed: 67 }, ...others.slice(2),
    { species: 'whiteOak', weight: 1, seed: 87, controls: {}, lod: {} }]
  assert.deepEqual((await preset(presetId)).config.trees.speciesMix, expectedRows)
  await page.getByRole('button', { name: '恢复单物种', exact: true }).first().click()
  assert.equal(await mix.count(), 0)
  await save()
  Object.assign(config.trees, { species: first.species, seed: first.seed, controls: first.controls, lod: first.lod, speciesMix: [] })
  assert.deepEqual((await preset(presetId)).config, config, 'restore the complete first row without stale main overrides')
  const exported = await read(admin + '/export')
  assert.deepEqual(exported.vegetationPresets.find(p => p.id === presetId).config, config)
  return { presetId, initialRows: 20, appendedSpecies: 'whiteOak', sparseSeed: 67,
    firstSpecies: first.species, restoredSeed: first.seed, restoredControls: first.controls, restoredLod: first.lod, exportRevision: exported.revision }
}

async function editLayers() {
  await openEditor()
  await blank(page)
  const config = structuredClone(vocabulary.defaultConfig)
  const name = prefix + ' 地物'
  await nameInput(page).fill(name)
  await page.getByLabel('启用植被预设', { exact: true }).check()
  config.enabled = true
  await toggle(page, '启用树木', true)
  config.trees.enabled = true
  await group(page, 'placement')
  await topic(page, 'coverage')
  await edit(number(page, 'trees.placement.minDist'), 6.5)
  config.trees.placement.minDist = 6.5
  await topic(page, 'distance')
  const near = page.getByLabel('近景高精度距离（m）', { exact: true })
  const middle = page.getByLabel('中景显示距离（m）', { exact: true })
  await edit(near, 45)
  config.trees.rings.nearRadius = 45
  await choose(page, page.getByLabel('分层方式', { exact: true }), /屏幕尺寸/)
  assert.ok(await near.isDisabled())
  assert.ok(await middle.isDisabled())
  config.trees.farCard.lodMetric = 'screen'
  await topic(page, 'far')
  const quality = page.getByLabel('远环树卡画质', { exact: true })
  const bright = number(page, 'trees.farCard.colorAdjust.brightness')
  assert.ok(!await bright.isVisible())
  await choose(page, quality, /^均衡/)
  await edit(bright, 1.25)
  await toggle(page, '启用距离淡出', true)
  await edit(number(page, 'trees.farCard.farFade.grain'), 155)
  await choose(page, quality, /^节能/)
  assert.ok(!await bright.isVisible())
  assert.ok(await page.getByRole('switch', { name: '启用距离淡出' }).isDisabled())
  config.trees.farCard.quality = 'low'
  config.trees.farCard.colorAdjust.brightness = 1.25
  Object.assign(config.trees.farCard.farFade, { enabled: true, grain: 155 })
  await topic(page, 'outer')
  await toggle(page, '启用更远环立体林冠树卡', true)
  await choose(page, page.getByLabel('更远环画质', { exact: true }), /^精细/)
  await edit(number(page, 'trees.outerRing.startRadius'), 420)
  await toggle(page, '启用更远环立体林冠树卡', false)
  assert.ok(!await number(page, 'trees.outerRing.startRadius').isVisible())
  Object.assign(config.trees.outerRing, { quality: 'fine', startRadius: 420, enabled: false })

  for (const [key, label] of Object.entries(elements)) {
    await page.getByRole('button', { name: label, exact: true }).click()
    await toggle(page, '启用' + label, true)
    const panel = page.locator('#st-element-config')
    const density = key === 'grass' ? 0.8 : 0.02
    await edit(panel.getByRole('spinbutton', { name: /^密度/ }), density)
    await edit(panel.getByRole('spinbutton', { name: '最小尺寸（倍）' }), 1.25)
    assert.equal(Number(await panel.getByRole('spinbutton', { name: '最大尺寸（倍）' }).inputValue()), 1.25)
    await edit(panel.getByRole('spinbutton', { name: '最大尺寸（倍）' }), 1.5)
    await edit(panel.getByRole('spinbutton', { name: /^显示距离/ }), 110)
    Object.assign(config[key], { enabled: true, density, scale: { min: 1.25, max: 1.5 } })
    config[key].rings.displayRadius = 110
    const fallback = panel.getByRole('switch', { name: /^程序化兜底/ })
    assert.equal(await fallback.count(), key === 'rocks' ? 0 : 1)
    if (key !== 'rocks') { await fallback.click(); config[key].fallback = !config[key].fallback }
    const wind = panel.getByRole('switch', { name: /^草风动/ })
    assert.equal(await wind.count(), key === 'grass' ? 1 : 0)
    if (key === 'grass') { await wind.click(); config.grass.wind = !config.grass.wind }
  }
  await page.getByRole('button', { name: '地表协调', exact: true }).click()
  await toggle(page, '启用地表协调', true)
  const mode = page.getByLabel('地表模式', { exact: true })
  const blend = page.getByLabel('与原纹理混合比例', { exact: true })
  assert.ok(await blend.isDisabled())
  await choose(page, mode, '混合')
  await edit(blend, 0.65)
  await choose(page, mode, '完全覆盖')
  assert.ok(await blend.isDisabled())
  Object.assign(config.surfaceCoordination, { enabled: true, mode: 'replace', blend: 0.65 })
  const shader = vocabulary.shaders[0].id
  await page.getByLabel(/表面着色器预设/).selectOption(shader)
  config.surface.presetId = shader
  const id = (await save()).presetId
  assert.deepEqual((await preset(id)).config, config, 'round-trip the whole raw config including hidden values and sparse dictionaries')
  const exported = await read(admin + '/export')
  assert.deepEqual(exported.vegetationPresets.find(p => p.id === id).config, config)
  return { id, exportRevision: exported.revision, elements: Object.keys(elements), shader,
    near: config.trees.rings.nearRadius, farQuality: config.trees.farCard.quality, outer: config.trees.outerRing.quality }
}

async function validateRanges() {
  await openEditor()
  await blank(page)
  const failures = []
  async function blocked(reason) {
    const before = posts.length
    await click(page, '#save')
    await page.getByRole('heading', { name: '检查输入' }).waitFor()
    const message = await page.locator('#noticeBody').innerText()
    assert.match(message, reason)
    failures.push(message)
    assert.ok(await page.locator('#apply').isHidden())
    await click(page, '#dismiss')
    assert.equal(posts.length, before, 'invalid draft must not submit a request')
  }
  async function permitted() {
    await click(page, '#save')
    await page.getByRole('heading', { name: '保存新预设' }).waitFor()
    await click(page, '#dismiss')
  }
  await blocked(/名称不能为空/)
  await nameInput(page).fill(prefix + ' 距离校验')
  await toggle(page, '启用树木', true)
  await group(page, 'placement')
  await topic(page, 'distance')
  const near = page.getByLabel('近景高精度距离（m）', { exact: true })
  const middle = page.getByLabel('中景显示距离（m）', { exact: true })
  const far = page.getByLabel('远景水平覆盖范围（m）', { exact: true })
  const metric = page.getByLabel('分层方式', { exact: true })
  await edit(near, 95)
  assert.equal(Number(await middle.inputValue()), 70)
  await blocked(/近景.*不得大于中景/)
  await choose(page, metric, /屏幕尺寸/)
  await permitted()
  await page.getByRole('checkbox', { name: '不限', exact: true }).uncheck()
  await edit(far, -1)
  await blocked(/远景水平覆盖/)
  await far.fill('')
  await far.press('Tab')
  assert.equal(await far.inputValue(), '')
  await blocked(/远景水平覆盖/)
  await edit(far, 300)
  await choose(page, metric, /空间距离/)
  assert.equal(Number(await near.inputValue()), 95)
  await edit(near, 70)
  await permitted()
  await topic(page, 'far')
  const quality = page.getByLabel('远环树卡画质', { exact: true })
  await choose(page, quality, /^均衡/)
  await toggle(page, '启用距离淡出', true)
  const fade = key => number(page, 'trees.farCard.farFade.' + key)
  await edit(fade('distance.start'), 200)
  await edit(fade('distance.end'), 100)
  await blocked(/终点必须大于起点/)
  await page.getByText('整层统一', { exact: true }).click()
  await choose(page, quality, /^节能/)
  await blocked(/终点必须大于起点/)
  await choose(page, quality, /^均衡/)
  await toggle(page, '按覆盖范围自动推导区间', true)
  assert.equal(Number(await fade('distance.end').inputValue()), 100)
  await permitted()
  await toggle(page, '按覆盖范围自动推导区间', false)
  await edit(fade('distance.end'), 250)
  await edit(fade('grain'), 148.5)
  await blocked(/8～500 的整数/)
  await toggle(page, '启用距离淡出', false)
  const id = (await save()).presetId
  const stored = (await preset(id)).config.trees
  assert.deepEqual(stored.rings, { nearRadius: 70, middleRadius: 70, farRadius: 300 })
  assert.deepEqual(stored.farCard.farFade, { enabled: false, mode: 'unified', autoDistance: false,
    distance: { start: 200, end: 250 }, grain: 148.5 })
  return { id, blocked: failures, rings: stored.rings, inactiveFade: stored.farCard.farFade }
}

async function sparseRangeEdit() {
  const source = initial.presets.find(p => !p.config.trees.farCard)
  assert.ok(source)
  const config = structuredClone(source.config)
  delete config.trees.rings
  const name = prefix + ' 旧草地'
  const { presetId } = await write({ operation: 'create', name, config })
  await openEditor()
  await selectSaved(name)
  await toggle(page, '启用树木', true)
  await group(page, 'placement')
  await topic(page, 'distance')
  await edit(page.getByLabel('近景高精度距离（m）', { exact: true }), 45)
  await topic(page, 'far')
  await choose(page, page.getByLabel('远环树卡画质', { exact: true }), /^均衡/)
  await toggle(page, '启用距离淡出', true)
  await save()
  const defaults = vocabulary.defaultConfig.trees
  Object.assign(config.trees, { enabled: true, rings: { ...defaults.rings, nearRadius: 45 },
    farCard: { quality: 'balanced', farFade: { ...defaults.farCard.farFade, enabled: true } } })
  assert.deepEqual((await preset(presetId)).config, config)
  return { presetId, sourceId: source.id, firstEditRings: config.trees.rings, firstEditFarCard: config.trees.farCard }
}

async function forkWithValidatedDraft() {
  const model = initial.models.find(m => m.modelId === 1 && m.versionId === 9779)
  const face = model.meshes.find(m => m.gltfNodeIndex === 71 && m.gltfMeshIndex === 61 && m.primitiveIndex === 0)
  assert.equal(face.presetId, null, 'isolated scene-s0 initially leaves primitive 0 unbound')
  const target = { modelId: model.modelId, versionId: model.versionId, sha256: model.sha256,
    gltfNodeIndex: 71, gltfMeshIndex: 61, primitiveIndex: 0 }
  const getFace = catalog => catalog.models.find(m => m.versionId === model.versionId).meshes.find(m =>
    m.gltfNodeIndex === 71 && m.gltfMeshIndex === 61 && m.primitiveIndex === 0)
  const config = structuredClone(vocabulary.defaultConfig)
  config.trees.enabled = true
  const source = await write({ operation: 'create', name: prefix + ' 单面源', config })
  await write({ operation: 'bind', target, presetId: source.presetId })
  try {
    await page.goto(base + root + '?' + new URLSearchParams(target))
    await ready(page)
    await click(page, '[data-tab="config"]')
    await group(page, 'placement')
    await topic(page, 'distance')
    const near = page.getByLabel('近景高精度距离（m）', { exact: true })
    await edit(near, 95)
    await click(page, '[data-tab="bindings"]')
    const fork = page.getByRole('button', { name: '复制预设并改绑此面', exact: true })
    const before = (await read()).revision
    forkName = prefix + ' 单面副本'
    const submitted = posts.length
    await fork.click()
    await page.getByRole('heading', { name: '检查输入' }).waitFor()
    assert.match(await page.locator('#noticeBody').innerText(), /近景.*不得大于中景/)
    assert.equal(posts.length, submitted)
    assert.equal((await read()).revision, before)
    await click(page, '#dismiss')
    await click(page, '[data-tab="config"]')
    await edit(near, 45)
    await click(page, '[data-tab="bindings"]')
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url() === base + admin && r.request().method() === 'POST'), fork.click(),
    ])
    const result = await response.json()
    if (result.presetId) own.add(result.presetId)
    assert.equal(response.status(), 200, result.message)
    const payload = response.request().postDataJSON()
    assert.equal(payload.operation, 'fork-and-bind')
    assert.deepEqual(payload.target, target)
    assert.equal(getFace(await read()).presetId, result.presetId)
    assert.deepEqual((await preset(source.presetId)).config, config)
    const edited = structuredClone(config)
    edited.trees.rings.nearRadius = 45
    assert.deepEqual((await preset(result.presetId)).config, edited)
    return { target, sourceId: source.presetId, invalidRequests: 0, result }
  } finally {
    forkName = undefined
    const catalog = await read()
    const id = getFace(catalog).presetId
    if (id !== null) {
      assert.ok(catalog.presets.find(p => p.id === id)?.name.startsWith(prefix), 'refuse to unbind an unrelated preset')
      await write({ operation: 'bind', target, presetId: null })
    }
  }
}

async function probeResources() {
  await openEditor()
  await blank(page)
  await toggle(page, '启用树木', true)
  await choose(page, field(page, 'trees.species').getByRole('combobox'), '巨人柱仙人掌')
  for (const label of Object.values(elements)) {
    await page.getByRole('button', { name: label, exact: true }).click()
    await toggle(page, '启用' + label, true)
  }
  const results = []
  const listener = r => {
    if (r.request().method() === 'HEAD') results.push({ path: new URL(r.url()).pathname, status: r.status() })
  }
  page.on('response', listener)
  try {
    await click(page, '#resources')
    if (!values.renderer) {
      assert.match(await page.locator('#resourcesStatus').innerText(), /渲染器不可用/)
      assert.deepEqual(results, [])
      await click(page, '#closeResources')
      await nameInput(page).fill(prefix + ' 独立配置')
      const record = await preset((await save()).presetId)
      assert.equal(record.config.trees.species, 'saguaro')
      assert.equal(record.config.fallenLimbs.enabled, true)
      return { renderer: null, heads: 0, savedWithoutRenderer: record.id }
    }
    await page.waitForFunction(() => document.querySelector('#resourcesStatus')?.textContent.includes('检测完成'))
    const summary = await page.locator('#resourcesStatus').innerText()
    const list = await page.locator('#resourcesList .resource-item').evaluateAll(nodes => nodes.map(n =>
      ({ label: n.querySelector('strong').textContent, path: n.querySelector('small').textContent })))
    const textureBase = new URL(initial.renderer.textureRoot.replace(/\/?$/, '/'), base)
    assert.equal(textureBase.origin, base)
    assert.ok(list.some(item => item.label.startsWith('saguaro')))
    for (const key of Object.keys(elements)) assert.ok(list.some(item => item.label.startsWith(key)), key)
    assert.equal(results.length, list.length)
    for (const item of list) {
      const path = new URL(item.path, textureBase).pathname
      const receipt = results.find(r => r.path === path)
      assert.ok(receipt, path)
      const ok = receipt.status >= 200 && receipt.status < 300
      assert.equal(item.label.includes('已就位'), ok, item.path)
      if (item.label.includes('必需')) assert.ok(ok, item.path)
    }
    const sample = list.find(item => item.label.startsWith('saguaro') && item.label.includes('必需'))
    const response = await context.request.get(new URL(sample.path, textureBase).href)
    const bytes = await response.body()
    const member = 'package/dist/public/seedthree-assets/' + sample.path
    assert.equal(sha256(bytes), sha256(await tarBytes(values.renderer, member)), member)
    await click(page, '#closeResources')
    return { summary, results, sample: { member, sha256: sha256(bytes), bytes: bytes.length } }
  } finally { page.off('response', listener) }
}

async function prototypePage() {
  const defaultZip = fileURLToPath(new URL('../../docs/explanation/design/vegetation-editor-prototype.zip', import.meta.url))
  const source = resolve(values.prototype ?? defaultZip)
  let html = source
  if (source.endsWith('.zip')) {
    const target = join(out, 'reference')
    await mkdir(target)
    // Only materialize the registered prototype's files. It never receives DSH cookies or data.
    await exec('unzip', ['-q', source, 'index.html', 'editor.js', 'prototype.js', 'sample.js', 'porcelain.css',
      'vegetation.css', 'panels.css', '-d', target])
    html = join(target, 'index.html')
  } else if ((await stat(source)).isDirectory()) html = join(source, 'index.html')
  report.prototype = { source, sha256: sha256(await readFile(source.endsWith('.zip') ? source : html)) }
  const reference = await browser.newPage({ viewport, deviceScaleFactor: 1 })
  await reference.goto(pathToFileURL(html).href + '#new')
  await ready(reference)
  return reference
}

try {
  for (const [name, path] of Object.entries({ host: values.host, renderer: values.renderer })) {
    if (path) report.archives[name] = { file: resolve(path), sha256: sha256(await readFile(path)) }
  }
  report.chromiumArgs = ['--disable-gpu', '--disable-software-rasterizer', '--disable-webgl']
  browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
    args: report.chromiumArgs })
  report.chromium = browser.version()
  context = await browser.newContext({ viewport, deviceScaleFactor: 1 })
  const auth = await context.request.get(login, { maxRedirects: 0 }).catch(() => { throw Error('DSH login bootstrap failed') })
  assert.ok(auth.status() < 400, 'DSH login returned HTTP ' + auth.status())
  page = await context.newPage()
  page.setDefaultTimeout(9000)
  page.on('pageerror', e => report.errors.push(e.message))
  page.on('dialog', dialog => {
    if (dialog.type() === 'beforeunload' || (dialog.type() === 'confirm' && /替换现有未保存的新建草稿|撤销当前草稿/.test(dialog.message()))) return dialog.accept()
    if (dialog.type() === 'prompt' && dialog.message() === '新预设名称' && forkName) return dialog.accept(forkName)
    return dialog.dismiss()
  })
  page.on('request', request => {
    const url = new URL(request.url())
    requests.push({ path: url.pathname, method: request.method() })
    if (url.origin === base && url.pathname === admin && request.method() === 'POST') {
      const { operation, expectRevision } = request.postDataJSON()
      posts.push({ operation, expectRevision })
    }
  })
  initial = await read()
  assert.equal(Boolean(initial.renderer), Boolean(values.renderer), 'profile renderer must match the supplied archive')
  vocabulary = await read('/twin/api/vegetation/vocabulary')
  await openEditor()
  await runCase('Installed editor bytes match the host tarball', provenance)
  if (values.renderer) {
    const reference = await prototypePage()
    try {
      await runCase('Blank draft at 1440×900 and 390×844 against the registered prototype', () => compareLayout(reference))
      await runCase('Visible schema fields for 20 species and per-field prototype comparison for three species', () => compareSpecies(reference))
    } finally { await reference.close() }
  }
  await runCase('Clean cross-tab refresh and unsaved new-draft recovery', revisitFromAnotherTab)
  await runCase('Sparse mixed rows, duplicate species, first-row restoration and export', restoreFirstSpecies)
  if (values.renderer) {
    await runCase('Advanced and mixed-row undo, sparse dictionaries, guarded draft and a real 409', editTrees)
    await runCase('Only valid raw drafts reach the save confirmation, hidden values survive', validateRanges)
    await runCase('Placement, LOD, distant layers, four elements and ground material save/export', editLayers)
    await runCase('First edit of missing range and fade groups on a migrated record', sparseRangeEdit)
    await runCase('Invalid fork stays local and corrected draft forks exactly primitive 0', forkWithValidatedDraft)
  }
  await runCase('Explicit resource detection and renderer availability', probeResources)
  await runCase('No preview, Three, GLB or renderer module download in ordinary editing', async () => {
    const forbidden = requests.filter(({ path, method }) => path.endsWith('/preview.js') ||
      path === initial.renderer?.moduleUrl || /\/three[./]|\.glb$/i.test(path) ||
      initial.models.some(m => m.glbUrl && new URL(m.glbUrl, base).pathname === path) ||
      (initial.renderer && method !== 'HEAD' && path.startsWith(initial.renderer.textureRoot)))
    assert.deepEqual(forbidden, [])
    assert.deepEqual(report.errors, [])
    return { forbidden, posts, requests: requests.length }
  })
} catch (error) {
  report.failure = error.stack
  console.error(error.message)
} finally {
  try {
    if (initial) {
      const catalog = await read()
      const created = catalog.presets.filter(p => own.has(p.id) || p.name.startsWith(prefix))
      for (const p of created) await write({ operation: 'delete', presetId: p.id })
      const final = await read()
      assert.deepEqual(final.presets, initial.presets, 'restore the original preset list and content')
      assert.deepEqual(final.models, initial.models, 'leave every published face and binding intact')
      report.cleanup = { removed: created.length, revision: final.revision }
    }
  } catch (error) {
    report.cleanupError = error.stack
    console.error('Cleanup: ' + error.message)
  } finally { await browser?.close() }
  report.ok = Boolean(report.cleanup) && !report.cleanupError && !report.failure && report.cases.every(c => c.ok)
  report.finishedAt = new Date().toISOString()
  await dump('report.json', report)
  console.log(report.cases.map(c => (c.ok ? 'PASS ' : 'FAIL ') + c.name).join('\n'))
  process.exitCode = report.ok ? 0 : 1
}
