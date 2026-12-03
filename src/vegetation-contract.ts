export const vegetationService = 'tunnelSceneVegetation'
export const vegetationPath = '/twin/api/vegetation'

export type VegetationAssetSource = 'assets' | 'terrain'

export function isVegetationAssetSource(value: unknown): value is VegetationAssetSource {
  return value === 'assets' || value === 'terrain'
}

export function vegetationModelKey({ assetSource = 'assets', modelId, versionId }: Pick<
  VegetationSnapshot, 'assetSource' | 'modelId' | 'versionId'
>): string {
  return `${assetSource}:${modelId}/${versionId}`
}

export interface VegetationMesh {
  meshNodeId: number
  name: string
  glbNodePath: string
  gltfNodeIndex: number
  gltfMeshIndex: number
  primitiveIndex: number
  vertexCount: number
  triangleCount: number
  materialPresetId: string | null
  bindingSource: string
  /** Effective SeedThree binding. Null also covers other material domains. */
  presetId: string | null
}

export interface VegetationPreset {
  id: string
  name: string
  isBuiltin: boolean
  createdAt: string
  config: Record<string, unknown> & {
    enabled: boolean
    trees: Record<string, unknown> & {
      enabled: boolean
      seed: number
      species: string
      placement: Record<string, unknown> & { minDist: number; maxDist: number }
    }
  }
}

export interface VegetationSnapshot {
  schemaVersion: 1
  source: 'legacy-http'
  containerId: string
  containerRevision: number
  meshPattern?: string
  /** Snapshots written before terrain had its own model directory belong to the asset library. */
  assetSource?: VegetationAssetSource
  modelId: number
  modelName: string
  versionId: number
  version: string
  filePath: string
  fileSize: number
  sha256: string
  meshes: VegetationMesh[]
  presets: VegetationPreset[]
}

/** Stored once for each container. HTTP and resolve still return one model version. */
export interface VegetationCatalog {
  schemaVersion: 2
  source: 'legacy-http'
  containerId: string
  containerRevision: number
  assetRefs: Record<string, unknown>
  placements: {
    modelId: number
    versionId: number
    tagId: number
    positioning: Record<string, unknown>
  }[]
  presets: VegetationPreset[]
  models: Omit<VegetationSnapshot, 'schemaVersion' | 'source' | 'containerId' | 'containerRevision' | 'presets'>[]
}

export interface VegetationView extends VegetationSnapshot {
  provenance: {
    sourceSha256: string
    effectiveSha256: string
    enabledPresetIds: string[]
    /** Hashes of the complete v2 file and its acceptance overlay, including placement evidence. */
    catalogSourceSha256?: string
    catalogEffectiveSha256?: string
  }
}

export interface VegetationInstance {
  id: string
  name: string
  revision: number
  createdAt: string
  updatedAt: string
}

export interface VegetationContainerBinding {
  containerId: string
  instanceId: string
  enabled: boolean
  revision: number
  updatedAt: string
  containerGeneration: string | null
}

export interface SceneVegetationService {
  hasBindings(modelId: number, versionId: number, assetSource?: VegetationAssetSource, instanceId?: string): Promise<boolean>
  resolve(modelId: number, versionId: number, assetSource?: VegetationAssetSource, instanceId?: string): Promise<VegetationView | null>
  hasBindingsForContainer(containerId: string, modelId: number, versionId: number, assetSource?: VegetationAssetSource, containerGeneration?: string): Promise<boolean>
  resolveForContainer(containerId: string, modelId: number, versionId: number, assetSource?: VegetationAssetSource, containerGeneration?: string): Promise<VegetationView | null>
  hasTerrainBindings(modelId: number): Promise<boolean>
}

// 植被插件提供；正式大屏与植被管理按需读取，未装配时为 undefined。
declare module '@deepseek-ai/cordis' {
  interface Context {
    tunnelSceneVegetation: SceneVegetationService
  }
}
