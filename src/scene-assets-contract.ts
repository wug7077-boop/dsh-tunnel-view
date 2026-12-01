export const sceneAssetsService = 'tunnelSceneAssets'

export type SceneVector = [number, number, number]
export interface SceneAssetInput {
  tagId: number
  modelId: number
  position: SceneVector
  rotation: SceneVector
}

export interface SceneAssetQuery {
  spaceIds: number[]
  requiredAncestorId?: number
  legacyComponentId?: number
  reportMissingSpaces?: boolean
  legacyAssets: SceneAssetInput[]
  meshPrefixes: { modelId: number; meshPattern: string }[]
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
  terrainPattern?: string
  vegetationBound?: boolean
  vegetationEnabled?: boolean
}

export interface SceneAssets {
  listSpaces(): Promise<{ id: number; name: string; parentId: number | null }[]>
  resolve(queries: SceneAssetQuery[]): Promise<{
    assets: SceneAsset[]
    issues: { modelId?: number; placementId?: number; message: string }[]
  }[]>
  /** Optional inventory of confirmed, currently published management GLBs. */
  listPublishedModels?(): Promise<PublishedSceneModel[]>
  /** Lightweight model and meta-model identities, including entries without a published GLB or placement. */
  listModelDirectory?(): Promise<SceneModelDirectory>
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
