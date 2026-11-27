import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import * as plugin from 'dsh-tunnel-view/image-adjustments'

test('图像调整在正式容器间隔离，原子校验修订，重新装配后恢复', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tunnel-image-adjustments-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const config = { stateFile: join(dir, 'settings.sqlite') }
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const routes = new Map()
  ctx.provide('webServer', { register(route) {
    assert.equal(route.auth, 'required')
    routes.set(route.path, route)
    return () => routes.delete(route.path)
  } })
  let fiber = ctx.plugin(plugin, config)
  await fiber.await()
  const api = '/twin/api/image-adjustments'
  const server = createServer((req, res) => routes.get(api).handler(req, res))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const url = 'http://127.0.0.1:' + server.address().port + api
  const post = (data, headers) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(data) })

  const response = await fetch(url)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const initial = await response.json()
  assert.deepEqual(await ctx.get('tunnelImageAdjustments').read(), initial)
  assert.ok(initial.containers.some(row => row.id === 'scene-s0'))
  assert.ok(initial.containers.length > 1 && initial.containers.every(row => !row.smaa && !row.bloom))
  const change = { containerId: 'scene-s0', revision: initial.revision, smaa: true, bloom: false }
  assert.equal((await post({ ...change, smaa: 1 })).status, 400)
  assert.equal((await post({ ...change, containerId: 'missing' })).status, 404)
  assert.equal((await fetch(url, { headers: { origin: 'https://other.example' } })).status, 403)
  assert.equal((await post(change, { origin: 'https://other.example' })).status, 403)
  assert.equal((await fetch(url, { method: 'DELETE' })).status, 405)

  const attempts = await Promise.all([post(change), post(change)])
  assert.deepEqual(attempts.map(result => result.status).sort(), [200, 409])
  const updated = await attempts.find(result => result.ok).json()
  assert.equal(updated.revision, initial.revision + 1)
  assert.ok(updated.containers.every(row => row.smaa === (row.id === 'scene-s0') && !row.bloom))
  const second = updated.containers.find(row => row.id !== 'scene-s0')
  const changed = await post({ containerId: second.id, revision: updated.revision, smaa: false, bloom: true })
  assert.equal(changed.status, 200)
  const saved = await changed.json()
  assert.ok(saved.containers.every(row => row.smaa === (row.id === 'scene-s0') && row.bloom === (row.id === second.id)))

  await fiber.dispose()
  assert.equal(routes.has(api), false)
  assert.equal(ctx.get('tunnelImageAdjustments'), undefined)
  fiber = ctx.plugin(plugin, config)
  await fiber.await()
  assert.deepEqual(await (await fetch(url)).json(), saved)
})
