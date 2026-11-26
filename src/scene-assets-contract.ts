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
}
