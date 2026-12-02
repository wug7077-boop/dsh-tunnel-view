import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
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
  assert.equal(row(), undefined)
  assert.deepEqual(calls, [c.id, c.id])
  assert.equal(binding, false)
})
