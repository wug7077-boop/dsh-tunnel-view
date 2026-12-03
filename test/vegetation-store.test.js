import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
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
