import type { PublishedSceneModel } from './scene-assets-contract.js'

export const terrainService = 'tunnelTerrain'
export const terrainApiPath = '/twin/api/terrain'
export const terrainExtensionModuleUrl = '/twin/terrain/assets/viewport-extension.js'
export const terrainConfigPanelModuleUrl = '/twin/terrain/assets/config-panel.js'

export const terrainContainerPanelModuleUrl = '/twin/terrain/assets/container-panel.js'

export interface TerrainBendConfig {
  enabled: boolean
  bendStart: number
  radius: number
  fadeStart: number
  fadeEnd: number
}

export interface ResolvedContainerTerrain {
  containerId: string
  revision: number
  extensionModuleUrl: string
  bend: TerrainBendConfig
  asset: {
    terrainModelId: number
    terrainVersionId: number
    name: string
    assetKey: string
    url: string
    bytes: number
    position: [number, number, number]
    rotation: [number, number, number]
    transform: { upAxis: string; forwardAxis: string; scale: number; offset?: [number, number, number] }
    meshPattern?: string
  }
}

/** Published terrain uses the same primitive identity fields as published scene assets. IDs belong to the terrain store. */
export type PublishedTerrainModel = PublishedSceneModel

export interface TerrainReferenceGuard {
  id: string
  hasReferences(terrainModelId: number): Promise<string | null>
  /** 删除历史版本前按已上传版本核对；未提供时沿用模型级的 hasReferences。 */
  hasVersionReferences?(terrainModelId: number, versionId: number): Promise<string | null>
}

export interface SceneTerrainService {
  resolveForContainer(containerId: string): Promise<ResolvedContainerTerrain | null>
  listPublishedModels(): Promise<PublishedTerrainModel[]>
  /** Serialize external reference validation and commit with deletion of the same model. */
  withModelReferenceFence<T>(modelId: number, operation: (models: PublishedTerrainModel[]) => Promise<T>): Promise<T>
  registerReferenceGuard(guard: TerrainReferenceGuard): () => void
}

declare module '@deepseek-ai/cordis' {
  interface Context { tunnelTerrain: SceneTerrainService }
}
