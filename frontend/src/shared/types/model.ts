import type { ModelTransform } from './scene-config'
import type { Tag } from './tag'

/** 标签赋值的来源与并发条件；legacy 的 directTagIds=null 表示来源未知。 */
export type ModelTagAssignment =
  | {
      mode: 'direct-v2'
      directTagIds: number[]
      revision: number
      treeRevision: string
      issues?: Array<{ code: string; modelId?: number; reason: string }>
    }
  | {
      mode: 'legacy-unknown'
      directTagIds: null
      revision: number
      treeRevision: string
      issues?: Array<{ code: string; modelId?: number; reason: string }>
    }
  | {
      mode: 'instance-managed'
      directTagIds: number[]
      revision: number
      treeRevision: string
      issues?: Array<{ code: string; modelId?: number; reason: string }>
    }

export interface Model {
  id: number
  name: string
  enabled?: boolean
  createdAt: string
  versionCount?: number
  tags?: { tag: Tag }[]
  /** 服务端兼容读面缺省时按 legacy-unknown 处理，不从旧有效标签推断 direct。 */
  tagAssignment?: ModelTagAssignment
  currentVersion?: ModelVersion | null
  versions?: ModelVersion[]
  _metaModelInfo?: {
    metaModelId: number
    metaModelName: string
    instanceTagName: string
    version: string
    instanceId: number
    tagId: number
  } | null
  /** 是否实例模型（列表接口提供；详情接口以 _metaModelInfo 非空为准） */
  isInstance?: boolean
}

export interface ModelVersion {
  id: number
  modelId: number
  version: string
  filePath: string
  fileSize: number
  sha256?: string
  lodLevel: number
  chainageStart: number | null
  chainageEnd: number | null
  isCurrent: boolean
  notes: string
  createdAt: string
  modelTransform?: ModelTransform | null
  tags?: { tag: Tag }[]
  /** 部分旧版本目录读面尚未提供时允许缺省。 */
  tagAssignment?: ModelTagAssignment
  tagSnapshots?: { tagId: number; tagName: string }[]
}

export type SpaceNodeType = 'route' | 'bore' | 'section' | 'segment' | 'position'

export interface SpaceNode {
  id: number
  modelVersionId?: number | null
  parentId: number | null
  type: SpaceNodeType
  name: string
  chainageStart: number | null
  chainageEnd: number | null
  offsetX: number | null
  offsetY: number | null
  offsetZ: number | null
  centerlineAxis: string | null
  sortOrder: number
  chainageInterval?: [number, number]
  chainageMarks?: number[]
  cameraPreset?: {
    enabled: boolean
    position: [number, number, number]
    target: [number, number, number]
  }
  children?: SpaceNode[]
}

export interface MeshMaterialBinding {
  id: number
  /** 归属模型 id（模型级真相源，Mesh 域 M3）；服务端 wire 即此键，值不是版本 id */
  modelId: number
  meshNodeId: number | null
  groupId: number | null
  presetId: string
  priority: number
}

export interface MeshNode {
  id: number
  name: string
  nodePath: string
  meshIndex: number
  vertexCount: number
  triangleCount: number
  originalMatName: string | null
  boundsMin: number[] | null
  boundsMax: number[] | null
  worldMatrix: number[] | null
  isVisible: boolean
  isPickable: boolean
  hoverEnabled: boolean
  hoverPresetId: string | null
  sortOrder: number
  groups: { id: number; name: string; color: string }[]
  bindings?: MeshMaterialBinding[]
}

export interface MeshGroup {
  id: number
  /** 归属模型 id（模型级真相源，Mesh 域 M3）；服务端 wire 即此键，值不是版本 id */
  modelId: number
  name: string
  color: string
  sortOrder: number
  items?: { meshNode: MeshNode }[]
}

export interface MeshMaterialResult {
  meshNodeId: number
  meshName: string
  presetId: string | null
  source: 'direct' | 'group' | 'default'
  isVisible: boolean
  isPickable: boolean
  hoverEnabled: boolean
  hoverPresetId: string | null
}

export interface ModelMetadata {
  boundingBox: {
    size: number[]
    center: number[]
    min: number[]
    max: number[]
  }
  modelAxis: string
  nodeCount: number
  meshCount: number
  materialCount: number
  namedNodeCount: number
  fileSize: number
}

/** GLB 动画片段目录条目（`ModelVersion.clips` 快照行的公开形态；R2 AN-C01） */
export interface ClipCatalogEntry {
  /** glTF `animations[]` 下标——匿名片段标识与同名消歧键 */
  index: number
  /** glTF 原名；匿名（缺省/空字符串）⇒ null */
  name: string | null
  /** 加载侧片段名（three.js GLTFLoader 兜底口径 `animation_<index>`）；clipName 匹配键 */
  resolvedName: string
  /** 时长（秒）；JSON 段取不到 ⇒ null */
  duration: number | null
}

/** 版本片段目录读面回执（GET /models/versions/:id/clips；R2 AN-C01） */
export interface ModelVersionClips {
  modelVersionId: number
  modelId: number
  version: string
  /**
   * true = 已提取（`clips` 权威，可为空数组 = 确无片段）；
   * false = 未提取（旧行/提取链未跑到）——**不猜**，前端不得据此宣称「不含动画」。
   */
  extracted: boolean
  clips: ClipCatalogEntry[]
}
