export const vegetationService = 'tunnelSceneVegetation'
export const vegetationPath = '/twin/api/vegetation'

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

export interface SceneVegetationService {
  hasBindings(modelId: number, versionId: number): boolean
  /** Both identifiers come from the loaded scene asset. Unknown versions have no bindings. */
  resolve(modelId: number, versionId: number): VegetationView | null
}

// 植被插件提供；正式大屏与植被管理按需读取，未装配时为 undefined。
declare module '@deepseek-ai/cordis' {
  interface Context {
    tunnelSceneVegetation: SceneVegetationService
  }
}
