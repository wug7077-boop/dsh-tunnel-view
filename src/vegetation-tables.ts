import { HttpDomainError } from './domain-error.js'
import type { Query, Row } from './plugin-storage.js'
import type { VegetationCatalog, VegetationMesh, VegetationPreset } from './vegetation-contract.js'

export type CatalogModel = VegetationCatalog['models'][number]
export function vegetationTables(remote: boolean) {
  const prefix = remote ? 'tunnel_view.vegetation_' : 'vegetation_'
  return {
    presets: prefix + 'presets',
    instances: prefix + 'instances',
    models: prefix + 'models',
    meshes: prefix + 'instance_mesh_bindings',
    bindings: prefix + 'container_bindings',
    directory: prefix + 'directory',
  }
}
type Tables = ReturnType<typeof vegetationTables>

// node:sqlite otherwise converts INTEGER to Number before the domain range check can run.
const integerText = (columns: string[]) => columns.map(c => `CAST(${c} AS TEXT) AS ${c}`).join(',')
const modelIds = integerText(['model_id', 'version_id'])
export const sqliteVegetationColumns = {
  models: `asset_source,${modelIds},model_name,version,file_path,${integerText(['file_size'])},sha256,
    mesh_pattern,source_sha256,position,layout,default_model`,
  meshes: `instance_id,asset_source,${modelIds},${integerText(['gltf_node_index', 'gltf_mesh_index', 'primitive_index',
    'mesh_node_id', 'vertex_count', 'triangle_count'])},name,glb_node_path,material_preset_id,
    binding_source,preset_id,revision,updated_at,position,layout`,
}

export async function createVegetationTables(q: Query, t: Tables, remote: boolean) {
  const json = remote ? 'JSONB' : 'TEXT'
  await q(`CREATE TABLE IF NOT EXISTS ${t.presets} (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, is_builtin BOOLEAN NOT NULL DEFAULT FALSE, config ${json} NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    position INTEGER NOT NULL, layout TEXT NOT NULL)`)
  await q(`CREATE TABLE IF NOT EXISTS ${t.instances} (
    id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, revision INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`)
  await q(`CREATE TABLE IF NOT EXISTS ${t.models} (
    asset_source TEXT NOT NULL, model_id BIGINT NOT NULL, version_id BIGINT NOT NULL, model_name TEXT NOT NULL,
    version TEXT NOT NULL, file_path TEXT NOT NULL, file_size BIGINT NOT NULL, sha256 TEXT NOT NULL,
    mesh_pattern TEXT, source_sha256 TEXT, position INTEGER NOT NULL, layout TEXT NOT NULL, default_model BOOLEAN NOT NULL,
    PRIMARY KEY(asset_source,model_id,version_id))`)
  await q(`CREATE TABLE IF NOT EXISTS ${t.meshes} (
    instance_id TEXT NOT NULL REFERENCES ${t.instances}(id) ON DELETE CASCADE,
    asset_source TEXT NOT NULL, model_id BIGINT NOT NULL, version_id BIGINT NOT NULL,
    gltf_node_index BIGINT NOT NULL, gltf_mesh_index BIGINT NOT NULL, primitive_index BIGINT NOT NULL,
    mesh_node_id BIGINT NOT NULL, name TEXT NOT NULL, glb_node_path TEXT NOT NULL, vertex_count BIGINT NOT NULL,
    triangle_count BIGINT NOT NULL, material_preset_id TEXT, binding_source TEXT NOT NULL,
    preset_id TEXT REFERENCES ${t.presets}(id) ON DELETE RESTRICT, revision INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL, position INTEGER NOT NULL, layout TEXT NOT NULL,
    PRIMARY KEY(instance_id,asset_source,model_id,version_id,gltf_node_index,gltf_mesh_index,primitive_index),
    FOREIGN KEY(asset_source,model_id,version_id) REFERENCES ${t.models}(asset_source,model_id,version_id) ON DELETE CASCADE)`)
  await q(`CREATE TABLE IF NOT EXISTS ${t.bindings} (
    container_id TEXT PRIMARY KEY, instance_id TEXT NOT NULL REFERENCES ${t.instances}(id) ON DELETE RESTRICT,
    enabled BOOLEAN NOT NULL DEFAULT TRUE, revision INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL, container_generation TEXT)`)
  await q(`CREATE TABLE IF NOT EXISTS ${t.directory} (
    id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL, schema_version INTEGER NOT NULL, source TEXT NOT NULL,
    container_id TEXT NOT NULL, container_revision INTEGER NOT NULL, catalog_source_sha256 TEXT NOT NULL,
    asset_refs ${json} NOT NULL, placements ${json} NOT NULL, migrated_containers BOOLEAN NOT NULL DEFAULT FALSE,
    layout TEXT NOT NULL, original_bound_presets TEXT NOT NULL)`)
}

// JSONB normalizes object keys. Record member order (and unknown extension fields) so the legacy
// byte-level hashes remain reproducible while normalized SQL columns own the editable values.
type Shape = null | { keys: [string, Shape][] } | { items: Shape[] }
function shape(value: unknown): Shape {
  if (Array.isArray(value)) return { items: value.map(shape) }
  if (value && typeof value === 'object') return { keys: Object.entries(value).map(([k, v]) => [k, shape(v)]) }
  return null
}
function ordered(value: unknown, format: Shape): unknown {
  if (!format) return value
  if ('items' in format) return format.items.map((s, i) => ordered((value as unknown[])[i], s))
  return Object.fromEntries(format.keys.map(([k, s]) => [k, ordered((value as Row)[k], s)]))
}
type Member = [string, Shape, unknown?]
function layout(value: object, fields: readonly string[], nested: string[] = []) {
  return JSON.stringify(
    Object.entries(value).map(
      ([k, v]): Member => (fields.includes(k) ? [k, nested.includes(k) ? shape(v) : null] : [k, null, v])
    )
  )
}
function restore<T>(row: Row, fields: Row, members: Member[] = JSON.parse(String(row.layout))): T {
  return Object.fromEntries(
    members.map(([k, s, extra]) => [k, Object.hasOwn(fields, k) ? ordered(fields[k], s) : extra])
  ) as T
}
const json = (value: unknown) => (typeof value === 'string' ? JSON.parse(value) : value)
const dirFields = [
  'schemaVersion',
  'source',
  'containerId',
  'containerRevision',
  'assetRefs',
  'placements',
  'presets',
  'models',
]
// Keep the provenance flag beside the catalog serialization metadata. Older databases
// store only the member array here and can upgrade with ordinary DML permissions.
type DirectoryLayout = { members: Member[]; defaultEdited: boolean }
export function readDirectoryLayout(row: Row): DirectoryLayout {
  const stored = JSON.parse(String(row.layout))
  return Array.isArray(stored) ? { members: stored, defaultEdited: int32(row.revision, 'revision') !== 1 } : stored
}
export const directoryLayout = (c: VegetationCatalog, defaultEdited: boolean) =>
  JSON.stringify({ members: JSON.parse(layout(c, dirFields, ['assetRefs', 'placements'])), defaultEdited })
export function decodeCatalog(row: Row, presets: VegetationPreset[], models: CatalogModel[]): VegetationCatalog {
  return restore(row, {
    schemaVersion: 2,
    source: row.source,
    containerId: row.container_id,
    containerRevision: int32(row.container_revision, 'container_revision'),
    assetRefs: json(row.asset_refs),
    placements: json(row.placements),
    presets,
    models,
  }, readDirectoryLayout(row).members)
}
const presetFields = ['id', 'name', 'config', 'createdAt', 'isBuiltin']
export function decodePreset(row: Row): VegetationPreset {
  return restore(row, {
    id: row.id,
    name: row.name,
    config: json(row.config),
    createdAt: row.created_at,
    isBuiltin: Boolean(row.is_builtin),
  })
}
const modelFields = [
  'assetSource',
  'modelId',
  'versionId',
  'modelName',
  'version',
  'filePath',
  'fileSize',
  'sha256',
  'meshPattern',
  'meshes',
]
export function safeInt(value: unknown, column: string, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value === 'bigint' || (typeof value === 'string' && /^\d+$/.test(value))) {
    const integer = BigInt(value)
    if (integer >= BigInt(min) && integer <= BigInt(max)) return Number(integer)
  } else if (typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max) {
    return value
  }
  throw new HttpDomainError(400, column + ' must be a safe integer in [' + min + ', ' + max + ']')
}
export const maxInt32 = 2 ** 31 - 1
export const int32 = (value: unknown, column: string) => safeInt(value, column, 0, maxInt32)

export function decodeModel(row: Row, meshes: VegetationMesh[]): CatalogModel {
  return restore(row, {
    assetSource: row.asset_source,
    modelId: safeInt(row.model_id, 'model_id', 1),
    versionId: safeInt(row.version_id, 'version_id', 1),
    modelName: row.model_name,
    version: row.version,
    filePath: row.file_path,
    fileSize: safeInt(row.file_size, 'file_size'),
    sha256: row.sha256,
    meshPattern: row.mesh_pattern,
    meshes,
  })
}
const meshFields = [
  'meshNodeId',
  'name',
  'glbNodePath',
  'gltfNodeIndex',
  'gltfMeshIndex',
  'primitiveIndex',
  'vertexCount',
  'triangleCount',
  'materialPresetId',
  'bindingSource',
  'presetId',
]
export function decodeMesh(row: Row): VegetationMesh {
  return restore(row, {
    meshNodeId: safeInt(row.mesh_node_id, 'mesh_node_id', 1),
    name: row.name,
    glbNodePath: row.glb_node_path,
    gltfNodeIndex: safeInt(row.gltf_node_index, 'gltf_node_index'),
    gltfMeshIndex: safeInt(row.gltf_mesh_index, 'gltf_mesh_index'),
    primitiveIndex: safeInt(row.primitive_index, 'primitive_index'),
    vertexCount: safeInt(row.vertex_count, 'vertex_count'),
    triangleCount: safeInt(row.triangle_count, 'triangle_count'),
    materialPresetId: row.material_preset_id,
    bindingSource: row.binding_source,
    presetId: row.preset_id,
  })
}

export const modelIdentity = (m: Pick<CatalogModel, 'assetSource' | 'modelId' | 'versionId'>) => [
  m.assetSource ?? 'assets',
  safeInt(m.modelId, 'model_id', 1),
  safeInt(m.versionId, 'version_id', 1),
]
export const meshIdentity = (m: Pick<VegetationMesh, 'gltfNodeIndex' | 'gltfMeshIndex' | 'primitiveIndex'>) => [
  safeInt(m.gltfNodeIndex, 'gltf_node_index'),
  safeInt(m.gltfMeshIndex, 'gltf_mesh_index'),
  safeInt(m.primitiveIndex, 'primitive_index'),
]
export async function putPreset(q: Query, t: Tables, p: VegetationPreset, position: number, revision: number) {
  await q(
    `INSERT INTO ${t.presets}(id,name,is_builtin,config,revision,created_at,updated_at,position,layout)
    VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,is_builtin=excluded.is_builtin,
    config=excluded.config,revision=excluded.revision,created_at=excluded.created_at,updated_at=excluded.updated_at,
    position=excluded.position,layout=excluded.layout`,
    [
      p.id,
      p.name,
      p.isBuiltin,
      JSON.stringify(p.config),
      revision,
      p.createdAt,
      new Date().toISOString(),
      int32(position, 'position'),
      layout(p, presetFields, ['config']),
    ]
  )
}
export async function putModel(
  q: Query,
  t: Tables,
  m: CatalogModel,
  position: number,
  sourceHash: string,
  isDefault: boolean
) {
  const rows = await q(
    `INSERT INTO ${t.models}(asset_source,model_id,version_id,model_name,version,file_path,file_size,sha256,
    mesh_pattern,position,source_sha256,layout,default_model) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(asset_source,model_id,version_id) DO UPDATE SET model_name=excluded.model_name,version=excluded.version,
    file_path=excluded.file_path,file_size=excluded.file_size,mesh_pattern=excluded.mesh_pattern,
    position=excluded.position,layout=excluded.layout,default_model=excluded.default_model
    WHERE ${t.models}.sha256=excluded.sha256 RETURNING sha256`,
    [
      ...modelIdentity(m),
      m.modelName,
      m.version,
      m.filePath,
      safeInt(m.fileSize, 'file_size'),
      m.sha256,
      m.meshPattern ?? null,
      int32(position, 'position'),
      sourceHash,
      layout(m, modelFields),
      isDefault,
    ]
  )
  if (!rows.length) throw new HttpDomainError(409, '发布版本或 GLB 已变化，请刷新模型目录。')
}
// Pre-BIGINT PostgreSQL tables can still serve int32 writes under a DML-only role.
export function meshWriteError(error: unknown): never {
  if (error instanceof Error && 'code' in error && error.code === '22003')
    throw new HttpDomainError(503, '请由表所有者将 vegetation_instance_mesh_bindings 的六个网格整数字段升级为 BIGINT。')
  throw error
}

export async function putMesh(
  q: Query,
  t: Tables,
  id: string,
  m: CatalogModel,
  mesh: VegetationMesh,
  position: number,
  revision: number
) {
  await q(
    `INSERT INTO ${t.meshes}(instance_id,asset_source,model_id,version_id,gltf_node_index,gltf_mesh_index,primitive_index,
    mesh_node_id,name,glb_node_path,vertex_count,triangle_count,material_preset_id,binding_source,preset_id,revision,updated_at,position,layout)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(instance_id,asset_source,model_id,version_id,gltf_node_index,gltf_mesh_index,primitive_index)
    DO UPDATE SET mesh_node_id=excluded.mesh_node_id,name=excluded.name,glb_node_path=excluded.glb_node_path,
    vertex_count=excluded.vertex_count,triangle_count=excluded.triangle_count,material_preset_id=excluded.material_preset_id,
    binding_source=excluded.binding_source,preset_id=excluded.preset_id,revision=excluded.revision,updated_at=excluded.updated_at,
    position=excluded.position,layout=excluded.layout`,
    [
      id,
      ...modelIdentity(m),
      ...meshIdentity(mesh),
      safeInt(mesh.meshNodeId, 'mesh_node_id', 1),
      mesh.name,
      mesh.glbNodePath,
      safeInt(mesh.vertexCount, 'vertex_count'),
      safeInt(mesh.triangleCount, 'triangle_count'),
      mesh.materialPresetId,
      mesh.bindingSource,
      mesh.presetId,
      revision,
      new Date().toISOString(),
      int32(position, 'position'),
      layout(mesh, meshFields),
    ]
  ).catch(meshWriteError)
}
