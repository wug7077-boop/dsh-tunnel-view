import type { SceneBaseline, SceneEnvironmentView, ScenePreset } from './scene-baseline.js'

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

export interface SceneEnvironmentService {
  list(): Promise<EnvironmentPresetDirectory>
  listOriginals(): Promise<EnvironmentPresetDirectory & { editable: boolean }>
  readOriginal(id: string, zone?: string, theme?: string): Promise<OriginalPreset>
  saveOriginal(input: Record<string, unknown>): Promise<ScenePreset>
  deleteOriginal(id: string, revision: unknown, references: () => Promise<{ id: string; name: string }[]>): Promise<{ id: string }>
  resolve(id?: unknown, revision?: unknown, zone?: unknown, theme?: unknown,
    override?: Record<string, unknown>): Promise<EnvironmentSettings & { identity: ScenePreset; view: SceneEnvironmentView }>
  readAudio(biome: string | null): Promise<Uint8Array<ArrayBufferLike>>
}
