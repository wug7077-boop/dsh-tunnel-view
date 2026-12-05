import { bindCoverSun } from './cover-sun'
import { watchFirstDraws } from './draw-witness'
import { createWindUniforms } from './webgl-wind'
import * as THREE from 'three'
import type { SeedthreeMountainFogConfig } from '../../shared/types/seedthree-mountain-config'
import { publishMountainFog, setMountainFogViewportSun } from '../components/mountain-fog'
import { normalizeSeedthreePresetConfig, resolveFarCardFadeWindow, resolveSeedthreeOuterRingBoundary } from '../../shared/types/seedthree-config'
import { createTerrainSamplers, measureTerrainExtent } from '../forest/terrain'
import { bindGpuResourceOwner } from '../rendering/resourceOwners/gpu-asset-owner'
import {
  acquireFarCardBucketSource, acquireReferenceOuterRingForest, acquireSeedthreeExemplar,
  getTreeCardLayout, chunkCellForSlotCount, degradeSeedthreeMaterials, farCardUsedBytes, generateSlotsPoisson,
  outerRingUsedBytesOf, ownedSharedSeedGpuBuffers, partitionAreaForElements, partitionSlots,
  releaseSeedthreeExemplar, resampleTreeSlotNormals, sampleTreeSlotNormals,
  seedthreeExemplarCacheKey, shouldLoadLeafVariant, type CanopySunFrame, type TreeCardSet,
} from './engine'
import { SeedthreeElementStreamer } from './elements'
import { registerFarCardLightingOverride } from './far-cards/material'
import { setHostFarShadow, type HostFarShadowSnapshot } from './far-cards/host-far-shadow'
import { registerNearSourceColorAdjust } from './far-cards/near-source-material'
import { screenLodCameraFrom } from './far-cards/screen-lod'
import { referenceOuterRingSourceSpec, REFERENCE_OUTER_RING_VARIANT_COUNT } from './canopy/reference-source'
import { dividePlanting } from './placement'
import { SeedthreeStreamer, type SeedthreeTreeShadowPolicy } from './streamer'
import { NEUTRAL_SEEDTHREE_WIND, runWithSeedthreeWindScope, seedthreeWindFor } from './wind-scope'
import { resolveEffectiveSurface, type SurfacePreset } from '../surface/surface-resolver'
import { createSurfaceCoordinationMaterial, disposeSurfaceCoordinationMaterial } from '../surface/surface-coordination'
import { attachSurfaceOutline, createSurfacePresetMaterial } from '../surface/presets'
import { buildGroundTerrainMaterial, disposeGroundTerrainMaterial } from '../surface/ground-terrain'
import { normalizeGroundTerrainConfig } from '../surface/ground-config'
import { getSurfaceContactField, retainSurfaceContactField } from '../surface/surface-contact'
import { deriveSurfaceLeafColors, retainSurfaceLeafColors } from '../surface/surface-leaf-color'
import { SPECIES } from '../../../../vendor/seedthree/src/species/index.js'

export { registerSceneEnvironment } from '../environment/registry'
export { runWithSeedthreeWindScope, seedthreeWindFor }
export { prioritizeSeedthreeBindings } from './load-priority'
export { tagSeedthreePrimitives, resolveSeedthreeBindings } from './bindings'

type ViewportFog = (SeedthreeMountainFogConfig & { mode: 'mountain'; color: string }) | { mode: 'linear' }

/** Update the uniforms shared by this viewport's tree materials, including cards compiled later. */
export function setSeedthreeMountainFog(renderer: THREE.WebGLRenderer, fog?: ViewportFog | null, sun?: CanopySunFrame | null) {
  const mountain = fog?.mode === 'mountain' ? fog : null
  setMountainFogViewportSun(renderer, mountain?.sunTint.enabled && sun && sun.intensity > 0
    ? { dir: sun.direction, colorLinear: sun.color } : null)
  publishMountainFog(renderer, mountain && {
    colorLinear: new THREE.Color(mountain.color).toArray(),
    start: mountain.start,
    density: mountain.density,
    maxOpacity: mountain.maxOpacity,
    heightEnabled: mountain.height.enabled,
    heightBase: mountain.height.base,
    heightFalloff: mountain.height.falloff,
    sunTintEnabled: mountain.sunTint.enabled,
    sunTintStrength: mountain.sunTint.strength,
    sunTintPower: mountain.sunTint.power,
  })
}

/** Publish or clear the host viewport's shared far-shadow atlas snapshot for far/outer tree cards. */
export function setSeedthreeFarShadow(
  renderer: THREE.WebGLRenderer,
  snapshot?: HostFarShadowSnapshot | null,
  options?: { dispose?: boolean },
): void {
  setHostFarShadow(renderer, snapshot, options)
}

interface CoverOptions {
  renderer: THREE.WebGLRenderer
  scene: THREE.Scene
  mesh: THREE.Mesh
  config: unknown
  /** The vegetation binding identity used to scope shared surface registries. */
  presetId?: string | null
  /** Host-resolved direct or vegetation-referenced shader preset snapshot. */
  surfacePreset?: SurfacePreset | null
  terrainBend?: () => { x: number; z: number; radius: number } | null
  assetBase?: string
  /** Host supplied canonical texture directory; takes precedence over legacy assetBase. */
  textureRoot?: string
  sunLight?: THREE.DirectionalLight | null
  treeShadow?: SeedthreeTreeShadowPolicy | null
  wind?: () => typeof NEUTRAL_SEEDTHREE_WIND
}

type CacheEntry = { key: string; ex: THREE.Object3D | TreeCardSet; far: boolean; release(): void }
class MissingTreeTemplate extends Error {}
type CoverJob = { run(): Promise<void>; busy: boolean; retryAt: number; done: boolean; error: string | null }
type ExemplarOptions = Parameters<typeof acquireSeedthreeExemplar>[0]

/** One cover per bound primitive per viewport. CPU templates can span covers, GPU budgets belong to the renderer. */
export function mountSeedthreeCover(options: CoverOptions) {
  const { mesh, renderer, scene } = options
  const config = normalizeSeedthreePresetConfig(options.config)
  const { trees } = config
  const windUniforms = createWindUniforms()
  const wind = options.wind ?? (() => seedthreeWindFor(renderer))
  const assetBase = (options.textureRoot ?? options.assetBase ?? new URL('./seedthree-assets/', import.meta.url).href).replace(/\/+$/, '')
  const cover = new THREE.Group()
  cover.name = 'SeedthreeCover'
  cover.userData.excludeFromAutoFraming = true
  const streamerOptions = config.trees.farCard
  const layers = Array.from({ length: 3 }, (_, i) => {
    const group = new THREE.Group()
    group.name = 'S3Layer_LOD' + (i + (trees.lod.mobileTarget ? 2 : 0))
    return group
  })
  const levels = trees.lod.mobileTarget ? ['LOD2','LOD3','LOD4'] as const : ['LOD0','LOD1','LOD2'] as const
  const loader = new THREE.TextureLoader()
  const loadTexture: ExemplarOptions['loadTexture'] = async (url, { srgb }) => {
    if (!shouldLoadLeafVariant(url)) return null
    const texture = await loader.loadAsync(url)
    if (srgb) texture.colorSpace = THREE.SRGBColorSpace
    return texture
  }
  const eye = new THREE.Vector3(), forward = new THREE.Vector3()
  const coverSun = bindCoverSun(cover, renderer)
  const releases: Array<() => void> = [coverSun.dispose]
  let disposed = false
  let treeShadow = options.treeShadow ?? null

  if (options.presetId && config.surfaceCoordination.enabled && config.surfaceCoordination.color.source === 'trees') {
    const leafSource = !trees.enabled
      ? null
      : deriveSurfaceLeafColors(
          (trees.speciesMix.length ? trees.speciesMix : [{ species: trees.species, weight: 1 }])
            .map(item => ({ key: item.species, weight: item.weight })),
          key => {
            const tint = (SPECIES as Record<string, { foliage?: { tint?: number } }>)[key]?.foliage?.tint
            return typeof tint === 'number' && Number.isFinite(tint) && tint >= 0 && tint <= 0xffffff
              ? `#${Math.round(tint).toString(16).padStart(6, '0')}`
              : null
          },
        )
    releases.push(retainSurfaceLeafColors(options.presetId, leafSource
      ? { entries: leafSource, reason: null }
      : { entries: [], reason: trees.enabled ? 'species-missing' : 'trees-disabled' }))
  }

  // A cover decorates the host-owned primitive. Keep the original material and its
  // textures borrowed; only preset/coordination materials created here belong to it.
  const surfaceDecision = resolveEffectiveSurface({
    presetId: options.presetId ?? null,
    surfacePreset: options.surfacePreset ?? null,
    config: options.config,
  })
  const originalSurfaceMaterial = mesh.material
  let coordinatedSurfaceMaterial: THREE.Material | THREE.Material[] | null = null
  let presetSurfaceMaterial: THREE.Material | null = null
  let detachSurfaceLines: (() => void) | null = null
  let surfaceReason: string | null = null
  let surfaceMode: 'original' | 'preset' | 'coordination' = 'original'
  const shader = surfaceDecision.kind === 'coordination' ? surfaceDecision.base?.preset
    : surfaceDecision.kind === 'preset' ? surfaceDecision.surface.preset : null
  let groundPending = false
  let groundMaterial: THREE.Material | null = null
  if (shader?.type === 'ground') {
    groundPending = true
    const box = new THREE.Box3().setFromObject(mesh)
    void buildGroundTerrainMaterial({ assetBase: assetBase + '/', config: normalizeGroundTerrainConfig(shader.config),
      heightRange: { min: box.min.y, max: box.max.y } }).then(material => {
      if (!material) { surfaceReason = 'ground-texture-unavailable'; return }
      if (disposed) { disposeGroundTerrainMaterial(material); return }
      groundMaterial = material
      material.side = (Array.isArray(originalSurfaceMaterial) ? originalSurfaceMaterial[0] : originalSurfaceMaterial).side
      coordinatedSurfaceMaterial = surfaceDecision.kind === 'coordination'
        ? createSurfaceCoordinationMaterial(material, surfaceDecision.config, { presetId: surfaceDecision.presetId }) : null
      mesh.material = coordinatedSurfaceMaterial ?? material
      surfaceMode = coordinatedSurfaceMaterial ? 'coordination' : 'preset'
    }).catch(() => { surfaceReason = 'ground-texture-unavailable' }).finally(() => { groundPending = false })
  } else if (surfaceDecision.kind === 'coordination') {
    presetSurfaceMaterial = surfaceDecision.base
      ? createSurfacePresetMaterial(surfaceDecision.base.preset)
      : null
    if (surfaceDecision.base?.preset.type === 'outline' || surfaceDecision.base?.preset.type === 'wireframe') {
      detachSurfaceLines = attachSurfaceOutline(mesh, surfaceDecision.base.preset.config)
    }
    const baseMaterial = presetSurfaceMaterial ?? originalSurfaceMaterial
    coordinatedSurfaceMaterial = createSurfaceCoordinationMaterial(
      baseMaterial,
      surfaceDecision.config,
      { presetId: surfaceDecision.presetId },
    )
    if (coordinatedSurfaceMaterial) {
      mesh.material = coordinatedSurfaceMaterial
      presetSurfaceMaterial?.dispose()
      presetSurfaceMaterial = null
      surfaceMode = 'coordination'
    } else {
      if (presetSurfaceMaterial) {
        mesh.material = presetSurfaceMaterial
        surfaceMode = 'preset'
      }
      surfaceReason = 'unsupported-coordination-input'
    }
  } else if (surfaceDecision.kind === 'preset') {
    if (surfaceDecision.surface.preset.type === 'outline') {
      detachSurfaceLines = attachSurfaceOutline(mesh, surfaceDecision.surface.preset.config)
      surfaceMode = 'preset'
    } else {
      presetSurfaceMaterial = createSurfacePresetMaterial(surfaceDecision.surface.preset)
      if (presetSurfaceMaterial) {
        mesh.material = presetSurfaceMaterial
        surfaceMode = 'preset'
      } else {
        surfaceReason = 'unsupported-surface-preset-type'
      }
      if (surfaceDecision.surface.preset.type === 'wireframe') {
        detachSurfaceLines = attachSurfaceOutline(mesh, surfaceDecision.surface.preset.config)
      }
    }
  } else if (config.surface.presetId) {
    surfaceReason = 'surface-preset-unresolved'
  }

  function startPlacement() {
    mesh.updateWorldMatrix(true, false)
    const matrix = mesh.matrixWorld.clone()
    const instanced = mesh as THREE.InstancedMesh
    const instanceVersion = instanced.instanceMatrix?.version
    const count = instanced.count
    const geometry = mesh.geometry
    const refs: CacheEntry[] = []
    const tasks = new Set<Promise<unknown>>()
    const streamers: SeedthreeStreamer[] = []
    const farCards: Array<{ species: string; requested: string; effective: string; reason: string | null }> = []
    const abort = new AbortController()
    const { signal } = abort
    const jobs: CoverJob[] = []
    let element: SeedthreeElementStreamer | null = null
    let bend = options.terrainBend?.()
    let bendEpoch = 0
    const version = () => ((mesh.geometry.getAttribute('position') as THREE.BufferAttribute)?.version ?? 0) + bendEpoch
    // Match the host shader at each triangle vertex before barycentric interpolation.
    const deform = options.terrainBend ? (point: THREE.Vector3) => {
      if (bend) point.y -= ((point.x - bend.x) ** 2 + (point.z - bend.z) ** 2) / (2 * Math.max(1, bend.radius))
    } : undefined
    const active = config.enabled
    const { heightAt, surfaceAt } = active ? createTerrainSamplers(mesh, 50, deform) : { heightAt: null, surfaceAt: null }
    const bounds = active ? measureTerrainExtent(mesh) : null
    const slots = active && trees.enabled ? generateSlotsPoisson({
      ...trees.placement, bounds, heightAt, seed: trees.seed,
    }) : []
    const contactId = surfaceDecision.kind === 'coordination' && surfaceDecision.config.contact.enabled ? surfaceDecision.presetId : null
    let releaseContact: (() => void) | undefined
    function registerContact(source?: THREE.Object3D) {
      if (!contactId || releaseContact) return
      const box = source && new THREE.Box3().setFromObject(source)
      releaseContact = retainSurfaceContactField(contactId, {
        positions: slots, treesEnabled: trees.enabled, receivers: [mesh],
        crownRadius: box ? getTreeCardLayout(box).frameSize * 0.5 : 0,
        crownHeight: box ? Math.max(box.max.y, 1) : 0,
      })
    }
    if (!slots.length) registerContact()
    const chunks = partitionSlots(slots, chunkCellForSlotCount(slots.length))
    const mix = trees.speciesMix.length ? trees.speciesMix : [{ ...trees, weight: 1 }]

    async function exemplar(spec: Pick<ExemplarOptions, 'species' | 'seed' | 'controls' | 'lod'>, level: ExemplarOptions['level'], sunLight = options.sunLight ?? null) {
      const key = seedthreeExemplarCacheKey({ ...spec, level: level!, assetBase, sunUuid: sunLight?.uuid ?? 'none' })
      signal.throwIfAborted()
      const ex = await acquireSeedthreeExemplar({ ...spec, level, sunLight, assetsDir: assetBase, loadTexture }).catch(() => null)
      if (ex) refs.push({ key, ex, far: false, release: () => releaseSeedthreeExemplar(key, ex) })
      signal.throwIfAborted()
      if (!ex) return null
      return { key, ex }
    }

    function enqueue(run: () => Promise<void>, retryAt = 0) {
      const job: CoverJob = { run, busy: false, retryAt, done: false, error: null }
      jobs.push(job)
      return job
    }
    function failed(job: CoverJob, error: unknown) {
      job.error = String(error)
      if (error instanceof MissingTreeTemplate && !signal.aborted) job.retryAt = performance.now() + 3000
      else job.done = true
    }
    function pump() {
      if (signal.aborted) return
      for (const job of jobs) {
        if (job.done || job.busy || performance.now() < job.retryAt) continue
        job.busy = true
        const task = job.run().then(() => {
          job.done = true
          job.error = null
        }, error => failed(job, error)).finally(() => {
          job.busy = false
          tasks.delete(task)
        })
        tasks.add(task)
      }
    }

    const commonBake = () => ({
      budgetOwner: renderer, signal, viewportContext: { viewportId: mesh.uuid },
      capability: { webgl2: renderer.capabilities.isWebGL2, maxTextureSize: renderer.capabilities.maxTextureSize },
      degrade: (group: THREE.Object3D) => degradeSeedthreeMaterials(group),
      bakeDeps: { wind: wind() },
    })

    if (active && trees.enabled && slots.length) {
      const groups = dividePlanting(slots, chunks, mix.map(s => s.weight), trees.seed, trees.mixMode)
      const normals = sampleTreeSlotNormals(slots, surfaceAt)
      const outer = trees.outerRing
      const boundary = resolveSeedthreeOuterRingBoundary(trees.rings, outer)
      const start = Math.max(outer.farFade.distance.start, boundary ?? 0)
      const end = Math.min(outer.farFade.distance.end, outer.endRadius || Infinity)
      const fade = outer.farFade.enabled && end > start ? { start, end, grain: outer.farFade.grain } : null
      const outerState = boundary === null ? null : { boundary, endRadius: outer.endRadius, fade }
      const referenceSources: Array<{ sourceKey: string; source: THREE.Object3D }> = []
      let outerCards: Awaited<ReturnType<typeof acquireReferenceOuterRingForest>> | null = null

      async function mountSpecies({ slots: localSlots, chunks: localChunks }: typeof groups[number], i: number) {
        const templates: Array<Awaited<ReturnType<typeof exemplar>>> = []
        for (const level of levels) templates.push(await exemplar(mix[i], level))
        if (!templates.some(Boolean)) throw new MissingTreeTemplate('Tree templates unavailable: ' + mix[i].species)
        if (contactId && !releaseContact) registerContact(templates.find(template => template !== null)?.ex)
        let source = templates[0] ?? templates[2]
        const streamer = new SeedthreeStreamer({
          slots: localSlots, chunks: localChunks, layers, seed: trees.seed + 1 + i, ...trees.rings,
          exemplars: templates.map(t => t?.ex ?? null), farCard: null, allowFarGeometryFallback: !source,
          farCardViewportId: mesh.uuid, slotNormals: normals, showHorizontalCard: trees.showHorizontalCard,
          lodMetric: streamerOptions.lodMetric, farCardFade: resolveFarCardFadeWindow(streamerOptions.farFade!, trees.rings.farRadius),
          outerRing: outerState, treeShadow, wind: windUniforms,
          nearCap: mix.length > 1 ? Math.max(4, Math.round(48 / mix.length)) : undefined,
          midCap: mix.length > 1 ? Math.max(8, Math.round(144 / mix.length)) : undefined,
          terrainVersion: version,
          resampleSlotHeights() {
            for (const slot of localSlots) {
              const h = heightAt?.(slot.elements[12], slot.elements[14])
              if (h != null) slot.elements[13] = h + trees.placement.heightOffset
            }
            resampleTreeSlotNormals(localSlots, surfaceAt, normals)
          },
        })
        streamers.push(streamer)
        if (outerCards) {
          streamer.applyOuterRing(outerState, outerCards.cardSet, outerCards.asset)
          streamer.applyOuterRingAppearance(outer.appearance)
        }
        enqueue(async () => {
          if (!source) {
            source = await exemplar(mix[i], levels[0]) ?? await exemplar(mix[i], levels[2])
            if (!source) throw new MissingTreeTemplate('Tree template unavailable: ' + mix[i].species)
          }
          let failure = 'Far-card bake failed'
          let allowGeometry = true
          let card: Awaited<ReturnType<typeof acquireFarCardBucketSource>> = null
          try {
            card = await acquireFarCardBucketSource({
              ...commonBake(), sourceKey: source.key, source: source.ex,
              capacity: localSlots.length, quality: streamerOptions.quality, captureSeed: trees.seed + 1 + i,
              onUnavailable(info) {
                failure = info.reason
                allowGeometry = info.kind !== 'budget'
              },
            })
            signal.throwIfAborted()
            if (!card) throw new Error(failure)
            streamer.applyFarCard(card.cardSet, card.asset)
          } catch (error) {
            card?.release()
            if (!signal.aborted) streamer.applyFarGeometryFallback(allowGeometry)
            throw error
          }
          refs.push({ key: card.key, ex: card.cardSet, far: true, release: card.release })
          farCards.push({ species: mix[i].species, requested: streamerOptions.quality, effective: card.effectiveQuality, reason: card.fallbackReason })
        }, source ? 0 : performance.now() + 3000)
      }

      enqueue(async () => {
        // The legacy build acquires each species and LOD in order within a cover.
        // Other covers share the engine's in-flight exemplar and atlas caches.
        for (const [i, group] of groups.entries()) {
          if (!group.slots.length) continue
          const mount = () => mountSpecies(group, i)
          try {
            await mount()
          } catch (error) {
            signal.throwIfAborted()
            failed(enqueue(mount), error)
          }
        }

        if (outerState) enqueue(async () => {
          for (let i = 0; i < REFERENCE_OUTER_RING_VARIANT_COUNT; i++) {
            const spec = referenceOuterRingSourceSpec(i)
            const template = await exemplar(spec, spec.level, null)
            if (!template) throw new Error('Outer ring template unavailable: ' + spec.species)
            referenceSources.push({ sourceKey: spec.sourceKey + '|assets=' + assetBase, source: template.ex })
          }
          const card = await acquireReferenceOuterRingForest({ ...commonBake(), sources: referenceSources, quality: outer.quality })
          if (!card.release || !card.cardSet || !card.key) throw new Error(card.fallbackReason ?? card.status)
          // One cover-level lease spans all outer streamers, including a partial install.
          refs.push({ key: card.key, ex: card.cardSet, far: true, release: card.release })
          signal.throwIfAborted()
          outerCards = card
          for (const streamer of streamers) {
            streamer.applyOuterRing(outerState, card.cardSet, card.asset)
            streamer.applyOuterRingAppearance(outer.appearance)
          }
        })
      })
    }
    if (active && [config.grass, config.shrubs, config.rocks, config.fallenLimbs].some(kind => kind.enabled)) {
      element = new SeedthreeElementStreamer(cover, {
        blocks: trees.enabled ? chunks : partitionAreaForElements({ ...trees.placement, bounds }),
        seed: trees.seed + (trees.enabled ? mix.length + 1 : 2), heightAt, surfaceAt, terrain: mesh,
        middleRadius: trees.rings.middleRadius, assetBase: assetBase + '/', terrainVersion: version,
        deform, wind: windUniforms, grassWind: config.grass.wind,
        grass: config.grass, shrubs: config.shrubs, rocks: config.rocks, fallenLimbs: config.fallenLimbs,
      })
    }
    pump()
    return {
      streamers, element, pump,
      updateBend() {
        const next = options.terrainBend?.()
        if (next?.x !== bend?.x || next?.z !== bend?.z || next?.radius !== bend?.radius) {
          bend = next
          bendEpoch++
        }
      },
      moved: () => geometry !== mesh.geometry || instanceVersion !== instanced.instanceMatrix?.version ||
        count !== instanced.count || !matrix.equals(mesh.matrixWorld),
      resources: () => [...ownedSharedSeedGpuBuffers(refs), ...streamers.flatMap(s => s.ownedGpuBuffers()), ...(element?.ownedGpuBuffers() ?? [])],
      stats: () => ({ farCards: [...farCards], slots: slots.length, tiers: streamers.map(s => s.counts()), outer: streamers.map(s => s.outerCount()),
        pending: jobs.filter(job => !job.done).length + Number(groundPending), errors: jobs.flatMap(job => job.error ? [job.error] : []) }),
      stop() {
        abort.abort()
        releaseContact?.()
        element?.dispose()
        streamers.forEach(s => s.dispose())
        // A cooperative bake may still be reading its exemplar until its next abort checkpoint.
        const release = () => refs.splice(0).reverse().forEach(ref => ref.release())
        if (tasks.size) void Promise.allSettled([...tasks]).then(release)
        else release()
      },
    }
  }

  const witnesses = watchFirstDraws(cover, layers, renderer)
  releases.push(witnesses.dispose)
  let placement: ReturnType<typeof startPlacement> | null = startPlacement()
  let lastStats = placement.stats()
  if (config.enabled) {
    scene.add(cover)
    cover.add(...layers)
    if (trees.enabled) releases.push(streamerOptions.quality === 'balanced'
      ? registerNearSourceColorAdjust(renderer, streamerOptions.colorAdjust!)
      : registerFarCardLightingOverride(renderer, streamerOptions.lighting))
    releases.push(bindGpuResourceOwner(renderer.domElement, () => placement?.resources() ?? []))
  }
  return {
    group: cover,
    update(camera: THREE.Camera, sun: CanopySunFrame | null = null) {
      if (!placement || !config.enabled) return
      coverSun.update(sun)
      mesh.updateWorldMatrix(true, false)
      if (placement.moved()) {
        placement.stop()
        witnesses.reset()
        placement = startPlacement()
      }
      let visible = true
      for (let o: THREE.Object3D | null = mesh; o; o = o.parent) visible &&= o.visible
      cover.visible = visible
      if (!visible) {
        // Other covers can pump the shared queue while this one is hidden.
        placement.streamers.forEach(streamer => streamer.updateViewport({ enabled: false }))
        return
      }
      placement.updateBend()
      placement.pump()
      camera.getWorldPosition(eye)
      camera.getWorldDirection(forward)
      const canvas = renderer.domElement
      const frame = { reversedDepth: camera.reversedDepth, projection: camera.projectionMatrix, cameraWorld: camera.matrixWorld,
        widthCss: canvas.clientWidth, heightCss: canvas.clientHeight }
      const screen = streamerOptions.lodMetric === 'screen' ? screenLodCameraFrom(camera, frame) : null
      const currentWind = wind()
      windUniforms.strength.value = currentWind.strength
      windUniforms.time.value = performance.now() * 0.001 * currentWind.speed
      const current = placement
      runWithSeedthreeWindScope(currentWind, () => {
        current.streamers.forEach(s => s.update(eye.x, eye.y, eye.z, forward, screen, sun, frame))
        current.element?.update(eye.x, eye.y, eye.z)
      })
    },
    setTreeShadow(policy: SeedthreeTreeShadowPolicy | null) {
      treeShadow = policy
      placement?.streamers.forEach(s => s.applyTreeShadowPolicy(policy))
    },
    stats: () => ({ ...(placement?.stats() ?? lastStats), firstDrawMs: witnesses.snapshot(), farBytes: farCardUsedBytes(renderer), outerBytes: outerRingUsedBytesOf(renderer),
      surface: { mode: surfaceMode, presetId: options.surfacePreset?.id ?? options.presetId ?? null, reason: surfaceReason ?? (surfaceDecision.kind === 'coordination' && surfaceDecision.config.contact.enabled
        ? getSurfaceContactField(surfaceDecision.presetId)?.reason ?? null : null) } }),
    dispose() {
      if (disposed) return
      disposed = true
      releases.forEach(release => release())
      if (placement) {
        lastStats = placement.stats()
        placement.stop()
        placement = null
      }
      cover.removeFromParent()
      if (coordinatedSurfaceMaterial) {
        if (mesh.material === coordinatedSurfaceMaterial) mesh.material = originalSurfaceMaterial
        disposeSurfaceCoordinationMaterial(coordinatedSurfaceMaterial)
        coordinatedSurfaceMaterial = null
      }
      if (presetSurfaceMaterial) {
        if (mesh.material === presetSurfaceMaterial) mesh.material = originalSurfaceMaterial
        presetSurfaceMaterial.dispose()
        presetSurfaceMaterial = null
      }
      if (groundMaterial) {
        if (mesh.material === groundMaterial) mesh.material = originalSurfaceMaterial
        disposeGroundTerrainMaterial(groundMaterial)
        groundMaterial = null
      }
      detachSurfaceLines?.()
      detachSurfaceLines = null
    },
  }
}
