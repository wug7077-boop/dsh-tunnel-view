import type { Context } from '@deepseek-ai/cordis'
import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { environmentService, type SceneEnvironmentService } from './scene-environment-contract.js'
import { readInput, registerProtectedHandler, registerProtectedResource } from './web-resource.js'
import { sceneSpaceBindings } from './scene-space-bindings.js'
import { formalEnvironmentBindings } from './scene-environment-bindings.js'
import { VerificationError } from './scene-baseline.js'
import { sceneAssetsService, type SceneAssetInput, type SceneAssetQuery, type SceneAssets, type SceneVector } from './scene-assets-contract.js'

type Subject = { id: string; kind: 'segment' | 'component'; parentIds: [] }
type Slot = { id: string; name: string; rect: { x: number; y: number; w: number; h: number }; sortOrder: number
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
const fixture: Fixture = JSON.parse(readFileSync(new URL('../fixtures/formal-scene/catalog.json', import.meta.url), 'utf8'))

const environmentContainers = fixture.containers.map(container => ({
  id: container.id, name: container.name.replace('|', '与'), enabled: true,
  presetId: container.definition.features.environment.presetId,
  href: container.id === 'scene-s0' ? '/twin/scene-overview' : '/twin/scene-triple',
}))

type Asset = { url: string; bytes: number }
const defaultCamera = { position: [1.2, 0.85, 0.45], target: [0, 0, 0] } as const

function selectSlot(slot: Slot, spaceOverrides: Record<string, number[]>) {
  const container = fixture.containers.find(row => row.id === slot.initial.templateId)
  if (!container) throw new VerificationError(503, '布局引用的原场景容器不存在。')
  const selectedSpaces = spaceOverrides[container.id]
  const subject = selectedSpaces ? null : slot.initial.subject
  const originalSources = container.definition.assetRefs.tagRefs.flatMap(ref => ref.tagIds)
  const meshPrefixes = container.definition.assetRefs.meshRefs ?? []
  const terrainModels = new Set(meshPrefixes.map(ref => ref.modelId))
  const query: SceneAssetQuery = {
    spaceIds: selectedSpaces ?? originalSources,
    reportMissingSpaces: Boolean(selectedSpaces),
    requiredAncestorId: subject?.kind === 'segment' ? Number(subject.id) : undefined,
    legacyComponentId: subject?.kind === 'component' ? Number(subject.id) : undefined,
    legacyAssets: slot.initial.subject ? [] : fixture.legacyAssets.filter(item =>
      originalSources.includes(item.tagId) && (!selectedSpaces || terrainModels.has(item.modelId))),
    meshPrefixes,
  }
  return { slot, container, subject, query }
}

async function assemble(selection: ReturnType<typeof selectSlot>, resolved: Awaited<ReturnType<SceneAssets['resolve']>>[number],
  assets: Record<string, Asset>, provider: SceneEnvironmentService | undefined, environmentBindings: Map<string, string | null>) {
  const { slot, container, subject } = selection
  const { definition } = container
  const { issues } = resolved
  const geometries = resolved.assets.map(({ url, bytes, ...geometry }) => {
    assets[geometry.assetKey] ??= { url, bytes }
    return geometry
  })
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

export function registerFormalScene(ctx: Context, bindingFile?: string, spaceFile?: string) {
  const catalog = () => {
    const service = ctx.get(sceneAssetsService) as SceneAssets | undefined
    if (!service) throw new VerificationError(503, '当前实例未启用资产与空间插件。')
    return service
  }
  const bindings = formalEnvironmentBindings(environmentContainers, bindingFile)
  const spaces = sceneSpaceBindings(environmentContainers.map(row => row.id), spaceFile)
  ctx.effect(() => registerProtectedHandler(ctx, '/twin/api/formal-scene/containers', async (req, res) => {
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    try {
      if (req.method === 'POST') {
        const input = await readInput(req, 16 * 1024)
        const saved = await spaces.save(input.id, input.spaceIds, input.expectRevision, async () =>
          new Set((await catalog().listSpaces()).map(space => space.id)))
        res.end(JSON.stringify({ revision: saved.revision }))
        return
      }
      if (req.method !== 'GET') throw new VerificationError(405, '此接口只支持读取或保存空间绑定。')
      const [directory, environment, spaceSettings] = await Promise.all([catalog().listSpaces(), bindings.read(), spaces.read()])
      const availableIds = new Set(directory.map(space => space.id))
      const containers = environment.containers.map(row => {
        const definition = fixture.containers.find(container => container.id === row.id)!.definition
        const subject = fixture.layouts.flatMap(layout => layout.config.slots)
          .find(slot => slot.initial.templateId === row.id)?.initial.subject
        const defaultIds = subject?.kind === 'segment' ? [Number(subject.id)] :
          definition.assetRefs.tagRefs.flatMap(ref => ref.tagIds)
        const defaultSpaceIds = defaultIds.filter(id => availableIds.has(id))
        return { ...row, defaultSpaceIds, spaceIds: spaceSettings.byContainer[row.id] ?? defaultSpaceIds,
          usesOriginal: !Object.hasOwn(spaceSettings.byContainer, row.id) }
      })
      res.end(JSON.stringify({ revision: spaceSettings.revision, editable: spaces.editable, containers,
        spaces: directory }))
    } catch (error) {
      res.statusCode = error instanceof VerificationError ? error.status : 500
      res.end(JSON.stringify({ error: error instanceof VerificationError ? error.message : '读取或保存空间绑定失败。' }))
    }
  }))
  ctx.effect(() => registerProtectedResource(ctx, '/twin/api/formal-scene', async request => {
    try {
      const id = new URL(request.url).searchParams.get('layout')
      const layout = fixture.layouts.find(entry => entry.id === id)
      if (!layout) throw new VerificationError(404, '找不到原场景布局。')
      const [environment, spaceSettings] = await Promise.all([bindings.read(), spaces.read()])
      const byId = new Map(environment.containers.map(row => [row.id, row.presetId]))
      const assets: Record<string, Asset> = {}
      const provider = ctx.get(environmentService) as SceneEnvironmentService | undefined
      const selection = layout.config.slots.map(slot => selectSlot(slot, spaceSettings.byContainer))
      const resolved = await catalog().resolve(selection.map(row => row.query))
      const slots = await Promise.all(selection.map((row, index) => assemble(row, resolved[index], assets, provider, byId)))
      return Response.json({ id, name: layout.name, revision: layout.revision, assets, slots },
        { headers: { 'cache-control': 'no-store' } })
    } catch (error) {
      return Response.json({ error: error instanceof VerificationError ? error.message : '无法装配原场景，请检查模型库。' },
        { status: error instanceof VerificationError ? error.status : 500 })
    }
  }))
  return bindings
}
