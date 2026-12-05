export const sceneAssetsService = 'tunnelSceneAssets'

export type SceneVector = [number, number, number]
export interface SceneAssetInput {
  tagId: number
  modelId: number
  position: SceneVector
  rotation: SceneVector
  /** `tagId` 是旧运行时定位所用的最具体标签；模型同时挂在容器引用的祖先标签下时，记自根到直接父级的旧空间链（不含自身）。 */
  legacySpacePath?: number[]
}

/** 容器的资产选择：沿用原场景范围或改选空间节点，再叠加排除与追加规则；各数组都是不重复的正整数编号。 */
export interface ContainerAssetSelection {
  usesOriginal: boolean
  spaceIds: number[]
  excludeSpaceIds: number[]
  excludeModelIds: number[]
  excludePlacementIds: number[]
  includeModelIds: number[]
  includePlacementIds: number[]
}

/** 微调规则：先从空间命中的摆放里依次扣除排除项，再并入追加项，按摆放编号去重。 */
export type AssetSelectionRules = Pick<ContainerAssetSelection, 'excludeSpaceIds' | 'excludeModelIds' | 'excludePlacementIds' |
  'includeModelIds' | 'includePlacementIds'>

export interface SceneAssetQuery {
  spaceIds: number[]
  requiredAncestorId?: number
  legacyComponentId?: number
  reportMissingSpaces?: boolean
  legacyAssets: SceneAssetInput[]
  /** 微调规则，省略的数组按空处理。 */
  rules?: AssetSelectionRules
}

export interface SceneAsset {
  placementId?: number
  metaModelId?: number
  isDecorative?: boolean
  spaceId?: number
  tagId: number
  modelId: number
  versionId: number
  assetKey: string
  url: string
  bytes: number
  name: string
  position: SceneVector
  rotation: SceneVector
  transform: { upAxis: string; forwardAxis: string; scale: number; offset?: SceneVector }
  vegetationBound?: boolean
  vegetationEnabled?: boolean
}

export interface ModuleSnapshot {
  metaModelId: number
  published: { modelId: number; versionId: number; sha256: string; primitives: (PublishedScenePrimitive & { meshPath: string })[] } | null
  modules: { moduleKey: string; meshPaths: string[]; pivot: SceneVector | null; axis: SceneVector | null; revision: number; resourceVersionId: number | null }[]
}
export interface SceneAssets {
  readModuleSnapshots?(metaModelIds: readonly number[]): Promise<ModuleSnapshot[]>
  listSpaces(): Promise<{ id: number; name: string; parentId: number | null }[]>
  resolve(queries: SceneAssetQuery[]): Promise<{
    assets: SceneAsset[]
    issues: { modelId?: number; placementId?: number; message: string }[]
    /** 与 assets 同一轮解析得到的模型清单摘要；较早的实现可以不提供。 */
    models?: ResolvedModelSummary[]
  }[]>
  /** Optional inventory of confirmed, currently published management GLBs. */
  listPublishedModels?(): Promise<PublishedSceneModel[]>
  /** Lightweight model and meta-model identities, including entries without a published GLB or placement. */
  listModelDirectory?(): Promise<SceneModelDirectory>
  /** 全部摆放的轻量目录，含尚未摆放的条目；容器页据此挑选要排除或追加的摆放。 */
  listPlacements?(): Promise<ScenePlacementDirectory[]>
}

/** 清单里的一行：同一模型同一版本进入场景的全部实例，按首次出现的顺序排列。 */
export interface ResolvedModelSummary {
  modelId: number
  modelName: string
  versionId: number
  placementCount: number
  placementIds: number[]
  spaceIds: number[]
  isDecorative: boolean
  source: 'space' | 'included' | 'mixed'
  /** 来自原场景目录、没有摆放编号的历史资产实例数。 */
  legacyCount?: number
  vegetationBound?: boolean
}

export interface ScenePlacementDirectory {
  metaModelId?: number
  id: number
  name: string
  modelId: number
  spaceId: number | null
  /** 是否已设置定位锚点；未摆放的摆放不会被定位，只会出现在诊断里。 */
  placed: boolean
}

export interface SceneModelDirectory {
  models: { id: number; name: string }[]
  metaModels: { id: number; name: string; isDecorative: boolean }[]
}

export interface PublishedScenePrimitive {
  assetMeshId?: number
  name: string
  glbNodePath: string
  gltfNodeIndex: number
  gltfMeshIndex: number
  primitiveIndex: number
  vertexCount: number
  triangleCount: number
}

export interface PublishedSceneModel {
  modelId: number
  modelName: string
  versionId: number
  version: string
  sha256: string
  filePath: string
  fileSize: number
  /** Protected same-origin URL served by the management asset handler. */
  glbUrl: string
  meshes: PublishedScenePrimitive[]
}

// 资产与空间插件提供；正式大屏、植被等消费方按需读取，未装配时为 undefined。
declare module '@deepseek-ai/cordis' {
  interface Context {
    tunnelSceneAssets: SceneAssets
  }
}
