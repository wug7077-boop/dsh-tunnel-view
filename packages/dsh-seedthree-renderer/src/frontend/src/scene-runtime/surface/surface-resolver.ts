import { normalizeSeedthreePresetConfig, type SeedthreePresetRecord, type SeedthreeSurfaceCoordinationConfig } from '../../shared/types/seedthree-config'

export interface SurfacePreset {
  id: string
  name: string
  type: string
  config: Record<string, unknown>
}
export interface SurfaceResolution { preset: SurfacePreset; source: 'binding' | 'seedthree' }
export type EffectiveSurfaceResolution =
  | { kind: 'original' }
  | { kind: 'preset'; surface: SurfaceResolution }
  | { kind: 'coordination'; presetId: string; config: SeedthreeSurfaceCoordinationConfig; base: SurfaceResolution | null }

/** The host resolves primitive bindings; this boundary consumes its resolved preset snapshot. */
export function resolveEffectiveSurface(opts: {
  presetId: string | null
  surfacePreset: SurfacePreset | null
  config: unknown
}): EffectiveSurfaceResolution {
  const config = normalizeSeedthreePresetConfig(opts.config)
  const base = opts.surfacePreset && opts.surfacePreset.id === config.surface.presetId
    ? { preset: opts.surfacePreset, source: 'seedthree' as const }
    : null
  if (opts.presetId) {
    const surface = config.surfaceCoordination
    if (config.enabled && surface.enabled && surface.mode !== 'original') {
      return { kind: 'coordination', presetId: opts.presetId, config: surface, base }
    }
  }
  return base ? { kind: 'preset', surface: base } : { kind: 'original' }
}
