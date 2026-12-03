import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { openVegetationStore } from '../dist/vegetation-store.js'
import { databaseUrl, postgresFixture } from './helpers/postgres-store.js'

const fixture = new URL('../fixtures/vegetation/scene-s0.json', import.meta.url)
const digest = text => createHash('sha256').update(text).digest('hex')
const hash = value => digest(JSON.stringify(value, null, 2) + '\n')
const conflict = err => err.status === 409

for (const remote of [false, true]) {
  const driver = remote ? 'PostgreSQL' : 'SQLite'
  test(driver + ' 旧库迁移保留原始与生效摘要、双源、修订和逐面扩展字段', { skip: remote && !databaseUrl }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'vegetation-legacy-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const stateFile = join(dir, 'legacy.sqlite')
    const pg = remote && await postgresFixture(t)
    const config = { ...(pg && pg.config), stateFile }
    const original = JSON.parse(await readFile(fixture, 'utf8'))
    original.models.push({ ...structuredClone(original.models[0]), assetSource: 'terrain' })
    const source = JSON.stringify(original) + '\n'
    const edited = structuredClone(original)
    edited.presets.reverse()
    edited.presets[0].name += ' 草稿'
    edited.presets[0].config.extension = { z: 1, a: [false, { b: 3, a: 2 }] }
    const terrain = edited.models.at(-1)
    terrain.meshes.reverse()
    Object.assign(terrain.meshes[0], { materialPresetId: 'surface:rock', presetId: edited.presets[0].id, bindingSource: 'legacy', assetMeshId: 208 })
    const legacy = new DatabaseSync(stateFile)
    legacy.exec('CREATE TABLE vegetation (id INTEGER PRIMARY KEY, revision INTEGER, source TEXT, catalog TEXT)')
    legacy.prepare('INSERT INTO vegetation VALUES(1,19,?,?)').run(source, JSON.stringify(edited))
    legacy.close()
    const open = async (ids = []) => {
      const s = await openVegetationStore(config, join(dir, 'missing.json'), ids)
      if (pg) pg.stores.push(s)
      else t.after(() => s.close())
      return s
    }
    const store = await open()
    assert.deepEqual(await store.read(), { revision: 19, catalog: edited })
    for (const model of edited.models) {
      const v = await store.resolve(model.modelId, model.versionId, model.assetSource)
      const { provenance, surfacePresets, ...snapshot } = v
      const base = original.models.find(m => m.modelId === model.modelId && m.assetSource === model.assetSource)
      const snapshotOf = (m, presets) => ({ schemaVersion: 1, source: edited.source, containerId: edited.containerId,
        containerRevision: edited.containerRevision, ...m, presets })
      assert.deepEqual(snapshot, snapshotOf(model, edited.presets))
      assert.deepEqual(provenance, { sourceSha256: hash(snapshotOf(base, original.presets)), effectiveSha256: hash(snapshot),
        catalogSourceSha256: digest(source), catalogEffectiveSha256: hash(edited), enabledPresetIds: [] })
    }
    const chosen = original.models[0].meshes.find(m => m.presetId).presetId
    const overlay = await open([chosen])
    assert.equal((await overlay.resolve(terrain.modelId, terrain.versionId, 'terrain')).presets.find(p => p.id === chosen).config.enabled, true)
    await assert.rejects(open(['unbound']), /验收覆盖/)
    await store.updateInstance('default', '更新过的方案')
    assert.equal((await (await open()).getInstance('default')).name, '更新过的方案')
  })

  test(driver + ' 同级实例替换默认模型摘要后，生效摘要匹配实际目录与快照', { skip: remote && !databaseUrl }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'vegetation-replacement-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const seed = JSON.parse(await readFile(fixture, 'utf8'))
    const model = seed.models[0]
    const presetId = model.meshes.find(mesh => mesh.presetId).presetId
    for (const mesh of model.meshes) {
      if (mesh.materialPresetId === mesh.presetId) {
        mesh.materialPresetId = null
        mesh.bindingSource = 'default'
      }
      mesh.presetId = null
    }
    const snapshotFile = join(dir, 'snapshot.json')
    await writeFile(snapshotFile, JSON.stringify(seed, null, 2) + '\n')
    const pg = remote && await postgresFixture(t)
    const store = await openVegetationStore({ ...pg.config, stateFile: ':memory:' }, snapshotFile)
    if (pg) pg.stores.push(store)
    else t.after(() => store.close())

    const { id } = await store.createInstance('同级实例')
    const replacement = { ...model, sha256: 'a'.repeat(64) }
    await store.setInstanceMeshBinding(id, replacement, { ...model.meshes[0], presetId })
    const { provenance, surfacePresets, ...snapshot } = await store.resolve(model.modelId, model.versionId, model.assetSource)
    const { catalog } = await store.read()
    assert.equal(snapshot.sha256, replacement.sha256)
    assert.deepEqual(snapshot.meshes, [])
    assert.equal(provenance.catalogEffectiveSha256, hash(catalog))
    assert.equal(provenance.effectiveSha256, hash(snapshot))
  })

  test(driver + ' 修订与目录位置超出 int32 时回滚', { skip: remote && !databaseUrl }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'vegetation-int32-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const pg = remote && await postgresFixture(t)
    const stateFile = join(dir, 'state.sqlite')
    const store = await openVegetationStore({ ...pg.config, stateFile }, fixture)
    if (pg) pg.stores.push(store)
    else t.after(() => store.close())
    const local = !remote && new DatabaseSync(stateFile)
    if (local) t.after(() => local.close())
    const update = (table, assignment) => {
      const sql = 'UPDATE ' + (pg ? 'tunnel_view.' : '') + 'vegetation_' + table + ' SET ' + assignment
      return pg ? pg.database.query(sql) : local.exec(sql)
    }
    const { catalog, revision } = await store.read()
    const recipe = { name: '修订上限', config: catalog.presets[0].config }
    await assert.rejects(store.edit(revision, c => { c.containerRevision = 2147483648 }), { status: 400 })
    await update('presets', 'position=2147483647')
    await assert.rejects(store.createPreset(recipe), { status: 400 })
    assert.equal((await store.read()).revision, revision)
    await update('directory', 'revision=2147483647')
    await assert.rejects(store.createInstance('超过修订上限'), { status: 409 })
    assert.equal((await store.read()).revision, 2147483647)
  })

  test(driver + ' 独立连接的实例和容器绑定、保护、迁移与事务回滚', { skip: remote && !databaseUrl }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'vegetation-hosts-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    const pg = remote && await postgresFixture(t)
    const config = { ...(pg && pg.config), stateFile: join(dir, 'store.sqlite') }
    const a = await openVegetationStore(config, fixture)
    if (pg) pg.stores.push(a)
    else t.after(() => a.close())
    const runtimeConfig = pg && await pg.runtimeConfig()
    if (pg) {
      // Fail the test even for DDL that succeeds as a no-op on pre-provisioned objects.
      await pg.database.query(`CREATE FUNCTION reject_ddl() RETURNS event_trigger LANGUAGE plpgsql AS
        $$ BEGIN RAISE EXCEPTION 'unexpected runtime DDL'; END $$`)
      await pg.database.query("CREATE EVENT TRIGGER guard_runtime_ddl ON ddl_command_start EXECUTE FUNCTION reject_ddl()")
    }
    const b = await openVegetationStore({ ...config, ...runtimeConfig }, fixture)
    if (pg) pg.stores.push(b)
    else t.after(() => b.close())
    const { catalog } = await b.read()
    const model = { ...catalog.models[0], assetSource: 'terrain' }
    const original = catalog.presets[0]
    const p = await b.createPreset({ name: '自定义', config: original.config })
    const [i, j] = await Promise.all(['竹林', '松林'].map(name => a.createInstance(name)))
    assert.equal((await b.listInstances()).length, 3)
    assert.equal((await b.getInstance(i.id)).name, i.name)
    await b.updateInstance(i.id, '竹林方案', i.revision)
    assert.equal((await a.getInstance(i.id)).name, '竹林方案')
    const mesh = { ...model.meshes[0], presetId: p.id }
    const key = [model.modelId, model.versionId, 'terrain']
    assert.equal(await b.hasTerrainBindings(model.modelId), false)
    await a.setInstanceMeshBinding(i.id, model, mesh)
    await b.setInstanceMeshBinding(j.id, model, { ...mesh, presetId: original.id })
    assert.equal(await b.hasTerrainBindings(model.modelId), true)
    assert.equal(await b.hasBindings(...key), false)
    assert.equal(await b.hasBindings(...key, i.id), true)
    assert.deepEqual((await b.listInstanceModels(i.id))[0].meshes, [mesh])
    const edit = await b.updatePreset(p.id, { name: '修订预设', config: { ...p.config, enabled: true } }, p.revision)
    assert.equal((await a.resolve(...key, i.id)).presets.find(row => row.id === p.id).config.enabled, true)
    assert.equal((await a.listPresets()).find(row => row.id === p.id).revision, edit.revision)
    await assert.rejects(a.deletePreset(p.id), err => conflict(err) && err.message.includes('竹林方案'))
    await assert.rejects(b.deleteInstance('default'), conflict)
    for (const [container, id, enabled] of [['A', i.id, true], ['B', j.id, true], ['C', i.id, false]]) {
      await a.saveContainerBinding(container, { instanceId: id, enabled, containerGeneration: 'g' })
    }
    assert.equal((await b.listContainerBindings()).length, 3)
    assert.equal((await b.getContainerBinding('B')).instanceId, j.id)
    for (const [container, presetId] of [['A', p.id], ['B', original.id]]) {
      assert.equal(await b.hasBindingsForContainer(container, ...key, 'g'), true)
      assert.equal((await b.resolveForContainer(container, ...key, 'g')).meshes[0].presetId, presetId)
    }
    for (const [container, generation] of [['A', 'old'], ['C', 'g'], ['missing', 'g']]) {
      assert.equal(await b.hasBindingsForContainer(container, ...key, generation), false)
      assert.equal(await b.resolveForContainer(container, ...key, generation), null)
    }
    await assert.rejects(b.deleteInstance(i.id), conflict)
    const fork = await b.forkPresetAndBind(i.id, model, mesh, { name: '副本', config: p.config })
    assert.equal((await a.resolveForContainer('A', ...key)).meshes[0].presetId, fork.id)
    const revision = (await a.read()).revision
    await assert.rejects(a.forkPresetAndBind(i.id, model, mesh, original), conflict)
    assert.equal((await b.read()).revision, revision)
    await a.deletePreset(p.id)
    await b.cleanupContainerBinding('A', 'old')
    assert.ok(await a.getContainerBinding('A'))
    await b.cleanupContainerBinding('A', 'g')
    await b.removeContainerBinding('C')
    await b.deleteInstance(i.id)
    assert.equal(await a.getInstance(i.id), null)
    await b.removeContainerBinding('B')
    await b.deleteInstance(j.id)
    assert.equal(await a.hasTerrainBindings(model.modelId), false)
    await b.migrateInitialContainerBindings([{ id: 'historical', generation: 'g' }])
    const migratedRevision = (await a.read()).revision
    await a.migrateInitialContainerBindings([{ id: 'new' }])
    assert.equal((await b.read()).revision, migratedRevision)
    assert.equal((await b.getContainerBinding('historical')).instanceId, 'default')
    assert.equal(await b.getContainerBinding('new'), null)
  })
}

test('PostgreSQL 优先导入已升级的 SQLite 六表状态', { skip: !databaseUrl }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vegetation-cutover-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const stateFile = join(dir, 'state.sqlite')
  const source = await readFile(fixture, 'utf8')
  const legacy = new DatabaseSync(stateFile)
  legacy.exec('CREATE TABLE vegetation (id INTEGER PRIMARY KEY, revision INTEGER, source TEXT, catalog TEXT)')
  legacy.prepare('INSERT INTO vegetation VALUES(1,19,?,?)').run(source, source)
  legacy.close()

  const readAll = async (store, id) => ({
    directory: await store.read(), presets: await store.listPresets(), instances: await store.listInstances(),
    models: await store.listInstanceModels(id), bindings: await store.listContainerBindings(),
  })
  const local = await openVegetationStore({ stateFile }, fixture)
  let id, expected
  try {
    const { revision, catalog } = await local.read()
    assert.equal(revision, 19)
    id = (await local.createInstance('二阶段迁移')).id
    const preset = await local.createPreset({ name: '自定义', config: catalog.presets[0].config })
    const model = { ...catalog.models[0], assetSource: 'terrain' }
    await local.setInstanceMeshBinding(id, model, { ...model.meshes[0], presetId: preset.id })
    await local.saveContainerBinding('A', { instanceId: id, enabled: true, containerGeneration: 'g' })
    expected = await readAll(local, id)
  } finally { await local.close() }

  const pg = await postgresFixture(t)
  const remote = await openVegetationStore({ ...pg.config, stateFile }, join(dir, 'missing.json'))
  pg.stores.push(remote)
  assert.equal(expected.directory.revision, 23)
  assert.deepEqual(await readAll(remote, id), expected)
  const [model] = expected.models
  assert.deepEqual((await remote.resolveForContainer('A', model.modelId, model.versionId, 'terrain', 'g')).meshes, model.meshes)
})

test('SQLite 与 PostgreSQL 在迁移前后均完整保留网格安全整数', { skip: !databaseUrl }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vegetation-mesh-bounds-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const stateFile = join(dir, 'state.sqlite')
  const local = await openVegetationStore({ stateFile }, fixture)
  const values = [2147483647, 2147483648, Number.MAX_SAFE_INTEGER]
  const { catalog } = await local.read()
  const model = catalog.models[0]
  const meshes = values.map(value => ({
    ...model.meshes[0], meshNodeId: value, gltfNodeIndex: value, gltfMeshIndex: value,
    primitiveIndex: value, vertexCount: value, triangleCount: value,
  }))
  async function checkWrites(store, name) {
    const { id } = await store.createInstance(name)
    for (const mesh of meshes) await store.setInstanceMeshBinding(id, model, mesh)
    for (const field of ['meshNodeId', 'gltfNodeIndex', 'gltfMeshIndex', 'primitiveIndex', 'vertexCount', 'triangleCount']) {
      await assert.rejects(store.setInstanceMeshBinding(id, model, {
        ...meshes[0], [field]: Number.MAX_SAFE_INTEGER + 1,
      }), { status: 400 })
    }
    assert.deepEqual((await store.listInstanceModels(id))[0].meshes, meshes)
    return id
  }
  let localId
  try { localId = await checkWrites(local, '本地边界') } finally { await local.close() }

  const pg = await postgresFixture(t)
  const remote = await openVegetationStore({ ...pg.config, stateFile }, fixture)
  pg.stores.push(remote)
  assert.deepEqual((await remote.listInstanceModels(localId))[0].meshes, meshes)
  await checkWrites(remote, '远程边界')
  await pg.database.query('UPDATE tunnel_view.vegetation_instance_mesh_bindings SET vertex_count=9007199254740993 WHERE instance_id=$1', [localId])
  await assert.rejects(remote.listInstanceModels(localId), /vertex_count.*safe integer/)
})

const meshIntegerColumns = ['mesh_node_id', 'gltf_node_index', 'gltf_mesh_index', 'primitive_index', 'vertex_count', 'triangle_count']

test('SQLite 读取持久化的越界整数时报告列名，修正后可重读', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vegetation-unsafe-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const stateFile = join(dir, 'state.sqlite')
  const store = await openVegetationStore({ stateFile }, fixture)
  const sqlite = new DatabaseSync(stateFile)
  try {
    const expected = await store.read()
    for (const column of [...meshIntegerColumns, 'file_size']) {
      const table = column === 'file_size' ? 'vegetation_models' : 'vegetation_instance_mesh_bindings'
      const row = sqlite.prepare(`SELECT rowid, ${column} AS original FROM ${table} LIMIT 1`).get()
      const update = sqlite.prepare(`UPDATE ${table} SET ${column}=? WHERE rowid=?`)
      update.run(9007199254740992n, row.rowid)
      await assert.rejects(store.read(), { status: 400, message: new RegExp('^' + column + ' must be a safe integer') })
      update.run(row.original, row.rowid)
    }
    assert.deepEqual(await store.read(), expected)
  } finally {
    sqlite.close()
    await store.close()
  }
})

test('SQLite 持久化的越界网格计数阻止 PostgreSQL 迁移，修正后可重试', { skip: !databaseUrl }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vegetation-unsafe-cutover-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const stateFile = join(dir, 'state.sqlite')
  const local = await openVegetationStore({ stateFile }, fixture)
  let expected
  try { expected = await local.read() } finally { await local.close() }
  const pg = await postgresFixture(t)
  const open = () => openVegetationStore({ ...pg.config, stateFile }, join(dir, 'missing.json'))
  const sqlite = new DatabaseSync(stateFile)
  try {
    const row = sqlite.prepare('SELECT rowid, vertex_count FROM vegetation_instance_mesh_bindings LIMIT 1').get()
    const update = sqlite.prepare('UPDATE vegetation_instance_mesh_bindings SET vertex_count=? WHERE rowid=?')
    update.run(9007199254740992n, row.rowid)
    await assert.rejects(open(), { status: 400, message: /^vertex_count must be a safe integer/ })
    update.run(row.vertex_count, row.rowid)
  } finally { sqlite.close() }
  const remote = await open()
  pg.stores.push(remote)
  assert.deepEqual(await remote.read(), expected)
})

test('PostgreSQL 旧网格列的运行账户可读写，所有者扩容后可重试越界绑定', { skip: !databaseUrl }, async t => {
  const pg = await postgresFixture(t)
  const config = { ...pg.config, stateFile: ':memory:' }
  const seed = await openVegetationStore(config, fixture)
  await seed.close()
  const table = 'tunnel_view.vegetation_instance_mesh_bindings'
  const resize = type => pg.database.query('ALTER TABLE ' + table + ' ' + meshIntegerColumns.map(c => `ALTER COLUMN ${c} TYPE ${type}`).join(', '))
  await resize('INTEGER')
  const runtime = await openVegetationStore({ ...config, ...await pg.runtimeConfig() }, fixture)
  pg.stores.push(runtime)
  const { catalog } = await runtime.read()
  const model = catalog.models[0]
  const id = (await runtime.createInstance('扩容')).id
  const bind = meshNodeId => runtime.setInstanceMeshBinding(id, model, { ...model.meshes[0], meshNodeId })
  await bind(2147483647)
  for (const field of ['gltfNodeIndex', 'gltfMeshIndex', 'primitiveIndex']) {
    await assert.rejects(runtime.forkPresetAndBind(id, model, {
      ...model.meshes[0], [field]: 2147483648,
    }, catalog.presets[0]), { status: 409, message: '此面的原绑定已变化。' })
  }
  await assert.rejects(bind(2147483648), { status: 503 })
  assert.equal((await runtime.listInstanceModels(id))[0].meshes[0].meshNodeId, 2147483647)
  await resize('BIGINT')
  await bind(2147483648)
  assert.equal((await runtime.listInstanceModels(id))[0].meshes[0].meshNodeId, 2147483648)
})

test('默认编辑不能覆盖其他实例单独引用的模型摘要', async t => {
  const store = await openVegetationStore({ stateFile: ':memory:' }, fixture)
  t.after(() => store.close())
  const id = (await store.createInstance('第二实例')).id
  const { catalog } = await store.read()
  const model = { ...catalog.models[0], assetSource: 'terrain' }
  const mesh = model.meshes.find(m => m.presetId !== null)
  await store.setInstanceMeshBinding(id, model, mesh)
  const before = await store.read()
  await assert.rejects(store.edit(before.revision, next => {
    next.models.push({ ...model, sha256: '1'.repeat(64) })
  }), err => conflict(err) && err.message.includes('历史绑定'))
  assert.deepEqual(await store.read(), before)
  assert.deepEqual(await store.listInstanceModels(id), [{ ...model, meshes: [mesh] }])
  await store.setInstanceMeshBinding(id, model, { ...mesh, presetId: null })
  const replacement = { ...model, sha256: '1'.repeat(64) }
  await store.edit((await store.read()).revision, next => { next.models.push(replacement) })
  assert.deepEqual((await store.read()).catalog.models.at(-1), replacement)
  assert.deepEqual(await store.listInstanceModels(id), [])
})

test('实例绑定验证节点编号和图元索引，拒绝后默认编辑仍可写', async t => {
  const store = await openVegetationStore({ stateFile: ':memory:' }, fixture)
  t.after(() => store.close())
  const before = await store.read()
  const model = before.catalog.models[0]
  const mesh = { ...model.meshes[0], gltfNodeIndex: 123456 }
  const bind = m => store.setInstanceMeshBinding('default', model, m)
  await assert.rejects(bind(mesh), conflict)
  for (const invalid of [{ meshNodeId: 0 }, { gltfNodeIndex: -1 }, { gltfMeshIndex: 0.5 }, { primitiveIndex: 2 ** 53 }])
    await assert.rejects(bind({ ...mesh, ...invalid }), err => err.status === 400)
  assert.deepEqual(await store.read(), before)
  const { meshNodeId, ...newMesh } = mesh
  await bind(newMesh)
  const next = await store.read()
  const inserted = next.catalog.models[0].meshes.find(m => m.gltfNodeIndex === mesh.gltfNodeIndex)
  assert.ok(inserted.meshNodeId > 0 && !model.meshes.some(m => m.meshNodeId === inserted.meshNodeId))
  await store.edit(next.revision, c => { c.presets[0].name += ' 更新' })
})

test('PostgreSQL 拒绝读取和写入不安全的模型 BIGINT', { skip: !databaseUrl }, async t => {
  const pg = await postgresFixture(t)
  const store = await openVegetationStore({ ...pg.config, stateFile: ':memory:' }, fixture)
  pg.stores.push(store)
  const { catalog, revision } = await store.read()
  const model = catalog.models[0]
  await assert.rejects(store.edit(revision, c => { c.models[0].fileSize = 2 ** 53 }), /file_size.*safe integer/)
  await pg.database.query('UPDATE tunnel_view.vegetation_models SET file_size = 9007199254740993')
  await assert.rejects(store.resolve(model.modelId, model.versionId, model.assetSource), /file_size.*safe integer/)
})

test('非默认实例与容器写入保留 minified 快照摘要，预设变更更新摘要', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'vegetation-pristine-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'snapshot.json')
  const source = JSON.stringify(JSON.parse(await readFile(fixture, 'utf8')))
  await writeFile(file, source)
  const store = await openVegetationStore({ stateFile: join(dir, 'state.sqlite') }, file)
  t.after(() => store.close())
  const { models, presets } = (await store.read()).catalog
  const model = models[0]
  const provenance = async () => (await store.resolve(model.modelId, model.versionId, model.assetSource)).provenance
  const original = await provenance()
  assert.equal(original.catalogEffectiveSha256, digest(source))
  const id = (await store.createInstance('新实例')).id
  assert.deepEqual(await provenance(), original)
  await store.setInstanceMeshBinding(id, model, model.meshes[0])
  await store.saveContainerBinding('A', { instanceId: id, enabled: true })
  assert.deepEqual(await provenance(), original)
  await store.createPreset({ name: '新预设', config: presets[0].config })
  assert.notEqual((await provenance()).catalogEffectiveSha256, original.catalogEffectiveSha256)
})
