import type { SceneBaseline, SceneEnvironmentView, ScenePreset } from './scene-types.js'

export const environmentService = 'tunnelSceneEnvironment'

type EnvironmentSettings = Pick<SceneBaseline,
  'lighting' | 'background' | 'shadow' | 'fog' | 'sky' | 'vignette' | 'ambience' | 'cloud' | 'wind'
>

interface EnvironmentPresetDirectory {
  defaultId: string
  presets: ScenePreset[]
}

interface OriginalPreset extends ScenePreset {
  original: Record<string, unknown>
  resolved: EnvironmentSettings
  view: SceneEnvironmentView
  isDefault: boolean
}

/** 一个场景容器当前引用的环境预设，以及它所在目录的修订和可写状态。 */
export interface PresetBinding {
  zone?: SceneEnvironmentView['zone']
  generation?: string
  id: string
  name: string
  enabled: boolean
  presetId: string | null
  revision: number
  editable: boolean
  href?: string
}

/** 容器引用及其来源目录；`kind` 与提供方的 `id` 一致，例如 formal、stage。 */
export interface PresetReference extends PresetBinding {
  kind: string
}

/** 一份场景容器目录。在线目录可以保存绑定，停用插件留下的离线目录只读。 */
export interface StageReferenceSource { catalogFile: string; editableCatalogFile?: string }

export interface PresetReferenceProvider {
  catalogSource?: StageReferenceSource
  id: string
  /** 同 `id` 的在线目录在线时以在线的为准，离线目录只参与引用检查。 */
  offline?: boolean
  listBindings(): Promise<PresetBinding[]>
  saveBinding?(containerId: string, presetId: string | null, expectRevision: unknown): Promise<void>
}

export interface FormalBindingSeed {
  revision: number
  containers: {
    id: string; generation?: string; legacyEnvironment?: boolean; presetId: string | null
    historicalOverride?: { generation: string; presetId: string | null }
  }[]
}

export interface SceneEnvironmentService {
  list(): Promise<EnvironmentPresetDirectory>
  listOriginals(): Promise<EnvironmentPresetDirectory & { editable: boolean }>
  readOriginal(id: string, zone?: string, theme?: string): Promise<OriginalPreset>
  saveOriginal(input: Record<string, unknown>): Promise<ScenePreset>
  formalImportComplete(): Promise<boolean>
  importFormalBindings(seed: (preferredFile?: string, defaultCatalogFile?: string) => Promise<FormalBindingSeed>): Promise<void>
  formalBindings(): Promise<{ id: string; presetId: string; revision: number; enabled: boolean }[]>
  readFormalSnapshot(): Promise<{ revision: number; bindings: { id: string; generation?: string; presetId: string; enabled: boolean }[] }>
  saveFormalBinding(id: string, presetId: string | null, expected: unknown): Promise<void>
  registerStageSource(source: StageReferenceSource, offline?: boolean): Promise<void>
  withStageWrite<T>(source: StageReferenceSource, presetId: unknown, operation: () => Promise<T>): Promise<T>
  cleanupOrphanBindings(): Promise<void>
  orphanBindings(): Promise<PresetReference[]>
  cleanupContainerBinding(containerId: string): Promise<void>
  /** 仍被任何已登记目录的容器引用的预设不能删除。 */
  deleteOriginal(id: string, revision: unknown): Promise<{ id: string }>
  resolve(id?: unknown, revision?: unknown, zone?: unknown, theme?: unknown,
    override?: Record<string, unknown>): Promise<EnvironmentSettings & { identity: ScenePreset; view: SceneEnvironmentView }>
  readAudio(biome: string | null): Promise<Uint8Array<ArrayBufferLike>>
  /** 登记一份容器目录，返回的函数用于注销；目录所属插件停用时随之调用。 */
  registerReferenceProvider(provider: PresetReferenceProvider): () => void
  /** 在线容器目录的当前绑定。 */
  listBindings(): Promise<PresetReference[]>
  /** 全部容器对预设的引用，含停用插件留下的离线只读目录；传入 `presetId` 时只列引用它的容器。 */
  listReferences(presetId?: string): Promise<PresetReference[]>
  /** 把容器改为引用指定预设；该目录不在线或只读时抛出领域错误。 */
  saveBinding(kind: string, containerId: string, presetId: string | null, expectRevision: unknown, enabled?: boolean): Promise<void>
}

// 环境插件提供；正式场景、验证与预设管理按需读取，未装配时为 undefined。
declare module '@deepseek-ai/cordis' {
  interface Context {
    tunnelSceneEnvironment: SceneEnvironmentService
  }
}
