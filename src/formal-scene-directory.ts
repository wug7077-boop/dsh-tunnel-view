import { readFileSync } from 'node:fs'
import type { SceneAssetInput, SceneVector } from './scene-assets-contract.js'

type Subject = { id: string; kind: 'segment' | 'component'; parentIds: [] }
export type Slot = { id: string; name: string; rect: { x: number; y: number; w: number; h: number }; sortOrder: number
  initial: { templateId: string; subject: Subject | null } }
type Container = { id: string; name: string; revision: number
  definition: { templateKind: string; assetRefs: { tagRefs: { tagIds: number[]; recursive?: boolean }[]
    meshRefs?: { modelId: number; meshPattern: string }[] }
    features: { environment: { presetId: string }; terrainBend?: { presetId: string } } } }
type LegacyRule<T> = { owner: { templateId: string; subject: null }; enabled: boolean; params: T }
type Camera = { name: string; position: SceneVector; target: SceneVector }
type Terrain = { enabled: boolean; mode: 'static' | 'altitude'; radius: number; fadeStart: number; fadeEnd: number
  altitude: { enterHeight: number; exitHeight: number } }
type Fixture = { containers: Container[]; layouts: { id: string; name: string; revision: number; config: { slots: Slot[] } }[]
  legacyAssets: SceneAssetInput[]; cameraRules: LegacyRule<{ presets: Camera[] }>[]; terrainRules: LegacyRule<Terrain>[] }
export const fixture: Fixture = JSON.parse(readFileSync(new URL('../fixtures/formal-scene/catalog.json', import.meta.url), 'utf8'))

export const environmentContainers = fixture.containers.map(container => ({
  id: container.id, name: container.name.replace('|', '与'), enabled: true,
  presetId: container.definition.features.environment.presetId,
  href: container.id === 'scene-s0' ? '/twin/scene-overview' : '/twin/scene-triple',
}))
