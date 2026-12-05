import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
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
import { normalizeInstanceParameters, terrainBendOffset, validateTerrainBend } from '../dist/terrain-rules.js'
import { openTerrainStore, defaultMaxUploadBytes, TerrainStore } from '../dist/terrain-store.js'
import { connectTerrainStorage, resolveTerrainStorageConfig } from '../dist/terrain-storage.js'
import { createTerrainViewportExtension } from '../dist/web/terrain/viewport-extension.js'
import { minimalGlb } from '../e2e/harness/seed-minimal.mjs'

const bend = { enabled: true, bendStart: 10, radius: 20, fadeStart: 40, fadeEnd: 80 }
const pose = { enabled: true, position: [1, 2, 3], rotation: [0, 0.5, 0], meshPattern: ' Ground ', bend }
const failStatus = status => error => error.status === status
const failure = (status, text) => error => error.status === status && error.message.includes(text)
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
  assert.equal(normalizeInstanceParameters({ ...pose, modelId: 4 }).meshPattern, 'Ground')
  assert.equal(normalizeInstanceParameters({ ...pose, modelId: 4, meshPattern: ' ' }).meshPattern, undefined)
  for (const patch of [{ enabled: 1 }, { bendStart: -1 }, { radius: 0 }, { fadeStart: -1 }, { fadeEnd: 39 }, { radius: Infinity }]) {
    assert.throws(() => validateTerrainBend({ ...bend, ...patch }), failStatus(400))
  }
  for (const patch of [{ modelId: -1 }, { modelId: 0 }, { meshPattern: 0 }, { position: [1, 2] }, { rotation: [NaN, 2, 3] }]) {
    assert.throws(() => normalizeInstanceParameters({ ...pose, modelId: 4, ...patch }), failStatus(400))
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
  const selected = await store.createInstance({ ...pose, modelId, name: '实例 ' + randomUUID() })
  const selection = { enabled: true, instanceId: selected.id, expectRevision: 0 }
  const binding = await store.bind(id, selection)
  assert.equal(binding.revision, 1)
  const resolved = await store.resolveForContainer(id)
  assert.equal(resolved.asset.terrainVersionId, first.versionId)
  assert.equal(resolved.asset.assetKey, sha256(source))
  assert.deepEqual(resolved.asset.position, pose.position)
  assert.equal(resolved.asset.meshPattern, 'Ground')
  await assert.rejects(store.bind(id, selection), failStatus(409))
  await assert.rejects(store.deleteModel(modelId, (await model()).revision), failStatus(409))

  await assert.rejects(store.updateInstance(selected.id, { expectRevision: selected.revision, modelId: null }),
    error => error.status === 409 && error.message.includes(id))
  const replacement = await store.createInstance({ ...pose, modelId, position: [8, 4, 2], name: '新实例 ' + randomUUID() })
  await store.unbind(id, binding.revision)
  const rebound = await store.bind(id, { ...selection, instanceId: replacement.id })
  const changed = await store.resolveForContainer(id)
  assert.equal(changed.asset.assetKey, resolved.asset.assetKey)
  assert.deepEqual(changed.bend, resolved.bend)
  assert.deepEqual(changed.asset.position, replacement.position)
  assert.ok(changed.revision > resolved.revision)
  await assert.rejects(store.bind(id, { ...selection, expectRevision: binding.revision }), failStatus(409))
  await assert.rejects(store.unbind(id, binding.revision), failStatus(409))
  assert.equal((await store.readBinding(id)).instanceId, replacement.id)

  const second = await store.reserve(modelId, versionInput(source, 'v2', (await model()).revision))
  await store.upload(second.versionId, second.uploadToken, [source])
  const expected = (await model()).revision
  const switched = await store.switchVersion(modelId, first.versionId, expected)
  assert.equal(switched.currentVersionId, first.versionId)
  await assert.rejects(store.switchVersion(modelId, second.versionId, expected), failStatus(409))
  const latest = await store.snapshot()
  assert.deepEqual(latest.versions.filter(v => v.modelId === modelId).map(v => v.id), [first.versionId, second.versionId])
  assert.equal(JSON.stringify(latest).includes(first.uploadToken), false)
  // 历史版本删除：当前版本、过期修订、未知版本与被守卫拦截的删除都不动记录；通过后记录与对象一并移除。
  await assert.rejects(store.deleteVersion(modelId, first.versionId, switched.revision), failure(409, '当前发布版本'))
  await assert.rejects(store.deleteVersion(modelId, second.versionId, expected), failure(409, '已变更'))
  await assert.rejects(store.deleteVersion(modelId, 9757, switched.revision), failStatus(404))
  await assert.rejects(store.deleteVersion(modelId, second.versionId, switched.revision, async () => {
    throw new Error('仍有引用')
  }), /仍有引用/)
  const removed = await store.deleteVersion(modelId, second.versionId, switched.revision)
  assert.equal(removed.objectRemoved, true)
  assert.deepEqual((await store.snapshot()).versions.map(v => v.id), [first.versionId])
  await assert.rejects(store.download(second.versionId), failStatus(404))
  assert.equal((await model()).revision, switched.revision + 1)
  const disabled = await store.bind(id, { ...selection, enabled: false, expectRevision: rebound.revision })
  await assert.rejects(store.deleteInstance(selected.id, selected.revision), failStatus(409))
  await store.unbind(id, disabled.revision)
  await store.deleteInstance(replacement.id, replacement.revision)
  await store.deleteInstance(selected.id, selected.revision)
  assert.equal(await store.resolveForContainer(id), null)
  await store.deleteModel(modelId, (await model()).revision)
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
    assert.deepEqual(snapshot.bindings, [])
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
    on() {}, off() {}, release() {},
    async query(sql, params = []) {
      queries.push(sql)
      if (sql.startsWith('CREATE TABLE') && firstDDL) {
        firstDDL = false
        throw Object.assign(new Error('concurrent relation creation'), { code: '23505' })
      }
      if (sql.includes('information_schema.columns')) return { rows: [] }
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

test('PG/MinIO repository uses only the four terrain tables and terrain/<uuid>.glb', async t => {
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
    assert.deepEqual([...new Set(tables)].sort(), ['terrain_container_bindings', 'terrain_instances', 'terrain_models', 'terrain_versions'])
  }
})

test('删除版本在提交后清理 MinIO 对象：键已不存在视为清理完成，对象库故障不回滚删除', async t => {
  const home = await isolateHome(t)
  mockRemoteTransports(t)
  const storageConfigFile = join(home, 'storage-config.json')
  await writeFile(storageConfigFile, JSON.stringify({
    databaseUrl: 'postgresql://localhost/mock', objectStore: {
      endPoint: 'localhost', port: 9000, useSSL: false, accessKey: 'mock', secretKey: 'mock', bucket: 'test-terrain',
    },
  }))
  const storage = await connectTerrainStorage({ storageConfigFile })
  const store = new TerrainStore(storage, defaultMaxUploadBytes)
  await store.init()
  const source = glb()
  const publish = async (model, name) => {
    const slot = await store.reserve(model.id, versionInput(source, name, model.revision))
    return (await store.upload(slot.versionId, slot.uploadToken, [source])).model
  }
  const remove = storage.objects.remove
  let failure = null
  storage.objects.remove = async key => { if (failure) throw failure; return remove(key) }
  try {
    for (const [code, objectRemoved] of [['NoSuchKey', true], ['ECONNREFUSED', false]]) {
      const one = await publish(await store.createModel(code), 'v1')
      const key = (await store.listPublishedModels()).find(row => row.modelId === one.id).filePath
      const two = await publish(one, 'v2')
      failure = Object.assign(new Error(code), { code })
      // 删除先于对象清理提交：版本消失、模型修订递增，对象库的回答只影响返回的清理结果。
      assert.deepEqual(await store.deleteVersion(one.id, one.currentVersionId, two.revision), { objectKey: key, objectRemoved })
      const after = await store.snapshot()
      assert.deepEqual(after.versions.filter(v => v.modelId === one.id).map(v => v.version), ['v2'])
      assert.equal(after.models.find(m => m.id === one.id).revision, two.revision + 1)
      failure = null
    }
  } finally { await store.close() }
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

async function terrainHttpHost(t, sharedHome) {
  const home = sharedHome ?? await isolateHome(t)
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
  assert.equal((await bindings.resolve(1, 1)).meshes[0].presetId, assetPreset)
  assert.equal((await bindings.resolve(1, 1, 'terrain')).meshes[0].presetId, terrainPreset)
  for (const [query, preset] of [['', assetPreset], ['&source=assets', assetPreset], ['&source=terrain', terrainPreset]]) {
    const response = await routes.get(vegetationPath).resource(new Request(origin + vegetationPath + '?modelId=1&versionId=1' + query))
    assert.equal(response.status, 200)
    assert.equal((await response.json()).meshes[0].presetId, preset)
  }

  const v2 = await upload('v2')
  assert.equal(await bindings.hasBindings(1, v2, 'terrain'), false)
  assert.match((await api(path, 'DELETE', { expectRevision: model.revision }, 409)).message, /植被绑定/)
  await api(path + '/current-version', 'PUT', { versionId: v1, expectRevision: model.revision })
  await ground.dispose()
  const historical = pair(await read()).find(row => row.assetSource === 'terrain')
  assert.equal(historical.glbUrl, null)
  assert.equal(historical.meshes[0].presetId, terrainPreset)
  await bind('terrain', terrainPreset, 409)
  await bind('terrain', null)
  assert.ok(await bindings.hasBindings(9757, 9764))
  assert.ok((await bindings.resolve(9757, 9764)).meshes.some(mesh => mesh.presetId))

  // Reload both plugins from their own SQLite files, with the dependency mounted first this time.
  await veg.dispose()
  ground = ctx.plugin(terrain)
  await ground.await()
  await ctx.plugin(vegetation).await()
  const restored = pair(await read())
  assert.deepEqual(restored.map(row => [row.assetSource, row.glbUrl, row.meshes[0].presetId]), [
    ['assets', '/twin/api/model-versions/assets/1', assetPreset], ['terrain', '/twin/api/terrain/assets/1', null],
  ])
  await bind('terrain', terrainPreset)
  const expectRevision = (await api()).data.models[0].revision
  assert.match((await api(path, 'DELETE', { expectRevision }, 409)).message, /植被绑定/)
  await bind('terrain', null)
  const checking = Promise.withResolvers(), resume = Promise.withResolvers(), queued = Promise.withResolvers()
  const service = ctx.get(terrainService)
  service.registerReferenceGuard({ id: 'hold-delete', async hasReferences() {
    checking.resolve()
    await resume.promise
    return null
  } })
  const fence = service.withModelReferenceFence
  t.mock.method(service, 'withModelReferenceFence', (id, work) => {
    const result = fence(id, work)
    queued.resolve()
    return result
  })
  const deletion = api(path, 'DELETE', { expectRevision })
  await checking.promise
  const competingBind = bind('terrain', terrainPreset, 409)
  try {
    await Promise.race([queued.promise, competingBind.then(() => assert.fail('地形绑定未进入模型互斥区'))])
  } finally { resume.resolve() }
  await Promise.all([deletion, competingBind])
  assert.equal(await ctx.get('tunnelSceneVegetation').hasTerrainBindings(model.id), false)
  assert.ok(await ctx.get('tunnelSceneVegetation').hasBindings(1, 1, 'assets'))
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

test('历史版本删除接口校验修订、当前版本与版本级引用守卫，成功后移除记录与对象文件', async t => {
  const { home, ctx, api, origin } = await terrainHttpHost(t)
  await ctx.plugin(vegetation).await()
  await ctx.plugin(terrain).await()
  let model = (await api('/models', 'POST', { name: '可删历史版本' })).data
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
  const url = origin + '/twin/api/vegetation/admin'
  let { revision, presets } = await (await fetch(url)).json()
  const bind = async (versionId, presetId) => {
    const target = { assetSource: 'terrain', modelId: model.id, versionId, sha256: published.sha256, gltfNodeIndex, gltfMeshIndex, primitiveIndex }
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ operation: 'bind', target, presetId, expectRevision: revision }) })
    const body = await res.json()
    assert.equal(res.status, 200, JSON.stringify(body))
    revision = body.revision
  }
  const remove = (versionId, expectRevision = model.revision, status = 200) =>
    api(`${path}/versions/${versionId}`, 'DELETE', { expectRevision }, status)
  await bind(v1, presets[0].id)
  const v2 = await upload('v2')
  await bind(v2, presets[0].id)
  await api(`${path}/versions/${v2}`, 'GET', undefined, 405)
  await api(`${path}/versions/abc`, 'DELETE', { expectRevision: model.revision }, 400)
  await api(`${path}/versions/${v2}`, 'DELETE', { expectRevision: model.revision }, 403, { origin: 'https://example.invalid' })
  await api(`/models/9757/versions/${v1}`, 'DELETE', { expectRevision: 1 }, 404)
  assert.match((await remove(v2, undefined, 409)).message, /当前发布版本/)
  assert.match((await remove(v1, model.revision - 1, 409)).message, /已变更/)
  assert.match((await remove(9757, undefined, 404)).message, /版本不存在/)
  assert.match((await remove(v1, undefined, 409)).message, /植被绑定/)
  await bind(v1, null)
  // v2 仍持有植被绑定：按版本而非按模型核对，未被引用的历史版本可以删除。
  const before = model.revision
  assert.deepEqual((await remove(v1)).data, { id: model.id, versionId: v1 })
  await api('/assets/' + v1, 'GET', undefined, 404)
  assert.deepEqual((await api()).data.versions.map(row => row.id), [v2])
  model = (await api()).data.models[0]
  assert.equal(model.revision, before + 1)

  await bind(v2, null)
  const v3 = await upload('v3')
  // 引用方占用模型期间不进入守卫与删除。
  const service = ctx.get(terrainService)
  const held = Promise.withResolvers(), entered = Promise.withResolvers()
  const holding = service.withModelReferenceFence(model.id, async () => { entered.resolve(); await held.promise })
  await entered.promise
  const busy = await remove(v2, undefined, 409)
  held.resolve()
  await holding
  assert.match(busy.message, /正在处理/)
  // 未提供版本级能力的守卫沿用模型级结论；提供时只按版本核对。
  const calls = []
  const stopModel = service.registerReferenceGuard({ id: '仅模型级', async hasReferences(id) {
    calls.push(['模型', id])
    return '仅模型级引用中'
  } })
  assert.match((await remove(v2, undefined, 409)).message, /仅模型级引用中/)
  stopModel()
  const stopVersion = service.registerReferenceGuard({ id: '版本级', async hasReferences() { return '不应按模型级拦截' },
    async hasVersionReferences(id, versionId) { calls.push(['版本', id, versionId]); return null } })
  assert.deepEqual((await remove(v2)).data, { id: model.id, versionId: v2 })
  stopVersion()
  assert.deepEqual(calls, [['模型', model.id], ['版本', model.id, v2]])
  assert.deepEqual((await api()).data.versions.map(row => row.id), [v3])
  assert.equal((await readdir(join(home, 'data/terrain-assets'))).length, 1)
  assert.deepEqual((await api('/telemetry')).data.filter(row => row.event === 'version.delete').map(row => row.level),
    ['info', 'info'])
})

test('protected terrain HTTP endpoints enforce origin, row revisions, online guards, live directories and a 200-entry ring', async t => {
  const { home, ctx, api, origin, routes } = await terrainHttpHost(t)
  const mounted = await Promise.allSettled([1, 2].map(() => ctx.plugin(terrain).await()))
  assert.deepEqual(mounted.map(r => r.status).sort(), ['fulfilled', 'rejected'])
  assert.match(mounted.find(r => r.status === 'rejected').reason.message, /请勿重复挂载/)
  let containers = [{ id: 'A', name: '在线容器' }]
  const live = ctx.provide('tunnelFormalContainerDirectory', {
    listContainers: async () => containers, hasContainer: async id => containers.some(row => row.id === id),
  })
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
  const downloadUrl = origin + terrainApiPath + '/assets/' + v1.versionId
  const saved = await fetch(downloadUrl, { headers: { 'if-none-match': '"stale"' } })
  assert.equal(saved.headers.get('content-type'), 'model/gltf-binary')
  assert.equal(saved.headers.get('cache-control'), 'private, no-cache')
  assert.deepEqual(Buffer.from(await saved.arrayBuffer()), source)
  const etag = '"' + sha256(source) + '"'
  assert.equal(saved.headers.get('etag'), etag)
  const cached = await fetch(downloadUrl, { headers: { 'if-none-match': '"old", W/' + etag } })
  assert.equal(cached.status, 304)
  assert.equal(cached.headers.get('cache-control'), 'private, no-cache')
  assert.equal(cached.headers.get('etag'), etag)
  assert.equal((await cached.arrayBuffer()).byteLength, 0)
  const v2 = await reserve('v2')
  const published = (await api(upload(v2), 'PUT', source)).data.model
  await api(path + '/current-version', 'PUT', { versionId: v1.versionId, expectRevision: 1 }, 409)
  await api(path + '/current-version', 'PUT', { versionId: v1.versionId, expectRevision: published.revision })
  const stale = await reserve('overflow', source.length - 1)
  await api(upload(stale), 'PUT', source, 413)
  const input = { ...pose, name: '山地', modelId: id }
  await api('/instances', 'POST', { ...input, bend: { ...bend, radius: 0 } }, 400)
  const instance = (await api('/instances', 'POST', input)).data
  const instancePath = '/instances/' + instance.id
  const copy = (await api(instancePath + '/copy', 'POST', { name: '副本' })).data
  assert.deepEqual(copy.bend, instance.bend)
  assert.deepEqual(copy.position, instance.position)
  await api('/instances/' + copy.id, 'PUT', { name: instance.name, expectRevision: 1 }, 409)
  await api('/instances/' + copy.id, 'DELETE', { expectRevision: 1 })
  const selection = { enabled: true, instanceId: instance.id, expectRevision: 0 }
  await api('/containers/A', 'PUT', selection)
  await api('/containers/A', 'PUT', selection, 409)
  await api(instancePath, 'DELETE', { expectRevision: 1 }, 409)
  const renamed = (await api(instancePath, 'PUT', { name: '北山', position: [3, 2, 1], expectRevision: 1 })).data
  const registry = ctx.get('tunnelContainerConfig')
  assert.equal((await registry.describeBindings('A'))[0].summary, '北山')
  assert.equal((await api('/containers/A')).data.revision, 2)
  await api('/containers/A', 'DELETE', { expectRevision: 1 }, 409)
  const expectRevision = (await api()).data.models[0].revision
  assert.match((await api(path, 'DELETE', { expectRevision }, 409)).message, /北山/)
  containers = []
  assert.equal((await api()).data.orphans[0].instanceId, instance.id)
  await api('/orphans/cleanup', 'POST', { padding: 'x'.repeat(8193) }, 413)
  const malformed = await fetch(origin + terrainApiPath + '/orphans/cleanup', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{',
  })
  assert.equal(malformed.status, 400)
  assert.equal((await api('/containers/A')).data.instanceId, instance.id)
  assert.deepEqual((await api('/orphans/cleanup', 'POST', {})).data.removed, ['A'])
  await registry.cleanupBindings('A')
  assert.deepEqual(await registry.describeBindings('A'), [])
  await api(instancePath, 'DELETE', { expectRevision: renamed.revision })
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
  await live()
  assert.deepEqual((await api()).data.containers, [])
  assert.equal((await api()).data.directoryOnline, false)
  await api('/orphans/cleanup', 'POST', {}, 503)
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

async function verifyUpgrade(config, mixed = false) {
  const store = await openTerrainStore(config)
  const retained = mixed && await store.createInstance({ name: '迁移地形 1' })
  const before = (await store.snapshot()).instances
  const model = await store.createModel('迁移模型')
  const bytes = glb()
  const slot = await store.reserve(model.id, versionInput(bytes, 'v1', 1))
  await store.upload(slot.versionId, slot.uploadToken, [bytes])
  await store.close()

  const db = await connectTerrainStorage(config)
  const prefix = db.remote ? 'tunnel_view.' : ''
  const table = prefix + 'terrain_container_bindings'
  const json = db.remote ? 'JSONB' : 'TEXT'
  const stamp = '2025-01-02T03:04:05Z'
  try {
    await db.transaction(async q => {
      await q(`DROP TABLE ${table}`)
      if (mixed) {
        // Simulate a retained table with an FK and a composite unique index, but no uniqueness on name.
        const instances = prefix + 'terrain_instances'
        const partial = instances + '_partial'
        await q(`CREATE TABLE ${partial} (id TEXT PRIMARY KEY, name TEXT NOT NULL, model_id BIGINT REFERENCES ${prefix}terrain_models(id),
          mesh_pattern TEXT, position ${json} NOT NULL, rotation ${json} NOT NULL, bend ${json} NOT NULL,
          revision INTEGER NOT NULL DEFAULT 1, updated_at ${db.remote ? 'TIMESTAMPTZ' : 'TEXT'} NOT NULL DEFAULT CURRENT_TIMESTAMP)`)
        await q(`INSERT INTO ${partial} SELECT id, name, model_id, mesh_pattern, position, rotation, bend, revision, updated_at FROM ${instances}`)
        await q(`DROP TABLE ${instances}`)
        await q(`ALTER TABLE ${partial} RENAME TO terrain_instances`)
        await q(`CREATE UNIQUE INDEX terrain_instances_unique_name ON ${instances}(name, id)`)
        await q(`INSERT INTO ${instances} SELECT ?, name, model_id, mesh_pattern, position, rotation, bend, revision, updated_at
          FROM ${instances} WHERE id = ?`, ['duplicate-name', retained.id])
      } else {
        await q(`DROP TABLE ${prefix}terrain_instances`)
      }
      await q(`CREATE TABLE ${table} (container_id TEXT PRIMARY KEY, model_id BIGINT REFERENCES ${prefix}terrain_models(id),
        enabled BOOLEAN NOT NULL, mesh_pattern TEXT, position ${json}, rotation ${json}, bend ${json}, revision INTEGER, updated_at ${db.remote ? 'TIMESTAMPTZ' : 'TEXT'})`)
      for (const [id, enabled, radius] of [['A', true, 20], ['B', false, 20], ['C', true, 30]]) {
        await q(`INSERT INTO ${table} VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, [id, model.id, enabled, 'Ground',
          JSON.stringify(pose.position), JSON.stringify(pose.rotation), JSON.stringify({ ...bend, radius }), 7, stamp])
      }
    })
    if (mixed) {
      await assert.rejects(openTerrainStore(config), /重复实例名称/)
      await db.transaction(async q => {
        assert.deepEqual((await q(`SELECT container_id FROM ${table} WHERE model_id = ? ORDER BY container_id`, [model.id]))
          .map(row => row.container_id), ['A', 'B', 'C'])
        const duplicates = await q(`SELECT id FROM ${prefix}terrain_instances WHERE name = ?`, [retained.name])
        assert.deepEqual(duplicates.map(row => row.id).sort(), [retained.id, 'duplicate-name'].sort())
        await q(`DELETE FROM ${prefix}terrain_instances WHERE id = ?`, ['duplicate-name'])
      })
    }
  } finally { await db.close() }
  for (let i = 0; i < 2; i++) {
    const upgraded = await openTerrainStore(config)
    try {
      const { bindings: [a, b, c], instances } = await upgraded.snapshot()
      assert.equal(instances.length, 2 + (mixed ? before.length : 1))
      if (mixed) {
        assert.deepEqual(instances.find(row => row.id === retained.id), retained)
        await assert.rejects(upgraded.createInstance({ name: retained.name }), failStatus(409))
        const migrated = instances.find(row => row.id === a.instanceId)
        await assert.rejects(upgraded.updateInstance(migrated.id, { name: retained.name, expectRevision: migrated.revision }), failStatus(409))
      }
      assert.equal(a.instanceId, b.instanceId)
      assert.notEqual(a.instanceId, c.instanceId)
      assert.deepEqual([a.enabled, b.enabled, c.enabled], [true, false, true])
      assert.deepEqual([a.revision, b.revision, c.revision], [7, 7, 7])
      const terrain = await upgraded.resolveForContainer('A')
      assert.deepEqual(terrain.asset.position, pose.position)
      assert.deepEqual(terrain.asset.rotation, pose.rotation)
      assert.equal(terrain.asset.meshPattern, 'Ground')
      assert.equal(terrain.asset.terrainVersionId, slot.versionId)
      assert.deepEqual(terrain.bend, bend)
      assert.equal(await upgraded.resolveForContainer('B'), null)
      assert.equal((await upgraded.resolveForContainer('C')).bend.radius, 30)
      if (i === 1) {
        for (const row of [a, b, c]) await upgraded.unbind(row.containerId)
        for (const row of instances) await upgraded.deleteInstance(row.id, row.revision)
        await upgraded.deleteModel(model.id, (await upgraded.snapshot()).models[0].revision)
      }
    } finally { await upgraded.close() }
  }
}

async function verifyPreviousBindingSchema(config) {
  // The first instance-aware release had a NOT NULL FK and no durable unbound state.
  const before = await openTerrainStore(config)
  const instance = await before.createInstance({ name: '保留旧绑定' })
  const selection = { enabled: false, instanceId: instance.id, expectRevision: 0 }
  const old = await before.bind('prior', selection)
  await before.close()
  const db = await connectTerrainStorage(config)
  const prefix = db.remote ? 'tunnel_view.' : ''
  const table = prefix + 'terrain_container_bindings'
  try {
    await db.transaction(async q => {
      await q(`ALTER TABLE ${prefix}terrain_models DROP COLUMN pending_claim`)
      await q(`DROP TABLE ${table}`)
      await q(`CREATE TABLE ${table} (container_id TEXT PRIMARY KEY, enabled BOOLEAN NOT NULL,
        instance_id TEXT NOT NULL REFERENCES ${prefix}terrain_instances(id) ON DELETE RESTRICT,
        revision INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`)
      await q(`INSERT INTO ${table} (container_id, instance_id, enabled, revision) VALUES (?, ?, ?, ?)`,
        [old.containerId, old.instanceId, old.enabled, old.revision])
    })
  } finally { await db.close() }
  const migrated = await openTerrainStore(config)
  try {
    assert.equal((await migrated.readBinding('prior')).revision, old.revision)
    await migrated.unbind('prior', old.revision)
  } finally { await migrated.close() }
  const restarted = await openTerrainStore(config)
  try {
    assert.equal(await restarted.readBinding('prior'), null)
    assert.ok((await restarted.bind('prior', selection)).revision > old.revision)
    await assert.rejects(restarted.unbind('prior', old.revision), failStatus(409))
  } finally { await restarted.close() }
}

async function verifyUnknownSchema(config) {
  const db = await connectTerrainStorage(config)
  const table = (db.remote ? 'tunnel_view.' : '') + 'terrain_container_bindings'
  try {
    await db.transaction(async q => {
      await q(`ALTER TABLE ${table} RENAME COLUMN instance_id TO unknown_reference`)
    })
  } finally { await db.close() }
  await assert.rejects(openTerrainStore(config), /地形仓储结构不兼容/)
}

test('SQLite 旧库按参数组合迁移绑定，保留版本、修订和停用状态', async t => {
  const home = await isolateHome(t)
  const config = { stateFile: join(home, 'upgrade.sqlite') }
  await verifyUpgrade(config)
  await verifyUpgrade(config, true)
  await verifyPreviousBindingSchema(config)
  await verifyUnknownSchema(config)
})

async function isolatedTerrainDatabase(t, home) {
  const settings = JSON.parse(await readFile(process.env.TERRAIN_TEST_STORAGE_CONFIG, 'utf8'))
  const pool = new pg.Pool({ connectionString: process.env.TUNNEL_TEST_POSTGRES_URL })
  const database = 'terrain_upgrade_' + randomUUID().replaceAll('-', '')
  await pool.query('CREATE DATABASE ' + database)
  t.after(async () => {
    try { await pool.query('DROP DATABASE ' + database) } finally { await pool.end() }
  })
  const url = new URL(process.env.TUNNEL_TEST_POSTGRES_URL)
  url.pathname = '/' + database
  const storageConfigFile = join(home, 'upgrade.json')
  await writeFile(storageConfigFile, JSON.stringify({ ...settings, databaseUrl: url.href }))
  return { storageConfigFile, databaseUrl: url.href }
}

test('PostgreSQL 旧库按参数组合迁移 JSONB 绑定，重启后仍能解析旧版本', {
  skip: !process.env.TERRAIN_TEST_STORAGE_CONFIG || !process.env.TUNNEL_TEST_POSTGRES_URL,
}, async t => {
  const home = await isolateHome(t)
  const { storageConfigFile } = await isolatedTerrainDatabase(t, home)
  await verifyUpgrade({ storageConfigFile })
  await verifyUpgrade({ storageConfigFile }, true)
  await verifyPreviousBindingSchema({ storageConfigFile })
  await verifyUnknownSchema({ storageConfigFile })
})

test('插件停用期间删除容器，重启后只清理目录里已消失的绑定', async t => {
  const { ctx, api } = await terrainHttpHost(t)
  let ids = ['keep', 'removed']
  ctx.provide('tunnelFormalContainerDirectory', {
    listContainers: async () => ids.map(id => ({ id, name: id })), hasContainer: async id => ids.includes(id),
  })
  const plugin = ctx.plugin(terrain)
  await plugin.await()
  for (const id of ids) await api('/containers/' + id, 'PUT', { instanceId: 'default', enabled: false, expectRevision: 0 })
  await plugin.dispose()
  ids = ['keep']
  await ctx.plugin(terrain).await()
  assert.deepEqual((await api()).data.orphans.map(row => row.containerId), ['removed'])
  assert.deepEqual((await api('/orphans/cleanup', 'POST', {})).data.removed, ['removed'])
  assert.deepEqual((await api('/orphans/cleanup', 'POST', {})).data.removed, [])
  const registry = ctx.get('tunnelContainerConfig')
  assert.match((await registry.describeBindings('keep'))[0].summary, /默认地形/)
  await registry.cleanupBindings('keep')
  await registry.cleanupBindings('keep')
  assert.deepEqual((await api()).data.bindings, [])
})

test('在途容器查询与删除交错时拒绝旧 PUT，即便编号已重新使用', async t => {
  const { ctx, api } = await terrainHttpHost(t)
  const reading = Promise.withResolvers(), resume = Promise.withResolvers()
  let wait = true, exists = true
  ctx.provide('tunnelFormalContainerDirectory', {
    listContainers: async () => exists ? [{ id: 'A', name: '容器' }] : [],
    async hasContainer() {
      const observed = exists
      if (wait) {
        wait = false
        reading.resolve()
        await resume.promise
      }
      return observed
    },
  })
  await ctx.plugin(terrain).await()
  const selection = { instanceId: 'default', expectRevision: 0, enabled: false }
  const stale = api('/containers/A', 'PUT', selection, 409)
  await reading.promise
  exists = false
  try {
    await ctx.get('tunnelContainerConfig').cleanupBindings('A')
    exists = true
  } finally { resume.resolve() }
  await stale
  assert.equal((await api('/containers/A')).data, null)
  await api('/containers/A', 'PUT', selection)
})

async function sharedTerrainHosts(t, storageConfigFile) {
  const a = await terrainHttpHost(t)
  const b = await terrainHttpHost(t, a.home)
  const config = storageConfigFile ? { storageConfigFile } : { stateFile: join(a.home, 'shared-terrain.sqlite') }
  for (const host of [a, b]) {
    await host.ctx.plugin(terrain, config).await()
    await host.ctx.plugin(vegetation, { stateFile: join(a.home, 'shared-vegetation.sqlite') }).await()
  }
  return [a, b]
}

for (const driver of ['SQLite', 'PostgreSQL']) {
  const remote = driver === 'PostgreSQL'
  const options = { skip: remote && !process.env.TERRAIN_TEST_STORAGE_CONFIG }
  test(driver + ' 双宿主持久占用保护在途的植被引用与删除守卫', options, async t => {
    const [a, b] = await sharedTerrainHosts(t, remote && process.env.TERRAIN_TEST_STORAGE_CONFIG)
    const bytes = minimalGlb()
    const model = (await a.api('/models', 'POST', { name: '跨宿主 ' + randomUUID() })).data
    const modelPath = '/models/' + model.id
    const slot = (await a.api(modelPath + '/versions', 'POST', versionInput(bytes, 'v1', model.revision))).data
    const { revision } = (await a.api(slot.uploadUrl.slice(terrainApiPath.length), 'PUT', bytes)).data.model
    const service = b.ctx.get(terrainService)
    const published = (await service.listPublishedModels()).find(row => row.modelId === model.id)
    const { gltfNodeIndex, gltfMeshIndex, primitiveIndex } = published.meshes[0]
    const target = { assetSource: 'terrain', modelId: model.id, versionId: published.versionId, sha256: published.sha256,
      gltfNodeIndex, gltfMeshIndex, primitiveIndex }
    const url = b.origin + '/twin/api/vegetation/admin'
    const initial = await (await fetch(url)).json()
    const preset = initial.presets[0].id
    let vegetationRevision = initial.revision
    async function bind(presetId) {
      const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ operation: 'bind', target, presetId, expectRevision: vegetationRevision }) })
      const body = await res.json()
      if (res.ok) vegetationRevision = body.revision
      return res.status
    }
    const guard = a.ctx.get('tunnelSceneVegetation')
    const entered = Promise.withResolvers(), allowBind = Promise.withResolvers()
    const fence = service.withModelReferenceFence
    const holdBind = t.mock.method(service, 'withModelReferenceFence', (id, work) => fence(id, async models => {
      entered.resolve()
      await allowBind.promise
      return work(models)
    }))
    const binding = bind(preset)
    await entered.promise
    try {
      assert.match((await a.api(modelPath, 'DELETE', { expectRevision: revision }, 409)).message, /正在处理引用/)
    } finally { allowBind.resolve() }
    assert.equal(await binding, 200)
    assert.match((await a.api(modelPath, 'DELETE', { expectRevision: revision }, 409)).message, /植被绑定/)
    assert.equal(await guard.hasTerrainBindings(model.id), true)
    holdBind.mock.restore()
    assert.equal(await bind(null), 200)

    // This guard runs after A's real vegetation guard has already observed no references.
    const checked = Promise.withResolvers(), allowDelete = Promise.withResolvers()
    a.ctx.get(terrainService).registerReferenceGuard({ id: 'hold-checked-delete', async hasReferences() {
      checked.resolve()
      await allowDelete.promise
      return null
    } })
    const deletion = a.api(modelPath, 'DELETE', { expectRevision: revision })
    await checked.promise
    try {
      // A restart during guard inspection must leave the unapproved deletion alone.
      const restarting = await openTerrainStore(remote ? { storageConfigFile: process.env.TERRAIN_TEST_STORAGE_CONFIG }
        : { stateFile: join(a.home, 'shared-terrain.sqlite') })
      await restarting.close()
      assert.equal(await bind(preset), 409)
    } finally { allowDelete.resolve() }
    await deletion
    assert.equal((await service.listPublishedModels()).some(row => row.modelId === model.id), false)
    for (const host of [a, b]) assert.equal(await host.ctx.get('tunnelSceneVegetation').hasTerrainBindings(model.id), false)
  })

  test(driver + ' 双宿主清理从未绑定的容器也会使另一宿主的在途保存失效', options, async t => {
    const [a, b] = await sharedTerrainHosts(t, remote && process.env.TERRAIN_TEST_STORAGE_CONFIG)
    const id = 'cross-' + randomUUID()
    const path = '/containers/' + id
    const reading = Promise.withResolvers(), resume = Promise.withResolvers()
    let present = true, calls = 0
    const listContainers = async () => present ? [{ id, name: id }] : []
    a.ctx.provide('tunnelFormalContainerDirectory', { listContainers, async hasContainer() {
      const captured = present
      if (++calls === 2) {
        reading.resolve()
        await resume.promise
      }
      return captured
    } })
    b.ctx.provide('tunnelFormalContainerDirectory', { listContainers, hasContainer: async () => present })
    const selection = { instanceId: 'default', enabled: false, expectRevision: 0 }
    const stale = a.api(path, 'PUT', selection, 409)
    try {
      await reading.promise
      present = false
      await b.ctx.get('tunnelContainerConfig').cleanupBindings(id)
    } finally { resume.resolve() }
    await stale
    assert.equal((await b.api(path)).data, null)
    assert.equal((await b.api()).data.orphans.some(row => row.containerId === id), false)
    present = true
    assert.ok((await a.api(path, 'PUT', selection)).data.revision > 1)
    await b.ctx.get('tunnelContainerConfig').cleanupBindings(id)
  })
}

test('目录在 hasContainer 或 listContainers 返回前被替换时，保存与孤儿清理丢弃旧答案', async t => {
  const { ctx, api } = await terrainHttpHost(t)
  await ctx.plugin(terrain).await()
  const path = '/containers/C'
  const selection = { instanceId: 'default', enabled: false, expectRevision: 0 }
  const valid = { listContainers: async () => [{ id: 'C', name: 'C' }], hasContainer: async () => true }
  const absent = { listContainers: async () => [], hasContainer: async () => false }
  const key = 'tunnelFormalContainerDirectory'
  const reading = Promise.withResolvers(), resume = Promise.withResolvers()
  let calls = 0
  const retire = ctx.provide(key, { ...valid, async hasContainer() {
    if (++calls === 2) {
      reading.resolve()
      await resume.promise
    }
    return true
  } })
  const saving = api(path, 'PUT', selection, 409)
  await reading.promise
  await retire()
  const retireAbsent = ctx.provide(key, absent)
  resume.resolve()
  await saving
  assert.equal((await api(path)).data, null)
  await retireAbsent()
  let retireValid = ctx.provide(key, valid)
  const saved = (await api(path, 'PUT', selection)).data
  for (const method of ['listContainers', 'hasContainer']) {
    await retireValid()
    const entered = Promise.withResolvers(), finish = Promise.withResolvers()
    const retireStale = ctx.provide(key, { ...absent, async [method]() {
      entered.resolve()
      await finish.promise
      return absent[method]()
    } })
    const cleanup = api('/orphans/cleanup', 'POST', {}, 409)
    await entered.promise
    await retireStale()
    retireValid = ctx.provide(key, valid)
    finish.resolve()
    await cleanup
    assert.equal((await api(path)).data.revision, saved.revision)
  }
})

async function waitForDatabase(predicate, message) {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    if (await predicate()) return
    await delay(15)
  }
  assert.fail(message)
}

const postgresIntegration = { skip: !process.env.TERRAIN_TEST_STORAGE_CONFIG || !process.env.TUNNEL_TEST_POSTGRES_URL }

test('PostgreSQL 目录在行锁等待期间被替换时回滚绑定和孤儿清理', postgresIntegration, async t => {
  const { ctx, api, home } = await terrainHttpHost(t)
  const { storageConfigFile, databaseUrl } = await isolatedTerrainDatabase(t, home)
  await ctx.plugin(terrain, { storageConfigFile }).await()
  const monitor = new pg.Pool({ connectionString: databaseUrl })
  const locker = await monitor.connect()
  const id = 'blocked', path = '/containers/' + id
  const selection = { instanceId: 'default', enabled: false, expectRevision: 0 }
  const key = 'tunnelFormalContainerDirectory'
  const live = { listContainers: async () => [{ id, name: id }], hasContainer: async () => true }
  const gone = { listContainers: async () => [], hasContainer: async () => false }
  let retire = ctx.provide(key, live)
  try {
    await ctx.get('tunnelContainerConfig').cleanupBindings(id)
    for (const operation of ['save', 'cleanup', 'registry']) {
      if (operation === 'cleanup') {
        await retire()
        retire = ctx.provide(key, live)
        await api(path, 'PUT', selection)
        await retire()
        retire = ctx.provide(key, gone)
      }
      const before = (await api(path)).data
      await locker.query('BEGIN')
      await locker.query('SELECT 1 FROM tunnel_view.terrain_container_bindings WHERE container_id = $1 FOR UPDATE', [id])
      const pending = operation === 'registry'
        ? assert.rejects(ctx.get('tunnelContainerConfig').cleanupBindings(id),
          error => error.cause[0].id === 'terrain' && error.cause[0].error.status === 409)
        : operation === 'save' ? api(path, 'PUT', selection, 409) : api('/orphans/cleanup', 'POST', {}, 409)
      try {
        await waitForDatabase(async () => (await monitor.query(
          'SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)) AND query LIKE $2',
          [locker.processID, '%terrain_container_bindings%'])).rowCount, 'binding SQL never reached the row lock')
        await retire()
        retire = ctx.provide(key, operation === 'cleanup' ? live : gone)
        assert.deepEqual((await api(path)).data, before)
      } finally { await locker.query('ROLLBACK') }
      await pending
      assert.deepEqual((await api(path)).data, before)
    }
  } finally {
    locker.release()
    await monitor.end()
  }
})

async function startVegetationWriter(storageConfigFile, stateFile) {
  const source = `
    import { Context } from '@deepseek-ai/cordis'
    import { createServer } from 'node:http'
    import * as terrain from 'dsh-tunnel-view/terrain'
    import * as vegetation from 'dsh-tunnel-view/vegetation'
    const ctx = new Context(), routes = new Map()
    ctx.provide('webServer', { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } })
    await ctx.plugin(terrain, { storageConfigFile: process.argv[1] }).await()
    await ctx.plugin(vegetation, { stateFile: process.argv[2] }).await()
    const server = createServer((req, res) => routes.get('/twin/api/vegetation/admin').handler(req, res))
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    process.send(server.address().port)
  `
  const child = spawn(process.execPath, ['--input-type=module', '-e', source, storageConfigFile, stateFile],
    { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
  const exited = once(child, 'exit')
  const [port] = await Promise.race([once(child, 'message'), exited.then(([code]) => { throw new Error('writer exited ' + code) })])
  return { url: 'http://127.0.0.1:' + port, async close() { child.kill(); await exited } }
}

test('PostgreSQL 两个进程共享地形：SQLite 植被写入等待超过空闲事务时限仍持有可见占用', postgresIntegration, async t => {
  const { ctx, api, home } = await terrainHttpHost(t)
  const { storageConfigFile, databaseUrl } = await isolatedTerrainDatabase(t, home)
  const settings = JSON.parse(await readFile(storageConfigFile, 'utf8'))
  const writerUrl = new URL(databaseUrl)
  writerUrl.searchParams.set('options', '-c idle_in_transaction_session_timeout=1500')
  writerUrl.searchParams.set('application_name', 'terrain-vegetation-writer')
  const writerConfig = join(home, 'writer.json')
  await writeFile(writerConfig, JSON.stringify({ ...settings, databaseUrl: writerUrl.href }))
  const stateFile = join(home, 'shared-vegetation.sqlite')
  await ctx.plugin(terrain, { storageConfigFile }).await()
  await ctx.plugin(vegetation, { stateFile }).await()
  const bytes = minimalGlb()
  const model = (await api('/models', 'POST', { name: '跨进程地形' })).data
  const path = '/models/' + model.id
  const slot = (await api(path + '/versions', 'POST', versionInput(bytes, 'v1', model.revision))).data
  const { revision: expectRevision } = (await api(slot.uploadUrl.slice(terrainApiPath.length), 'PUT', bytes)).data.model

  const writer = await startVegetationWriter(writerConfig, stateFile)
  const pool = new pg.Pool({ connectionString: databaseUrl })
  const sqlite = new DatabaseSync(stateFile)
  try {
    const state = await (await fetch(writer.url)).json()
    const published = state.models.find(row => row.modelId === model.id && row.assetSource === 'terrain')
    const { gltfNodeIndex, gltfMeshIndex, primitiveIndex } = published.meshes[0]
    const target = { modelId: model.id, versionId: published.versionId, sha256: published.sha256,
      assetSource: 'terrain', gltfNodeIndex, gltfMeshIndex, primitiveIndex }
    const bind = (revision, presetId) => fetch(writer.url, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ operation: 'bind', expectRevision: revision, target, presetId }) })
    sqlite.exec('BEGIN IMMEDIATE')
    const binding = bind(state.revision, state.presets[0].id)
    try {
      await waitForDatabase(async () => (await pool.query(
        'SELECT pending_claim FROM tunnel_view.terrain_models WHERE id = $1', [model.id])).rows[0].pending_claim,
      'independent PostgreSQL session could not observe the committed claim')
      await delay(1650)
      const connections = await pool.query('SELECT pid, state FROM pg_stat_activity WHERE datname = current_database() AND application_name = $1', ['terrain-vegetation-writer'])
      assert.ok(connections.rowCount > 0)
      assert.ok(connections.rows.every(row => row.state === 'idle'), 'external SQLite write must run outside a PostgreSQL transaction')
      // Also discard the actual idle connection. The claim must remain authoritative on a new connection.
      for (const row of connections.rows) await pool.query('SELECT pg_terminate_backend($1)', [row.pid])
      assert.match((await api(path, 'DELETE', { expectRevision }, 409)).message, /正在处理引用/)
    } finally { sqlite.exec('ROLLBACK') }
    const response = await binding
    assert.equal(response.status, 200)
    const committed = await response.json()
    const service = ctx.get('tunnelSceneVegetation')
    assert.equal(await service.hasTerrainBindings(model.id), true)
    await waitForDatabase(async () => (await pool.query(
      'SELECT pending_claim FROM tunnel_view.terrain_models WHERE id = $1', [model.id])).rows[0].pending_claim === null,
    'writer did not release the settled claim after reconnecting')
    assert.match((await api(path, 'DELETE', { expectRevision }, 409)).message, /植被绑定/)
    assert.ok((await api()).data.models.some(row => row.id === model.id))
    assert.equal((await bind(committed.revision, null)).status, 200)
    await api(path, 'DELETE', { expectRevision })
    assert.equal(await service.hasTerrainBindings(model.id), false)
    assert.equal((await api()).data.models.some(row => row.id === model.id), false)
  } finally { sqlite.close(); await writer.close(); await pool.end() }
})

test('已结算引用的释放操作遇到暂时错误会按原令牌重试', async t => {
  const home = await isolateHome(t)
  const storage = await connectTerrainStorage({ stateFile: join(home, 'release.sqlite') })
  const store = new TerrainStore(storage, defaultMaxUploadBytes)
  await store.init()
  try {
    const model = await store.createModel('重试释放')
    const transaction = storage.transaction
    let fail = true
    t.mock.method(storage, 'transaction', (op, readOnly) => transaction(q => op((sql, params) => {
      if (fail && sql.includes('SET pending_claim = NULL, deleting = FALSE')) {
        fail = false
        throw new Error('transient release failure')
      }
      return q(sql, params)
    }), readOnly))
    await store.withModelReferenceFence(model.id, async () => {})
    const claim = async () => (await transaction(q => q('SELECT pending_claim FROM terrain_models WHERE id = ?', [model.id]), true))[0].pending_claim
    assert.ok(await claim())
    await waitForDatabase(async () => await claim() === null, 'settled claim was not released after recovery')
    await store.deleteModel(model.id, model.revision)
  } finally { await store.close() }
})

test('手动刷新领先首次 GET 返回时，旧响应不替换新表单或清除编辑', async t => {
  const { mountPluginConfigPanel } = await import('../dist/web/terrain/config-panel.js')
  const reads = [], listeners = {}, content = {}, status = { classList: { toggle() {} } }
  globalThis.document = { createElement: () => ({ remove() {} }) }
  t.after(() => { delete globalThis.document })
  t.mock.method(globalThis, 'fetch', () => {
    const read = Promise.withResolvers()
    reads.push(read)
    return read.promise
  })
  const unmount = mountPluginConfigPanel({
    replaceChildren() {},
    querySelector: selector => selector === '[data-content]' ? content : status,
    addEventListener: (event, callback) => { listeners[event] = callback },
  })
  t.after(unmount)
  const refresh = listeners.click({ target: { closest: () => ({ hasAttribute: key => key === 'data-refresh' }) } })
  const respond = (i, name) => reads[i].resolve(Response.json({ code: 0, data: {
    models: [{ id: 1, name }], versions: [], instances: [], directoryOnline: true, orphans: [],
  } }))
  respond(1, '新目录')
  await refresh
  assert.match(content.innerHTML, /新目录/)
  content.innerHTML += '用户编辑'
  respond(0, '旧目录')
  await new Promise(resolve => setImmediate(resolve))
  assert.match(content.innerHTML, /用户编辑/)
  assert.doesNotMatch(content.innerHTML, /旧目录/)
})

// 草稿用例用的极简 DOM：只从 innerHTML 解析实例表单、字段和提示节点，覆盖面板用到的查询与赋值。
function draftDom() {
  const node = tag => {
    const attrs = Object.fromEntries([...tag.matchAll(/([\w-]+)(?:="([^"]*)")?/g)].map(([, key, value]) => [key, value ?? '']))
    const classes = new Set((attrs.class ?? '').split(' ').filter(Boolean))
    return { tag, ...attrs, value: attrs.value ?? '', hidden: 'hidden' in attrs, classes,
      classList: { toggle(name, force = !classes.has(name)) { force ? classes.add(name) : classes.delete(name) } } }
  }
  const forms = []
  const content = { forms, querySelectorAll: () => forms }
  let html = ''
  Object.defineProperty(content, 'innerHTML', {
    get: () => html,
    set(value) {
      html = value
      forms.splice(0, forms.length, ...[...value.matchAll(/<form class="terrain-card" data-instance="([^"]+)">([\s\S]*?)<\/form>/g)].map(([, id, body]) => {
        const fields = [...body.matchAll(/<(?:input|select)\b[^>]*\sname="[^"]+"[^>]*>/g)].map(([tag]) => node(tag))
        for (const field of fields) {
          field.type ??= field.tag.startsWith('<select') ? 'select-one' : 'text'
          field.checked = 'checked' in field
          if (field.type === 'select-one') field.value = body.slice(body.indexOf(field.tag)).match(/<option value="([^"]*)"\s+selected/)?.[1] ?? ''
        }
        const nodes = new Map()
        return { dataset: { instance: id }, innerHTML: body, fields, querySelectorAll: () => fields,
          querySelector(selector) {
            if (selector === 'datalist') return { innerHTML: '' }
            const named = selector.match(/^\[name="([^"]+)"\]$/)
            if (named) return fields.find(field => field.name === named[1])
            if (!nodes.has(selector)) {
              const [, className, attribute] = selector.match(/^(?:\.([\w-]+)|\[data-([\w-]+)\])$/)
              const pattern = className ? `class="[^"]*\\b${className}(?=[\\s"])` : `data-${attribute}(?=[\\s>])`
              nodes.set(selector, node(body.match(new RegExp(`<[^>]*(?:${pattern})[^>]*>`))?.[0] ?? '<x>'))
            }
            return nodes.get(selector)
          } }
      }))
    },
  })
  return content
}

test('刷新保留脏实例草稿：修订未变的回填输入，已变更的显示冲突并可放弃，保存按入稿修订提交', async t => {
  const { mountPluginConfigPanel } = await import('../dist/web/terrain/config-panel.js')
  const reads = [], writes = [], listeners = {}, content = draftDom(), status = { classList: { toggle() {} } }
  const instances = ['甲', '乙', '丙'].map((name, index) => ({ id: 'abc'[index], name, modelId: 1, meshPattern: '',
    position: [0, 0, 0], rotation: [0, 0, 0], bend: { enabled: false }, revision: 1 }))
  const server = { models: [{ id: 1, name: '山地', revision: 1, currentVersionId: 1 }],
    versions: [{ id: 1, modelId: 1, version: 'v1', meshes: [{ name: 'Ground' }] }],
    bindings: [], containers: [], directoryOnline: true, orphans: [], instances }
  const settle = () => new Promise(resolve => setImmediate(resolve))
  t.mock.method(globalThis, 'fetch', (path, options = {}) => {
    if (options.method === 'PUT') {
      writes.push({ path, body: JSON.parse(options.body) })
      const conflict = /\/instances\/a$/.test(path)
      return Promise.resolve(Response.json(conflict ? { code: 409, message: '地形记录已变更，请刷新后重试。' } : { code: 0, data: {} },
        { status: conflict ? 409 : 200 }))
    }
    const read = Promise.withResolvers()
    reads.push(read)
    return read.promise
  })
  const realFormData = globalThis.FormData
  globalThis.FormData = class {
    constructor(form) { this.fields = form.fields }
    get(name) {
      const field = this.fields.find(row => row.name === name)
      return field.type === 'checkbox' ? (field.checked ? 'on' : null) : field.value
    }
    has(name) { return this.get(name) !== null }
  }
  globalThis.document = { createElement: () => ({ remove() {} }) }
  t.after(() => { globalThis.FormData = realFormData; delete globalThis.document })
  const dispose = mountPluginConfigPanel({
    replaceChildren() {},
    querySelector: selector => selector === '[data-content]' ? content : status,
    addEventListener: (event, callback) => { listeners[event] = callback },
  })
  t.after(dispose)
  const respond = (index, data) => reads[index].resolve(Response.json({ code: 0, data }))
  respond(0, server)
  for (let i = 0; i < 20 && content.forms.length !== 3; i++) await settle()
  const field = (form, name) => form.fields.find(row => row.name === name)
  const edit = (form, name, value) => {
    if (field(form, name).type === 'checkbox') field(form, name).checked = value
    else field(form, name).value = value
    listeners.input({ target: { closest: () => form, name } })
  }
  edit(content.forms[0], 'name', '甲草稿')
  edit(content.forms[1], 'bendEnabled', true)
  edit(content.forms[1], 'modelId', '')
  edit(content.forms[2], 'name', '丙草稿')
  assert.equal(dispose.hasUnsavedChanges(), true)
  // 刷新不弹丢弃确认；服务器上甲已被他人改过、乙未变、丙已删除。
  const refreshed = listeners.click({ target: { closest: () => ({ hasAttribute: key => key === 'data-refresh' }) } })
  respond(1, { ...server, instances: [{ ...instances[0], name: '服务器新名', revision: 2 }, instances[1]] })
  await refreshed
  const [a, b] = content.forms
  assert.equal(content.forms.length, 2)
  assert.equal(field(a, 'name').value, '甲草稿')
  assert.equal(a.querySelector('[data-draft-note]').hidden, false)
  assert.match(a.innerHTML, /服务器上的此实例已更新[\s\S]*放弃草稿载入服务端最新/)
  assert.equal(field(b, 'bendEnabled').checked, true)
  assert.equal(field(b, 'modelId').value, '')
  assert.equal(b.querySelector('datalist').innerHTML, '')
  assert.equal(b.querySelector('.terrain-bend').classes.has('is-inactive'), false)
  assert.equal(b.querySelector('[data-bend-note]').hidden, true)
  assert.equal(b.querySelector('[data-draft-note]').hidden, false)
  assert.match(status.textContent, /丙草稿.*已丢弃/)
  // 保存沿用入稿时的修订，被服务器拒绝后草稿仍在。
  const save = form => listeners.submit({ target: { ...form, hasAttribute: key => key === 'data-instance' }, preventDefault() {} })
  await save(a)
  assert.match(writes[0].path, /\/instances\/a$/)
  assert.equal(writes[0].body.expectRevision, 1)
  assert.equal(writes[0].body.name, '甲草稿')
  assert.equal(dispose.hasUnsavedChanges(), true)
  await listeners.click({ target: { closest: () => ({ hasAttribute: key => key === 'data-discard-draft', dataset: { discardDraft: 'a' } }) } })
  const [discarded, kept] = content.forms
  assert.equal(field(discarded, 'name').value, '服务器新名')
  assert.equal(discarded.querySelector('[data-draft-note]').hidden, true)
  assert.doesNotMatch(discarded.innerHTML, /terrain-conflict/)
  assert.equal(field(kept, 'bendEnabled').checked, true)
  const saving = save(kept)
  await settle()
  // 乙保存成功后草稿清除，表单显示服务器上的新值；随后草稿数为零。
  respond(2, { ...server, instances: [instances[0], { ...instances[1], modelId: null, bend: { enabled: true }, revision: 2 }] })
  await saving
  assert.equal(writes[1].body.expectRevision, 1)
  assert.equal(writes[1].body.bend.enabled, true)
  assert.equal(field(content.forms[1], 'bendEnabled').checked, true)
  assert.equal(content.forms[1].querySelector('[data-draft-note]').hidden, true)
  assert.equal(dispose.hasUnsavedChanges(), false)
})
