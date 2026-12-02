import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Readable } from 'node:stream'
import { buffer } from 'node:stream/consumers'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { Client } from 'minio'
import pg from 'pg'
import { BoxGeometry, Group, InstancedMesh, Matrix4, Mesh, MeshBasicMaterial } from 'three'
import * as terrain from 'dsh-tunnel-view/terrain'
import * as vegetation from 'dsh-tunnel-view/vegetation'
import { vegetationPath } from 'dsh-tunnel-view/vegetation-contract'
import { terrainApiPath, terrainService } from 'dsh-tunnel-view/terrain-contract'
import { inspectGlbStream } from '../dist/glb-inspect.js'
import { normalizeTerrainBinding, terrainBendOffset, validateTerrainBend } from '../dist/terrain-rules.js'
import { openTerrainStore, defaultMaxUploadBytes, TerrainStore } from '../dist/terrain-store.js'
import { connectTerrainStorage, resolveTerrainStorageConfig } from '../dist/terrain-storage.js'
import { createTerrainViewportExtension } from '../dist/web/terrain/viewport-extension.js'
import { minimalGlb } from '../e2e/harness/seed-minimal.mjs'

const bend = { enabled: true, bendStart: 10, radius: 20, fadeStart: 40, fadeEnd: 80 }
const pose = { enabled: true, position: [1, 2, 3], rotation: [0, 0.5, 0], meshPattern: ' Ground ', bend }
const failStatus = status => error => error.status === status
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

async function isolateHome(t) {
  const home = await mkdtemp(join(tmpdir(), 'dsh-terrain-test-'))
  const previousHome = process.env.DSH_HOME
  const previousConfig = process.env.DSH_TUNNEL_STORAGE_CONFIG
  process.env.DSH_HOME = home
  delete process.env.DSH_TUNNEL_STORAGE_CONFIG
  t.after(async () => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousConfig === undefined) delete process.env.DSH_TUNNEL_STORAGE_CONFIG
    else process.env.DSH_TUNNEL_STORAGE_CONFIG = previousConfig
    await rm(home, { recursive: true, force: true })
  })
  return home
}

function glb(change = () => {}) {
  // Keep the actual geometry bytes of the packed E2E seed. Vary only the JSON header.
  const bytes = minimalGlb()
  const bin = bytes.subarray(20 + bytes.readUInt32LE(12))
  const doc = JSON.parse(bytes.toString('utf8', 20, bytes.length - bin.length))
  doc.nodes[0].name = 'Ground'
  doc.meshes[0].primitives.push({ ...doc.meshes[0].primitives[0], mode: 5 })
  change(doc)
  const json = Buffer.from(JSON.stringify(doc))
  const length = Math.ceil(json.length / 4) * 4
  const header = Buffer.from(bytes.subarray(0, 20))
  header.writeUInt32LE(20 + length + bin.length, 8)
  header.writeUInt32LE(length, 12)
  return Buffer.concat([header, json, Buffer.alloc(length - json.length, 0x20), bin])
}

test('L2 reads only the GLB JSON chunk across stream boundaries; transforms bounds and rejects external images and buffers', async () => {
  const data = glb(doc => { doc.nodes[0].translation = [5, -4, 8] })
  const end = 20 + data.readUInt32LE(12)
  async function* headerOnly() {
    for (let i = 0; i < end; i += 7) yield data.subarray(i, Math.min(i + 7, end))
    assert.fail('inspectGlbStream requested the binary body')
  }
  const geometry = await inspectGlbStream(headerOnly(), data.length)
  assert.deepEqual(geometry.meshes[0].primitives, [
    { gltfNodeIndex: 0, gltfMeshIndex: 0, primitiveIndex: 0, vertexCount: 36, triangleCount: 12 },
    { gltfNodeIndex: 0, gltfMeshIndex: 0, primitiveIndex: 1, vertexCount: 36, triangleCount: 34 },
  ])
  assert.deepEqual(geometry.meshes[0].boundingBox, { min: [-10, -4, -7], max: [20, 56, 23] })
  assert.deepEqual(geometry.metadata.boundingBox.center, [5, 26, 8])
  for (const field of ['buffers', 'images']) {
    const bad = glb(doc => { doc[field] = [{ uri: 'external.bin' }] })
    await assert.rejects(inspectGlbStream([bad], bad.length), failStatus(422))
  }
  await assert.rejects(inspectGlbStream([data.subarray(0, end - 1)], data.length), failStatus(422))
})

test('pure terrain rules validate the pose, prefix, bend and world-origin displacement', () => {
  assert.equal(terrainBendOffset(0, 0, bend), 0)
  assert.equal(terrainBendOffset(6, 8, bend), 0)
  assert.equal(terrainBendOffset(-18, 24, bend), -10)
  assert.equal(terrainBendOffset(30, 0, { ...bend, enabled: false }), 0)
  assert.equal(normalizeTerrainBinding({ ...pose, modelId: 4 }).meshPattern, 'Ground')
  assert.equal(normalizeTerrainBinding({ ...pose, modelId: 4, meshPattern: ' ' }).meshPattern, undefined)
  for (const patch of [{ enabled: 1 }, { bendStart: -1 }, { radius: 0 }, { fadeStart: -1 }, { fadeEnd: 39 }, { radius: Infinity }]) {
    assert.throws(() => validateTerrainBend({ ...bend, ...patch }), failStatus(400))
  }
  for (const patch of [{ modelId: null }, { modelId: 0 }, { meshPattern: 0 }, { position: [1, 2] }, { rotation: [NaN, 2, 3] }]) {
    assert.throws(() => normalizeTerrainBinding({ ...pose, modelId: 4, ...patch }), failStatus(400))
  }
})

test('ESM extension isolates matching terrain materials, restores hooks and bends all meshes with an empty prefix', () => {
  const original = new MeshBasicMaterial()
  let calls = 0
  original.onBeforeCompile = () => { calls++ }
  original.customProgramCacheKey = () => 'source-key'
  const terrainMesh = new Mesh(new BoxGeometry(), original)
  terrainMesh.name = 'Ground-A'
  const building = new Mesh(terrainMesh.geometry, original)
  const root = new Group().add(terrainMesh, building)
  const extension = createTerrainViewportExtension({ bend, meshPattern: 'Ground' })
  extension.attach(root)
  assert.notEqual(terrainMesh.material, original)
  assert.equal(terrainMesh.material.transparent, true)
  assert.equal(building.material, original)
  const shader = { uniforms: {}, vertexShader: '#include <common>\n#include <project_vertex>', fragmentShader: '#include <common>\n#include <dithering_fragment>' }
  terrainMesh.material.onBeforeCompile(shader, {})
  assert.equal(calls, 1)
  assert.match(terrainMesh.material.customProgramCacheKey(), /source-key/)
  assert.match(shader.vertexShader, /instanceMatrix/)
  assert.match(shader.fragmentShader, /smoothstep/)
  extension.dispose()
  assert.equal(terrainMesh.material, original)
  const wholeModel = createTerrainViewportExtension({ bend })
  wholeModel.attach(root)
  assert.equal(building.material, terrainMesh.material)
  assert.notEqual(building.material, original)
  wholeModel.dispose()
  assert.equal(building.material, original)
})

test('rigid Y offsets are in world space for Groups and instances, idempotent and reversible under a rotated/scaled parent', () => {
  const parent = new Group()
  parent.rotation.y = Math.PI / 3
  parent.rotation.z = Math.PI / 4
  parent.scale.set(2, 3, 4)
  const group = new Group()
  group.matrixAutoUpdate = false
  group.matrix.makeTranslation(20, 5, -10)
  const manual = group.matrix.clone()
  const mesh = new InstancedMesh(new BoxGeometry(), new MeshBasicMaterial(), 2)
  mesh.setMatrixAt(0, new Matrix4())
  mesh.setMatrixAt(1, manual)
  mesh.computeBoundingBox()
  const box = mesh.boundingBox.clone()
  parent.add(group, mesh)
  parent.updateMatrixWorld(true)
  const before = group.matrixWorld.clone()
  const [x, y, z] = before.elements.slice(12, 15)
  const expected = y + terrainBendOffset(x, z, bend)
  assert.ok(expected < y)
  const extension = createTerrainViewportExtension({ bend })
  const instance = new Matrix4()
  for (let i = 0; i < 2; i++) {
    extension.bendObject(group)
    extension.bendInstanced(mesh)
    mesh.getMatrixAt(0, instance)
    assert.deepEqual(instance.elements, new Matrix4().elements)
    mesh.getMatrixAt(1, instance)
    for (const world of [group.matrixWorld, mesh.matrixWorld.clone().multiply(instance)]) {
      assert.ok(Math.abs(world.elements[12] - x) < 1e-5)
      assert.ok(Math.abs(world.elements[13] - expected) < 1e-5)
      assert.ok(Math.abs(world.elements[14] - z) < 1e-5)
    }
  }
  const fresh = new Group()
  fresh.position.x = 30
  extension.bendObject(fresh)
  assert.equal(fresh.position.y, -10)
  extension.dispose()
  assert.equal(group.matrixAutoUpdate, false)
  assert.deepEqual(group.matrix.elements, manual.elements)
  assert.deepEqual(group.matrixWorld.elements, before.elements)
  mesh.getMatrixAt(1, instance)
  assert.deepEqual(instance.elements, manual.elements)
  assert.deepEqual(mesh.boundingBox, box)
})

test('storageConfigFile resolves profile, environment, implicit DSH_HOME file and local fallback in order', async t => {
  const home = await isolateHome(t)
  const explicit = join(home, 'profile.json')
  const env = join(home, 'environment.json')
  const standard = join(home, 'storage-config.json')
  for (const file of [explicit, env, standard]) await writeFile(file, '{}')
  process.env.DSH_TUNNEL_STORAGE_CONFIG = env
  assert.equal(await resolveTerrainStorageConfig({ storageConfigFile: explicit }), explicit)
  assert.equal(await resolveTerrainStorageConfig({}), env)
  await rm(env)
  assert.equal(await resolveTerrainStorageConfig({}), standard)
  await assert.rejects(openTerrainStore(), failStatus(503))
  await rm(standard)
  assert.equal(await resolveTerrainStorageConfig({}), undefined)
  const store = await openTerrainStore()
  await store.close()
  assert.ok((await stat(join(home, 'data/terrain.sqlite'))).isFile())
  assert.ok((await stat(join(home, 'data/terrain-assets'))).isDirectory())
})

const versionInput = (bytes, version, expectRevision) => ({ version, expectRevision, fileName: 'terrain.GLB', fileSize: bytes.length })

async function exerciseRepository(store) {
  const item = await store.createModel('地形 ' + randomUUID())
  const modelId = item.id
  const model = async () => (await store.snapshot()).models.find(m => m.id === modelId)
  const source = glb()
  const first = await store.reserve(modelId, versionInput(source, 'v1', item.revision))
  await assert.rejects(store.upload(first.versionId, 'wrong', [source]), failStatus(404))
  const result = await store.upload(first.versionId, first.uploadToken, [source.subarray(0, 13), source.subarray(13)])
  assert.equal(result.sha256, sha256(source))
  await assert.rejects(store.upload(first.versionId, first.uploadToken, [source]), failStatus(404))
  const current = (await store.listPublishedModels()).find(m => m.modelId === modelId)
  assert.deepEqual(current.meshes.map(m => [m.glbNodePath, m.primitiveIndex]), [['Ground', 0], ['Ground', 1]])
  assert.match(current.filePath, /^terrain\/[0-9a-f-]{36}\.glb$/)
  const file = await store.download(first.versionId)
  assert.deepEqual(await buffer(file.stream), source)
  const id = 'test-' + randomUUID()
  const binding = await store.bind(id, { ...pose, modelId, expectRevision: 0 })
  assert.equal(binding.revision, 1)
  const resolved = await store.resolveForContainer(id)
  assert.equal(resolved.asset.terrainVersionId, first.versionId)
  assert.equal(resolved.asset.assetKey, sha256(source))
  assert.deepEqual(resolved.asset.position, pose.position)
  assert.equal(resolved.asset.meshPattern, 'Ground')
  await assert.rejects(store.bind(id, { ...pose, modelId, expectRevision: 0 }), failStatus(409))
  await assert.rejects(store.deleteModel(modelId, (await model()).revision), failStatus(409))

  const second = await store.reserve(modelId, versionInput(source, 'v2', (await model()).revision))
  await store.upload(second.versionId, second.uploadToken, [source])
  const expected = (await model()).revision
  const switched = await store.switchVersion(modelId, first.versionId, expected)
  assert.equal(switched.currentVersionId, first.versionId)
  await assert.rejects(store.switchVersion(modelId, second.versionId, expected), failStatus(409))
  const latest = await store.snapshot()
  assert.deepEqual(latest.versions.filter(v => v.modelId === modelId).map(v => v.id), [first.versionId, second.versionId])
  assert.equal(JSON.stringify(latest).includes(first.uploadToken), false)
  await store.bind(id, { ...pose, enabled: false, modelId: null, expectRevision: binding.revision })
  assert.equal(await store.resolveForContainer(id), null)
  await store.deleteModel(modelId, switched.revision)
  assert.equal(await model(), undefined)
  await assert.rejects(store.download(first.versionId), failStatus(404))
}

test('SQLite and local object repository publishes, switches and removes only the unbound model', async t => {
  const home = await isolateHome(t)
  const store = await openTerrainStore()
  try { await exerciseRepository(store) } finally { await store.close() }
  assert.deepEqual(await readdir(join(home, 'data/terrain-assets')), [])
  const reopened = await openTerrainStore()
  try {
    const snapshot = await reopened.snapshot()
    assert.equal(snapshot.models.length, 0)
    assert.equal(snapshot.bindings[0].revision, 2)
  } finally { await reopened.close() }
})

// Run the real driver code in CI with in-memory SQL/object transports. The same contract can
// run against a disposable PostgreSQL + MinIO pair via TERRAIN_TEST_STORAGE_CONFIG.
function mockRemoteTransports(t) {
  const queries = []
  let firstDDL = true
  const blobs = new Map()
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  t.mock.method(pg.Pool.prototype, 'connect', async () => ({
    release() {},
    async query(sql, params = []) {
      queries.push(sql)
      if (sql.startsWith('CREATE TABLE') && firstDDL) {
        firstDDL = false
        throw Object.assign(new Error('concurrent relation creation'), { code: '23505' })
      }
      if (sql.includes('to_regnamespace')) return { rows: [{ schema_exists: false, ready: false }] }
      if (sql === 'CREATE SCHEMA IF NOT EXISTS tunnel_view') return { rows: [] }
      const local = sql.replaceAll('tunnel_view.', '').replaceAll('BIGSERIAL PRIMARY KEY', 'INTEGER PRIMARY KEY AUTOINCREMENT')
        .replace('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY', 'BEGIN').replace(/ FOR (UPDATE|SHARE)$/, '').replace(/\$\d+/g, '?')
      return { rows: db.prepare(local).all(...params.map(p => typeof p === 'boolean' ? Number(p) : p)) }
    },
  }))
  t.mock.method(Client.prototype, 'fPutObject', async (bucket, key, file) => {
    assert.equal(bucket, 'test-terrain')
    assert.match(key, /^terrain\/[0-9a-f-]{36}\.glb$/)
    blobs.set(key, await readFile(file))
  })
  t.mock.method(Client.prototype, 'getObject', async (_bucket, key) => Readable.from([blobs.get(key)]))
  t.mock.method(Client.prototype, 'removeObject', async (_bucket, key) => { blobs.delete(key) })
  return { queries, blobs }
}

test('PG/MinIO repository uses only the three terrain tables and terrain/<uuid>.glb', async t => {
  const home = await isolateHome(t)
  const real = process.env.TERRAIN_TEST_STORAGE_CONFIG
  const storageConfigFile = real ?? join(home, 'storage-config.json')
  let mock
  if (!real) {
    mock = mockRemoteTransports(t)
    await writeFile(storageConfigFile, JSON.stringify({
      databaseUrl: 'postgresql://localhost/mock', objectStore: {
        endPoint: 'localhost', port: 9000, useSSL: false, accessKey: 'mock', secretKey: 'mock', bucket: 'test-terrain',
      },
    }))
  }
  const store = await openTerrainStore({ storageConfigFile })
  try {
    assert.equal(store.mode, 'PostgreSQL + MinIO')
    await exerciseRepository(store)
  } finally { await store.close() }
  if (mock) {
    assert.equal(mock.blobs.size, 0)
    assert.doesNotMatch(mock.queries.join('\n'), /catalog|pg_advisory/i)
    const tables = mock.queries.flatMap(sql => [...sql.matchAll(/tunnel_view\.(\w+)/g)].map(m => m[1]))
    assert.deepEqual([...new Set(tables)].sort(), ['terrain_container_bindings', 'terrain_models', 'terrain_versions'])
  }
})

test('reservations enforce 1 GiB or configured maximum, burn consumed tokens, and clean temporary files on failed uploads', async t => {
  const home = await isolateHome(t)
  const store = await openTerrainStore()
  const source = glb()
  const item = await store.createModel('限额')
  const reserve = async (size, name) => {
    const [{ revision }] = (await store.snapshot()).models
    return store.reserve(item.id, { fileName: 'test.glb', fileSize: size, version: name, expectRevision: revision })
  }
  try {
    assert.equal(defaultMaxUploadBytes, 1024 ** 3)
    assert.equal(store.maxUploadBytes, defaultMaxUploadBytes)
    await assert.rejects(reserve(defaultMaxUploadBytes + 1, 'oversized'), failStatus(413))
    const maximum = await reserve(defaultMaxUploadBytes, 'retry')
    const unusedReplacement = await reserve(source.length, 'retry')
    await assert.rejects(store.upload(maximum.versionId, maximum.uploadToken, [source]), failStatus(404))
    await assert.rejects(store.upload(unusedReplacement.versionId, unusedReplacement.uploadToken, [source.subarray(0, 21)]), failStatus(400))
    await assert.rejects(store.upload(unusedReplacement.versionId, unusedReplacement.uploadToken, [source]), failStatus(404))
    const overflow = await reserve(source.length - 1, 'long')
    await assert.rejects(store.upload(overflow.versionId, overflow.uploadToken, [source]), failStatus(413))
    const broken = await reserve(source.length, 'bad-header')
    await assert.rejects(store.upload(broken.versionId, broken.uploadToken, [Buffer.alloc(source.length)]), failStatus(422))
    const interrupted = await reserve(source.length, 'interrupted')
    async function* partial() { yield source.subarray(0, 20); throw new Error('upload interrupted') }
    await assert.rejects(store.upload(interrupted.versionId, interrupted.uploadToken, partial()), /upload interrupted/)
    assert.equal((await store.snapshot()).models[0].currentVersionId, null)
    assert.deepEqual((await store.snapshot()).versions, [])
    assert.deepEqual(await readdir(join(home, 'data/terrain-assets')), [])
  } finally { await store.close() }
  const small = await openTerrainStore({ stateFile: ':memory:', maxUploadBytes: 24 })
  try {
    const m = await small.createModel('小限额')
    await assert.rejects(async () => small.reserve(m.id, versionInput(source, 'v1', m.revision)), failStatus(413))
  } finally { await small.close() }
})

test('object-write failure and stale publication clean both files, preserving the competing current version', async t => {
  await isolateHome(t)
  const storage = await connectTerrainStorage({ stateFile: ':memory:' })
  const store = new TerrainStore(storage, defaultMaxUploadBytes)
  await store.init()
  const source = glb()
  try {
    const item = await store.createModel('冲突')
    const one = await store.reserve(item.id, versionInput(source, 'one', item.revision))
    const originalPut = storage.objects.put
    storage.objects.put = async (file, key) => { await originalPut(file, key); throw new Error('failed after put') }
    await assert.rejects(store.upload(one.versionId, one.uploadToken, [source]), /failed after put/)
    assert.deepEqual(await readdir(storage.tempDir), [])
    storage.objects.put = originalPut
    // A remote connection loss may also prevent immediate compensation. Retry the same version after reconnect.
    const failed = await store.reserve(item.id, versionInput(source, 'retry', (await store.snapshot()).models[0].revision))
    const originalRemove = storage.objects.remove
    storage.objects.put = async (file, key) => { await originalPut(file, key); throw new Error('offline') }
    storage.objects.remove = async () => { throw new Error('offline') }
    await assert.rejects(store.upload(failed.versionId, failed.uploadToken, [source]), /offline/)
    storage.objects.put = originalPut
    storage.objects.remove = originalRemove
    assert.equal((await readdir(storage.tempDir)).length, 1)
    await store.reserve(item.id, versionInput(source, 'retry', (await store.snapshot()).models[0].revision))
    assert.deepEqual(await readdir(storage.tempDir), [])
    const rev = (await store.snapshot()).models[0].revision
    const two = await store.reserve(item.id, versionInput(source, 'two', rev))
    const three = await store.reserve(item.id, versionInput(source, 'three', two.revision))
    const claims = await Promise.allSettled([0, 1].map(() => store.upload(three.versionId, three.uploadToken, [source])))
    assert.deepEqual(claims.map(r => r.status).sort(), ['fulfilled', 'rejected'])
    assert.equal(claims.find(r => r.status === 'rejected').reason.status, 404)
    await assert.rejects(store.upload(two.versionId, two.uploadToken, [source]), failStatus(409))
    const snapshot = await store.snapshot()
    assert.deepEqual(snapshot.versions.map(v => v.id), [three.versionId])
    assert.equal(snapshot.models[0].currentVersionId, three.versionId)
    assert.equal((await readdir(storage.tempDir)).length, 1)
  } finally { await store.close() }
})

test('a restart finishes failed upload compensation without touching a published object', async t => {
  const home = await isolateHome(t)
  const storage = await connectTerrainStorage({})
  const store = new TerrainStore(storage, defaultMaxUploadBytes)
  await store.init()
  const data = glb()
  let publishedId
  try {
    const item = await store.createModel('断连')
    const first = await store.reserve(item.id, versionInput(data, 'v1', item.revision))
    publishedId = first.versionId
    const saved = await store.upload(first.versionId, first.uploadToken, [data])
    const pending = await store.reserve(item.id, versionInput(data, 'v2', saved.model.revision))
    const put = storage.objects.put
    storage.objects.put = async (file, key) => { await put(file, key); throw new Error('lost connection') }
    storage.objects.remove = async () => { throw new Error('storage offline') }
    await assert.rejects(store.upload(pending.versionId, pending.uploadToken, [data]), /storage offline/)
    assert.equal((await readdir(storage.tempDir)).length, 2)
  } finally { await store.close() }

  const restarted = await openTerrainStore()
  try {
    assert.equal((await readdir(join(home, 'data/terrain-assets'))).length, 1)
    assert.deepEqual(await buffer((await restarted.download(publishedId)).stream), data)
    const snapshot = await restarted.snapshot()
    assert.deepEqual(snapshot.versions.map(v => v.id), [publishedId])
    await restarted.reserve(snapshot.models[0].id, versionInput(data, 'v2', snapshot.models[0].revision))
  } finally { await restarted.close() }
})

async function terrainHttpHost(t) {
  const home = await isolateHome(t)
  const ctx = new Context()
  const routes = new Map()
  ctx.provide('webServer', { register(route) {
    assert.equal(route.auth, 'required')
    assert.ok(!routes.has(route.path))
    routes.set(route.path, route)
    return () => routes.delete(route.path)
  } })
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname
    const route = routes.get(path) ?? (path.startsWith(terrainApiPath + '/') ? routes.get(terrainApiPath) : undefined)
    if (route?.handler) return route.handler(req, res)
    res.writeHead(404).end()
  })
  t.after(() => ctx.fiber.dispose())
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const origin = 'http://127.0.0.1:' + server.address().port
  async function api(path = '', method = 'GET', body, status = 200, headers = {}) {
    const binary = Buffer.isBuffer(body)
    const res = await fetch(origin + terrainApiPath + path, {
      method, body: binary ? body : JSON.stringify(body), headers: { 'content-type': binary ? 'model/gltf-binary' : 'application/json', ...headers },
    })
    const response = await res.json()
    assert.equal(res.status, status, JSON.stringify(response))
    assert.equal(res.headers.get('cache-control'), 'no-store')
    assert.deepEqual(Object.keys(response).sort(), ['code', 'data', 'message'])
    assert.equal(response.code, status === 200 ? 0 : status)
    return response
  }
  return { home, ctx, api, origin, routes }
}

test('同号工程与地形逐面绑定独立持久化，跨版本删除守卫随地形启停恢复', async t => {
  const { ctx, api, origin, routes } = await terrainHttpHost(t)
  const veg = ctx.plugin(vegetation)
  await veg.await()
  let ground = ctx.plugin(terrain)
  await ground.await()
  let model = (await api('/models', 'POST', { name: '同号地形' })).data
  assert.equal(model.id, 1)
  const path = '/models/1'
  const bytes = minimalGlb()
  async function upload(version) {
    const slot = (await api(path + '/versions', 'POST', versionInput(bytes, version, model.revision))).data
    model = (await api(slot.uploadUrl.slice(terrainApiPath.length), 'PUT', bytes)).data.model
    return slot.versionId
  }
  const v1 = await upload('v1')
  assert.equal(v1, 1)
  const [published] = await ctx.get(terrainService).listPublishedModels()
  ctx.provide('tunnelSceneAssets', { listPublishedModels: async () => [
    { ...published, modelName: '同号工程', glbUrl: '/twin/api/model-versions/assets/1' },
  ] })

  const url = origin + '/twin/api/vegetation/admin'
  const read = () => fetch(url).then(res => res.json())
  const initial = await read()
  const pair = state => state.models.filter(row => row.modelId === 1 && row.versionId === 1)
  assert.deepEqual(pair(initial).map(row => [row.assetSource, row.glbUrl]), [
    ['assets', '/twin/api/model-versions/assets/1'], ['terrain', '/twin/api/terrain/assets/1'],
  ])
  let revision = initial.revision
  const { gltfNodeIndex, gltfMeshIndex, primitiveIndex } = published.meshes[0]
  const identity = { modelId: 1, versionId: 1, sha256: published.sha256, gltfNodeIndex, gltfMeshIndex, primitiveIndex }
  const [assetPreset, terrainPreset] = initial.presets.map(row => row.id)
  async function bind(assetSource, presetId, status = 200) {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ operation: 'bind', target: { ...identity, assetSource }, presetId, expectRevision: revision }) })
    const body = await res.json()
    assert.equal(res.status, status, JSON.stringify(body))
    if (status === 200) revision = body.revision
  }
  await bind('other', terrainPreset, 400)
  await bind(undefined, assetPreset)
  await bind('terrain', terrainPreset)
  const bindings = ctx.get('tunnelSceneVegetation')
  assert.equal(bindings.resolve(1, 1).meshes[0].presetId, assetPreset)
  assert.equal(bindings.resolve(1, 1, 'terrain').meshes[0].presetId, terrainPreset)
  for (const [query, preset] of [['', assetPreset], ['&source=assets', assetPreset], ['&source=terrain', terrainPreset]]) {
    const response = await routes.get(vegetationPath).resource(new Request(origin + vegetationPath + '?modelId=1&versionId=1' + query))
    assert.equal(response.status, 200)
    assert.equal((await response.json()).meshes[0].presetId, preset)
  }

  const v2 = await upload('v2')
  assert.equal(bindings.hasBindings(1, v2, 'terrain'), false)
  assert.match((await api(path, 'DELETE', { expectRevision: model.revision }, 409)).message, /植被绑定/)
  await api(path + '/current-version', 'PUT', { versionId: v1, expectRevision: model.revision })
  await ground.dispose()
  const historical = pair(await read()).find(row => row.assetSource === 'terrain')
  assert.equal(historical.glbUrl, null)
  assert.equal(historical.meshes[0].presetId, terrainPreset)
  await bind('terrain', null, 409)
  assert.ok(bindings.hasBindings(9757, 9764))
  assert.ok(bindings.resolve(9757, 9764).meshes.some(mesh => mesh.presetId))

  // Reload both plugins from their own SQLite files, with the dependency mounted first this time.
  await veg.dispose()
  ground = ctx.plugin(terrain)
  await ground.await()
  await ctx.plugin(vegetation).await()
  const restored = pair(await read())
  assert.deepEqual(restored.map(row => [row.assetSource, row.glbUrl, row.meshes[0].presetId]), [
    ['assets', '/twin/api/model-versions/assets/1', assetPreset], ['terrain', '/twin/api/terrain/assets/1', terrainPreset],
  ])
  const expectRevision = (await api()).data.models[0].revision
  assert.match((await api(path, 'DELETE', { expectRevision }, 409)).message, /植被绑定/)
  await bind('terrain', null)
  await api(path, 'DELETE', { expectRevision })
  assert.ok(ctx.get('tunnelSceneVegetation').hasBindings(1, 1, 'assets'))
})

test('地形在线时可解绑已切换版本或植被离线期间被删地形的悬空绑定，并暴露 terrainOnline 状态', async t => {
  const { ctx, api, origin } = await terrainHttpHost(t)
  let veg = ctx.plugin(vegetation)
  await veg.await()
  const url = origin + '/twin/api/vegetation/admin'
  const read = () => fetch(url).then(res => res.json())
  assert.equal((await read()).terrainOnline, false)

  const ground = ctx.plugin(terrain)
  await ground.await()
  assert.equal((await read()).terrainOnline, true)

  let model = (await api('/models', 'POST', { name: '可切可删地形' })).data
  const path = '/models/' + model.id
  const bytes = minimalGlb()
  async function upload(version) {
    const slot = (await api(path + '/versions', 'POST', versionInput(bytes, version, model.revision))).data
    model = (await api(slot.uploadUrl.slice(terrainApiPath.length), 'PUT', bytes)).data.model
    return slot.versionId
  }
  const v1 = await upload('v1')
  const [published] = await ctx.get(terrainService).listPublishedModels()
  const { gltfNodeIndex, gltfMeshIndex, primitiveIndex } = published.meshes[0]
  const target = { assetSource: 'terrain', modelId: model.id, versionId: v1, sha256: published.sha256, gltfNodeIndex, gltfMeshIndex, primitiveIndex }

  let state = await read()
  let revision = state.revision
  const post = async (payload, status = 200) => {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...payload, expectRevision: revision }) })
    const body = await res.json()
    assert.equal(res.status, status, JSON.stringify(body))
    if (status === 200) revision = body.revision
    return body
  }
  const created = await post({ operation: 'create', name: '悬空清理预设', config: state.presets[0].config })
  await post({ operation: 'bind', target, presetId: created.presetId })

  // 切到 v2 后，地形仍在线，v1 glbUrl 为 null；不能对 v1 新建绑定，但可以解绑。
  await upload('v2')
  state = await read()
  assert.equal(state.terrainOnline, true)
  const staleV1 = state.models.find(row => row.assetSource === 'terrain' && row.modelId === model.id && row.versionId === v1)
  assert.equal(staleV1.glbUrl, null)
  await post({ operation: 'bind', target, presetId: created.presetId }, 409)
  await post({ operation: 'bind', target, presetId: null })
  await api(path + '/current-version', 'PUT', { versionId: v1, expectRevision: model.revision })
  model = (await api()).data.models.find(row => row.id === model.id)
  await post({ operation: 'bind', target, presetId: created.presetId })

  // 植被插件停用期间删除地形，恢复植被插件后可解绑悬空绑定并删除原预设。
  await veg.dispose()
  await api(path, 'DELETE', { expectRevision: model.revision })
  veg = ctx.plugin(vegetation)
  await veg.await()
  state = await read()
  revision = state.revision
  assert.equal(state.terrainOnline, true)
  const orphan = state.models.find(row => row.assetSource === 'terrain' && row.modelId === model.id && row.versionId === v1)
  assert.equal(orphan.glbUrl, null)
  assert.equal(orphan.meshes[0].presetId, created.presetId)
  await post({ operation: 'bind', target, presetId: created.presetId }, 409)
  await post({ operation: 'delete', presetId: created.presetId }, 409)
  await post({ operation: 'bind', target, presetId: null })
  await post({ operation: 'delete', presetId: created.presetId })
})

test('protected terrain HTTP endpoints enforce origin, row revisions, online guards, live/fallback directories and a 200-entry ring', async t => {
  const { home, ctx, api, origin, routes } = await terrainHttpHost(t)
  const catalogFile = join(home, 'catalog.json')
  const mounted = await Promise.allSettled([1, 2].map(() => ctx.plugin(terrain, { catalogFile }).await()))
  assert.deepEqual(mounted.map(r => r.status).sort(), ['fulfilled', 'rejected'])
  assert.match(mounted.find(r => r.status === 'rejected').reason.message, /请勿重复挂载/)
  const live = ctx.provide('tunnelFormalContainerDirectory', { containers: [{ id: 'A', name: '在线容器' }] })
  assert.deepEqual((await api()).data.containers, [{ id: 'A', name: '在线容器' }])
  const id = (await api('/models', 'POST', { name: '地形' })).data.id
  const path = '/models/' + id
  await api('/models', 'POST', { name: '地形' }, 409)
  await api('/models', 'POST', { name: '异源' }, 403, { origin: 'https://example.invalid' })
  const source = glb()
  const reserve = async (name, size = source.length) => {
    const state = (await api()).data
    return (await api(path + '/versions', 'POST', { ...versionInput(source, name, state.models[0].revision), fileSize: size })).data
  }
  const v1 = await reserve('v1')
  const upload = slot => slot.uploadUrl.slice(terrainApiPath.length)
  await api(upload(v1), 'PUT', source, 403, { 'sec-fetch-site': 'cross-site' })
  await api(upload(v1), 'PUT', source)
  await api(upload(v1), 'PUT', source, 404)
  const saved = await fetch(origin + terrainApiPath + '/assets/' + v1.versionId)
  assert.equal(saved.headers.get('content-type'), 'model/gltf-binary')
  assert.equal(saved.headers.get('cache-control'), 'no-store')
  assert.deepEqual(Buffer.from(await saved.arrayBuffer()), source)
  const v2 = await reserve('v2')
  const published = (await api(upload(v2), 'PUT', source)).data.model
  await api(path + '/current-version', 'PUT', { versionId: v1.versionId, expectRevision: 1 }, 409)
  await api(path + '/current-version', 'PUT', { versionId: v1.versionId, expectRevision: published.revision })
  const stale = await reserve('overflow', source.length - 1)
  await api(upload(stale), 'PUT', source, 413)
  await api('/containers/A', 'PUT', { ...pose, modelId: id, expectRevision: 0, bend: { ...bend, radius: 0 } }, 400)
  const b = (await api('/containers/A', 'PUT', { ...pose, modelId: id, expectRevision: 0 })).data
  await api('/containers/A', 'PUT', { ...pose, modelId: id, expectRevision: 0 }, 409)
  const expectRevision = (await api()).data.models[0].revision
  assert.match((await api(path, 'DELETE', { expectRevision }, 409)).message, /容器 A/)
  await api('/containers/A', 'PUT', { ...pose, enabled: false, modelId: null, expectRevision: b.revision })
  const service = ctx.get(terrainService)
  const calls = []
  const unregister = ['植被', '工程'].map(name => service.registerReferenceGuard({
    id: name, async hasReferences(modelId) {
      calls.push([name, modelId])
      return name + '引用中'
    },
  }))
  const blocked = await api(path, 'DELETE', { expectRevision }, 409)
  assert.match(blocked.message, /植被引用中/)
  assert.match(blocked.message, /工程引用中/)
  assert.deepEqual(calls, [['植被', id], ['工程', id]])
  unregister.forEach(stop => stop())
  await api(path, 'DELETE', { expectRevision })
  await api('/assets/' + v1.versionId, 'GET', undefined, 404)
  await writeFile(catalogFile, JSON.stringify({
    containers: [{ id: 'B', name: '备用' }], layouts: [{}], legacyAssets: [], cameraRules: [], terrainRules: [],
  }))
  await live()
  assert.deepEqual((await api()).data.containers, [{ id: 'B', name: '备用' }])
  for (let i = 0; i < 205; i++) await api('/telemetry', 'POST', { level: 'info', message: 'event-' + i })
  assert.deepEqual((await api('/telemetry')).data.map(e => e.message), Array.from({ length: 200 }, (_, i) => 'event-' + (i + 5)))
  await api('/telemetry', 'DELETE')
  assert.deepEqual((await api('/telemetry')).data, [])
  const last = (await api('/models', 'POST', { name: '慢上传' })).data
  const slow = (await api('/models/' + last.id + '/versions', 'POST', versionInput(source, 'v1', last.revision))).data
  const pending = httpRequest(origin + slow.uploadUrl, { method: 'PUT' })
  pending.on('error', () => {})
  pending.write(source.subarray(0, 20))
  const files = () => readdir(join(home, 'data/terrain-assets'))
  for (let i = 0; i < 100 && !(await files()).length; i++) await delay(10)
  assert.ok((await files()).some(file => file.endsWith('.partial')))
  try { await mounted.find(r => r.status === 'fulfilled').value.dispose() } finally { pending.destroy() }
  assert.deepEqual(await files(), [])
  assert.equal(routes.size, 0)
  assert.equal(ctx.get(terrainService), undefined)
})
