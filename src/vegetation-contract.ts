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
  meshPattern: string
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

export interface VegetationView extends VegetationSnapshot {
  provenance: {
    sourceSha256: string
    effectiveSha256: string
    enabledPresetIds: string[]
  }
}

export interface SceneVegetationService {
  /** Both identifiers come from the loaded scene asset. Unknown versions have no bindings. */
  resolve(modelId: number, versionId: number): VegetationView | null
}
