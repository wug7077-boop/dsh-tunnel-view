import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import * as environmentPlugin from 'dsh-tunnel-view/environment'
import { registerSceneVerification } from '../dist/scene-verification.js'

async function openServer(t, config, getEnvironment = () => undefined) {
  const routes = new Map()
  registerSceneVerification({
    get: key => key === 'webServer' ? ({ register(route) {
      assert.equal(route.auth, 'required')
      assert.equal(route.kind, 'exact')
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    } }) : getEnvironment(),
    effect(start) { t.after(start()) },
  }, config)
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost')
    const route = routes.get(url.pathname)
    if (route.handler) return route.handler(req, res)
    const response = await route.resource(new Request(url))
    res.writeHead(response.status, Object.fromEntries(response.headers))
    res.end(Buffer.from(await response.arrayBuffer()))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const origin = 'http://127.0.0.1:' + server.address().port
  return (endpoint, body, headers = {}) => fetch(origin + '/twin/api/scene-verification/' + endpoint,
    body === undefined ? {} : {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
    })
}

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'scene-verification-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const bundle = join(root, 'baseline')
  await mkdir(bundle)
  const config = { baselineFile: join(bundle, 'scene.json'), runsDir: join(root, 'runs') }
  const asset = join(bundle, 'tunnel.glb')
  const bytes = Buffer.from([0x67, 0x6c, 0x54, 0x46])
  await writeFile(asset, bytes)
  const baseline = {
    version: 'v1',
    source: { layout: 'source-layout', version: 6431 },
    container: { id: 'tunnel-scene', name: '隧道' },
    slot: { id: 'slot-a', containerId: 'tunnel-scene' },
    model: {
      id: 'segment-1', name: '隧道段', file: 'tunnel.glb', sha256: createHash('sha256').update(bytes).digest('hex'),
      position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1],
    },
    camera: { position: [0, 0, 9], target: [0, 0, 0] },
  }
  await writeFile(config.baselineFile, JSON.stringify(baseline))
  return { root, bundle, asset, bytes, config, baseline, request: await openServer(t, config) }
}

async function start(request, mode) {
  const response = await request('runs', { mode })
  assert.equal(response.status, 201)
  return response.json()
}

test('未配置场景验证时保留入口并说明如何配置', async t => {
  const request = await openServer(t)
  const response = await request('runs')
  assert.equal(response.status, 503)
  assert.match((await response.json()).error, /基线/)
})

test('独立运行钉住基线，读取模型核对校验值，重载后两次记录都在', async t => {
  const { request, baseline, bytes, asset, config } = await setup(t)
  assert.deepEqual(await (await request('source')).json(), { kind: 'dedicated', container: baseline.container, slot: baseline.slot })
  assert.deepEqual(await (await request('runs')).json(), [])
  const first = await start(request, 'normal')
  assert.equal(first.status, 'running')
  assert.deepEqual(first.baseline.source, baseline.source)
  assert.equal('file' in first.baseline.model, false)
  assert.equal('assetRoot' in first, false)
  assert.deepEqual(first.events, [])
  const resource = await request('model?runId=' + first.id)
  assert.equal(resource.headers.get('content-type'), 'model/gltf-binary')
  assert.deepEqual(Buffer.from(await resource.arrayBuffer()), bytes)
  const { lighting } = JSON.parse(await readFile(new URL('../fixtures/scene-verification/baseline-v2.json', import.meta.url)))
  await writeFile(config.baselineFile, JSON.stringify({ ...baseline, version: 'v2', lighting }))
  const second = await start(request, 'normal')
  assert.notEqual(first.id, second.id)
  const restarted = await openServer(t, config)
  const list = await (await restarted('runs')).json()
  assert.deepEqual(list[1].baseline.source, baseline.source)
  assert.deepEqual(list[0].baseline.lighting, lighting)
  assert.equal(list[1].baseline.lighting, undefined)
  assert.deepEqual(list.map(run => [run.id, run.baseline.version]), [[second.id, 'v2'], [first.id, 'v1']])
  lighting.directional.direction = [0, 0, 0]
  await writeFile(config.baselineFile, JSON.stringify({ ...baseline, lighting }))
  const invalid = await restarted('runs', { mode: 'normal' })
  assert.equal(invalid.status, 503)
  assert.match((await invalid.json()).error, /灯光配置无效/)
  await writeFile(asset, '不同的资产')
  assert.equal((await restarted('model?runId=' + first.id)).status, 409)
})

test('运行固定所选环境预设并拒绝失效修订', async t => {
  const { config, root } = await setup(t)
  const file = join(root, 'presets.json')
  const catalog = JSON.parse(await readFile(new URL('../fixtures/scene-verification/presets.json', import.meta.url)))
  await writeFile(file, JSON.stringify(catalog))
  const request = await openServer(t, { ...config, presetCatalogFile: file })
  const list = await (await request('presets')).json()
  assert.equal(list.defaultId, catalog.defaultId)
  assert.equal(list.presets.length, 5)
  const alternate = catalog.presets.find(preset => preset.background.mode === 'color')
  assert.equal((await request('runs', { mode: 'normal', presetId: 'missing' })).status, 400)
  assert.equal((await request('runs', { mode: 'normal', presetId: alternate.id, presetRevision: 99 })).status, 409)
  const result = await request('runs', { mode: 'normal', presetId: alternate.id, presetRevision: alternate.revision })
  assert.equal(result.status, 201)
  const run = await result.json()
  assert.deepEqual(run.baseline.background, alternate.background)
  assert.equal(run.baseline.environmentPreset.id, alternate.id)
  alternate.revision++
  await writeFile(file, JSON.stringify(catalog))
  assert.deepEqual((await (await request('runs')).json())[0], run)
})

test('环境插件可安装和卸载，回执跨提供方生命周期保留', async t => {
  const { config } = await setup(t)
  const ctx = new Context()
  const provider = () => ctx.get(environmentPlugin.environmentService)
  const request = await openServer(t, config, provider)
  assert.deepEqual((await (await request('presets')).json()).presets, [])
  const catalogFile = new URL('../fixtures/scene-verification/environment-presets.json', import.meta.url).pathname
  const fiber = ctx.plugin(environmentPlugin, { catalogFile })
  await fiber.await()
  const catalog = await (await request('presets')).json()
  assert.equal(catalog.live, true)
  assert.equal(catalog.presets.length, 5)
  const { id } = await start(request, 'normal')
  for (const step of ['layout-ready', 'model-mounted']) {
    assert.equal((await request('events', { runId: id, step })).status, 200)
  }
  const selected = catalog.presets.find(preset => preset.id !== catalog.defaultId)
  const change = { runId: id, receiptId: randomUUID(), presetId: selected.id, presetRevision: selected.revision }
  assert.equal((await request('environment', change)).status, 200)
  fiber.dispose()
  assert.deepEqual((await (await request('presets')).json()).presets, [])
  assert.equal((await request('environment', { ...change, receiptId: randomUUID() })).status, 503)
  assert.equal((await request('environment', change)).status, 200)
  assert.equal((await request('environment', { runId: id, receiptId: randomUUID(), presetId: null })).status, 200)
  const [saved] = await (await request('runs')).json()
  assert.deepEqual(saved.environmentReceipts.map(item => item.preset?.id ?? null), [selected.id, null])
  assert.equal(saved.baseline.environmentPreset.id, catalog.defaultId)
  assert.equal((await request('model?runId=' + id)).status, 200)
})

test('按旧契约应用容器覆盖，切换时复用本轮冻结的覆盖层', async t => {
  const { config } = await setup(t)
  const ctx = new Context()
  const catalogFile = new URL('../fixtures/scene-verification/environment-presets.json', import.meta.url).pathname
  const fiber = ctx.plugin(environmentPlugin, { catalogFile })
  await fiber.await()
  t.after(() => fiber.dispose())
  const provider = () => ctx.get(environmentPlugin.environmentService)
  config.environmentOverride = {
    appearance: { mode: 'follow-ui', dark: { background: { color: '#554433' } } },
    background: { mode: 'color', color: '#332211' },
    lighting: { zones: { detail: { directional: { intensity: 0 }, ambient: { enabled: false } } } },
  }
  const request = await openServer(t, config, provider)
  const runResponse = await request('runs', {
    mode: 'normal', theme: 'dark', zone: 'detail',
    environmentOverride: { background: { color: '#ffffff' } },
  })
  assert.equal(runResponse.status, 201)
  const run = await runResponse.json()
  assert.deepEqual(run.baseline.background, { mode: 'color', color: '#332211' })
  assert.equal(run.baseline.lighting.directional.intensity, 0)
  assert.equal(run.baseline.lighting.ambient.enabled, false)
  assert.equal(run.environmentOverride, undefined)
  for (const step of ['layout-ready', 'model-mounted']) {
    assert.equal((await request('events', { runId: run.id, step })).status, 200)
  }
  config.environmentOverride.background.color = '#112233'
  const catalog = await (await request('presets')).json()
  const next = catalog.presets.find(preset => preset.id !== catalog.defaultId)
  const query = new URLSearchParams({ runId: run.id, presetId: next.id, presetRevision: next.revision })
  const preview = await (await request('presets?' + query)).json()
  assert.deepEqual(preview.background, { mode: 'color', color: '#332211' })
  const receipt = await request('environment', {
    runId: run.id, receiptId: randomUUID(), presetId: next.id, presetRevision: next.revision,
  })
  assert.equal(receipt.status, 200)
  const { environmentReceipts } = await receipt.json()
  assert.deepEqual(environmentReceipts[0].background, preview.background)
  assert.equal(environmentReceipts[0].lighting.directional.intensity, 0)
  const rerun = await start(request, 'normal')
  assert.equal(rerun.baseline.background.color, '#112233')
  config.environmentOverride.lighting.zones.detail.schemaVersion = 99
  assert.equal((await request('runs', { mode: 'normal' })).status, 503)
})

test('回执按执行顺序落盘，重复投递只记一次，并发与迟到都维持终态', async t => {
  const { request, config } = await setup(t)
  const { id } = await start(request, 'normal')
  const another = await openServer(t, config)
  const post = (step, fields = {}, client = request) => client('events', { runId: id, step, ...fields })
  assert.equal((await post('model-mounted')).status, 409)
  const pair = await Promise.all([post('layout-ready'), post('layout-ready', {}, another)])
  for (const response of pair) {
    assert.equal(response.status, 200)
    assert.equal((await response.json()).events.length, 1)
  }
  assert.equal((await post('model-mounted')).status, 200)
  assert.equal((await post('focus-requested')).status, 400)
  assert.equal((await post('focus-requested', { requestId: 'camera-a' })).status, 200)
  assert.equal((await post('focus-landed', { requestId: 'camera-b' })).status, 409)
  const completed = await post('focus-landed', { requestId: 'camera-a' })
  assert.equal(completed.status, 200)
  const run = await completed.json()
  assert.equal(run.status, 'passed')
  assert.deepEqual(run.events.map(e => e.step), ['layout-ready', 'model-mounted', 'focus-requested', 'focus-landed'])
  assert.equal((await post('failed', { detail: '迟到的回执', requestId: 'camera-a' })).status, 409)
  assert.deepEqual(await (await another('runs')).json(), [run])
})

test('缺失模型真实读取失败，故障按次保留，重新运行仍读取原资产', async t => {
  const { request } = await setup(t)
  const { id } = await start(request, 'missing-model')
  assert.equal((await request('events', { runId: id, step: 'layout-ready' })).status, 200)
  const missing = await request('model?runId=' + id)
  assert.equal(missing.status, 404)
  assert.equal((await request('events', { runId: id, step: 'model-mounted' })).status, 409)
  const detail = (await missing.json()).error
  const result = await request('events', { runId: id, step: 'failed', detail })
  assert.equal(result.status, 200)
  assert.equal((await result.json()).status, 'failed')
  const next = await start(request, 'normal')
  assert.equal((await request('model?runId=' + next.id)).status, 200)
  const [latest, failure] = await (await request('runs')).json()
  assert.equal(latest.id, next.id)
  assert.equal(failure.events.at(-1).detail, detail)
})

test('拒绝跨站写、非法运行编号和越过基线目录的模型', async t => {
  const { request, root, bundle, config, baseline } = await setup(t)
  assert.equal((await request('runs', { mode: 'normal' }, { origin: 'https://elsewhere.invalid' })).status, 403)
  assert.equal((await request('runs', { mode: 'normal' }, { 'sec-fetch-site': 'cross-site' })).status, 403)
  assert.equal((await request('runs', { mode: 'normal' }, { 'content-type': 'text/plain' })).status, 415)
  assert.equal((await request('runs', { mode: 'x'.repeat(8300) })).status, 413)
  assert.equal((await request('model?runId=..')).status, 400)
  baseline.model.file = '../outside.glb'
  await writeFile(config.baselineFile, JSON.stringify(baseline))
  assert.equal((await request('runs', { mode: 'normal' })).status, 503)
  await writeFile(join(root, 'outside.glb'), 'outside')
  await symlink(join(root, 'outside.glb'), join(bundle, 'link.glb'))
  baseline.model.file = 'link.glb'
  await writeFile(config.baselineFile, JSON.stringify(baseline))
  const run = await start(request, 'normal')
  assert.equal((await request('model?runId=' + run.id)).status, 409)
})
