import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import * as formal from 'dsh-tunnel-view/formal-scene'
import { ensureContainerConfigRegistry } from '../dist/container-config-registry.js'
import { openFormalSceneStore } from '../dist/formal-scene-store.js'

test('布局引用和并发修订在清理前阻止删除，失败墓碑在正式插件重启后补清', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'formal-delete-'))
  t.after(() => rm(dir, { force: true, recursive: true }))
  const config = { stateFile: join(dir, 'formal.sqlite') }
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  ctx.provide('webServer', { register() { return () => {} } })
  ctx.provide('tunnelSceneAssets', {})
  const plugins = ensureContainerConfigRegistry(ctx)
  let binding = true, broken = true, onDescribe
  const calls = []
  plugins.register({ id: 'test-slot', title: '测试', order: 1,
    describeContainerBinding: async () => { await onDescribe?.(); return binding ? '已绑定' : null },
    cleanupContainerBinding: async id => { calls.push(id); if (broken) throw Error('offline'); binding = false },
  })
  const plugin = await ctx.plugin(formal, config).await()
  const store = await openFormalSceneStore(config, () => plugins)
  t.after(store.close)
  const builtin = await store.getContainer('scene-s0')
  await assert.rejects(store.saveContainer(builtin.id, { enabled: false, expectRevision: builtin.revision }), { status: 409 })
  await assert.rejects(store.deleteContainer(builtin.id, { expectRevision: builtin.revision }), { status: 409 })
  const c = await store.saveContainer(null, { name: '待删除' })
  assert.deepEqual(await store.deleteContainer(c.id, { expectRevision: 1 }), {
    requiresConfirmation: true, bindings: [{ pluginId: 'test-slot', title: '测试', summary: '已绑定' }],
  })
  assert.deepEqual(calls, [])
  assert.equal(await store.hasContainer(c.id), true)
  onDescribe = () => store.saveContainer(c.id, { name: '同时修改', expectRevision: 1 })
  await assert.rejects(store.deleteContainer(c.id, { expectRevision: 1, confirm: true }), { status: 409 })
  assert.deepEqual(calls, [])
  assert.equal(binding, true)
  onDescribe = undefined
  await assert.rejects(store.deleteContainer(c.id, { expectRevision: 2, confirm: true }), { status: 503, message: /test-slot/ })
  const directory = ctx.get('tunnelFormalContainerDirectory')
  assert.equal(await directory.hasContainer(c.id), false)
  assert.ok(!(await directory.listContainers()).some(row => row.id === c.id))
  const db = new DatabaseSync(config.stateFile)
  t.after(() => db.close())
  const row = () => db.prepare('SELECT deleting FROM scene_containers WHERE id=?').get(c.id)
  assert.equal(row().deleting, 1)
  await plugin.dispose()
  broken = false
  await ctx.plugin(formal, config).await()
  await t.waitFor(() => assert.equal(row(), undefined))
  assert.deepEqual(calls, [c.id, c.id])
  assert.equal(binding, false)
})

test('双宿主不能同时清理一代墓碑，旧回调结束前不能复用编号', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'formal-cleanup-owner-'))
  t.after(() => rm(dir, { force: true, recursive: true }))
  const config = { stateFile: join(dir, 'scene.sqlite') }
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  let calls = 0, binding = 'old'
  const registry = { list: () => [{ id: 'test' }], describeBindings: async () => [],
    async cleanupBindings() { calls++; entered.resolve(); await release.promise; binding = null } }
  const owner = await openFormalSceneStore(config, () => registry)
  const peer = await openFormalSceneStore(config, () => registry)
  t.after(owner.close)
  t.after(peer.close)
  const id = 'shared'
  await owner.saveContainer(null, { id, name: '一代' })
  const deletion = owner.deleteContainer(id, { expectRevision: 1 })
  await entered.promise
  try {
    assert.equal(await peer.recover(), false)
    await assert.rejects(peer.saveContainer(null, { id, name: '二代' }), { status: 409 })
    assert.equal(calls, 1)
  } finally { release.resolve() }
  assert.deepEqual(await deletion, { deleted: true })
  await peer.saveContainer(null, { id, name: '二代' })
  binding = 'replacement'
  assert.equal(await owner.recover(), true)
  assert.equal(binding, 'replacement')
  assert.equal(calls, 1)
})

test('确认期间退出的贡献者保留在墓碑的必需清理清单，挂起的钩子不阻塞装卸或提前释放编号', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'formal-pending-hook-'))
  t.after(() => rm(dir, { force: true, recursive: true }))
  const config = { stateFile: join(dir, 'scene.sqlite') }
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const routes = new Set()
  ctx.provide('webServer', { register(route) { routes.add(route.path); return () => routes.delete(route.path) } })
  ctx.provide('tunnelSceneAssets', {})
  const registry = ensureContainerConfigRegistry(ctx)
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  let calls = 0
  const slot = { id: 'pending', title: '测试', order: 1,
    describeContainerBinding: async () => { unregister(); return '待清理' },
    async cleanupContainerBinding() { calls++; entered.resolve(); await release.promise },
  }
  const unregister = registry.register(slot)
  const store = await openFormalSceneStore(config, () => registry)
  t.after(store.close)
  const c = await store.saveContainer(null, { name: '待恢复' })
  await assert.rejects(store.deleteContainer(c.id, { expectRevision: 1, confirm: true }), { status: 503, message: /pending/ })
  assert.equal(calls, 0)
  assert.equal(await store.hasContainer(c.id), false)
  registry.register(slot)
  const plugin = await ctx.plugin(formal, config).await()
  assert.ok(routes.has('/twin/api/formal-scene'))
  assert.ok(ctx.get('tunnelFormalEnvironmentBindings'))
  await entered.promise
  try {
    await plugin.dispose()
    assert.ok(!routes.has('/twin/api/formal-scene'))
    assert.equal(await store.recover(), false)
    await assert.rejects(store.saveContainer(null, { id: c.id, name: '过早复用' }), { status: 409 })
  } finally { release.resolve() }
  await delay(0)
  await t.waitFor(async () => assert.equal(await store.recover(), true))
  assert.equal(calls, 2)
})

test('一个挂起的墓碑不会阻塞另一个失败后恢复的墓碑', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'formal-independent-recovery-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const config = { stateFile: join(dir, 'scene.sqlite') }
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  ctx.provide('webServer', { register() { return () => {} } })
  ctx.provide('tunnelSceneAssets', {})
  const plugins = ensureContainerConfigRegistry(ctx)
  const release = Promise.withResolvers(), completed = Promise.withResolvers()
  let startup = false, attempts = 0, hungCalls = 0
  plugins.register({ id: 'cleanup', title: '测试', order: 1, describeContainerBinding: async () => null,
    async cleanupContainerBinding(id) {
      if (!startup) throw Error('offline')
      if (id === 'hung') { hungCalls++; await release.promise }
      else if (++attempts === 1) throw Error('retry')
      else completed.resolve()
    },
  })
  const store = await openFormalSceneStore(config, () => plugins)
  t.after(store.close)
  for (const id of ['hung', 'healthy']) {
    await store.saveContainer(null, { id, name: id })
    await assert.rejects(store.deleteContainer(id, { expectRevision: 1 }), { status: 503 })
  }
  startup = true
  await ctx.plugin(formal, config).await()
  const raw = new DatabaseSync(config.stateFile)
  t.after(() => raw.close())
  try {
    await t.waitFor(() => assert.equal(attempts, 2), { timeout: 12000 })
    await completed.promise
    await t.waitFor(() => assert.deepEqual(raw.prepare('SELECT id FROM scene_containers WHERE deleting=TRUE').all().map(r => r.id), ['hung']))
    assert.equal(hungCalls, 1)
  } finally { release.resolve() }
  await t.waitFor(() => assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM scene_containers WHERE deleting=TRUE').get().n, 0))
})
