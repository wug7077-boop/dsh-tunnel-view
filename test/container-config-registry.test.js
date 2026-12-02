import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { containerConfigRegistryService } from 'dsh-tunnel-view/container-config-contract'
import * as formalPlugin from 'dsh-tunnel-view/formal-scene'
import { formalContainerDirectoryService } from 'dsh-tunnel-view/formal-scene-contract'
import { sceneAssetsService } from 'dsh-tunnel-view/scene-assets-contract'
import { ensureContainerConfigRegistry } from '../dist/container-config-registry.js'

/** 一个记录调用次数的插槽；describe 与 cleanup 按给定脚本应答。 */
function slot(id, { order = 0, describe = () => null, cleanup = () => {} } = {}) {
  const calls = { describe: 0, cleanup: 0 }
  return {
    calls,
    contribution: {
      id, title: `${id} 面板`, order, panelModuleUrl: `/twin/${id}/assets/container-panel.js`,
      async describeContainerBinding(containerId) { calls.describe++; return describe(containerId) },
      async cleanupContainerBinding(containerId) { calls.cleanup++; return cleanup(containerId) },
    },
  }
}

/** 全部插槽都进入后才放行，用来证明登记表并行调用而不是逐个等待。 */
function gate(count) {
  let release
  const opened = new Promise(resolve => { release = resolve })
  let entered = 0
  return async () => { if (++entered === count) release(); await opened }
}

/** 以插件的方式登记：注销函数交给 scope.effect 托管。 */
function mount(ctx, contribution) {
  return ctx.plugin({
    name: `container-slot-${contribution.id}`,
    apply(scope) {
      const registry = ensureContainerConfigRegistry(scope)
      scope.effect(() => registry.register(contribution))
    },
  })
}

test('登记表在根作用域共用一份，插槽按 order 排列，重复登记被拒且不覆盖原登记', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const registry = ensureContainerConfigRegistry(ctx)
  assert.equal(ctx.get(containerConfigRegistryService), registry)
  assert.equal(ctx.tunnelContainerConfig, registry)
  // 其它作用域即使隔离了该服务，取到的仍是根上那一份；隔离作用域自己按服务名读不到。
  const isolated = ctx.isolate(containerConfigRegistryService)
  assert.equal(ensureContainerConfigRegistry(isolated), registry)
  assert.equal(isolated.tunnelContainerConfig, undefined)
  assert.equal(containerConfigRegistryService, 'tunnelContainerConfig')

  const late = slot('terrain', { order: 20 }), first = slot('image-adjustments', { order: 10 }),
    second = slot('environment', { order: 10 })
  await mount(ctx, late.contribution).await()
  const unregisterFirst = registry.register(first.contribution)
  registry.register(second.contribution)
  // 同序号按登记先后。
  assert.deepEqual(registry.list().map(({ id }) => id), ['image-adjustments', 'environment', 'terrain'])
  assert.equal(registry.list()[2], late.contribution)
  registry.list().pop()
  assert.equal(registry.list().length, 3)

  const duplicate = slot('terrain', { order: 1 })
  assert.throws(() => registry.register(duplicate.contribution), /容器配置插槽「terrain」已登记，请勿重复登记。/)
  assert.equal(registry.list()[2], late.contribution)
  unregisterFirst()
  assert.deepEqual(registry.list().map(({ id }) => id), ['environment', 'terrain'])
})

test('插槽随提供方作用域注销，注销函数可重复调用，也不会误删同 ID 的后来者', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const registry = ensureContainerConfigRegistry(ctx)

  const provider = slot('terrain')
  const fiber = mount(ctx, provider.contribution)
  await fiber.await()
  assert.deepEqual(registry.list().map(({ id }) => id), ['terrain'])
  await fiber.dispose()
  assert.deepEqual(registry.list(), [])
  // 卸载后同一个 ID 可以重新登记。
  const again = mount(ctx, slot('terrain').contribution)
  await again.await()
  assert.deepEqual(registry.list().map(({ id }) => id), ['terrain'])

  // 登记后启动失败的插件同样不留插槽。
  const failing = slot('image-adjustments')
  await assert.rejects(ctx.plugin({
    name: 'container-slot-image-adjustments',
    apply(scope) {
      scope.effect(() => ensureContainerConfigRegistry(scope).register(failing.contribution))
      throw new Error('面板资源缺失')
    },
  }).await(), /面板资源缺失/)
  assert.deepEqual(registry.list().map(({ id }) => id), ['terrain'])

  const manual = registry.register(slot('viewport-interaction').contribution)
  manual()
  manual()
  assert.deepEqual(registry.list().map(({ id }) => id), ['terrain'])
  const stale = registry.register(slot('environment').contribution)
  stale()
  registry.register(slot('environment').contribution)
  stale()
  assert.deepEqual(registry.list().map(({ id }) => id), ['terrain', 'environment'])
})

test('describeBindings 并行汇总：未绑定的不列出，有摘要的带上标题，单插槽抛错时点名拒绝并可重试', { timeout: 5000 }, async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const registry = ensureContainerConfigRegistry(ctx)
  const enter = gate(3)
  let broken = true
  const terrain = slot('terrain', { order: 20, describe: async () => { await enter(); return '山地地形 · 隧道进出口' } })
  const environment = slot('environment', { order: 10, describe: async () => { await enter(); return null } })
  const image = slot('image-adjustments', { order: 30, describe: async containerId => {
    await enter()
    if (broken) throw new Error('画质实例表暂不可用')
    return `${containerId} 全线高清画质`
  } })
  for (const { contribution } of [terrain, environment, image]) registry.register(contribution)

  await assert.rejects(registry.describeBindings('scene-s0'), error => {
    assert.match(error.message, /容器「scene-s0」的绑定摘要读取失败：image-adjustments。/)
    assert.deepEqual(error.cause.map(({ id, error }) => [id, error.message]), [['image-adjustments', '画质实例表暂不可用']])
    return true
  })
  assert.deepEqual([terrain.calls.describe, environment.calls.describe, image.calls.describe], [1, 1, 1])
  broken = false
  assert.deepEqual(await registry.describeBindings('scene-s0'), [
    { pluginId: 'terrain', title: 'terrain 面板', summary: '山地地形 · 隧道进出口' },
    { pluginId: 'image-adjustments', title: 'image-adjustments 面板', summary: 'scene-s0 全线高清画质' },
  ])
  // 多个插槽同时失败时逐个点名，顺序与 cause 一致。
  broken = true
  const alsoBroken = slot('viewport-interaction', { order: 40, describe: () => { throw new Error('交互实例表暂不可用') } })
  registry.register(alsoBroken.contribution)
  await assert.rejects(registry.describeBindings('scene-s0'), error => {
    assert.match(error.message, /绑定摘要读取失败：image-adjustments、viewport-interaction。/)
    assert.deepEqual(error.cause.map(({ id }) => id), ['image-adjustments', 'viewport-interaction'])
    return true
  })
})

test('cleanupBindings 等全部插槽结束后才报告失败：失败的点名、其余只调用一次，重试时全部再调用', { timeout: 5000 }, async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const registry = ensureContainerConfigRegistry(ctx)
  const enter = gate(4)
  let broken = true
  const terrain = slot('terrain', { cleanup: async () => { await enter() } })
  const environment = slot('environment', { cleanup: async () => { await enter() } })
  const image = slot('image-adjustments', { cleanup: async () => {
    await enter()
    if (broken) throw new Error('画质实例表暂不可用')
  } })
  const interaction = slot('viewport-interaction', { cleanup: async () => { await enter(); await delay(20) } })
  for (const { contribution } of [terrain, environment, image, interaction]) registry.register(contribution)

  await assert.rejects(registry.cleanupBindings('scene-s0'), error => {
    assert.match(error.message, /容器「scene-s0」的绑定清理失败：image-adjustments。/)
    assert.deepEqual(error.cause.map(({ id, error }) => [id, error.message]), [['image-adjustments', '画质实例表暂不可用']])
    return true
  })
  // 较慢的插槽也等到了结束，没有随第一个失败提前返回。
  assert.deepEqual([terrain, environment, image, interaction].map(({ calls }) => calls.cleanup), [1, 1, 1, 1])
  broken = false
  await registry.cleanupBindings('scene-s0')
  assert.deepEqual([terrain, environment, image, interaction].map(({ calls }) => calls.cleanup), [2, 2, 2, 2])
  // 没有插槽登记时静默成功。
  const bare = new Context()
  t.after(() => bare.fiber.dispose())
  const empty = ensureContainerConfigRegistry(bare)
  assert.deepEqual(await empty.describeBindings('scene-s0'), [])
  await empty.cleanupBindings('scene-s0')
})

test('正式场景入口发布的目录服务带异步接口：listContainers 与 hasContainer 读同一份目录，过渡属性仍是只含 id 与 name 的快照', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const routes = new Map()
  ctx.provide('webServer', { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } })
  ctx.provide(sceneAssetsService, { resolve: async queries => queries.map(() => ({ assets: [], issues: [] })) })
  const catalogFile = fileURLToPath(new URL('../fixtures/formal-scene/catalog.json', import.meta.url))
  await ctx.plugin(formalPlugin, { stateFile: ':memory:', catalogFile }).await()
  // 期望值从目录文件推导：容器一律启用，带竖线的名称换成「与」。
  const catalog = JSON.parse(await readFile(catalogFile, 'utf8'))
  const expected = catalog.containers.map(({ id, name, revision, definition: { templateKind } }) =>
    ({ id, name: name.replace('|', '与'), enabled: true, templateKind, revision }))
  assert.ok(expected.length >= 2)
  const directory = ctx.get(formalContainerDirectoryService)
  const live = await directory.listContainers()
  assert.deepEqual(live.map(({ generation, ...fields }) => fields), expected)
  for (const row of live) assert.match(row.generation, /^[0-9a-f-]{36}$/)
  assert.equal(new Set(live.map(row => row.generation)).size, expected.length)
  assert.deepEqual(await directory.listContainers(), live)
  assert.deepEqual(directory.containers, expected.map(({ id, name }) => ({ id, name })))
  for (const { id } of expected) assert.equal(await directory.hasContainer(id), true)
  assert.equal(await directory.hasContainer('missing'), false)
})

for (const action of ['describeBindings', 'cleanupBindings']) {
  test(`${action} 在插槽同步抛错后继续调用其它插槽并汇总错误`, async t => {
    const ctx = new Context()
    t.after(() => ctx.fiber.dispose())
    const registry = ensureContainerConfigRegistry(ctx)
    const syncError = new Error('同步失败')
    const asyncError = new Error('异步失败')
    const failSync = () => { throw syncError }
    const failAsync = async () => { throw asyncError }
    registry.register({
      ...slot('sync').contribution,
      describeContainerBinding: failSync,
      cleanupContainerBinding: failSync,
    })
    registry.register(slot('async', { describe: failAsync, cleanup: failAsync }).contribution)
    const last = slot('last')
    registry.register(last.contribution)

    await assert.rejects(registry[action]('scene-s0'), error => {
      assert.match(error.message, /scene-s0.*sync、async/)
      assert.deepEqual(error.cause, [{ id: 'sync', error: syncError }, { id: 'async', error: asyncError }])
      return true
    })
    assert.equal(last.calls[action === 'describeBindings' ? 'describe' : 'cleanup'], 1)
  })
}
