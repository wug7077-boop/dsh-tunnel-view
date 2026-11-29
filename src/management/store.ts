import { createReadStream } from 'node:fs'
import { open, readFile, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { HttpDomainError } from '../domain-error.js'
import type { EngineeringSpaceKind, PlacementAnchor } from '../engineering-objects-contract.js'
import { replaceSceneJson, serializeFileWrite } from '../scene-config-write.js'
import type { RemoteStorage } from './storage.js'

export type Vector = [number, number, number]
export type SpaceKind = EngineeringSpaceKind
export interface SpaceReference { position: Vector; rotation: Vector }
export interface Space { id: number; name: string; kind: SpaceKind; parentId: number | null; revision: number; reference?: SpaceReference }
export interface Placement {
  id: number; name: string; modelId: number; metaModelId?: number; assetVersionId?: number
  spaceId: number | null; anchor: PlacementAnchor | null; revision: number
  legacyTagId?: number; legacySpacePath?: number[]; legacyPositioning?: unknown
  legacyModelId?: number
}
export interface Model {
  id: number; name: string; enabled: boolean; ownerMetaId?: number; tagIds: number[]; legacyTagIds?: number[]
  createdAt: string; currentVersionId: number | null; revision: number
}
export interface Mesh {
  id: number; name: string; nodePath: string; glbNodePath: string; primitiveCount: number
  boundingBox?: { min: Vector; max: Vector }
  primitives?: { gltfNodeIndex: number; gltfMeshIndex: number; primitiveIndex: number;
    vertexCount: number; triangleCount: number }[]
}
export interface Resource {
  id: number; modelId: number; version: string; notes: string | null; fileSize: number; sha256?: string
  fileToken: string; objectKey?: string; uploadToken?: string; createdAt: string
  transform: { upAxis: string; forwardAxis: string; scale: number; offset?: Vector }
  metadata?: { boundingBox: { min: Vector; max: Vector; center: number[]; size: number[] };
    nodeCount: number; meshCount: number; materialCount: number; namedNodeCount: number }
  meshes?: Mesh[]; clips?: { index: number; name: string }[]
}
export interface ModuleSelectionRule {
  schemaVersion: 1
  keyword: { operator?: string; includeAny?: string[]; includeAll?: string[]; excludeAny?: string[]; caseSensitive?: boolean }
}
export interface Module {
  moduleKey: string; name: string; meshNodeIds: number[]; meshPaths: string[]; resourceVersionId: number | null
  capabilities: string[]; pivot: Vector | null; axis: Vector | null
  selectionRule?: ModuleSelectionRule; selectionSourceFingerprint?: string; revision: number
}
export interface MetaModel {
  id: number; modelId: number; name: string; codePrefix: string | null; isDecorative: boolean
  createdAt: string; modules: Module[]
}
export interface State {
  schemaVersion: 1; nextId: number; templates: MetaModel[]; models: Model[]; resources: Resource[]
  placements: Placement[]; spaces: Space[]
}

export const failure = (status: number, message: string): never => { throw new HttpDomainError(status, message) }
export function unique<T extends { id: number }>(rows: T[], id: number, label: string): T {
  return rows.find(row => row.id === id) ?? failure(404, '找不到' + label + '。')
}
export function newId(state: State) { return state.nextId++ }
export const now = () => new Date().toISOString()
export function label(value: unknown, field = '名称') {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 180) {
    return failure(400, field + '须为 1 至 180 个字符。')
  }
  return value.trim()
}
export function positiveId(value: unknown) {
  const id = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) return failure(400, '标识无效。')
  return id
}
export function finite(value: unknown) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return failure(400, '请填写有限的坐标或偏移值。')
  return value
}
export function vector(value: unknown): Vector {
  if (!Array.isArray(value) || value.length !== 3) return failure(400, '坐标须包含三个分量。')
  return [finite(value[0]), finite(value[1]), finite(value[2])]
}
export const modelOf = (state: State, id: number) => unique(state.models, id, '模型')
export const metaOf = (state: State, id: number) => unique(state.templates, id, '元模型')
export const resourceOf = (state: State, id: number) => unique(state.resources, id, '模型版本')
export const currentOf = (state: State, model: Model) =>
  model.currentVersionId === null ? null : resourceOf(state, model.currentVersionId)
export function createModel(state: State, name: string, ownerMetaId?: number) {
  const row: Model = { id: newId(state), name, ownerMetaId, enabled: true, tagIds: [],
    createdAt: now(), currentVersionId: null, revision: 1 }
  state.models.push(row)
  return row
}
export function requireRevision(value: unknown, revision: number) {
  if (value !== revision) failure(409, '资料已更新，请刷新后重新编辑。')
}

export function openCatalog(directory: string | undefined, remote?: RemoteStorage, onSpaceChange?: () => void) {
  const root = () => directory ?? failure(503, '请在独立 DSH 配置中设置 management.dataDir。')
  const file = () => join(root(), 'catalog.json')
  async function readLocal(): Promise<State> {
    try {
      const saved = JSON.parse(await readFile(file(), 'utf8')) as State
      if (saved.schemaVersion !== 1 || !Number.isSafeInteger(saved.nextId) ||
        ![saved.templates, saved.models, saved.resources, saved.placements, saved.spaces].every(Array.isArray)) {
        failure(503, '管理目录格式无法识别。')
      }
      return saved
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      return { schemaVersion: 1, nextId: 1_000_000, templates: [], models: [], resources: [], placements: [], spaces: [] }
    }
  }
  const read = async () => await remote?.read() ?? await readLocal()
  function withLocalSnapshot<T>(operationOnState: (state: State) => T | Promise<T>): Promise<T> {
    return serializeFileWrite(file(), async () => operationOnState(await readLocal()))
  }
  async function write<T>(change: (state: State) => T | Promise<T>, changed?: 'space'): Promise<T> {
    const result = await (remote ? remote.write(readLocal, change) : withLocalSnapshot(async state => {
      const value = await change(state)
      await replaceSceneJson(file(), state)
      return value
    }))
    if (changed) onSpaceChange?.()
    return result
  }
  const asset = (token: string) => join(root(), 'assets', token + '.glb')
  const keyOf = (resource: Resource) => resource.objectKey ?? 'managed/' + resource.fileToken + '.glb'
  return {
    read, write, asset, withLocalSnapshot,
    readForBinding: async (transaction: Parameters<RemoteStorage['readForBinding']>[0]) =>
      await remote?.readForBinding(transaction) ?? await readLocal(),
    async publishAsset(resource: Resource, temporary: string) {
      if (remote) await remote.put(temporary, keyOf(resource))
      else await rename(temporary, asset(resource.fileToken))
    },
    async openAsset(resource: Resource) {
      if (remote) return remote.get(keyOf(resource))
      const handle = await open(asset(resource.fileToken))
      return createReadStream('', { fd: handle })
    },
  }
}
export type Catalog = ReturnType<typeof openCatalog>
