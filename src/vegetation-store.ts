import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import {
  isVegetationAssetSource,
  vegetationModelKey,
  type VegetationAssetSource,
  type VegetationCatalog,
  type VegetationContainerBinding,
  type VegetationInstance,
  type VegetationMesh,
  type VegetationPreset,
  type VegetationSnapshot,
  type VegetationView,
} from './vegetation-contract.js'
import { HttpDomainError } from './domain-error.js'
import { vegetationSurfacePreset } from './vegetation-vocabulary.js'

import {
  initializePluginTables,
  joinPluginTransaction,
  openPluginStorage,
  resolvePluginStorage,
  type PluginStorageConfig,
  type Query,
  type Row,
} from './plugin-storage.js'
import {
  createVegetationTables,
  sqliteVegetationColumns,
  vegetationTables,
  directoryLayout,
  readDirectoryLayout,
  safeInt,
  int32,
  maxInt32,
  decodeCatalog,
  decodeMesh,
  decodeModel,
  decodePreset,
  meshIdentity,
  meshWriteError,
  modelIdentity,
  putMesh,
  putModel,
  putPreset,
  type CatalogModel,
} from './vegetation-tables.js'
export type { CatalogModel } from './vegetation-tables.js'
export const serialize = (value: unknown) => JSON.stringify(value, null, 2) + '\n'
const hash = (value: string) => createHash('sha256').update(value).digest('hex')

function catalogFrom(source: VegetationSnapshot | VegetationCatalog): VegetationCatalog {
  if (source.schemaVersion === 2) return source
  assert.equal(source.schemaVersion, 1)
  const { schemaVersion, source: origin, containerId, containerRevision, presets, ...model } = source
  return {
    schemaVersion: 2,
    source: origin,
    containerId,
    containerRevision,
    assetRefs: {},
    placements: [],
    presets,
    models: [model],
  }
}

function validate(catalog: VegetationCatalog) {
  assert.equal(catalog.source, 'legacy-http')
  const presets = new Set<string>()
  for (const { id, config } of catalog.presets) {
    assert.ok(typeof id === 'string' && id.length && !presets.has(id))
    assert.ok(typeof config.enabled === 'boolean' && typeof config.trees.enabled === 'boolean')
    assert.ok(Number.isFinite(config.trees.seed) && typeof config.trees.species === 'string')
    assert.ok(Number.isFinite(config.trees.placement.minDist) && Number.isFinite(config.trees.placement.maxDist))
    presets.add(id)
  }
  const versions = new Set<string>()
  for (const model of catalog.models) {
    assert.ok(
      Number.isSafeInteger(model.modelId) &&
        model.modelId > 0 &&
        Number.isSafeInteger(model.versionId) &&
        model.versionId > 0
    )
    assert.match(model.sha256, /^[a-f0-9]{64}$/)
    assert.ok(model.assetSource === undefined || isVegetationAssetSource(model.assetSource))
    const key = vegetationModelKey(model)
    assert.ok(!versions.has(key))
    versions.add(key)
    const slots = new Set<string>(),
      ids = new Set<number>()
    for (const mesh of model.meshes) {
      const slot = mesh.gltfNodeIndex + '/' + mesh.primitiveIndex
      validateMeshInput(mesh)
      if (mesh.meshNodeId === undefined) fail(400, '缺少 meshNodeId。')
      assert.ok(!ids.has(mesh.meshNodeId))
      assert.ok(!slots.has(slot))
      slots.add(slot)
      ids.add(mesh.meshNodeId)
      assert.ok(mesh.presetId === null || presets.has(mesh.presetId))
    }
  }
}

function snapshot(catalog: VegetationCatalog, model: CatalogModel): VegetationSnapshot {
  return {
    schemaVersion: 1,
    source: catalog.source,
    containerId: catalog.containerId,
    containerRevision: catalog.containerRevision,
    ...model,
    presets: catalog.presets,
  }
}

export function referencedSurfaces(presets: VegetationCatalog['presets']) {
  const ids = new Set<string>()
  for (const preset of presets) {
    const surface = preset.config.surface as { presetId?: unknown } | null | undefined
    if (typeof surface?.presetId === 'string') ids.add(surface.presetId)
  }
  if (!ids.size) return {}
  return { surfacePresets: [...ids].map((id) => vegetationSurfacePreset(id)).filter((value) => value !== null) }
}

const legacyTable = "SELECT name FROM sqlite_master WHERE type='table' AND name='vegetation'"
const legacyState = 'SELECT revision, source, catalog FROM vegetation WHERE id=1'
const localTables = vegetationTables(false)
type ImportedTable = { key: keyof typeof localTables; rows: Row[] }
type CutoverSource = { normalized?: ImportedTable[]; legacy?: Row }

async function readCutoverSource(file: string): Promise<CutoverSource | undefined> {
  if (file === ':memory:') return
  try {
    if (!(await stat(file)).isFile()) return
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  const sqlite = new DatabaseSync(file, { readOnly: true })
  try {
    sqlite.exec('BEGIN')
    const directoryExists = sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(localTables.directory)
    if (directoryExists && sqlite.prepare(`SELECT 1 FROM ${localTables.directory} WHERE id=1`).get()) {
      const keys = Object.keys(localTables) as (keyof typeof localTables)[]
      return { normalized: keys.map(key => {
        const columns = key === 'models' || key === 'meshes' ? sqliteVegetationColumns[key] : '*'
        return { key, rows: sqlite.prepare(`SELECT ${columns} FROM ${localTables[key]}`).all() }
      }) }
    }
    return { legacy: sqlite.prepare(legacyTable).get() && sqlite.prepare(legacyState).get() }
  } finally {
    sqlite.close()
  }
}

// Keep the stored positions, revisions, layouts and timestamps intact. Table order
// in vegetationTables places referenced rows before their dependents.
async function importNormalized(q: Query, tables: typeof localTables, source: ImportedTable[]) {
  for (const { key, rows } of source) {
    for (const row of rows) {
      const columns = Object.keys(row)
      const identifiers = columns.map(name => '"' + name.replaceAll('"', '""') + '"')
      const values = columns.map(name => {
        const value = row[name]
        if (['model_id', 'version_id', 'mesh_node_id'].includes(name)) return safeInt(value, name, 1)
        if (['file_size', 'gltf_node_index', 'gltf_mesh_index', 'primitive_index', 'vertex_count', 'triangle_count'].includes(name)) return safeInt(value, name)
        if (['revision', 'container_revision', 'position', 'schema_version'].includes(name)) return int32(value, name)
        if (typeof value === 'number' || typeof value === 'string' || value === null) return value
        throw new Error('Unsupported SQLite value in ' + tables[key] + '.' + name)
      })
      const insert = q(`INSERT INTO ${tables[key]} (${identifiers.join(',')}) VALUES (${columns.map(() => '?').join(',')})`, values)
      if (key === 'meshes') await insert.catch(meshWriteError)
      else await insert
    }
  }
}

function fail(status: number, message: string): never {
  throw new HttpDomainError(status, message)
}
function checkRevision(actual: number, expected?: number) {
  if (expected !== undefined && actual !== expected) fail(409, '植被目录已更新，请保留草稿并核对最新修订。')
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const instance = (r: Row): VegetationInstance => ({
  id: String(r.id),
  name: String(r.name),
  revision: int32(r.revision, 'revision'),
  createdAt: String(r.created_at),
  updatedAt: String(r.updated_at),
})
const binding = (r: Row): VegetationContainerBinding => ({
  containerId: String(r.container_id),
  instanceId: String(r.instance_id),
  enabled: Boolean(r.enabled),
  revision: int32(r.revision, 'revision'),
  updatedAt: String(r.updated_at),
  containerGeneration: r.container_generation as string | null,
})
type MeshInput = Omit<VegetationMesh, 'meshNodeId'> & { meshNodeId?: number }
function validateMeshInput(mesh: MeshInput) {
  if (mesh.meshNodeId !== undefined && !(Number.isSafeInteger(mesh.meshNodeId) && mesh.meshNodeId > 0))
    fail(400, 'meshNodeId 必须是正的安全整数。')
  if (![mesh.gltfNodeIndex, mesh.gltfMeshIndex, mesh.primitiveIndex, mesh.vertexCount, mesh.triangleCount]
    .every(i => Number.isSafeInteger(i) && i >= 0))
    fail(400, '图元索引、顶点数和三角形数必须是非负安全整数。')
}
type Recipe = Pick<VegetationPreset, 'name' | 'config'>
type ModelKey = Pick<CatalogModel, 'assetSource' | 'modelId' | 'versionId'>
// Type the parameters explicitly so legacy PostgreSQL INTEGER columns can compare the full input range.
const meshKeyFilter = 'gltf_node_index=CAST(? AS BIGINT) AND gltf_mesh_index=CAST(? AS BIGINT) AND primitive_index=CAST(? AS BIGINT)'
const keyFilter = 'asset_source=? AND model_id=? AND version_id=?'

export async function openVegetationStore(
  config: PluginStorageConfig,
  sourceFile: string | URL,
  enabledPresetIds: string[] = []
) {
  const db = await openPluginStorage(await resolvePluginStorage(config))
  const t = vegetationTables(db.remote)
  const meshColumns = db.remote ? '*' : sqliteVegetationColumns.meshes
  const modelColumns = db.remote ? '*' : sqliteVegetationColumns.models
  const enabled = [...new Set(enabledPresetIds)]
  const directory = async (q: Query) => (await q(`SELECT * FROM ${t.directory} WHERE id=1`))[0]
  try {
    // Read a consistent SQLite snapshot before taking PostgreSQL's initialization lock. Recheck under that lock.
    let external: CutoverSource | undefined
    if (
      db.remote &&
      !(await db.transaction(
        async (q) => (await q('SELECT to_regclass(?) AS t', [t.directory]))[0].t && (await directory(q)),
        true
      ))
    ) {
      external = await readCutoverSource(config.stateFile)
    }
    await initializePluginTables(db, 'tunnel_view.vegetation.init', async (q) => {
      const tables = Object.values(t)
      if (
        !db.remote ||
        !Object.values(
          (await q('SELECT ' + tables.map((_, i) => 'to_regclass(?) AS t' + i).join(','), tables))[0]
        ).every(Boolean)
      )
        await createVegetationTables(q, t, db.remote)
      let row = await directory(q)
      if (!row && external?.normalized) {
        await importNormalized(q, t, external.normalized)
        row = await directory(q)
      }
      if (!row) {
        const legacy = db.remote ? external?.legacy : (await q(legacyTable)).length ? (await q(legacyState))[0] : undefined
        const original = legacy ? String(legacy.source) : await readFile(sourceFile, 'utf8')
        const shape: VegetationSnapshot | VegetationCatalog = JSON.parse(original)
        const origin = catalogFrom(shape)
        const catalog: VegetationCatalog = legacy ? JSON.parse(String(legacy.catalog)) : origin
        validate(origin)
        validate(catalog)
        const revision = int32(legacy?.revision ?? 1, 'revision')
        const now = new Date().toISOString()
        const digest = hash(original)
        const sourceHashes = new Map(
          origin.models.map((m) => [
            vegetationModelKey(m),
            shape.schemaVersion === 1 ? digest : hash(serialize(snapshot(origin, m))),
          ])
        )
        const originalIds = [
          ...new Set(origin.models.flatMap((m) => m.meshes.map((mesh) => mesh.presetId)).filter(Boolean)),
        ]
        await q(
          `INSERT INTO ${t.directory}(id,revision,schema_version,source,container_id,container_revision,
          catalog_source_sha256,asset_refs,placements,layout,original_bound_presets) VALUES(1,?,?,?,?,?,?,?,?,?,?)`,
          [
            revision,
            shape.schemaVersion,
            catalog.source,
            catalog.containerId,
            int32(catalog.containerRevision, 'container_revision'),
            digest,
            JSON.stringify(catalog.assetRefs),
            JSON.stringify(catalog.placements),
            directoryLayout(catalog, revision !== 1),
            JSON.stringify(originalIds),
          ]
        )
        await q(
          `INSERT INTO ${t.instances}(id,name,revision,created_at,updated_at) VALUES('default','默认植被方案',?,?,?)`,
          [revision, now, now]
        )
        for (const [i, p] of catalog.presets.entries()) await putPreset(q, t, p, i, revision)
        for (const [i, m] of catalog.models.entries()) {
          await putModel(q, t, m, i, sourceHashes.get(vegetationModelKey(m)) ?? m.sha256, true)
          for (const [j, mesh] of m.meshes.entries()) await putMesh(q, t, 'default', m, mesh, j, revision)
        }
        row = await directory(q)
      }
      // Freeze the previous hash convention before later instance-only revision bumps.
      if (Array.isArray(JSON.parse(String(row.layout)))) {
        await q(`UPDATE ${t.directory} SET layout=? WHERE id=1 AND layout=?`, [JSON.stringify(readDirectoryLayout(row)), String(row.layout)])
      }
      const ids: string[] = JSON.parse(String(row.original_bound_presets))
      for (const id of enabled) assert.ok(ids.includes(id), '验收覆盖需要已绑定的植被预设 ' + id)
    })
  } catch (error) {
    await db.close()
    throw error
  }

  const readOnly = <T>(work: (q: Query) => Promise<T>) => joinPluginTransaction(db, work, true)
  // All writers serialize at the directory row, including edits from a second host.
  async function advanceRevision(q: Query) {
    const [row] = await q(`UPDATE ${t.directory} SET revision=revision+1 WHERE id=1 AND revision<? RETURNING revision`, [maxInt32])
    if (!row) fail(409, '植被目录修订号已达到上限。')
    return int32(row.revision, 'revision')
  }
  const change = <T>(work: (q: Query, revision: number) => Promise<T>) =>
    db.transaction(async (q) => work(q, await advanceRevision(q)))
  const getInstance = async (q: Query, id: string) => (await q(`SELECT * FROM ${t.instances} WHERE id=?`, [id]))[0]
  const requireInstance = async (q: Query, id: string) => (await getInstance(q, id)) ?? fail(404, '植被实例不存在。')
  const getPreset = async (q: Query, id: string) =>
    (await q(`SELECT * FROM ${t.presets} WHERE id=?`, [id]))[0] ?? fail(404, '植被预设不存在。')
  const getBinding = async (q: Query, id: string) =>
    (await q(`SELECT * FROM ${t.bindings} WHERE container_id=?`, [id]))[0]
  const loadPresets = (q: Query) => q(`SELECT * FROM ${t.presets} ORDER BY position,id`)
  async function state(q: Query, id: string) {
    const row = await directory(q)
    const meshRows = await q(`SELECT ${meshColumns} FROM ${t.meshes} WHERE instance_id=? ORDER BY position,${t.meshes}.mesh_node_id`, [id])
    const positions = new WeakMap<object, number>()
    const groups = new Map<string, VegetationMesh[]>()
    const rowKey = (r: Row) =>
      vegetationModelKey({
        assetSource: r.asset_source as VegetationAssetSource,
        modelId: safeInt(r.model_id, 'model_id', 1),
        versionId: safeInt(r.version_id, 'version_id', 1),
      })
    for (const r of meshRows) {
      const key = rowKey(r)
      if (!groups.has(key)) groups.set(key, [])
      const mesh = decodeMesh(r)
      positions.set(mesh, int32(r.position, 'position'))
      groups.get(key)!.push(mesh)
    }
    const models = []
    const hashes = new Map<string, string>()
    for (const r of await q(`SELECT ${modelColumns} FROM ${t.models} ORDER BY position,asset_source,${t.models}.model_id,${t.models}.version_id`)) {
      const key = rowKey(r)
      if (!groups.has(key) && !(id === 'default' && r.default_model)) continue
      const model = decodeModel(r, groups.get(key) ?? [])
      positions.set(model, int32(r.position, 'position'))
      models.push(model)
      hashes.set(key, String(r.source_sha256 ?? r.sha256))
    }
    const presets = (await loadPresets(q)).map(r => {
      const preset = decodePreset(r)
      positions.set(preset, int32(r.position, 'position'))
      return preset
    })
    return { row, hashes, positions, catalog: decodeCatalog(row, presets, models) }
  }
  async function view(q: Query, id: string, key: ModelKey): Promise<VegetationView | null> {
    const { row, catalog, hashes } = await state(q, id)
    const model = catalog.models.find((m) => vegetationModelKey(m) === vegetationModelKey(key))
    if (!model) return null
    for (const p of catalog.presets) if (enabled.includes(p.id)) p.config.enabled = true
    const value = snapshot(catalog, model)
    const pristine = !readDirectoryLayout(row).defaultEdited && !enabled.length && id === 'default'
    const sourceSha256 = hashes.get(vegetationModelKey(key))!
    const catalogSourceSha256 = String(row.catalog_source_sha256)
    return {
      ...value,
      ...referencedSurfaces(value.presets.filter((p) => model.meshes.some((m) => m.presetId === p.id))),
      provenance: {
        sourceSha256,
        effectiveSha256: pristine ? sourceSha256 : hash(serialize(value)),
        enabledPresetIds: [...enabled],
        ...(Number(row.schema_version) === 2
          ? { catalogSourceSha256, catalogEffectiveSha256: pristine ? catalogSourceSha256 : hash(serialize(catalog)) }
          : {}),
      },
    }
  }
  const has = async (q: Query, id: string, key: ModelKey) =>
    Boolean(
      (
        await q(`SELECT 1 FROM ${t.meshes} WHERE instance_id=? AND ${keyFilter} AND preset_id IS NOT NULL LIMIT 1`, [
          id,
          ...modelIdentity(key),
        ])
      )[0]
    )
  async function active(q: Query, id: string, generation?: string) {
    const row = await getBinding(q, id)
    return row?.enabled && (generation === undefined || generation === row.container_generation)
      ? String(row.instance_id)
      : null
  }
  async function markDefaultEdited(q: Query) {
    const layout = readDirectoryLayout(await directory(q))
    if (!layout.defaultEdited)
      await q(`UPDATE ${t.directory} SET layout=? WHERE id=1`, [JSON.stringify({ ...layout, defaultEdited: true })])
  }
  async function deletePreset(q: Query, id: string) {
    const refs = await q(
      `SELECT DISTINCT i.name FROM ${t.meshes} m JOIN ${t.instances} i ON m.instance_id=i.id WHERE m.preset_id=? ORDER BY i.name`,
      [id]
    )
    if (refs.length) fail(409, '预设仍被植被实例引用：' + refs.map((r) => r.name).join('、'))
    await q(`DELETE FROM ${t.presets} WHERE id=?`, [id])
    await markDefaultEdited(q)
  }
  const touchInstance = (q: Query, id: string, rev: number) =>
    q(`UPDATE ${t.instances} SET revision=?,updated_at=? WHERE id=?`, [rev, new Date().toISOString(), id])
  async function createRecipe(q: Query, input: Recipe, rev: number) {
    const preset = {
      id: randomUUID(),
      name: input.name,
      config: input.config,
      isBuiltin: false,
      createdAt: new Date().toISOString(),
    }
    const [last] = await q(`SELECT MAX(position) AS pos FROM ${t.presets}`)
    await putPreset(q, t, preset, Number(last.pos ?? -1) + 1, rev)
    await markDefaultEdited(q)
    return { ...preset, revision: rev }
  }
  // Called under the directory write lock, before removing any old mesh rows.
  async function prepareModel(q: Query, model: CatalogModel, isDefault: boolean) {
    const identity = modelIdentity(model)
    const [stored] = await q(`SELECT sha256,position,default_model FROM ${t.models} WHERE ${keyFilter}`, identity)
    if (stored?.sha256 === model.sha256) return
    if (stored) {
      const active = await q(`SELECT 1 FROM ${t.meshes} WHERE ${keyFilter} AND preset_id IS NOT NULL LIMIT 1`, identity)
      if (active.length) fail(409, '请先清理各实例中旧摘要的历史绑定。')
      const visibleToDefault = stored.default_model ||
        (await q(`SELECT 1 FROM ${t.meshes} WHERE instance_id='default' AND ${keyFilter} LIMIT 1`, identity)).length > 0
      if (visibleToDefault) await markDefaultEdited(q)
      // Unbound primitives describe the old GLB. Cascade them before inserting the new geometry.
      await q(`DELETE FROM ${t.models} WHERE ${keyFilter}`, identity)
    }
    const position = stored ? int32(stored.position, 'position') :
      Number((await q(`SELECT MAX(position) AS pos FROM ${t.models}`))[0].pos ?? -1) + 1
    await putModel(q, t, model, position, model.sha256, isDefault || Boolean(stored?.default_model))
  }
  async function setMesh(q: Query, id: string, model: CatalogModel, mesh: MeshInput, rev: number) {
    validateMeshInput(mesh)
    await requireInstance(q, id)
    if (mesh.presetId !== null) await getPreset(q, mesh.presetId)
    await prepareModel(q, model, id === 'default')
    const siblings = await q(`SELECT ${meshColumns} FROM ${t.meshes} WHERE instance_id=? AND ${keyFilter}`, [id, ...modelIdentity(model)])
    const current = siblings.find(row =>
      safeInt(row.gltf_node_index, 'gltf_node_index') === mesh.gltfNodeIndex &&
      safeInt(row.primitive_index, 'primitive_index') === mesh.primitiveIndex)
    if (current && safeInt(current.gltf_mesh_index, 'gltf_mesh_index') !== mesh.gltfMeshIndex)
      fail(409, '节点的图元已绑定到其他网格。')
    const used = new Set(siblings.filter(row => row !== current).map(row => safeInt(row.mesh_node_id, 'mesh_node_id', 1)))
    let meshNodeId = mesh.meshNodeId ?? safeInt(current?.mesh_node_id ?? 1, 'mesh_node_id', 1)
    if (mesh.meshNodeId === undefined && !current) {
      while (used.has(meshNodeId)) meshNodeId++
    }
    if (used.has(meshNodeId)) fail(409, 'meshNodeId 已由其他图元使用。')
    const bound = { ...mesh, meshNodeId }
    const position = model.meshes.findIndex((m) => same(meshIdentity(m), meshIdentity(mesh)))
    const nextPosition = position < 0 ? model.meshes.length : position
    await putMesh(q, t, id, model, bound, nextPosition, rev)
    if (id === 'default' && (!current || !same(decodeMesh(current), bound) || current.position !== nextPosition))
      await markDefaultEdited(q)
    await touchInstance(q, id, rev)
  }
  async function checkName(q: Query, id: string, name: string) {
    if (!name.trim()) fail(400, '实例名称不能为空。')
    if ((await q(`SELECT id FROM ${t.instances} WHERE name=? AND id<>?`, [name.trim(), id])).length)
      fail(409, '实例名称已存在。')
  }
  async function saveBinding(
    q: Query,
    id: string,
    input: Pick<VegetationContainerBinding, 'instanceId' | 'enabled'> & { containerGeneration?: string | null },
    rev: number
  ) {
    await requireInstance(q, input.instanceId)
    const [r] = await q(
      `INSERT INTO ${t.bindings}(container_id,instance_id,enabled,revision,updated_at,container_generation)
      VALUES(?,?,?,?,?,?) ON CONFLICT(container_id) DO UPDATE SET instance_id=excluded.instance_id,enabled=excluded.enabled,
      revision=excluded.revision,updated_at=excluded.updated_at,container_generation=excluded.container_generation RETURNING *`,
      [id, input.instanceId, input.enabled, rev, new Date().toISOString(), input.containerGeneration ?? null]
    )
    return binding(r)
  }
  async function removeBinding(id: string, expected?: number, generation?: string) {
    return db.transaction(async (q) => {
      await q(`SELECT revision FROM ${t.directory} WHERE id=1${db.remote ? ' FOR UPDATE' : ''}`)
      const row = await getBinding(q, id)
      checkRevision(int32(row?.revision ?? 0, 'revision'), expected)
      if (!row || (generation !== undefined && generation !== row.container_generation)) return
      await q(`DELETE FROM ${t.bindings} WHERE container_id=?`, [id])
      await advanceRevision(q)
    })
  }
  async function activeTerrainBindings(q: Query, id: string) {
    await requireInstance(q, id)
    const rows = await q(`SELECT m.model_id,m.version_id,m.sha256,b.gltf_node_index,b.gltf_mesh_index,b.primitive_index,b.preset_id
      FROM ${t.meshes} b JOIN ${t.models} m USING(asset_source,model_id,version_id)
      WHERE b.instance_id=? AND b.asset_source='terrain' AND b.preset_id IS NOT NULL
      ORDER BY m.model_id,m.version_id,b.gltf_node_index,b.gltf_mesh_index,b.primitive_index`, [id])
    return rows.map(r => ({
      modelId: safeInt(r.model_id, 'model_id', 1), versionId: safeInt(r.version_id, 'version_id', 1),
      sha256: String(r.sha256), gltfNodeIndex: safeInt(r.gltf_node_index, 'gltf_node_index'),
      gltfMeshIndex: safeInt(r.gltf_mesh_index, 'gltf_mesh_index'), primitiveIndex: safeInt(r.primitive_index, 'primitive_index'),
      presetId: String(r.preset_id),
    }))
  }
  function operations(expectedDirectoryRevision?: number) {
    const change = <T>(work: (q: Query, revision: number) => Promise<T>) =>
      joinPluginTransaction(db, async q => {
        const revision = await advanceRevision(q)
        checkRevision(revision - 1, expectedDirectoryRevision)
        return work(q, revision)
      })
    return {
      createPreset: (input: Recipe) => change((q, rev) => createRecipe(q, input, rev)),
      updatePreset: (id: string, input: Recipe, expected?: number) =>
        change(async (q, rev) => {
          const r = await getPreset(q, id)
          checkRevision(int32(r.revision, 'revision'), expected)
          const p = { ...decodePreset(r), name: input.name, config: input.config }
          await putPreset(q, t, p, int32(r.position, 'position'), rev)
          if (!same(decodePreset(r), p)) await markDefaultEdited(q)
          return { ...p, revision: rev }
        }),
      deletePreset: (id: string, expected?: number) =>
        change(async (q) => {
          checkRevision(int32((await getPreset(q, id)).revision, 'revision'), expected)
          await deletePreset(q, id)
        }),
      createInstance: (name: string, copyFrom?: string, validatedTerrain: Awaited<ReturnType<typeof activeTerrainBindings>> = []) =>
        change(async (q, rev) => {
          const id = randomUUID(),
            now = new Date().toISOString()
          await checkName(q, id, name)
          const created = instance(
            (
              await q(
                `INSERT INTO ${t.instances}(id,name,revision,created_at,updated_at) VALUES(?,?,?,?,?) RETURNING *`,
                [id, name.trim(), rev, now, now]
              )
            )[0]
          )
          if (copyFrom !== undefined) {
            if (!same(validatedTerrain, await activeTerrainBindings(q, copyFrom)))
              fail(409, '来源实例的地形绑定已变化。')
            const columns = 'asset_source,model_id,version_id,gltf_node_index,gltf_mesh_index,primitive_index,mesh_node_id,name,glb_node_path,vertex_count,triangle_count,material_preset_id,binding_source,preset_id,position,layout'
            await q(`INSERT INTO ${t.meshes}(instance_id,revision,updated_at,${columns})
              SELECT ?,?,?,${columns} FROM ${t.meshes} WHERE instance_id=?`, [id, rev, now, copyFrom])
          }
          return created
        }),
      updateInstance: (id: string, name: string, expected?: number) =>
        change(async (q, rev) => {
          checkRevision(int32((await requireInstance(q, id)).revision, 'revision'), expected)
          await checkName(q, id, name)
          return instance(
            (
              await q(`UPDATE ${t.instances} SET name=?,updated_at=?,revision=? WHERE id=? RETURNING *`, [
                name.trim(),
                new Date().toISOString(),
                rev,
                id,
              ])
            )[0]
          )
        }),
      deleteInstance: (id: string, expected?: number) =>
        change(async (q) => {
          checkRevision(int32((await requireInstance(q, id)).revision, 'revision'), expected)
          if (id === 'default') fail(409, '默认植被方案不可删除。')
          const refs = await q(`SELECT container_id FROM ${t.bindings} WHERE instance_id=? ORDER BY container_id`, [id])
          if (refs.length) fail(409, '植被实例仍被容器引用：' + refs.map((r) => r.container_id).join('、'))
          await q(`DELETE FROM ${t.instances} WHERE id=?`, [id])
        }),
      setBindings: (id: string, rows: { model: CatalogModel; mesh: MeshInput }[]) =>
        change(async (q, revision) => {
          await requireInstance(q, id)
          const targets = rows.map(({ model, mesh }) => [...modelIdentity(model), ...meshIdentity(mesh)].join('/'))
          if (new Set(targets).size !== rows.length) fail(400, '绑定清单中包含重复的 primitive。')
          for (const { model, mesh } of rows) await setMesh(q, id, model, mesh, revision)
          return { revision }
        }),
      deleteBindings: (ids: string[]) =>
        change(async (q, revision) => {
          let removed = 0
          for (const id of ids) {
            const rows = await q(`DELETE FROM ${t.bindings} WHERE container_id=? RETURNING container_id`, [id])
            removed += rows.length
          }
          return { revision, removed }
        }),
      setInstanceMeshBinding: (id: string, model: CatalogModel, mesh: MeshInput) =>
        change((q, rev) => setMesh(q, id, model, mesh, rev)),
      forkPresetAndBind: (id: string, model: CatalogModel, mesh: MeshInput, input: Recipe) =>
        change(async (q, rev) => {
          validateMeshInput(mesh)
          const [r] = await q(
            `SELECT ${meshColumns} FROM ${t.meshes} WHERE instance_id=? AND ${keyFilter} AND ${meshKeyFilter}`,
            [id, ...modelIdentity(model), ...meshIdentity(mesh)]
          )
          const current = r && decodeMesh(r)
          if (!current || !mesh.presetId || current.presetId !== mesh.presetId ||
              (mesh.meshNodeId !== undefined && mesh.meshNodeId !== current.meshNodeId))
            fail(409, '此面的原绑定已变化。')
          const fork = await createRecipe(q, input, rev)
          if (!current.materialPresetId || current.materialPresetId === current.presetId) {
            current.bindingSource = 'direct'
            current.materialPresetId = fork.id
          }
          await setMesh(q, id, model, { ...current, presetId: fork.id }, rev)
          return fork
        }),
      saveContainerBinding: (id: string, input: Parameters<typeof saveBinding>[2], expected?: number) =>
        change(async (q, rev) => {
          checkRevision(int32((await getBinding(q, id))?.revision ?? 0, 'revision'), expected)
          return saveBinding(q, id, input, rev)
        }),
    }
  }
  async function readCatalog(q: Query, id: string) {
    await requireInstance(q, id)
    const { row, catalog } = await state(q, id)
    return { revision: int32(row.revision, 'revision'), catalog }
  }
  return {
    close: db.close,
    hasBindings: (modelId: number, versionId: number, assetSource?: VegetationAssetSource, id = 'default') =>
      readOnly((q) => has(q, id, { modelId, versionId, assetSource })),
    resolve: (modelId: number, versionId: number, assetSource?: VegetationAssetSource, id = 'default') =>
      readOnly((q) => view(q, id, { modelId, versionId, assetSource })),
    hasTerrainBindings: (modelId: number) =>
      readOnly(async (q) =>
        Boolean(
          (
            await q(
              `SELECT 1 FROM ${t.meshes} WHERE asset_source='terrain' AND model_id=? AND preset_id IS NOT NULL LIMIT 1`,
              [modelId]
            )
          )[0]
        )
      ),
    hasTerrainVersionBindings: (modelId: number, versionId: number) =>
      readOnly(async (q) =>
        Boolean(
          (
            await q(
              `SELECT 1 FROM ${t.meshes} WHERE asset_source='terrain' AND model_id=? AND version_id=? AND preset_id IS NOT NULL LIMIT 1`,
              [modelId, versionId]
            )
          )[0]
        )
      ),
    hasBindingsForContainer: (
      container: string,
      modelId: number,
      versionId: number,
      assetSource?: VegetationAssetSource,
      generation?: string
    ) =>
      readOnly(async (q) => {
        const id = await active(q, container, generation)
        return id !== null && has(q, id, { modelId, versionId, assetSource })
      }),
    resolveForContainer: (
      container: string,
      modelId: number,
      versionId: number,
      assetSource?: VegetationAssetSource,
      generation?: string
    ) =>
      readOnly(async (q) => {
        const id = await active(q, container, generation)
        return id === null ? null : view(q, id, { modelId, versionId, assetSource })
      }),
    read: (id = 'default') => readOnly(q => readCatalog(q, id)),
    readBindingDirectory: (id: string) =>
      readOnly(async q => {
        const state = await readCatalog(q, id)
        const activeDigests = new Map<string, string>()
        const models = await q(`SELECT DISTINCT m.asset_source,m.model_id,m.version_id,m.sha256
          FROM ${t.models} m JOIN ${t.meshes} b USING(asset_source,model_id,version_id) WHERE b.preset_id IS NOT NULL`)
        for (const m of models) activeDigests.set(vegetationModelKey({
          assetSource: m.asset_source as VegetationAssetSource, modelId: safeInt(m.model_id, 'model_id'),
          versionId: safeInt(m.version_id, 'version_id'),
        }), String(m.sha256))
        // 每个模型版本上仍有绑定面的实例及条数，供管理页定位旧摘要绑定的持有者。
        const holders = await q(`SELECT b.asset_source,b.model_id,b.version_id,b.instance_id,i.name,COUNT(*) AS n
          FROM ${t.meshes} b JOIN ${t.instances} i ON i.id=b.instance_id
          WHERE b.preset_id IS NOT NULL
          GROUP BY b.asset_source,b.model_id,b.version_id,b.instance_id,i.name
          ORDER BY i.name,b.instance_id,b.asset_source,b.model_id,b.version_id`)
        const bindingHolders = new Map<string, { id: string; name: string; staleCount: number }[]>()
        for (const m of holders) {
          const key = vegetationModelKey({
            assetSource: m.asset_source as VegetationAssetSource, modelId: safeInt(m.model_id, 'model_id'),
            versionId: safeInt(m.version_id, 'version_id'),
          })
          const list = bindingHolders.get(key) ?? []
          list.push({ id: String(m.instance_id), name: String(m.name), staleCount: Number(m.n) })
          bindingHolders.set(key, list)
        }
        return { ...state, activeDigests, bindingHolders }
      }),
    edit: (expected: unknown, mutate: (catalog: VegetationCatalog) => string | undefined) =>
      change(async (q, revision) => {
        if (!Number.isSafeInteger(expected)) fail(400, '需要有效的 expectRevision。')
        checkRevision(revision - 1, expected as number)
        const { row, catalog: before, positions } = await state(q, 'default')
        const after = structuredClone(before)
        const presetId = mutate(after)
        validate(after)
        const previousPresets = new Map(before.presets.map(p => [p.id, p]))
        for (const [i, p] of after.presets.entries()) {
          const old = previousPresets.get(p.id)
          if (!old || old.name !== p.name || !same(old.config, p.config)) await putPreset(q, t, p, i, revision)
          else if (positions.get(old) !== i) await q(`UPDATE ${t.presets} SET position=? WHERE id=?`, [i, p.id])
        }
        for (const model of after.models) {
          const old = before.models.find(m => vegetationModelKey(m) === vegetationModelKey(model))
          if (old?.sha256 !== model.sha256) await prepareModel(q, model, true)
        }
        for (const old of before.models) {
          const model = after.models.find((m) => vegetationModelKey(m) === vegetationModelKey(old))
          if (!model) await q(`UPDATE ${t.models} SET default_model=FALSE WHERE ${keyFilter}`, modelIdentity(old))
          const remaining = new Set(model?.meshes.map(mesh => meshIdentity(mesh).join('/')))
          for (const mesh of old.meshes)
            if (!remaining.has(meshIdentity(mesh).join('/')))
              await q(
                `DELETE FROM ${t.meshes} WHERE instance_id='default' AND ${keyFilter} AND ${meshKeyFilter}`,
                [...modelIdentity(old), ...meshIdentity(mesh)]
              )
        }
        for (const [i, m] of after.models.entries()) {
          const old = before.models.find((v) => vegetationModelKey(v) === vegetationModelKey(m))
          if (!old || positions.get(old) !== i || !same({ ...old, meshes: null }, { ...m, meshes: null }))
            await putModel(q, t, m, i, m.sha256, true)
          for (const [j, mesh] of m.meshes.entries())
            if (!old || old.sha256 !== m.sha256 || positions.get(old.meshes[j]) !== j || !same(old.meshes[j], mesh)) await putMesh(q, t, 'default', m, mesh, j, revision)
        }
        for (const p of before.presets) if (!after.presets.some((v) => v.id === p.id)) await deletePreset(q, p.id)
        await q(
          `UPDATE ${t.directory} SET source=?,container_id=?,container_revision=?,asset_refs=?,placements=?,layout=? WHERE id=1`,
          [
            after.source,
            after.containerId,
            int32(after.containerRevision, 'container_revision'),
            JSON.stringify(after.assetRefs),
            JSON.stringify(after.placements),
            directoryLayout(after, readDirectoryLayout(row).defaultEdited || !same(before, after)),
          ]
        )
        if (!same(before.models, after.models)) await touchInstance(q, 'default', revision)
        return { revision, ...(presetId ? { presetId } : {}) }
      }),
    summary: () => readOnly(async q => {
      const revision = int32((await directory(q)).revision, 'revision')
      const counts = await q(`SELECT instance_id,preset_id,COUNT(*) AS n FROM ${t.meshes}
        WHERE preset_id IS NOT NULL GROUP BY instance_id,preset_id ORDER BY instance_id,preset_id`)
      const instances = (await q(`SELECT * FROM ${t.instances} ORDER BY name,id`)).map(instance)
      const presets = (await loadPresets(q)).map(r => {
        const refs = counts.filter(row => row.preset_id === r.id)
        return { ...decodePreset(r), revision: int32(r.revision, 'revision'),
          boundMeshCount: refs.reduce((sum, row) => sum + Number(row.n), 0),
          boundInstances: refs.map(row => ({ id: String(row.instance_id),
            name: instances.find(i => i.id === row.instance_id)!.name, boundMeshCount: Number(row.n) })) }
      })
      return { revision, presets, instances: instances.map(i => ({ ...i,
        boundMeshCount: counts.filter(row => row.instance_id === i.id).reduce((sum, row) => sum + Number(row.n), 0) })),
        containerBindings: (await q(`SELECT * FROM ${t.bindings} ORDER BY container_id`)).map(binding) }
    }),
    listPresets: () =>
      readOnly(async (q) => (await loadPresets(q)).map((r) => ({ ...decodePreset(r), revision: int32(r.revision, 'revision') }))),
    listInstances: () =>
      readOnly(async (q) => (await q(`SELECT * FROM ${t.instances} ORDER BY name,id`)).map(instance)),
    getInstance: (id: string) =>
      readOnly(async (q) => {
        const r = await getInstance(q, id)
        return r ? instance(r) : null
      }),
    activeTerrainBindings: (id: string) => readOnly(q => activeTerrainBindings(q, id)),
    listInstanceModels: (id: string) =>
      readOnly(async (q) => {
        await requireInstance(q, id)
        return (await state(q, id)).catalog.models
      }),
    listContainerBindings: () =>
      readOnly(async (q) => (await q(`SELECT * FROM ${t.bindings} ORDER BY container_id`)).map(binding)),
    getContainerBinding: (id: string) =>
      readOnly(async (q) => {
        const r = await getBinding(q, id)
        return r ? binding(r) : null
      }),
    removeContainerBinding: (id: string, expected?: number) => removeBinding(id, expected),
    cleanupContainerBinding: (id: string, generation?: string) => removeBinding(id, undefined, generation),
    ...operations(),
    atRevision(expected: unknown) {
      if (typeof expected !== 'number' || !Number.isSafeInteger(expected) || expected < 1)
        fail(400, '需要有效的 expectRevision。')
      return operations(expected)
    },
    migrateInitialContainerBindings: (containers: readonly { id: string; generation?: string }[]) =>
      joinPluginTransaction(db, async (q) => {
        const [row] = await q(`UPDATE ${t.directory} SET migrated_containers=TRUE
        WHERE id=1 AND migrated_containers=FALSE RETURNING revision`)
        if (!row) return
        const rev = await advanceRevision(q)
        for (const c of containers)
          if (!(await getBinding(q, c.id)))
            await saveBinding(q, c.id, { instanceId: 'default', enabled: true, containerGeneration: c.generation }, rev)
      }),
  }
}
