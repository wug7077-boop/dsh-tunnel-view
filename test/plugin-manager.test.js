import assert from 'node:assert/strict'
import fs from 'node:fs'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import * as core from 'dsh-tunnel-view'
import * as assets from 'dsh-tunnel-view/assets'
import * as environment from 'dsh-tunnel-view/environment'
import * as formal from 'dsh-tunnel-view/formal-scene'
import * as legacy from 'dsh-tunnel-view/legacy-bundle'
import * as manager from 'dsh-tunnel-view/plugin-manager'
import { viewportInteractionPath, viewportInteractionService } from 'dsh-tunnel-view/viewport-interaction-contract'
import * as renderer from '../packages/dsh-seedthree-renderer/dist/index.js'

const api = '/twin/api/plugins'
const row = (data, id) => data.plugins.find(plugin => plugin.id === id)
const impactArgs = plugin => new URLSearchParams(plugin.impacts.map(({ id, kind }) => ['impact', `${id}:${kind}`]))

async function open(t) {
  const ctx = new Context()
  const routes = new Map()
  ctx.provide('webServer', {
    register(route) {
      assert.equal(route.auth, 'required', route.path)
      assert.ok(!routes.has(route.path), route.path + ' 重复注册')
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
  })
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(manager).await()
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const route = routes.get(url.pathname) ?? [...routes.values()].find(candidate =>
      candidate.kind === 'prefix' && url.pathname.startsWith(candidate.path + '/'))
    if (route?.handler) return route.handler(req, res)
    if (!route) return res.writeHead(404).end()
    const response = await route.resource(new Request(url, { method: req.method }))
    res.writeHead(response.status, Object.fromEntries(response.headers))
    res.end(Buffer.from(await response.arrayBuffer()))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const request = (path, options) => fetch(`http://127.0.0.1:${server.address().port}${path}`, options)
  async function envelope(path, options, status) {
    const response = await request(path, options)
    const body = await response.json()
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal(response.status, status, JSON.stringify(body))
    assert.equal(body.code, status === 200 ? 0 : status)
    assert.equal(typeof body.message, 'string')
    return body
  }
  return { ctx, request, list: async () => (await envelope(api, {}, 200)).data,
    change: (id, action, { impact, status = 200, headers } = {}) =>
      envelope(`${api}/${id}/${action}${impact ? '?' + impact : ''}`, { method: 'POST', headers }, status),
  }
}

test('目录覆盖两个包的全部插件入口，识别运行、等待依赖、启动失败和未装配', async t => {
  const { ctx, list, change } = await open(t)
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  const entries = Object.keys(manifest.exports).filter(path => !/(-contract|\.yml|\.json)$/.test(path))
    .map(path => manifest.name + path.slice(1))
  const data = await list()
  assert.deepEqual(data.plugins.map(plugin => plugin.entry).sort(), [...entries, 'dsh-seedthree-renderer'].sort())
  assert.ok(data.plugins.every(plugin => plugin.summary && plugin.layer && plugin.configuration && plugin.package))
  assert.equal(row(data, 'plugin-manager').status, 'running')
  assert.equal(row(data, 'environment').status, 'unassembled')
  assert.match((await change('environment', 'enable', { status: 409 })).message, /catalogFile/)
  assert.match((await change('seedthree-renderer', 'enable', { status: 409 })).message, /安装 dsh-seedthree-renderer/)

  await ctx.plugin(formal).await()
  await ctx.plugin(renderer.default).await()
  await assert.rejects(ctx.plugin(environment).await(), /完整环境预设清单/)
  const live = await list()
  assert.equal(row(live, 'formal-scene').status, 'pending')
  assert.deepEqual(row(live, 'formal-scene').missing, ['tunnelSceneAssets'])
  assert.ok(row(live, 'formal-scene').pages.every(page => !page.online))
  assert.equal(row(live, 'environment').status, 'failed')
  assert.equal(row(live, 'seedthree-renderer').status, 'running')
  assert.deepEqual(row(live, 'seedthree-renderer').api, [renderer.describe().moduleUrl, renderer.describe().textureRoot])
  await change('environment', 'disable')
  assert.match((await change('environment', 'enable', { status: 500 })).message, /插件启动失败/)
  assert.equal(row(await list(), 'environment').status, 'failed')
})

test('停用组合内的资产会卸载页面并让正式场景等待依赖，按原父作用域和配置恢复', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'tunnel-plugin-manager-assets-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const { ctx, list, change, request } = await open(t)
  const config = { dataDir: directory }
  const owner = await ctx.plugin(core, { management: config }).await()
  const [original] = ctx.registry.get(assets).fibers
  const before = await list()
  const asset = row(before, 'assets')
  assert.equal(asset.status, 'running')
  assert.deepEqual(asset.impacts.find(impact => impact.id === 'formal-scene'), { id: 'formal-scene', name: '正式场景', kind: 'pending' })
  assert.equal(row(before, 'legacy-bundle').status, 'exclusive')
  assert.match((await change('legacy-bundle', 'enable', { status: 409 })).message, /互斥/)
  assert.match((await change('assets', 'disable', { status: 409 })).message, /确认依赖影响/)
  assert.equal((await request('/twin/scene-containers')).status, 200)

  const { data: stopped } = await change('assets', 'disable', { impact: impactArgs(asset) })
  assert.equal(original.uid, null)
  assert.equal(row(stopped, 'assets').status, 'disabled')
  assert.equal(row(stopped, 'formal-scene').status, 'pending')
  assert.doesNotMatch(stopped.menu, /href="\/twin\/(?:models|scene-containers)"/)
  assert.equal((await request('/twin/models')).status, 404)
  assert.equal((await request('/twin/scene-containers')).status, 404)

  const { data: restored } = await change('assets', 'enable')
  const [next] = ctx.registry.get(assets).fibers
  assert.notEqual(next, original)
  assert.equal(next.parent, owner.ctx)
  assert.deepEqual(next.config, config)
  for (const id of ['assets', 'formal-scene']) assert.equal(row(restored, id).status, 'running')
  assert.match(restored.menu, /href="\/twin\/scene-containers"/)
  assert.match(await (await request('/twin/line-query')).text(), /href="\/twin\/models"/)
  assert.equal((await request('/twin/models')).status, 200)
  assert.equal((await request('/twin/scene-containers')).status, 200)

  const combination = row(restored, 'core')
  assert.equal(combination.impacts.find(impact => impact.id === 'formal-scene').kind, 'unload')
  const { data: combinationStopped } = await change('core', 'disable', { impact: impactArgs(combination) })
  assert.equal(row(combinationStopped, 'assets').status, 'unassembled')
  assert.equal(row(combinationStopped, 'core').status, 'disabled')
  assert.equal((await request('/twin/plugins')).status, 200)
  assert.equal((await request('/twin/line-query')).status, 404)
  const { data: combinationRestored } = await change('core', 'enable')
  for (const id of ['core', 'assets', 'formal-scene']) assert.equal(row(combinationRestored, id).status, 'running')
})

test('保护管理入口与互斥组合，拒绝跨域、未知路径和重复挂载', async t => {
  const { ctx, list, change, request } = await open(t)
  await ctx.plugin(legacy, { modules: { assets: false, formal: false } }).await()
  await assert.rejects(ctx.plugin(manager).await(), /插件管理已在当前作用域装配/)
  const data = await list()
  assert.match(row(data, 'plugin-manager').blockedBy, /当前页面.*不可停用/)
  assert.equal(row(data, 'core').status, 'exclusive')
  assert.match((await change('core', 'enable', { status: 409 })).message, /旧组合兼容.*互斥/)
  assert.match((await change('plugin-manager', 'disable', { status: 409 })).message, /不可停用/)
  await change('does-not-exist', 'enable', { status: 404 })
  await change('legacy-bundle', 'disable', { headers: { origin: 'https://other.example' }, status: 403 })
  const method = await request(`${api}/legacy-bundle/disable`)
  assert.equal(method.status, 405)
  assert.equal(method.headers.get('allow'), 'POST')
  const invalid = await request(`${api}/legacy-bundle/restart`, { method: 'POST' })
  assert.equal(invalid.status, 404)
  assert.equal((await invalid.json()).code, 404)
  assert.equal(row(await list(), 'legacy-bundle').status, 'running')
  assert.equal((await request('/twin/plugins')).status, 200)
})

test('启停串行保护，卸载未完成时只允许读状态', async t => {
  const { ctx, list, change } = await open(t)
  const disposing = Promise.withResolvers()
  const complete = Promise.withResolvers()
  await ctx.plugin({ name: 'dsh-tunnel-image-adjustments', apply: scope => {
    scope.effect(() => async () => {
      disposing.resolve()
      await complete.promise
    })
  } }).await()
  const first = change('image-adjustments', 'disable')
  try {
    await disposing.promise
    assert.equal(row(await list(), 'image-adjustments').status, 'stopping')
    assert.match((await change('dialogue-workbench', 'enable', { status: 409 })).message, /正在执行/)
  } finally {
    complete.resolve()
    await first
  }
  assert.equal(row(await list(), 'image-adjustments').status, 'disabled')
})

test('默认配置插件可首次启用，页面、资源和启停接口的请求不同步读文件', async t => {
  const home = await mkdtemp(join(tmpdir(), 'tunnel-plugin-manager-defaults-'))
  const originalHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(async () => {
    if (originalHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = originalHome
    await rm(home, { recursive: true, force: true })
  })
  const { ctx, list, change, request } = await open(t)
  const originalRead = fs.readFileSync
  fs.readFileSync = () => { throw new Error('请求期同步读文件') }
  syncBuiltinESMExports()
  try {
    for (const path of ['/twin/plugins', '/twin/plugins/assets/plugin-manager.js', '/twin/plugins/assets/plugin-manager.css']) {
      const response = await request(path)
      assert.equal(response.status, 200)
      assert.ok((await response.text()).length > 0)
    }
    for (const id of ['image-adjustments', 'vegetation', 'dialogue-workbench', 'dictionaries']) {
      assert.equal(row(await list(), id).status, 'unassembled')
      const { data } = await change(id, 'enable')
      assert.equal(row(data, id).status, 'running')
      const { data: stopped } = await change(id, 'disable')
      assert.equal(row(stopped, id).status, 'disabled')
    }
    assert.equal(row((await change('vegetation', 'enable')).data, 'vegetation').status, 'running')
    assert.equal((await request('/twin/api/vegetation/vocabulary')).status, 200)

    const id = 'viewport-interaction'
    const metadata = row(await list(), id)
    assert.equal(metadata.status, 'unassembled')
    assert.deepEqual(metadata.pages, [])
    assert.equal(row((await change(id, 'enable')).data, id).status, 'running')
    assert.ok((await stat(join(home, 'data', 'viewport-interaction.sqlite'))).isFile())
    const initial = await ctx.get(viewportInteractionService).read()
    const saved = await request(viewportInteractionPath, { method: 'PUT', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ expectRevision: initial.revision, config: { ...initial.config, mode: 'block' } }) })
    assert.equal(saved.status, 200)
    assert.equal((await saved.json()).data.revision, initial.revision + 1)
    assert.equal(row((await change(id, 'disable')).data, id).status, 'disabled')
    assert.equal(ctx.get(viewportInteractionService), undefined)
    assert.equal((await request(viewportInteractionPath)).status, 404)
    assert.equal(row((await change(id, 'enable')).data, id).status, 'running')
    const restored = await request(viewportInteractionPath)
    assert.equal(restored.status, 200)
    assert.equal((await restored.json()).data.config.mode, 'block')
  } finally {
    fs.readFileSync = originalRead
    syncBuiltinESMExports()
  }
})
