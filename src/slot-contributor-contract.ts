import type { SceneAsset } from './scene-assets-contract.js'

export const sceneSlotContributorService = 'tunnelSceneSlotContributors'
export type SlotReloadMode = 'hot-update' | 'rebuild-slot'

export interface SceneSlotContainerInfo {
  id: string
  generation: string
  templateKind: string
}
export interface SceneSlotResolveContext {
  layoutId?: string
  placementIds?(containerId: string): Promise<ReadonlySet<number>>
  containers: ReadonlyMap<string, SceneSlotContainerInfo>
}
export type SlotGeometry = Omit<SceneAsset, 'url' | 'bytes' | 'tagId'> & {
  tagId?: number
  assetSource?: string
  meshPattern?: string
}

export interface SceneSlotContribution {
  data?: unknown
  /** The module exports createModelExtension(data, requestLayoutRefresh) for formal placement updates. */
  modelExtension?: true
  extensionModuleUrl?: string | null
  assets?: Record<string, Pick<SceneAsset, 'url' | 'bytes'>>
  geometries?: SlotGeometry[]
  issues?: { modelId?: number; placementId?: number; message: string }[]
  baseline?: Record<string, unknown>
}
export interface SceneSlotLayoutContribution {
  layoutState?: unknown
  byContainer: Record<string, SceneSlotContribution>
}
export interface SceneSlotContributor {
  key: string
  reloadMode: SlotReloadMode
  broadcastChannel?: string
  resolveForLayout(containerIds: readonly string[], context?: SceneSlotResolveContext): Promise<SceneSlotLayoutContribution>
}
export interface SceneSlotContributorRegistry {
  register(contributor: SceneSlotContributor): () => void
  list(): readonly SceneSlotContributor[]
}
declare module '@deepseek-ai/cordis' {
  interface Context {
    [sceneSlotContributorService]: SceneSlotContributorRegistry
  }
}
