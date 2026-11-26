import { watchFirstDraws } from './draw-witness'
import { createWindUniforms } from './webgl-wind'
import * as THREE from 'three'
import { normalizeSeedthreePresetConfig, resolveFarCardFadeWindow, resolveSeedthreeOuterRingBoundary } from '../../shared/types/seedthree-config'
import { createTerrainHeightSampler, createTerrainSurfaceSampler, measureTerrainExtent } from '../forest/terrain'
import { bindGpuResourceOwner } from '../rendering/resourceOwners/gpu-asset-owner'
import {
  acquireFarCardBucketSource, acquireReferenceOuterRingForest, acquireSeedthreeExemplar,
  chunkCellForSlotCount, degradeSeedthreeMaterials, farCardUsedBytes, generateSlotsPoisson,
  outerRingUsedBytesOf, ownedSharedSeedGpuBuffers, partitionAreaForElements, partitionSlots,
  releaseSeedthreeExemplar, resampleTreeSlotNormals, sampleTreeSlotNormals,
  seedthreeExemplarCacheKey, shouldLoadLeafVariant, type CanopySunFrame, type TreeCardSet,
} from './engine'
import { SeedthreeElementStreamer } from './elements'
import { registerFarCardLightingOverride } from './far-cards/material'
import { registerNearSourceColorAdjust } from './far-cards/near-source-material'
import { screenLodCameraFrom } from './far-cards/screen-lod'
import { referenceOuterRingSourceSpec, REFERENCE_OUTER_RING_VARIANT_COUNT } from './canopy/reference-source'
import { dividePlanting } from './placement'
import { SeedthreeStreamer, type SeedthreeTreeShadowPolicy } from './streamer'
import { NEUTRAL_SEEDTHREE_WIND, runWithSeedthreeWindScope, seedthreeWindFor } from './wind-scope'

export { registerSceneEnvironment } from '../environment/registry'
export { runWithSeedthreeWindScope, seedthreeWindFor }
export { prioritizeSeedthreeBindings } from './load-priority'
export { tagSeedthreePrimitives, resolveSeedthreeBindings } from './bindings'

interface CoverOptions {
  renderer: THREE.WebGLRenderer
  scene: THREE.Scene
  mesh: THREE.Mesh
  config: unknown
  terrainBend?: () => { x: number; z: number; radius: number } | null
  assetBase?: string
  sunLight?: THREE.DirectionalLight | null
  treeShadow?: SeedthreeTreeShadowPolicy | null
  wind?: () => typeof NEUTRAL_SEEDTHREE_WIND
}

type CacheEntry = { key: string; ex: THREE.Object3D | TreeCardSet; far: boolean; release(): void }
type ExemplarOptions = Parameters<typeof acquireSeedthreeExemplar>[0]

/** One cover per bound primitive per viewport. CPU templates can span covers, GPU budgets belong to the renderer. */
export function mountSeedthreeCover(options: CoverOptions) {
  const { mesh, renderer, scene } = options
  const config = normalizeSeedthreePresetConfig(options.config)
  const { trees } = config
  const windUniforms = createWindUniforms()
  const wind = options.wind ?? (() => seedthreeWindFor(renderer))
  const assetBase = (options.assetBase ?? new URL('./seedthree-assets/', import.meta.url).href).replace(/\/+$/, '')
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
  const releases: Array<() => void> = []
  let disposed = false
  let treeShadow = options.treeShadow ?? null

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
    const jobs: Array<{ run(): Promise<void>; busy: boolean; retryAt: number; done: boolean; error: string | null }> = []
    let element: SeedthreeElementStreamer | null = null
    let bend = options.terrainBend?.()
    let bendEpoch = 0
    const version = () => ((mesh.geometry.getAttribute('position') as THREE.BufferAttribute)?.version ?? 0) + bendEpoch
    // Match the host shader at each triangle vertex before barycentric interpolation.
    const deform = options.terrainBend ? (point: THREE.Vector3) => {
      if (bend) point.y -= ((point.x - bend.x) ** 2 + (point.z - bend.z) ** 2) / (2 * Math.max(1, bend.radius))
    } : undefined
    const active = config.enabled
    const heightAt = active ? createTerrainHeightSampler(mesh, 50, deform) : null
    const surfaceAt = active ? createTerrainSurfaceSampler(mesh, 50, deform) : null
    const bounds = active ? measureTerrainExtent(mesh) : null
    const slots = active && trees.enabled ? generateSlotsPoisson({
      ...trees.placement, bounds, heightAt, seed: trees.seed,
    }) : []
    const chunks = partitionSlots(slots, chunkCellForSlotCount(slots.length))
    const mix = trees.speciesMix.length ? trees.speciesMix : [{ ...trees, weight: 1 }]

    async function exemplar(spec: Pick<ExemplarOptions, 'species' | 'seed' | 'controls' | 'lod'>, level: ExemplarOptions['level'], sunLight = options.sunLight ?? null) {
      const key = seedthreeExemplarCacheKey({ ...spec, level: level!, assetBase, sunUuid: sunLight?.uuid ?? 'none' })
      const ex = await acquireSeedthreeExemplar({ ...spec, level, sunLight, assetsDir: assetBase, loadTexture })
      if (!ex) throw new Error('Tree template unavailable: ' + spec.species + '/' + level)
      refs.push({ key, ex, far: false, release: () => releaseSeedthreeExemplar(key, ex) })
      signal.throwIfAborted()
      return { key, ex }
    }

    function enqueue(run: () => Promise<void>) {
      jobs.push({ run, busy: false, retryAt: 0, done: false, error: null })
    }
    function pump() {
      if (signal.aborted) return
      for (const job of jobs) {
        if (job.done || job.busy || performance.now() < job.retryAt) continue
        job.busy = true
        const task = job.run().then(() => {
          job.done = true
          job.error = null
        }, error => {
          job.error = String(error)
          job.retryAt = performance.now() + 3000
        }).finally(() => {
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

      groups.forEach(({ slots: localSlots, chunks: localChunks }, i) => {
        if (!localSlots.length) return
        const templates: Array<Awaited<ReturnType<typeof exemplar>>> = []
        enqueue(async () => {
          while (templates.length < levels.length) templates.push(await exemplar(mix[i], levels[templates.length]))
          signal.throwIfAborted()
          const streamer = new SeedthreeStreamer({
            slots: localSlots, chunks: localChunks, layers, seed: trees.seed + 1 + i, ...trees.rings,
            exemplars: templates.map(t => t.ex), farCard: null, allowFarGeometryFallback: false,
            farCardViewportId: mesh.uuid, slotNormals: normals, showHorizontalCard: trees.showHorizontalCard,
            lodMetric: streamerOptions.lodMetric, farCardFade: resolveFarCardFadeWindow(streamerOptions.farFade, trees.rings.farRadius),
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
            let failure = 'Far-card bake failed'
            const card = await acquireFarCardBucketSource({
              ...commonBake(), sourceKey: templates[0].key, source: templates[0].ex,
              capacity: localSlots.length, quality: streamerOptions.quality, captureSeed: trees.seed + 1 + i,
              onUnavailable(info) {
                failure = info.reason
                if (!signal.aborted) streamer.applyFarGeometryFallback(info.kind !== 'budget')
              },
            })
            if (!card) throw new Error(failure)
            refs.push({ key: card.key, ex: card.cardSet, far: true, release: card.release })
            signal.throwIfAborted()
            streamer.applyFarCard(card.cardSet, card.asset)
            farCards.push({ species: mix[i].species, requested: streamerOptions.quality, effective: card.effectiveQuality, reason: card.fallbackReason })
          })
        })
      })
      if (outerState) enqueue(async () => {
        while (referenceSources.length < REFERENCE_OUTER_RING_VARIANT_COUNT) {
          const spec = referenceOuterRingSourceSpec(referenceSources.length)
          const { ex } = await exemplar(spec, spec.level, null)
          referenceSources.push({ sourceKey: spec.sourceKey + '|assets=' + assetBase, source: ex })
        }
        const card = await acquireReferenceOuterRingForest({ ...commonBake(), sources: referenceSources, quality: outer.quality })
        if (!card.release || !card.cardSet || !card.key) throw new Error(card.fallbackReason ?? card.status)
        refs.push({ key: card.key, ex: card.cardSet, far: true, release: card.release })
        signal.throwIfAborted()
        outerCards = card
        for (const streamer of streamers) {
          streamer.applyOuterRing(outerState, card.cardSet, card.asset)
          streamer.applyOuterRingAppearance(outer.appearance)
        }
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
        pending: jobs.filter(job => !job.done).length, errors: jobs.flatMap(job => job.error ? [job.error] : []) }),
      stop() {
        abort.abort()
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
      ? registerNearSourceColorAdjust(renderer, streamerOptions.colorAdjust)
      : registerFarCardLightingOverride(renderer, streamerOptions.lighting))
    releases.push(bindGpuResourceOwner(renderer.domElement, () => placement?.resources() ?? []))
  }
  return {
    group: cover,
    update(camera: THREE.Camera, sun: CanopySunFrame | null = null) {
      if (!placement || !config.enabled) return
      mesh.updateWorldMatrix(true, false)
      if (placement.moved()) {
        placement.stop()
        witnesses.reset()
        placement = startPlacement()
      }
      let visible = true
      for (let o: THREE.Object3D | null = mesh; o; o = o.parent) visible &&= o.visible
      cover.visible = visible
      if (!visible) return
      placement.updateBend()
      placement.pump()
      camera.getWorldPosition(eye)
      camera.getWorldDirection(forward)
      const canvas = renderer.domElement
      const frame = { projection: camera.projectionMatrix, cameraWorld: camera.matrixWorld,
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
    stats: () => ({ ...(placement?.stats() ?? lastStats), firstDrawMs: witnesses.snapshot(), farBytes: farCardUsedBytes(renderer), outerBytes: outerRingUsedBytesOf(renderer) }),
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
    },
  }
}
