import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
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
// 预设管理页与接口由 legacy-bundle 登记；这里停用它自带的资产与正式场景，只用独立入口装配的正式场景。
const presetAdmin = [legacyBundle, { formalScene: { stateFile: ':memory:' }, modules: { assets: false, formal: false } }]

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

test('正式场景在线登记容器引用：装配次序不影响登记，引用阻止删除，卸载后自动注销', async t => {
  const dir = await temp(t, 'preset-references-')
  // 正式场景先于环境插件装配。
  const first = host(t)
  await first.ctx.plugin(assetsPlugin).await()
  const formal = first.ctx.plugin(formalPlugin, { stateFile: ':memory:', environmentBindingsFile: join(dir, 'formal.environment.json') })
  await formal.await()
  await first.ctx.plugin(environment, { catalogFile: presetCatalog, editableCatalogFile: join(dir, 'presets.json') }).await()
  await first.ctx.plugin(...presetAdmin).await()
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
  await second.ctx.plugin(...presetAdmin).await()
  const lateSave = await poster(t, second.routes)
  const lateCopy = await disposable(second.ctx, '晚装配引用')
  const lateContainer = (await second.get('bindings=1')).containers[1]
  await lateSave({ action: 'bind', containerId: lateContainer.id, kind: 'formal', presetId: lateCopy.id, expectRevision: lateContainer.revision })
  assert.equal((await second.get('id=' + lateCopy.id + '&references=1')).references.length, 1)
  const lateRemove = () => lateSave({ action: 'delete', id: lateCopy.id, expectRevision: lateCopy.revision })
  assert.equal((await lateRemove()).status, 409)
  await late.dispose()
  assert.equal(second.routes.has('/twin/api/formal-scene'), false)
  assert.deepEqual(await second.ctx.get(environment.environmentService).listReferences(lateCopy.id), [])
  assert.equal((await lateRemove()).status, 200)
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
  await ctx.plugin(environment, { catalogFile: presetCatalog }).await()
  const service = ctx.get(environment.environmentService)
  let offlineCalled = false
  service.registerReferenceProvider({
    id: 'formal', offline: true,
    async listBindings() {
      offlineCalled = true
      throw new Error('不应读取被在线目录覆盖的离线文件')
    },
  })
  const unregister = service.registerReferenceProvider({
    id: 'formal',
    async listBindings() { return [] },
  })
  assert.deepEqual(await service.listReferences(), [])
  assert.equal(offlineCalled, false)
  // 在线目录注销后才回退到离线目录。
  unregister()
  await assert.rejects(service.listReferences(), /不应读取被在线目录覆盖的离线文件/)
  assert.equal(offlineCalled, true)
})
