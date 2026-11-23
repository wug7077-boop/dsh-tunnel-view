import type { Context } from '@deepseek-ai/cordis'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import type { TunnelLineSnapshots } from './linear-span-query.js'
import { environmentService, type SceneEnvironmentService } from './scene-environment-plugin.js'
import { registerProtectedResource } from './web-resource.js'
import { formalEnvironmentBindings } from './scene-environment-bindings.js'
import { VerificationError } from './scene-baseline.js'
import { locateAnchor, spaceAncestors } from './management/spaces.js'
import type { Catalog, Model, Placement, Resource, State, Vector } from './management/store.js'

type Subject = { id: string; kind: 'segment' | 'component'; parentIds: [] }
type Slot = { id: string; name: string; rect: { x: number; y: number; w: number; h: number }; sortOrder: number
  initial: { templateId: string; subject: Subject | null } }
type Container = { id: string; name: string; revision: number
  definition: { templateKind: string; assetRefs: { tagRefs: { tagIds: number[]; recursive?: boolean }[]
    meshRefs?: { modelId: number; meshPattern: string }[] }
    features: { environment: { presetId: string }; terrainBend?: { presetId: string } } } }
type PlacementInput = { tagId: number; modelId: number; position: Vector; rotation: Vector }
type LegacyRule<T> = { owner: { templateId: string; subject: null }; enabled: boolean; params: T }
type Camera = { name: string; position: Vector; target: Vector }
type Terrain = { enabled: boolean; mode: 'static' | 'altitude'; radius: number; fadeStart: number; fadeEnd: number
  altitude: { enterHeight: number; exitHeight: number } }
type Fixture = { containers: Container[]; layouts: { id: string; name: string; revision: number; config: { slots: Slot[] } }[]
  legacyAssets: PlacementInput[]; cameraRules: LegacyRule<{ presets: Camera[] }>[]; terrainRules: LegacyRule<Terrain>[] }
const fixture: Fixture = JSON.parse(readFileSync(new URL('../fixtures/formal-scene/catalog.json', import.meta.url), 'utf8'))

const environmentContainers = fixture.containers.map(container => ({
  id: container.id, name: container.name.replace('|', '与'), enabled: true,
  presetId: container.definition.features.environment.presetId,
  href: container.id === 'scene-s0' ? '/twin/scene-overview' : '/twin/scene-triple',
}))

type Geometry = { placementId?: number; tagId?: number; modelId: number; versionId: number; assetKey: string; name: string;
  position: Vector; rotation: Vector; transform: Resource['transform']; terrainPattern?: string }
type Asset = { url: string; bytes: number }
const defaultCamera = { position: [1.2, 0.85, 0.45], target: [0, 0, 0] } as const

async function assemble(slot: Slot, state: State, assets: Record<string, Asset>, provider: SceneEnvironmentService | undefined,
  environmentBindings: Map<string, string | null>, lines?: TunnelLineSnapshots) {
  const container = fixture.containers.find(row => row.id === slot.initial.templateId)
  if (!container) throw new VerificationError(503, '布局引用的原场景容器不存在。')
  const { definition } = container
  const subject = slot.initial.subject
  const sources = new Set(definition.assetRefs.tagRefs.flatMap(ref => ref.tagIds))
  const models = new Map(state.models.map(row => [row.id, row]))
  const versions = new Map(state.resources.map(row => [row.id, row]))
  const issues: { modelId?: number; placementId?: number; message: string }[] = []
  const geometries: Geometry[] = []
  const add = (model: Model | undefined, input: PlacementInput, place?: Placement) => {
    const diagnostic = { modelId: input.modelId, placementId: place?.id }
    if (!model) { issues.push({ ...diagnostic, message: '找不到模型。' }); return }
    if (!model.enabled) return
    const version = versions.get(place?.assetVersionId ?? model.currentVersionId ?? 0)
    if (!version?.sha256 || version.uploadToken || version.modelId !== model.id) {
      issues.push({ ...diagnostic, message: '生效模型版本缺少可读取的文件。' }); return
    }
    const terrainPattern = definition.assetRefs.meshRefs?.find(ref => ref.modelId === input.modelId)?.meshPattern
    if (terrainPattern && !version.meshes?.some(mesh => mesh.name.startsWith(terrainPattern))) {
      issues.push({ ...diagnostic, message: '地形资源中缺少网格前缀 ' + terrainPattern + '。' })
    }
    assets[version.sha256] ??= { url: '/twin/api/model-versions/assets/' + version.id, bytes: version.fileSize }
    geometries.push({ ...diagnostic, modelId: model.id, tagId: input.tagId, versionId: version.id, assetKey: version.sha256,
      name: model.name, position: input.position, rotation: input.rotation, transform: version.transform, terrainPattern })
  }
  for (const place of state.placements) {
    if (subject?.kind === 'component' && place.legacyTagId !== Number(subject.id)) continue
    if (place.spaceId === null) continue
    const path = spaceAncestors(state, place.spaceId)
    if (!path.some(row => sources.has(row.id))) continue
    if (subject?.kind === 'segment' && !path.some(row => row.id === Number(subject.id))) continue
    const positioning = await locateAnchor(lines, place, path)
    if (positioning.status !== 'resolved') {
      issues.push({ modelId: place.modelId, placementId: place.id, message: positioning.message })
      continue
    }
    add(models.get(place.modelId), { tagId: place.legacyTagId ?? place.id, modelId: place.modelId,
      position: positioning.position, rotation: positioning.rotation }, place)
  }
  for (const item of fixture.legacyAssets) {
    if (sources.has(item.tagId) && !subject) add(models.get(item.modelId), item)
  }
  if (!geometries.length) issues.push({ message: '当前容器没有可装配的真实模型。' })
  const zone = definition.templateKind === 'full-line' || definition.templateKind === 'single' ? 'overview' : 'detail'
  const boundPreset = environmentBindings.get(container.id)
  let selected
  if (provider && boundPreset) {
    try { selected = await provider.resolve(boundPreset, undefined, zone) }
    catch (error) {
      issues.push({ message: error instanceof VerificationError ? error.message : '无法应用绑定的环境预设。' })
    }
  } else if (boundPreset) issues.push({ message: '环境预设插件未启用。' })
  const cameras = fixture.cameraRules.find(rule => rule.enabled && rule.owner.templateId === container.id)?.params.presets ?? []
  const terrain = fixture.terrainRules.find(rule => rule.enabled && rule.owner.templateId === container.id)?.params
  const modelName = container.name.replace('|', '与')
  return {
    id: randomUUID(), name: slot.name, rect: slot.rect, geometries, issues, subject, cameras, terrain,
    autoFrame: !cameras.length,
    baseline: {
      container: { id: container.id, name: modelName, revision: container.revision }, slot: { id: slot.id, containerId: container.id },
      model: { id: container.id, name: modelName, position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] },
      camera: cameras.find(preset => preset.name === '总览') ?? cameras[0] ?? defaultCamera,
      ...selected, environmentPreset: selected?.identity, environmentView: selected?.view,
    },
  }
}

export function registerFormalScene(ctx: Context, catalog: Catalog, bindingFile?: string) {
  const bindings = formalEnvironmentBindings(environmentContainers, bindingFile)
  ctx.effect(() => registerProtectedResource(ctx, '/twin/api/formal-scene', async request => {
    try {
      const id = new URL(request.url).searchParams.get('layout')
      const layout = fixture.layouts.find(entry => entry.id === id)
      if (!layout) throw new VerificationError(404, '找不到原场景布局。')
      const [state, environment] = await Promise.all([catalog.read(), bindings.read()])
      const byId = new Map(environment.containers.map(row => [row.id, row.presetId]))
      const assets: Record<string, Asset> = {}
      const provider = ctx.get(environmentService) as SceneEnvironmentService | undefined
      const slots = await Promise.all(layout.config.slots.map(slot => assemble(slot, state, assets, provider, byId, ctx.get('tunnelLineSnapshots'))))
      return Response.json({ id, name: layout.name, revision: layout.revision, assets, slots },
        { headers: { 'cache-control': 'no-store' } })
    } catch (error) {
      return Response.json({ error: error instanceof VerificationError ? error.message : '无法装配原场景，请检查模型库。' },
        { status: error instanceof VerificationError ? error.status : 500 })
    }
  }))
  return bindings
}
