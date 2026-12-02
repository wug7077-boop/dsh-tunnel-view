import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import * as verification from 'dsh-tunnel-view/scene-verification'
import { openFormalSceneStore } from '../dist/formal-scene-store.js'
import { mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import * as assetsPlugin from 'dsh-tunnel-view/assets'
import * as environment from 'dsh-tunnel-view/environment'
import * as formalPlugin from 'dsh-tunnel-view/formal-scene'
import * as main from 'dsh-tunnel-view'
import * as legacyBundle from 'dsh-tunnel-view/legacy-bundle'

const presetCatalog = fileURLToPath(new URL('../fixtures/scene-verification/environment-presets.json', import.meta.url))
const stageCatalog = fileURLToPath(new URL('../fixtures/scene-stage/catalog.json', import.meta.url))
const admin = '/twin/api/environment-presets'

async function temp(t, name) {
  const dir = await mkdtemp(join(tmpdir(), name))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

function host(t) {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const routes = new Map()
  ctx.provide('webServer', { register(route) {
    assert.ok(!routes.has(route.path), `路由重复注册 ${route.path}`)
    routes.set(route.path, route)
    return () => routes.delete(route.path)
  } })
  const get = async query => (await routes.get(admin).resource(new Request('http://localhost' + admin + '?' + query))).json()
  return { ctx, routes, get }
}

/** 预设保存接口是 Node 风格的处理器，经本机端口调用。 */
async function poster(t, routes) {
  const server = createServer(routes.get(admin + '/save').handler)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  return async input => {
    const response = await fetch('http://127.0.0.1:' + server.address().port, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
    })
    return { status: response.status, body: await response.json() }
  }
}

/** 复制一份可删除的预设，返回它的编号。 */
async function disposable(ctx, name) {
  const service = ctx.get(environment.environmentService)
  const { defaultId } = await service.listOriginals()
  const { revision } = await service.readOriginal(defaultId)
  return service.saveOriginal({ action: 'copy', id: defaultId, expectRevision: revision, name })
}

test('跨插件服务按声明类型取用，预设管理不再读取其它插件的目录实现', async () => {
  const source = new URL('../src/', import.meta.url)
  for (const name of (await readdir(source, { recursive: true })).filter(name => name.endsWith('.ts'))) {
    assert.doesNotMatch(await readFile(new URL(name, source), 'utf8'), /\b\w+\.get\([^)\n]*\)\s+as\b/, name)
  }
  const admin = await readFile(new URL('../src/environment-preset-admin.ts', import.meta.url), 'utf8')
  assert.doesNotMatch(admin, /scene-stage-catalog|scene-environment-bindings|formal-scene-directory|scene-baseline|loadStageCatalog/)
})

test('正式场景在线登记容器引用：装配次序不影响登记，引用阻止删除，正式插件卸载后绑定仍受保护', async t => {
  const dir = await temp(t, 'preset-references-')
  // 正式场景先于环境插件装配。
  const first = host(t)
  await first.ctx.plugin(assetsPlugin).await()
  const formal = first.ctx.plugin(formalPlugin, { stateFile: ':memory:', environmentBindingsFile: join(dir, 'formal.environment.json') })
  await formal.await()
  await first.ctx.plugin(environment, { catalogFile: presetCatalog, editableCatalogFile: join(dir, 'presets.json') }).await()
  const save = await poster(t, first.routes)
  const copy = await disposable(first.ctx, '在线引用')
  const { containers } = await first.get('bindings=1')
  assert.deepEqual(containers.map(({ id, kind, editable }) => [id, kind, editable]),
    ['scene-s0', 'scene-s1', 'scene-s2', 'scene-s3'].map(id => [id, 'formal', true]))
  const container = containers[0]

  const unknown = await save({ action: 'bind', containerId: container.id, kind: 'unknown', presetId: copy.id, expectRevision: 1 })
  assert.equal(unknown.status, 400)
  assert.equal(unknown.body.error, '请选择容器与环境预设。')
  assert.equal((await save({ action: 'bind', containerId: container.id, kind: 'formal', presetId: copy.id, expectRevision: container.revision })).status, 200)
  const { references } = await first.get('id=' + copy.id + '&references=1')
  assert.deepEqual(references.map(({ id, kind, name, editable, presetId }) => [id, kind, name, editable, presetId]),
    [[container.id, 'formal', '全线纵览', true, copy.id]])

  const remove = () => save({ action: 'delete', id: copy.id, expectRevision: copy.revision })
  const blocked = await remove()
  assert.equal(blocked.status, 409)
  assert.match(blocked.body.error, /预设仍被场景容器引用/)
  // 预设仍在，解除绑定后才能删除。
  assert.equal((await first.get('id=' + copy.id)).original !== undefined, true)
  const bound = (await first.get('bindings=1')).containers[0]
  assert.equal(bound.revision, container.revision + 1)
  assert.equal((await save({ action: 'bind', containerId: container.id, kind: 'formal', presetId: null, expectRevision: bound.revision - 1 })).status, 409)
  assert.equal((await save({ action: 'bind', containerId: container.id, kind: 'formal', presetId: null, expectRevision: bound.revision })).status, 200)
  assert.deepEqual((await first.get('id=' + copy.id + '&references=1')).references, [])
  assert.equal((await remove()).status, 200)

  // 环境插件先于正式场景装配；正式场景卸载后它的登记随之注销。
  const second = host(t)
  await second.ctx.plugin(environment, { catalogFile: presetCatalog, editableCatalogFile: join(dir, 'presets-2.json') }).await()
  await second.ctx.plugin(assetsPlugin).await()
  const late = second.ctx.plugin(formalPlugin, { stateFile: ':memory:', environmentBindingsFile: join(dir, 'late.environment.json') })
  await late.await()
  const lateSave = await poster(t, second.routes)
  const lateCopy = await disposable(second.ctx, '晚装配引用')
  const lateContainer = (await second.get('bindings=1')).containers[1]
  await lateSave({ action: 'bind', containerId: lateContainer.id, kind: 'formal', presetId: lateCopy.id, expectRevision: lateContainer.revision })
  assert.equal((await second.get('id=' + lateCopy.id + '&references=1')).references.length, 1)
  const lateRemove = () => lateSave({ action: 'delete', id: lateCopy.id, expectRevision: lateCopy.revision })
  assert.equal((await lateRemove()).status, 409)
  await late.dispose()
  assert.equal(second.routes.has('/twin/api/formal-scene'), false)
  const service = second.ctx.tunnelSceneEnvironment
  assert.deepEqual((await service.listReferences(lateCopy.id)).map(r => r.id), [lateContainer.id])
  assert.equal((await lateRemove()).status, 409)
  await assert.rejects(service.orphanBindings(), { status: 503 })
})

test('主入口与 legacy-bundle 按原绑定文件登记只读的离线目录，插件停用时仍阻止删除预设', async t => {
  const dir = await temp(t, 'preset-offline-')
  const savedStage = join(dir, 'stage.json')
  const stage = JSON.parse(await readFile(stageCatalog, 'utf8'))
  // 两种装配都停用正式场景与验证插件，只留它们的绑定文件。
  const cases = [['legacy-bundle 单独装配', legacyBundle], ['主入口', main]]
  for (const [label, plugin] of cases) {
    const { ctx, routes, get } = host(t)
    await ctx.plugin(environment, { catalogFile: presetCatalog, editableCatalogFile: join(dir, 'presets-' + cases.findIndex(([name]) => name === label) + '.json') }).await()
    await ctx.plugin(plugin, { modules: { formal: false },
      formalScene: { stateFile: ':memory:', verificationPresetReferences: { catalogFile: stageCatalog, editableCatalogFile: savedStage } } }).await()
    assert.equal(routes.has('/twin/api/scene-stage'), false, label)
    const save = await poster(t, routes)
    const copy = await disposable(ctx, '离线引用')
    stage.containers[0].presetId = copy.id
    stage.containers[0].enabled = false
    await writeFile(savedStage, JSON.stringify(stage))
    const references = (await get('id=' + copy.id + '&references=1')).references
    assert.deepEqual(references.map(({ id, editable, enabled }) => [id, editable, enabled]),
      [[stage.containers[0].id, false, false]], label)
    // 离线目录只参与引用检查：不出现在可绑定的容器里，也不能经预设管理改写。
    assert.deepEqual((await get('bindings=1')).containers, [], label)
    const readOnly = await save({ action: 'bind', containerId: stage.containers[0].id, kind: 'stage', presetId: null, expectRevision: 1 })
    assert.equal(readOnly.status, 503, label)
    assert.match(readOnly.body.error, /未启用或为只读/, label)
    const remove = () => save({ action: 'delete', id: copy.id, expectRevision: copy.revision })
    assert.equal((await remove()).status, 409, label)
    stage.containers[0].presetId = null
    await writeFile(savedStage, JSON.stringify(stage))
    assert.equal((await remove()).status, 200, label)
  }
})

test('同 id 在线目录存在时不触发被覆盖的离线目录（即使在线目录为空或离线目录不可读）', async t => {
  const { ctx } = host(t)
  await ctx.plugin(environment, { catalogFile: presetCatalog, stateFile: ':memory:' }).await()
  const service = ctx.get(environment.environmentService)
  let offlineCalled = false
  service.registerReferenceProvider({
    id: 'stage', offline: true,
    async listBindings() {
      offlineCalled = true
      throw new Error('不应读取被在线目录覆盖的离线文件')
    },
  })
  const unregister = service.registerReferenceProvider({
    id: 'stage',
    async listBindings() { return [] },
  })
  assert.deepEqual(await service.listReferences(), [])
  assert.equal(offlineCalled, false)
  // 在线目录注销后才回退到离线目录。
  unregister()
  await assert.rejects(service.listReferences(), /不应读取被在线目录覆盖的离线文件/)
  assert.equal(offlineCalled, true)
})

test('验证插件自持的在线目录覆盖 legacy 的只读后备文件', async t => {
  const dir = await temp(t, 'environment-stage-precedence-')
  const { ctx } = host(t)
  await ctx.plugin(environment, { stateFile: ':memory:' }).await()
  await ctx.plugin(verification, { sceneStage: { catalogFile: stageCatalog } }).await()
  await ctx.plugin(legacyBundle, { modules: { assets: false, formal: false },
    formalScene: { verificationPresetReferences: { catalogFile: join(dir, 'obsolete.json') } } }).await()
  const copy = await disposable(ctx, '仅使用在线目录')
  assert.deepEqual(await ctx.tunnelSceneEnvironment.listReferences(copy.id), [])
  assert.deepEqual(await ctx.tunnelSceneEnvironment.deleteOriginal(copy.id, 1), { id: copy.id })
})

test('验证插件卸载后，本机和共享库宿主同时保护独立目录及 legacy 后备目录', async t => {
  const dir = await temp(t, 'environment-stage-fallback-')
  const bundle = host(t).ctx, peer = host(t).ctx
  const config = { stateFile: join(dir, 'shared.sqlite') }
  await bundle.plugin(environment, config).await()
  await peer.plugin(environment, config).await()
  const service = bundle.tunnelSceneEnvironment
  const primary = await disposable(bundle, '独立验证引用')
  const fallback = await disposable(bundle, '后备验证引用')
  const catalog = JSON.parse(await readFile(stageCatalog))
  const container = catalog.containers[0]
  const primaryFile = join(dir, 'primary.json'), fallbackFile = join(dir, 'fallback.json')
  container.presetId = primary.id
  await writeFile(primaryFile, JSON.stringify(catalog))
  container.presetId = fallback.id
  await writeFile(fallbackFile, JSON.stringify(catalog))
  const standalone = bundle.plugin(verification, { sceneStage: { catalogFile: primaryFile } })
  await standalone.await()
  await bundle.plugin(legacyBundle, { modules: { assets: false, formal: false },
    formalScene: { verificationPresetReferences: { catalogFile: fallbackFile } } }).await()
  assert.deepEqual(await service.listReferences(fallback.id), [])

  // 初读引用时独立目录在线，进入数据库删除复核前将其卸载。
  const unregister = service.registerReferenceProvider({ id: 'observer', async listBindings() {
    await standalone.dispose()
    return []
  } })
  await assert.rejects(service.deleteOriginal(fallback.id, fallback.revision), { status: 409 })
  unregister()

  for (const reader of [peer.tunnelSceneEnvironment, service]) {
    for (const preset of [fallback, primary]) {
      const refs = await reader.listReferences(preset.id)
      assert.deepEqual(refs.map(r => [r.kind, r.id, r.editable]), [['stage', container.id, false]])
      await assert.rejects(reader.deleteOriginal(preset.id, preset.revision), { status: 409 })
      assert.equal((await reader.readOriginal(preset.id)).id, preset.id)
    }
  }
})

test('保留环境 UUID 和历史绑定，重启后种子无需存在，孤儿清理幂等', async t => {
  const dir = await temp(t, 'environment-autonomy-')
  const editableCatalogFile = join(dir, 'custom.json')
  const catalog = JSON.parse(await readFile(presetCatalog))
  const preset = catalog.presets.find(row => row.id !== catalog.defaultId)
  preset.name = '来自可编辑目录'
  await writeFile(editableCatalogFile, JSON.stringify(catalog))
  const environmentBindingsFile = join(dir, 'bindings.json')
  const seed = JSON.stringify({ revision: 7, overrides: { 'scene-s0': preset.id, 'scene-s1': null } })
  await writeFile(environmentBindingsFile, seed)
  const config = { catalogFile: presetCatalog, editableCatalogFile, environmentBindingsFile, stateFile: join(dir, 'state.sqlite') }
  const { ctx, routes, get } = host(t)
  const first = ctx.plugin(environment, config)
  await first.await()
  const service = ctx.tunnelSceneEnvironment
  assert.deepEqual(await service.formalBindings(), []) // Wait for the live directory before marking the import complete.
  ctx.provide('tunnelSceneAssets', {})
  const formal = ctx.plugin(formalPlugin, { stateFile: ':memory:' })
  await formal.await()
  assert.deepEqual((await service.readOriginal(preset.id)).original, preset.config)
  assert.equal((await service.readOriginal(preset.id)).name, preset.name)
  assert.equal((await service.formalBindings()).find(row => row.id === 'scene-s0').revision, 7)
  assert.ok(!(await service.formalBindings()).some(row => row.id === 'scene-s1'))
  await assert.rejects(service.deleteOriginal(preset.id, preset.revision), { status: 409 })
  assert.equal(await readFile(environmentBindingsFile, 'utf8'), seed)
  await first.dispose()
  await formal.dispose()
  await rm(environmentBindingsFile)
  await rm(editableCatalogFile)
  await ctx.plugin(environment, config).await()
  ctx.provide('tunnelFormalContainerDirectory', { containers: [], listContainers: async () => [], hasContainer: async () => false })
  const orphans = (await get('orphans=1')).orphans
  assert.ok(orphans.some(row => row.id === 'scene-s0' && row.presetId === preset.id))
  const redirect = await routes.get('/twin/environment-presets').resource(new Request('http://localhost/twin/environment-presets?id=' + preset.id))
  assert.equal(redirect.status, 302)
  assert.equal(redirect.headers.get('location'), '/twin/plugins?plugin=environment&tab=config&id=' + preset.id)
  assert.equal(redirect.headers.get('cache-control'), 'no-store')
  const save = await poster(t, routes)
  assert.deepEqual((await save({ action: 'cleanup-orphans' })).body, { orphans: [] })
  assert.deepEqual((await save({ action: 'cleanup-orphans' })).body, { orphans: [] })
  assert.equal((await save({ action: 'delete', id: preset.id, expectRevision: preset.revision })).status, 200)
})

test('删除清理封住在途首次绑定，并在同编号容器重建后拒绝旧修订', async t => {
  const { ctx } = host(t)
  await ctx.plugin(environment, { stateFile: ':memory:' }).await()
  const service = ctx.tunnelSceneEnvironment
  const { defaultId } = await service.listOriginals()
  let generation = 'first'
  const checked = Promise.withResolvers(), resume = Promise.withResolvers()
  ctx.provide('tunnelFormalContainerDirectory', {
    listContainers: async () => generation ? [{ id: 'c', name: '容器', generation }] : [],
    async hasContainer() { const live = Boolean(generation); checked.resolve(); await resume.promise; return live },
  })
  const pending = service.saveBinding('formal', 'c', defaultId, 1)
  await checked.promise
  generation = null
  await service.cleanupContainerBinding('c')
  resume.resolve()
  await assert.rejects(pending, { status: 404 })
  assert.deepEqual(await service.orphanBindings(), [])
  generation = 'second'
  const current = async () => (await service.listBindings())[0].revision
  const second = await current()
  assert.ok(second > 1)
  await service.saveBinding('formal', 'c', defaultId, second)
  const retired = await current()
  generation = null
  await service.cleanupContainerBinding('c')
  await service.cleanupContainerBinding('c')
  generation = 'third'
  await service.saveBinding('formal', 'c', defaultId, await current())
  await assert.rejects(service.saveBinding('formal', 'c', null, retired), { status: 409 })
  assert.equal((await service.formalBindings())[0].presetId, defaultId)
})

test('迁移按正式目录代号筛选历史覆盖，解绑修订跨重启，离线期间重建不会继承绑定', async t => {
  const dir = await temp(t, 'environment-generation-')
  const { ctx } = host(t)
  ctx.provide('tunnelSceneAssets', {})
  const bindingsFile = join(dir, 'seed.json')
  const formalConfig = { stateFile: join(dir, 'formal.sqlite'), environmentBindingsFile: bindingsFile }
  const store = await openFormalSceneStore({ stateFile: formalConfig.stateFile }, () => ctx.get('tunnelContainerConfig', false))
  t.after(store.close)
  const create = id => store.saveContainer(null, { id, name: id })
  const removed = await create('removed')
  await store.deleteContainer(removed.id, { expectRevision: removed.revision })
  const original = await create('recreated')
  await store.deleteContainer(original.id, { expectRevision: original.revision })
  await create(original.id)
  const dynamic = await create('dynamic')
  const envConfig = { stateFile: join(dir, 'env.sqlite'), environmentBindingsFile: bindingsFile }
  const catalog = JSON.parse(await readFile(presetCatalog))
  const { id, revision } = catalog.presets.find(p => p.id !== catalog.defaultId)
  const seed = JSON.stringify({ revision: 9, overrides: { removed: id, recreated: id, dynamic: id },
    generations: { removed: removed.generation, recreated: original.generation, dynamic: dynamic.generation } })
  await writeFile(bindingsFile, seed)
  const env = ctx.plugin(environment, envConfig)
  await env.await()
  const formal = ctx.plugin(formalPlugin, formalConfig)
  await formal.await()
  const publicApi = ctx.tunnelFormalEnvironmentBindings
  const row = async () => (await ctx.tunnelFormalEnvironmentBindings.read()).containers.find(c => c.id === 'dynamic')
  const migrated = await publicApi.read()
  assert.equal(migrated.revision, 9)
  assert.equal(migrated.containers.some(c => c.id === 'removed'), false)
  assert.equal(migrated.containers.find(c => c.id === 'recreated').presetId, null)
  assert.equal((await row()).presetId, id)
  await publicApi.save('dynamic', null, migrated.revision)
  const next = await publicApi.read()
  assert.ok(next.revision > migrated.revision)
  await publicApi.save('dynamic', id, next.revision)
  await assert.rejects(publicApi.save('recreated', id, next.revision), { status: 409 })
  await env.dispose()
  await assert.rejects(publicApi.save('dynamic', null, 9), { status: 503 })
  await formal.dispose()
  await ctx.plugin(formalPlugin, formalConfig).await()
  await assert.rejects(ctx.tunnelFormalEnvironmentBindings.save('dynamic', null, 9), { status: 503 })
  await store.deleteContainer(dynamic.id, { expectRevision: dynamic.revision })
  const replacement = await create(dynamic.id)
  assert.notEqual(replacement.generation, dynamic.generation)
  await ctx.plugin(environment, envConfig).await()
  const service = ctx.tunnelSceneEnvironment
  assert.equal((await row()).presetId, null)
  assert.equal((await service.listBindings()).find(r => r.id === dynamic.id).presetId, null)
  const refs = (await service.listReferences(id)).filter(r => r.id === dynamic.id)
  assert.deepEqual(refs.map(r => [r.editable, r.generation]), [[false, dynamic.generation]])
  await assert.rejects(service.deleteOriginal(id, revision), { status: 409 })
  assert.equal((await service.orphanBindings())[0].id, dynamic.id)
  await service.cleanupOrphanBindings()
  assert.deepEqual(await service.orphanBindings(), [])
  assert.equal(await readFile(bindingsFile, 'utf8'), seed)
})

test('独立验证插件卸载和环境仓储重开后仍保护验证目录引用', async t => {
  const dir = await temp(t, 'environment-standalone-stage-')
  const { ctx, routes } = host(t)
  const config = { stateFile: join(dir, 'env.sqlite') }
  const env = ctx.plugin(environment, config)
  await env.await()
  const stage = ctx.plugin(verification, { sceneStage: { catalogFile: stageCatalog, editableCatalogFile: join(dir, 'stage.json') } })
  await stage.await()
  const copy = await disposable(ctx, '独立验证')
  const row = (await ctx.tunnelSceneEnvironment.listBindings()).find(r => r.kind === 'stage')
  await ctx.tunnelSceneEnvironment.saveBinding('stage', row.id, copy.id, row.revision)
  await stage.dispose()
  await env.dispose()
  const reloaded = ctx.plugin(environment, config)
  await reloaded.await()
  const save = await poster(t, routes)
  assert.equal((await save({ action: 'delete', id: copy.id, expectRevision: copy.revision })).status, 409)
  assert.equal((await ctx.tunnelSceneEnvironment.listReferences(copy.id))[0].editable, false)
  await reloaded.dispose()
  await ctx.plugin(verification, { sceneStage: { catalogFile: stageCatalog, editableCatalogFile: join(dir, 'stage.json') } }).await()
  const offline = ctx.tunnelSceneStageCatalog
  const revision = (await offline()).revision
  await assert.rejects(offline.saveEnvironment(row.id, copy.id, revision), { status: 503 })
  await offline.saveEnvironment(row.id, null, revision)
  await ctx.plugin(environment, config).await()
  assert.deepEqual(await ctx.tunnelSceneEnvironment.deleteOriginal(copy.id, copy.revision), { id: copy.id })
})

test('另一进程在删除的引用快照后保存验证绑定，事务复核保留实例', { timeout: 30000 }, async t => {
  const dir = await temp(t, 'environment-process-')
  const { ctx } = host(t)
  const stateFile = join(dir, 'env.sqlite'), editableCatalogFile = join(dir, 'stage.json')
  await ctx.plugin(environment, { stateFile }).await()
  const service = ctx.tunnelSceneEnvironment
  const copy = await disposable(ctx, '跨进程')
  const checked = Promise.withResolvers(), resume = Promise.withResolvers()
  service.registerReferenceProvider({ id: 'stage', offline: true, async listBindings() {
    checked.resolve(); await resume.promise; return []
  } })
  const deletion = service.deleteOriginal(copy.id, copy.revision)
  await checked.promise
  const child = `
    import { Context } from '@deepseek-ai/cordis'
    import * as environment from 'dsh-tunnel-view/environment'
    import * as verification from 'dsh-tunnel-view/scene-verification'
    const [stateFile,catalogFile,editableCatalogFile,presetId] = process.argv.slice(1)
    const ctx = new Context()
    try {
      ctx.provide('webServer', { register() { return () => {} } })
      await ctx.plugin(environment, { stateFile }).await()
      await ctx.plugin(verification, { sceneStage: { catalogFile, editableCatalogFile } }).await()
      const stage = ctx.tunnelSceneStageCatalog
      const catalog = await stage()
      await stage.saveEnvironment(catalog.containers[0].id, presetId, catalog.revision)
    } finally { await ctx.fiber.dispose() }`
  try {
    await promisify(execFile)(process.execPath, ['--input-type=module', '-e', child, stateFile, stageCatalog, editableCatalogFile, copy.id])
  } finally { resume.resolve() }
  await assert.rejects(deletion, { status: 409 })
  assert.equal(JSON.parse(await readFile(editableCatalogFile)).containers[0].presetId, copy.id)
  assert.equal((await service.readOriginal(copy.id)).id, copy.id)
})

test('只装配正式目录的宿主删除容器后，在途环境写入回滚', { timeout: 15000 }, async t => {
  const dir = await temp(t, 'environment-peer-delete-')
  // Use one SQLite file for both domains as well as two independent formal-store handles.
  const config = { stateFile: join(dir, 'shared.sqlite') }
  const { ctx } = host(t)
  ctx.provide('tunnelSceneAssets', {})
  await ctx.plugin(formalPlugin, config).await()
  await ctx.plugin(environment, config).await()
  const peer = await openFormalSceneStore(config, () => undefined)
  t.after(peer.close)
  const container = await peer.saveContainer(null, { name: '跨宿主删除' })
  const service = ctx.tunnelSceneEnvironment
  const preset = await disposable(ctx, '待绑定')
  const revision = (await service.listBindings()).find(c => c.id === container.id).revision
  const directory = ctx.tunnelFormalContainerDirectory, list = directory.listContainers
  const paused = Promise.withResolvers(), resume = Promise.withResolvers()
  let reads = 0
  directory.listContainers = async () => {
    const rows = await list()
    if (++reads === 1) { paused.resolve(); await resume.promise }
    return rows
  }
  const binding = service.saveBinding('formal', container.id, preset.id, revision)
  try {
    await paused.promise
    await peer.deleteContainer(container.id, { expectRevision: container.revision })
  } finally { resume.resolve() }
  await assert.rejects(binding, { status: 404 })
  assert.equal(reads, 2)
  assert.deepEqual(await service.orphanBindings(), [])
  assert.deepEqual(await service.deleteOriginal(preset.id, 1), { id: preset.id })
})

test('组合宿主登记的离线验证目录阻止另一宿主删除引用', async t => {
  const dir = await temp(t, 'environment-peer-offline-')
  const a = host(t), b = host(t)
  const config = { stateFile: join(dir, 'environment.sqlite') }
  await a.ctx.plugin(environment, config).await()
  await b.ctx.plugin(environment, config).await()
  const p = await disposable(a.ctx, '离线目录引用')
  const catalogFile = join(dir, 'stage.json')
  const catalog = JSON.parse(await readFile(stageCatalog))
  catalog.containers[0].presetId = p.id
  await writeFile(catalogFile, JSON.stringify(catalog))
  await a.ctx.plugin(legacyBundle, { modules: { assets: false, formal: false },
    formalScene: { verificationPresetReferences: { catalogFile } } }).await()
  assert.deepEqual((await b.ctx.tunnelSceneEnvironment.listReferences(p.id)).map(r => [r.kind,r.id,r.editable]),
    [['stage',catalog.containers[0].id,false]])
  const save = await poster(t, b.routes)
  assert.equal((await save({ action: 'delete', id: p.id, expectRevision: p.revision })).status, 409)
})

test('正式插件上线前保护历史引用，失败的迁移保留原归属并可重试', { timeout: 15000 }, async t => {
  const dir = await temp(t, 'environment-handover-')
  const first = host(t), peer = host(t)
  const stateFile = join(dir, 'shared.sqlite'), environmentBindingsFile = join(dir, 'legacy.json')
  const catalog = JSON.parse(await readFile(presetCatalog))
  const p = catalog.presets.find(p => p.id !== catalog.defaultId)
  const seed = { revision: 6, overrides: { 'scene-s0': p.id, 'scene-s1': 'missing-id' } }
  await writeFile(environmentBindingsFile, JSON.stringify(seed))
  await first.ctx.plugin(environment, { stateFile, environmentBindingsFile }).await()
  await peer.ctx.plugin(environment, { stateFile }).await()
  const remove = async h => (await poster(t, h.routes))({ action: 'delete', id: p.id, expectRevision: p.revision })
  assert.equal((await remove(first)).status, 409)
  assert.equal((await remove(peer)).status, 409)
  const formal = await openFormalSceneStore({ stateFile }, () => undefined)
  t.after(formal.close)
  peer.ctx.provide('tunnelSceneAssets', {})
  const mount = peer.ctx.plugin(formalPlugin, { stateFile })
  await assert.rejects(mount.await(), /FOREIGN KEY/i)
  await mount.dispose()
  const { DatabaseSync } = await import('node:sqlite')
  const audit = new DatabaseSync(stateFile, { readOnly: true })
  t.after(() => audit.close())
  const owner = () => audit.prepare('SELECT environment_migrated FROM scene_directory_state WHERE id=1').get().environment_migrated
  assert.equal(owner(), 0)
  assert.equal(await formal.legacyEnvironmentWritable(), true)
  assert.equal((await remove(peer)).status, 409)
  seed.overrides['scene-s1'] = null
  await writeFile(environmentBindingsFile, JSON.stringify(seed))
  await peer.ctx.plugin(formalPlugin, { stateFile }).await()
  assert.equal(owner(), 1)
  assert.equal(await formal.legacyEnvironmentWritable(), false)
  assert.equal((await peer.ctx.tunnelSceneEnvironment.formalBindings()).find(row => row.id === 'scene-s0').presetId, p.id)
  assert.equal((await remove(first)).status, 409)
})

test('验证目录切换可编辑文件或迁址时替换权威来源', async t => {
  const dir = await temp(t, 'environment-stage-reconfigure-')
  const { ctx, routes } = host(t)
  await ctx.plugin(environment, { stateFile: join(dir, 'env.sqlite') }).await()
  const preset = await disposable(ctx, '切换后解绑')
  const catalogFile = join(dir, 'seed.json'), editableCatalogFile = join(dir, 'edit.json')
  const catalog = JSON.parse(await readFile(stageCatalog))
  catalog.containers[0].presetId = preset.id
  await writeFile(catalogFile, JSON.stringify(catalog))
  const first = ctx.plugin(verification, { sceneStage: { catalogFile } })
  await first.await()
  await first.dispose()
  const second = ctx.plugin(verification, { sceneStage: { catalogFile, editableCatalogFile } })
  await second.await()
  await ctx.tunnelSceneStageCatalog.saveEnvironment(catalog.containers[0].id, null, catalog.revision)
  const save = await poster(t, routes)
  assert.equal((await save({ action: 'delete', id: preset.id, expectRevision: 1 })).status, 200)
  await second.dispose()
  const moved = join(dir, 'relocated.json')
  await rename(editableCatalogFile, moved)
  await rm(catalogFile)
  await ctx.plugin(verification, { sceneStage: { catalogFile: moved } }).await()
  const next = await disposable(ctx, '迁址后删除')
  assert.equal((await save({ action: 'delete', id: next.id, expectRevision: 1 })).status, 200)
})
