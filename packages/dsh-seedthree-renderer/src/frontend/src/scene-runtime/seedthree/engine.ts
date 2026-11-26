import { installVegetationWind, type WindUniforms } from './webgl-wind'
import {
  collectOwnedGroupBuffers,
  isGpuInvalidating,
  registerOwnedCacheTextures,
  ownedCacheGpuTextures,
} from '../rendering/resourceOwners/gpu-asset-owner'
import { ownedCanopyGpuTextures } from './canopy/cache'
/** SeedThree 树模板、地形撒布、实例桶、元素层与远卡资源的共同所有者。 */
import * as THREE from 'three'
import type { SeedthreeControlsDict } from '../../shared/types/seedthree-config'
import type { HeightAt, SurfaceAt, SurfaceSample } from '../forest/terrain'
import { createTree as vendorCreateTree } from '../../../../vendor/seedthree/src/api/seedthree.js'
import { Rng } from '../../../../vendor/seedthree/src/core/rng.js'
import { buildGrass } from '../../../../vendor/seedthree/src/core/grass.js'
import { buildRocks } from '../../../../vendor/seedthree/src/core/rocks.js'
import { buildScrub } from '../../../../vendor/seedthree/src/core/scrub.js'
import { buildFallenLimbs } from '../../../../vendor/seedthree/src/core/fallen-limbs.js'
import { poissonDiscSampler } from '../forest/poisson'
import { bakePostProcess } from './far-cards/pixels'
import { NEAR_SOURCE_CONTRACT, NEAR_SOURCE_GRID } from './far-cards/near-source'
import {
  bakeBalancedFarCardAsset,
  bakeFarCardAsset,
  withBakeSession,
  LOW_QUALITY_CONTRACT,
  type BakerDeps,
} from './far-cards/baker'
import {
  box3Like,
  canopyCenterLocal,
  computeFarCardLayout,
  FAR_CARD_VOLUME_CONSTANTS,
  yawFromRight,
} from './far-cards/layout'
import {
  createBalancedFarCardMaterial,
  createFarCardMaterial as createFarCardMaterialImpl,
  deriveInstanceTint,
  slotStableId,
  updateBalancedMaterialViewport,
  type FarCardViewportContext,
  type FarCardVolumeParams,
} from './far-cards/material'
import { installFarCardCoveragePass } from './far-cards/coverage-pass'
import {
  estimateFarCardTextureBytes,
  estimateTextureMipBytes,
  FAR_CARD_BUDGET_BYTES,
  resolveFarCardQuality,
} from './far-cards/quality'
import {
  farCardBudgetStats,
  farCardBudgetHas,
  reserveFarCardBytes,
  resetFarCardBudget,
  type FarCardBudgetOwner,
} from './far-cards/budget'
import { bakeOuterRingCardAsset, type OuterRingCardBakeRequest } from './canopy/baker'
import { acquireOuterRingCardAsset, releaseOuterRingCardAsset } from './canopy/cache'
import {
  attachOuterRingShadowMaterial,
  createOuterRingMaterial,
  type OuterRingViewportContext,
} from './canopy/material'
import {
  estimateOuterRingAssetBytes,
  resolveOuterRingQuality,
  OUTER_RING_CAPTURE_RESOLUTION,
  OUTER_RING_BUDGET_BYTES,
} from './canopy/quality'
import {
  makeOuterRingCardDescriptor,
  outerRingCardCacheKey,
  type CanopySunFrame,
  type OuterRingCardAsset,
  type OuterRingCardQuality,
} from './canopy/types'
import {
  farCardCacheKey,
  makeFarCardDescriptor,
  type FarCardAsset,
  type FarCardBakeDescriptor,
  type FarCardBakeRequest,
  type FarCardQuality,
} from './far-cards/types'

// ── biome 环境色调：单点下沉至 `./biome-colors`（灯光收敛批 L1，供环境光照解析
//    复用且不产生解析器→engine 循环）；此处 re-export 保持既有 import 方兼容 ──
export { SEEDTHREE_BIOME_COLORS, SEEDTHREE_BIOME_COLOR_KEYS } from './biome-colors'

// dry/dryest 变体短路（见 seedthree 域集成方案「已知边界」）：
// buildAssets 对每个物种无条件请求 `leaves/*_dry/_dryest_albedo.png`，但上游
// 仅 yucca_rosette（约书亚 rosette 叶簇）制作了三阶段秋色变体，其余 19 物种
// （含白橡树）无此文件——缺失走 404 → `.catch(()=>null)` 属预期容错、零视觉影响。
// 返回「是否真实加载该变体」：非变体物种 → false ⇒ 调用方短路返回 null
// （与「404→null 降级」行为等价），消除每次 exemplar 生成的网络 404 日志噪音。
const DRY_VARIANT_LEAF_BASES = new Set(['yucca_rosette'])
export function shouldLoadLeafVariant(path: string): boolean {
  const m = /(?:^|\/)leaves\/(.+)_(?:dry|dryest)_albedo\.png$/.exec(path)
  return !m || DRY_VARIANT_LEAF_BASES.has(m[1])
}

/** exemplar 树生成结果（object = 指定 LOD 载体层，非完整 LOD 链） */
export interface SeedthreeTreeExemplar {
  exemplar: THREE.Object3D
  stats: unknown
}

/**
 * 生成 exemplar 树（物种/种子/参数确定）。取 LOD2 载体层作为 InstancedMesh 展开源
 * （POC 性能模型：LOD2 骨架+卡片桶 展开 50/200/500 棵 49/45/64 FPS）。
 */
export async function createTreesExemplar(opts: {
  species: string
  seed: number
  controls: SeedthreeControlsDict
  lod: SeedthreeControlsDict
  loadTexture?: (path: string, o: { srgb: boolean }) => Promise<THREE.Texture | null>
  assetsDir?: string
  sunLight?: THREE.DirectionalLight | null
  /** LOD 载体层（增强三层距离切换：近 LOD0/LOD2、中 LOD1/LOD3、远 LOD2/LOD4
   *  —— mobileTarget 时层名 LOD2/LOD3/LOD4（vendor 语义：mobile 近层=LOD2），默认 LOD2） */
  level?: 'LOD0' | 'LOD1' | 'LOD2' | 'LOD3' | 'LOD4'
}): Promise<SeedthreeTreeExemplar> {
  const res = await vendorCreateTree({
    species: opts.species,
    seed: opts.seed,
    controls: opts.controls,
    lod: opts.lod,
    loadTexture: opts.loadTexture,
    assetsDir: opts.assetsDir ?? 'assets',
    sunLight: opts.sunLight ?? null,
    level: opts.level ?? 'LOD2',
  })
  const exemplar = res.object as THREE.Object3D
  if (!exemplar)
    throw new Error(
      `[seedthree] createTree 未返回 ${opts.level ?? 'LOD2'} 载体层（species=${opts.species}）`,
    )
  return { exemplar, stats: res.stats }
}

// ── 覆盖级资源缓存（性能评估） ────────────────────────────────
// 同一预设（物种/种子/controls/lod/资产基址/太阳/层级）绑定多个地形 mesh 时，
// 原实现每份覆盖独立生成 3×N exemplar + N 次远景卡烘焙（每次新建临时 WebGL
// context）→ 重复的 JS 对象、GPU 资源与构建时间。缓存键确定 → 共享整个
// exemplar（含其材质/贴图，纹理随 exemplar 生命周期）与远景卡烘焙产物（含
// 失败回退语义）；引用计数保证一个覆盖销毁不误释他覆盖仍在使用的资源——
// 释放时机 = 最后一个引用（release 时统一 dispose，含共享贴图/卡材质/几何）。

interface CachedExemplar {
  ex: THREE.Object3D
  refs: number
}
interface CachedFarCard {
  card: TreeCardSet
  refs: number
}

const exemplarCache = new Map<string, CachedExemplar>()
const farCardCache = new Map<string, CachedFarCard>()
/** 同键并发构建合并（第一个完成者填充缓存/转正；跟随者共享受一次构建） */
const exemplarInflight = new Map<string, Promise<THREE.Object3D | null>>()
/** 远卡烘焙在飞条目：订阅者计数 + 取消控制器（方案 §7.4：全部订阅者取消才终止底层任务） */
interface InflightFarCard {
  promise: Promise<TreeCardSet | null>
  /** 尚未取消的订阅者数；归零才 abort 底层烘焙 */
  subscribers: number
  controller: AbortController
}

const farCardInflight = new Map<string, InflightFarCard>()

/**
 * vendor 版本指纹：sync-seedthree 升级（几何/材质/贴图路径变化）时需**同步 bump**，
 * 使缓存键失效——防跨版本复用陈旧 exemplar/树卡。与 sync 守护脚本配套使用。
 */
const VENDOR_FINGERPRINT = 'seedthree-vendor-1'

/** 稳定序列化（键排序）：controls/lod 字典形状不定，防同值异序不命中 */
function stableStringify(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v)
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`
  const keys = Object.keys(v as object).sort()
  return `{${keys
    .map(k => `${JSON.stringify(k)}:${stableStringify((v as Record<string, unknown>)[k])}`)
    .join(',')}}`
}

/** exemplar 缓存键（远卡在源 exemplar 键上追加 '|far' 后缀） */
export function seedthreeExemplarCacheKey(k: {
  species: string
  seed: number
  controls: SeedthreeControlsDict
  lod: SeedthreeControlsDict
  assetBase: string
  sunUuid: string
  level: string
}): string {
  return [
    's3ex',
    k.species,
    k.seed,
    stableStringify(k.controls),
    stableStringify(k.lod),
    k.assetBase,
    k.sunUuid,
    k.level,
    VENDOR_FINGERPRINT,
  ].join('|')
}

/**
 * 获取（共享）exemplar：同键复用 + 引用计数 +1；生成失败返回 null 且不缓存
 * （下次重试）。并发同键构建合并为一次（inflight 去重）。
 */
export async function acquireSeedthreeExemplar(opts: {
  species: string
  seed: number
  controls: SeedthreeControlsDict
  lod: SeedthreeControlsDict
  loadTexture?: (path: string, o: { srgb: boolean }) => Promise<THREE.Texture | null>
  assetsDir?: string
  sunLight?: THREE.DirectionalLight | null
  level?: 'LOD0' | 'LOD1' | 'LOD2' | 'LOD3' | 'LOD4'
}): Promise<THREE.Object3D | null> {
  const key = seedthreeExemplarCacheKey({
    species: opts.species,
    seed: opts.seed,
    controls: opts.controls,
    lod: opts.lod,
    assetBase: opts.assetsDir ?? 'assets',
    sunUuid: opts.sunLight?.uuid ?? 'none',
    level: opts.level ?? 'LOD2',
  })
  const hit = exemplarCache.get(key)
  if (hit) {
    hit.refs++
    return hit.ex
  }
  let p = exemplarInflight.get(key)
  if (!p) {
    const textures = new Set<THREE.Texture>()
    const loader = opts.loadTexture
    let missingAlbedo = false
    p = createTreesExemplar({
      species: opts.species,
      seed: opts.seed,
      controls: opts.controls,
      lod: opts.lod,
      loadTexture: loader ? async (url, options) => {
        const required = /_albedo\.png$/.test(url) && shouldLoadLeafVariant(url)
        try {
          const texture = await loader(url, options)
          if (texture) textures.add(texture)
          else if (required) missingAlbedo = true
          return texture
        } catch (error) {
          if (required) missingAlbedo = true
          throw error
        }
      } : undefined,
      assetsDir: opts.assetsDir ?? 'assets',
      sunLight: opts.sunLight ?? null,
      level: opts.level ?? 'LOD2',
    })
      .then(({ exemplar }) => {
        if (missingAlbedo) {
          disposeElementGroup(exemplar)
          throw new Error('Missing vegetation albedo')
        }
        return exemplar
      })
      .catch(() => {
        textures.forEach(texture => texture.dispose())
        return null
      })
    exemplarInflight.set(key, p)
    void p.then(ex => {
      exemplarInflight.delete(key)
      if (ex) {
        // TSL 节点内的贴图由加载器登记；兼容直接挂在材质上的纹理。
        ex.traverse(object => {
          const mesh = object as THREE.Mesh
          if (!mesh.isMesh) return
          for (const material of [mesh.material].flat()) {
            const m = material as THREE.MeshStandardMaterial
            for (const texture of [m.map, m.normalMap, m.roughnessMap])
              if (texture) textures.add(texture)
          }
        })
        registerOwnedCacheTextures(ex, textures)
        exemplarCache.set(key, { ex, refs: 0 })
      }
    })
  }
  const ex = await p
  if (!ex) return null
  const entry = exemplarCache.get(key)
  if (entry) entry.refs++
  else exemplarCache.set(key, { ex, refs: 1 })
  return ex
}

/** 释放 exemplar 引用（键/对象须与获取一致；最后一个引用 → dispose 并出缓存） */
export function releaseSeedthreeExemplar(key: string, ex: THREE.Object3D | null): void {
  if (!ex) return
  const entry = exemplarCache.get(key)
  if (!entry || entry.ex !== ex) return // 防御：异常释放不误伤
  entry.refs--
  if (entry.refs <= 0) {
    exemplarCache.delete(key)
    ownedCacheGpuTextures(ex).forEach(texture => texture.dispose())
    disposeElementGroup(ex)
  }
}

/**
 * 释放模板的几何/材质（**不含贴图**）：节能档贴图由资产缓存唯一持有，
 * 模板只是每视口派生的几何/材质外壳。
 *
 * t32（V12 泄漏修复）：`InstancedMesh` 的 `instanceMatrix`（含 `instanceColor`）
 * 是 **mesh 级**属性，其 GPU buffer 由 `WebGLObjects.onInstancedMeshDispose` 在
 * `instancedMesh.dispose` 派发 `'dispose'` 时释放（three r184
 * `node_modules/three/src/renderers/webgl/WebGLObjects.js`）——`geometry.dispose`
 * 只释放 geometry 自带 attributes。故此处必须同时调用 `mesh.dispose`，否则
 * 每次模板/桶重建都会遗留实例矩阵 buffer（现象：VAO 平衡、buffer 净增）。
 */
export function disposeFarCardTemplate(card: TreeCardSet): void {
  const meshes = new Set<THREE.InstancedMesh>()
  const geometries = new Set<THREE.BufferGeometry>()
  const materials = new Set<THREE.Material>()
  const collect = (mesh: THREE.InstancedMesh | null | undefined): void => {
    if (!mesh) return
    meshes.add(mesh)
    geometries.add(mesh.geometry)
    const mat = mesh.material
    if (Array.isArray(mat)) mat.forEach(m => materials.add(m))
    else materials.add(mat)
  }
  collect(card.cards)
  for (const v of card.views ?? []) collect(v.mesh)
  // 先释放 mesh 级实例属性 buffer（instanceMatrix/instanceColor），再释放几何与材质
  meshes.forEach(m => m.dispose())
  geometries.forEach(g => g.dispose())
  materials.forEach(m => m.dispose())
}

/** 释放卡集合的几何/材质/贴图（唯一纹理集合：同一 Texture 只 dispose 一次） */
function disposeTreeCardSet(card: TreeCardSet): void {
  disposeFarCardTemplate(card)
  const textures = new Set<THREE.Texture>()
  textures.add(card.texture)
  if (card.topTexture) textures.add(card.topTexture)
  for (const v of card.views ?? []) textures.add(v.texture)
  textures.forEach(t => t.dispose())
}

/**
 * 取消感知等待：signal 中止时**立即**返回 null，不阻塞在底层烘焙上。
 * 底层任务本身是否终止由订阅者计数决定（全部取消才 abort）。
 */
function awaitUnlessAborted<T>(p: Promise<T>, signal?: AbortSignal): Promise<T | null> {
  if (!signal) return p
  if (signal.aborted) return Promise.resolve(null)
  return Promise.race([
    p,
    new Promise<null>(resolve =>
      signal.addEventListener('abort', () => resolve(null), { once: true }),
    ),
  ])
}

/**
 * 获取（共享）远景卡烘焙产物：源 exemplar 缓存键 + '|far'；同键只烘焙一次
 * （WebGL context 一次），失败不缓存（下次重试，回退几何桶语义保到烘焙成功前）。
 *
 * 取消语义：`opts.signal` 只影响本订阅者——一个订阅者取消只减少引用，
 * 全部订阅者取消才 abort 底层烘焙；被取消的订阅者返回 null 且不增加引用计数。
 * 不传 signal 时行为与旧实现完全一致（无取消）。
 */
export async function acquireSeedthreeFarCard(
  key: string,
  build: (signal: AbortSignal) => Promise<TreeCardSet | null>,
  opts: { signal?: AbortSignal } = {},
): Promise<TreeCardSet | null> {
  // 已取消的订阅者先短路：否则会命中缓存并 +1 引用，而调用方已卸载不再释放
  if (opts.signal?.aborted) return null
  const hit = farCardCache.get(key)
  if (hit) {
    hit.refs++
    return hit.card
  }
  let entry = farCardInflight.get(key)
  if (!entry) {
    const controller = new AbortController()
    const promise = build(controller.signal).catch(() => null)
    entry = { promise, subscribers: 0, controller }
    farCardInflight.set(key, entry)
    void promise.then(card => {
      if (farCardInflight.get(key) === entry) farCardInflight.delete(key)
      if (!card) return
      if (controller.signal.aborted) {
        // 全部订阅者已取消：不挂回缓存，立即释放临时资源
        disposeTreeCardSet(card)
        return
      }
      registerOwnedCacheTextures(card, [
        card.texture,
        ...(card.topTexture ? [card.topTexture] : []),
        ...(card.views ?? []).map(view => view.texture),
      ])
      farCardCache.set(key, { card, refs: 0 })
    })
  }
  const inflight = entry
  inflight.subscribers++
  const onAbort = () => {
    inflight.subscribers--
    if (inflight.subscribers <= 0) inflight.controller.abort()
  }
  opts.signal?.addEventListener('abort', onAbort, { once: true })
  try {
    if (opts.signal?.aborted) {
      onAbort()
      return null
    }
    const card = await awaitUnlessAborted(inflight.promise, opts.signal)
    if (!card || opts.signal?.aborted) return null
    const cached = farCardCache.get(key)
    if (cached) cached.refs++
    else farCardCache.set(key, { card, refs: 1 })
    return card
  } finally {
    opts.signal?.removeEventListener('abort', onAbort)
  }
}

/** 释放远卡引用（最后一个引用 → 释放卡几何/材质/贴图并出缓存；重复释放为 no-op） */
export function releaseSeedthreeFarCard(key: string, card: TreeCardSet | null): void {
  if (!card) return
  const entry = farCardCache.get(key)
  if (!entry || entry.card !== card) return // 防御：异常释放不误伤
  entry.refs--
  if (entry.refs <= 0) {
    farCardCache.delete(key)
    disposeTreeCardSet(entry.card)
  }
}

// ── 新远卡资产缓存（方案 §7.2 / §7.3）─────────────────────────────────────
// 与上方 legacy `farCardCache` 并存、互不影响：legacy 键与语义完全不变；新表示由
// M3/M4 接入。新键包含 descriptor 全字段——不同画质/裁剪阈值/通道/像素算法版本
// 不得命中同一缓存；同键并发合并为一次烘焙；引用计数保证最后引用才释放。

interface CachedFarCardAsset {
  asset: FarCardAsset
  refs: number
}
interface InflightFarCardAsset {
  promise: Promise<FarCardAsset | null>
  subscribers: number
  controller: AbortController
}

const farCardAssetCache = new Map<string, CachedFarCardAsset>()
const farCardAssetInflight = new Map<string, InflightFarCardAsset>()

/** 唯一纹理集合释放：同一 Texture 只 dispose 一次（跨字段重复引用不二次销毁） */
export function disposeFarCardAsset(asset: FarCardAsset): void {
  const textures = new Set<THREE.Texture>(asset.textures)
  textures.forEach(t => t.dispose())
}

/** 测试/诊断：当前键的引用计数（0 = 不在缓存） */
export function farCardAssetRefCount(key: string): number {
  return farCardAssetCache.get(key)?.refs ?? 0
}

/**
 * 获取（共享）远卡资产：descriptor 全字段键 + 同键并发合并 + 订阅者取消。
 * 取消语义与 legacy 版一致：一个订阅者取消只减引用，全部取消才 abort 底层烘焙；
 * 被取消的订阅者返回 null 且不增加引用计数。
 */
export async function acquireFarCardAsset(
  descriptor: FarCardBakeDescriptor,
  build: (request: FarCardBakeRequest) => Promise<FarCardAsset | null>,
  opts: { source: FarCardBakeRequest['source']; signal?: AbortSignal },
): Promise<FarCardAsset | null> {
  const key = farCardCacheKey(descriptor)
  // 已取消的订阅者先短路：否则会命中缓存并 +1 引用，而调用方已卸载不再释放
  if (opts.signal?.aborted) return null
  const hit = farCardAssetCache.get(key)
  if (hit) {
    hit.refs++
    return hit.asset
  }

  let entry = farCardAssetInflight.get(key)
  // 全部旧订阅者已取消时，新一代不能再等待被终止的旧捕获。
  if (entry?.controller.signal.aborted) entry = undefined
  if (!entry) {
    const controller = new AbortController()
    const promise = build({ source: opts.source, descriptor, signal: controller.signal }).catch(
      () => null,
    )
    entry = { promise, subscribers: 0, controller }
    farCardAssetInflight.set(key, entry)
    void promise.then(asset => {
      if (farCardAssetInflight.get(key) === entry) farCardAssetInflight.delete(key)
      if (!asset) return
      if (controller.signal.aborted) {
        disposeFarCardAsset(asset)
        return
      }
      registerOwnedCacheTextures(asset, asset.textures)
      farCardAssetCache.set(key, { asset, refs: 0 })
    })
  }
  const inflight = entry
  inflight.subscribers++
  const onAbort = () => {
    inflight.subscribers--
    if (inflight.subscribers <= 0) inflight.controller.abort()
  }
  opts.signal?.addEventListener('abort', onAbort, { once: true })
  try {
    if (opts.signal?.aborted) {
      onAbort()
      return null
    }
    const asset = await awaitUnlessAborted(inflight.promise, opts.signal)
    if (!asset || opts.signal?.aborted) return null
    const cached = farCardAssetCache.get(key)
    if (cached) cached.refs++
    else farCardAssetCache.set(key, { asset, refs: 1 })
    return asset
  } finally {
    opts.signal?.removeEventListener('abort', onAbort)
  }
}

/** 释放资产引用（最后一个引用 → 唯一纹理集合释放并出缓存；重复释放为 no-op） */
export function releaseFarCardAsset(key: string, asset: FarCardAsset | null): void {
  if (!asset) return
  const entry = farCardAssetCache.get(key)
  if (!entry || entry.asset !== asset) return // 防御：异常释放不误伤
  entry.refs--
  if (entry.refs <= 0) {
    farCardAssetCache.delete(key)
    disposeFarCardAsset(entry.asset)
  }
}

/**
 * 视口上下文与材质实现统一放在 `far-cards/material.ts`（M3）；此处**只做再导出**，
 * 保持 M2 的公开面（`createFarCardMaterial(asset, viewportContext)`）不变。
 */
export type { FarCardViewportContext } from './far-cards/material'
export { createFarCardMaterial, updateFarCardMaterialViewport } from './far-cards/material'

/** 放置范围（面积式撒布区域） */
export interface PlacementBounds {
  minX: number
  maxX: number
  minZ: number
  maxZ: number
}

/** 远环水平树冠卡使用的槽位→地形法线缓存。近/中环不消费该数据。 */
export type TreeSlotNormals = Map<THREE.Matrix4, THREE.Vector3>
const TREE_SLOT_UP = new THREE.Vector3(0, 1, 0)

/** 按槽位位置采样远环水平树冠卡的局部地形法线。 */
export function sampleTreeSlotNormals(
  slots: THREE.Matrix4[],
  surfaceAt: SurfaceAt | null,
): TreeSlotNormals {
  const normals: TreeSlotNormals = new Map()
  if (!surfaceAt) return normals
  for (const slot of slots) {
    const sample = surfaceAt(slot.elements[12], slot.elements[14])
    if (sample) normals.set(slot, new THREE.Vector3(sample.nx, sample.ny, sample.nz))
  }
  return normals
}

/** 地形弯曲/恢复后重采样远环水平树冠卡法线。 */
export function resampleTreeSlotNormals(
  slots: THREE.Matrix4[],
  surfaceAt: SurfaceAt | null,
  normals: TreeSlotNormals,
): void {
  if (!surfaceAt) return
  for (const slot of slots) {
    const sample = surfaceAt(slot.elements[12], slot.elements[14])
    if (!sample) {
      normals.delete(slot)
      continue
    }
    const normal = normals.get(slot) ?? new THREE.Vector3()
    normal.set(sample.nx, sample.ny, sample.nz)
    normals.set(slot, normal)
  }
}

/** 放置槽位生成参数（来自 trees.placement 配置 + 地形采样） */
export interface SlotOptions {
  count: number
  /** 放置半径（m；useMeshBounds 时忽略） */
  radius: number
  /** 最小间距（m） */
  minDist: number
  /** 覆盖范围跟随绑定 mesh 包围盒（bounds 内均匀撒布） */
  useMeshBounds: boolean
  /** 绑定 mesh 世界包围盒（X/Z；useMeshBounds 时生效） */
  bounds: PlacementBounds | null
  /** 地形高度采样（null = 平地 y=0） */
  heightAt: HeightAt | null
  /** 贴地偏移（m） */
  heightOffset: number
  seed: number
}

/**
 * 面积式撒布槽位：bounds 内均匀（useMeshBounds）或半径圆盘均匀；
 * 每槽随机朝向/缩放（同一物种+种子可复现）；地形未命中（null）重试、minDist 拒绝。
 * 数量填不满（重试上限 30×count）时降级为已有槽位（不白屏，console 提示）。
 */
export function generateSlots(opts: SlotOptions): THREE.Matrix4[] {
  const N = opts.count
  const rng = new Rng(`slot:${opts.seed}`)
  const accepted: Array<{ x: number; z: number; y: number }> = []
  const area = opts.useMeshBounds && opts.bounds
  const cx = area ? (opts.bounds!.minX + opts.bounds!.maxX) / 2 : 0
  const cz = area ? (opts.bounds!.minZ + opts.bounds!.maxZ) / 2 : 0
  const halfX = area ? Math.max(0, (opts.bounds!.maxX - opts.bounds!.minX) / 2) : 0
  const halfZ = area ? Math.max(0, (opts.bounds!.maxZ - opts.bounds!.minZ) / 2) : 0
  const R = area ? Math.max(halfX, halfZ) : Math.max(opts.radius, 1)

  const attempts = Math.max(N * 30, 300)
  for (let i = 0; i < attempts && accepted.length < N; i++) {
    let x: number
    let z: number
    if (area) {
      x = cx + (rng.next() * 2 - 1) * halfX
      z = cz + (rng.next() * 2 - 1) * halfZ
    } else {
      const a = rng.range(0, Math.PI * 2)
      const r = R * Math.sqrt(rng.next())
      x = Math.cos(a) * r
      z = Math.sin(a) * r
    }
    let y = 0
    if (opts.heightAt) {
      const h = opts.heightAt(x, z)
      if (h === null) continue
      y = h
    }
    if (opts.minDist > 0) {
      let tooClose = false
      for (const p of accepted) {
        const dx = p.x - x
        const dz = p.z - z
        if (dx * dx + dz * dz < opts.minDist * opts.minDist) {
          tooClose = true
          break
        }
      }
      if (tooClose) continue
    }
    accepted.push({ x, z, y: y + opts.heightOffset })
  }
  if (accepted.length < N) {
    console.warn(
      `[SeedThreeRenderer] 撒布数量不足：${accepted.length}/${N}（区域过小或 minDist 过大）`,
    )
  }

  const slots: THREE.Matrix4[] = []
  const q = new THREE.Quaternion()
  const pos = new THREE.Vector3()
  const scl = new THREE.Vector3()
  const Y = new THREE.Vector3(0, 1, 0)
  for (const p of accepted) {
    q.setFromAxisAngle(Y, rng.range(0, Math.PI * 2))
    pos.set(p.x, p.y, p.z)
    scl.setScalar(rng.range(0.55, 1.15))
    slots.push(new THREE.Matrix4().compose(pos, q, scl))
  }
  return slots
}

/**
 * 泊松盘撒布槽位（用户确认「不再使用棵树来限制」）：
 * 只由「最大放置半径（m）+ 最小距离（m）」决定——区域内泊松圆盘采样（对齐森林
 * planTreeLayout 的密度语义：树数 = 区域面积/最小间距自然推导，无 count 指标）；
 * - useMeshBounds：绑定 mesh 包围盒矩形内泊松盘（复用 forest poissonDiscSampler）；
 * - 否则：半径圆盘内泊松盘（圆形边界 + 网格邻域检查，同 forest poisson 算法语义）；
 * - 地形未命中（heightAt null）→ 弃点（密度略降，不白屏）；
 * - 上限防爆：maxTrees（默认 200000，由 50000 提升）——树量=半径/间距组合
 *   爆炸时**不截断为聚集**而是改走均匀稀疏覆盖（见 ）；外环双卡下 20 万树
 *   ≈ 40 万卡实例 ≈ 26MB GPU 实例矩阵 buffer，分层判定 O(N) 在 2m 移动节流下安全。
 *   超出该量级的「近似无限」需 chunk 级流送生成（树位按需程序化生成），登记远期。
 * 修复（用户反馈「超大地形树林不起作用」）：
 *   **预估密度超上限时改走「均匀稀疏覆盖全区域」**——原实现先让泊松盘在超大区域
 *   （如 5km×3km、minDist 4m）饱和生成全部点（数百万~千万级）再截断：主线程卡死/
 *   崩溃（看起来「不起作用」），且截断后树只聚集在扩散起点角落。现在预估树数
 *   ≈ 面积×0.75/minDist² > maxTrees → 均匀网格 + jitter 撒布（覆盖全区域、不超上限、
 *   minDist 邻域轻量检查），无泊松饱和爆炸、无角落聚集。
 * 每槽随机朝向/缩放（同一物种+种子可复现）。
 */
export function generateSlotsPoisson(opts: {
  radius: number
  minDist: number
  /** 最大距离（树与树密度上界；缺省 = 2×minDist） */
  maxDist?: number
  useMeshBounds: boolean
  bounds: PlacementBounds | null
  heightAt: HeightAt | null
  heightOffset: number
  seed: number
  /** 上限（默认 200000；由 50000 提升——外环双卡量级安全边界，见函数头注释） */
  maxTrees?: number
}): THREE.Matrix4[] {
  const maxTrees = opts.maxTrees ?? 200000
  const minDist = Math.max(opts.minDist, 0.1)
  const maxDist = Math.max(minDist + 0.1, opts.maxDist ?? minDist * 2)
  const rng = new Rng(`slot-poisson:${opts.seed}`)
  const area = opts.useMeshBounds && opts.bounds
  const heightAt = opts.heightAt ?? (() => 0)
  const accepted: Array<{ x: number; z: number; y: number }> = []
  /**
   * 修复（用户反馈：大区域同时出现「超上限」与「槽位为空」）：
   * 此前 accept 只返回 boolean，**「地形未命中」(null) 与「超限」同为 false** →
   * 均匀分支/泊松分支在第一处未命中就 break（或 truncated）——真实地形常带空隙/
   * 边界精度/非三角区，第一个 miss 即终止 → 槽位空/极稀少。现在三态区分：
   * 'ok' 接受 / 'miss' 地形未命中（**跳过该点继续**）/ 'full' 超限（**才停止**）。
   */
  const tryAccept = (px: number, pz: number): 'ok' | 'miss' | 'full' => {
    if (accepted.length >= maxTrees) return 'full'
    const x = area ? opts.bounds!.minX + px : px
    const z = area ? opts.bounds!.minZ + pz : pz
    const h = heightAt(x, z)
    if (h === null) return 'miss'
    accepted.push({ x, z, y: h + opts.heightOffset })
    return 'ok'
  }

  // 区域尺寸与预估密度：泊松饱和 ≈ 0.75 点/minDist²（每点占 0.75·minDist² 六角胞）
  const regionW = area
    ? Math.max(opts.bounds!.maxX - opts.bounds!.minX, 1)
    : Math.max(opts.radius * 2, 2)
  const regionD = area ? Math.max(opts.bounds!.maxZ - opts.bounds!.minZ, 1) : regionW
  const areaEst = regionW * regionD
  const estN = Math.ceil((areaEst * 0.75) / (minDist * minDist))

  if (estN > maxTrees) {
    // 超限分支：均匀网格 + jitter 覆盖全区域（不饱和爆炸；上限内尽可能均匀）
    const nx = Math.max(1, Math.round(Math.sqrt((maxTrees * regionW) / regionD)))
    const nz = Math.max(1, Math.ceil(maxTrees / nx))
    const cellW = regionW / nx
    const cellD = regionD / nz
    const cells = new Map<number, { x: number; z: number }>()
    const cellOf = (gx: number, gz: number) => gz * nx + gx
    outer: for (let gz = 0; gz < nz; gz++) {
      for (let gx = 0; gx < nx; gx++) {
        if (accepted.length >= maxTrees) break outer
        const px = (gx + rng.next()) * cellW
        const pz = (gz + rng.next()) * cellD
        // 圆盘边界裁剪（非 bounds 模式）
        if (
          !area &&
          (px - regionW / 2) * (px - regionW / 2) + (pz - regionD / 2) * (pz - regionD / 2) >
            opts.radius * opts.radius
        ) {
          continue
        }
        // 轻量 minDist 邻域检查（3×3；网格间距 ≥ minDist 时几乎不拒绝）
        let tooClose = false
        for (let dz = -1; dz <= 1 && !tooClose; dz++) {
          for (let dx = -1; dx <= 1 && !tooClose; dx++) {
            const n = cells.get(cellOf(gx + dx, gz + dz))
            if (!n) continue
            const ddx = px - n.x
            const ddz = pz - n.z
            if (ddx * ddx + ddz * ddz < minDist * minDist) tooClose = true
          }
        }
        if (tooClose) continue
        const r = tryAccept(px, pz)
        if (r === 'full') break outer
        if (r !== 'ok') continue // 未命中跳过该格继续（不再中断）
        cells.set(cellOf(gx, gz), { x: px, z: pz })
      }
    }
    console.warn(
      `[SeedThreeRenderer] 树林超过上限 ${maxTrees} 棵（区域过密/过大），已按均匀稀疏覆盖全区域——请调大最小/最大距离或缩小覆盖范围`,
    )
  } else if (area) {
    // 矩形泊松盘（对齐森林 poissonDiscSampler，网格 5×5 邻域保证最小间距；密度区间 [min,max]）
    const pts = poissonDiscSampler(regionW, regionD, minDist, () => rng.next(), maxDist)
    for (const p of pts) {
      const r = tryAccept(p.x, p.z)
      if (r === 'full') break // 仅超限停止；未命中跳过继续
    }
  } else {
    // 圆盘泊松盘：矩形网格 + 圆内校验（与 forest poisson 同为「最小间距 + 避格子感」）
    const R = Math.max(opts.radius, 1)
    const cellSize = minDist / Math.SQRT2
    const cols = Math.max(1, Math.ceil((R * 2) / cellSize))
    const grid = new Int32Array(cols * cols).fill(-1)
    const pts: Array<[number, number]> = []
    const active: number[] = []
    const cellOf = (x: number, z: number) =>
      Math.floor((x + R) / cellSize) + Math.floor((z + R) / cellSize) * cols
    pts.push([rng.next() * R * 2 - R, rng.next() * R * 2 - R])
    active.push(0)
    grid[cellOf(pts[0][0], pts[0][1])] = 0
    let truncated = false
    while (active.length > 0 && !truncated) {
      const ai = Math.floor(rng.next() * active.length)
      const pi = active[ai]
      const [px, pz] = pts[pi]
      let found = false
      for (let k = 0; k < 30 && !truncated; k++) {
        const angle = rng.next() * Math.PI * 2
        const rr = minDist + rng.next() * (maxDist - minDist)
        const nx = px + Math.cos(angle) * rr
        const nz = pz + Math.sin(angle) * rr
        if (nx * nx + nz * nz > R * R) continue
        const gx = Math.floor((nx + R) / cellSize)
        const gz = Math.floor((nz + R) / cellSize)
        let tooClose = false
        for (let dz = -2; dz <= 2 && !tooClose; dz++) {
          for (let dx = -2; dx <= 2 && !tooClose; dx++) {
            const gxn = gx + dx
            const gzn = gz + dz
            if (gxn < 0 || gxn >= cols || gzn < 0 || gzn >= cols) continue
            const ni = grid[gxn + gzn * cols]
            if (ni < 0) continue
            const n = pts[ni]
            const dxs = nx - n[0]
            const dzs = nz - n[1]
            if (dxs * dxs + dzs * dzs < minDist * minDist) tooClose = true
          }
        }
        if (!tooClose) {
          const r = tryAccept(nx, nz)
          if (r === 'full') {
            truncated = true
            break
          }
          if (r === 'miss') continue // 未命中点不进网格、继续尝试其他候选
          pts.push([nx, nz])
          active.push(pts.length - 1)
          grid[cellOf(nx, nz)] = pts.length - 1
          found = true
          break
        }
      }
      if (!found) active.splice(ai, 1)
    }
  }
  if (accepted.length === 0) {
    console.warn(
      '[SeedThreeRenderer] 树林槽位为空：地形高度采样全部未命中或区域无可用范围——请检查地形/覆盖范围配置',
    )
  }

  const slots: THREE.Matrix4[] = []
  const q = new THREE.Quaternion()
  const pos = new THREE.Vector3()
  const scl = new THREE.Vector3()
  const Y = new THREE.Vector3(0, 1, 0)
  for (const p of accepted) {
    q.setFromAxisAngle(Y, rng.range(0, Math.PI * 2))
    pos.set(p.x, p.y, p.z)
    scl.setScalar(rng.range(0.55, 1.15))
    slots.push(new THREE.Matrix4().compose(pos, q, scl))
  }
  return slots
}

/**
 * exemplar 树展开为 InstancedMesh 森林（POC forest.ts expandExemplar 移植 + 扩展：
 * 直接子级 InstancedMesh（如仙人掌刺桶）与群组嵌套均按 卡片展平 处理）：
 * - 普通 mesh（bark 骨架/茎）→ InstancedMesh(N)（槽位矩阵；aWind/aStemCenter 顶点属性随
 *   几何克隆，风幅度/相位按 SeedThree wind.js 语义工作；零 aWindVec/aAnchorPos 近似 POC）；
 * - InstancedMesh（卡片/刺桶）→ 槽位×实例 展平（k×N 单次 draw；aThickness/aTreeOrigin 重建，
 *   其余 per-instance 属性按槽重复 exemplar 初始值）。
 */
/**
 * 流送分块（增强 ）：按 (x,z) 将槽位分为 cell×cell 块（子集 + 块中心/半径）。
 * 对齐森林覆盖 附加 slotIdxs（槽位在 slots 中的原始下标）——
 * 块级环分配需要「块 → 全局槽位下标」映射（原始 slotsSub 只有矩阵副本，无法回引）。
 */
/**
 * 槽位分块索引（chunk 流送 ）：把 slots 按 (x,z) 包围盒等分为 cell×cell
 * 网格，返回每块的「全局槽位下标 + 块中心/半径」。只做纯数学、不复制矩阵——
 * 块内槽位矩阵由调用方按 idx 引用（避免大 N 下重复 Matrix4 副本）。
 */
export function partitionSlots(
  slots: THREE.Matrix4[],
  cell: number,
): Array<{ idx: number[]; cx: number; cz: number; r: number; w: number; d: number }> {
  let minX = Infinity
  let maxX = -Infinity
  let minZ = Infinity
  let maxZ = -Infinity
  for (const m of slots) {
    const x = m.elements[12]
    const z = m.elements[14]
    if (x < minX) minX = x
    if (x > maxX) maxX = x
    if (z < minZ) minZ = z
    if (z > maxZ) maxZ = z
  }
  if (cell <= 1 || slots.length === 0) {
    // 修复（用户反馈「斜坡 mesh 无元素」）：旧分支硬编码块中心 (0,0)、r=0——
    // 树少（cell=1）的 mesh 元素全部撒到**世界原点**小圈（mesh 在远处 → 元素全不可见，
    // 树 tier 分类也因原点距错误全 hidden）。改为按槽位包围盒推导真实单块（与多块同语义）。
    if (slots.length === 0) return [{ idx: [], cx: 0, cz: 0, r: 0, w: 0, d: 0 }]
    const w = maxX - minX
    const d = maxZ - minZ
    return [
      {
        idx: slots.map((_m, i) => i),
        cx: (minX + maxX) / 2,
        cz: (minZ + maxZ) / 2,
        r: Math.hypot(w, d) / 2,
        w,
        d,
      },
    ]
  }
  const w = maxX - minX || 1
  const d = maxZ - minZ || 1
  const buckets = new Map<number, number[]>()
  for (let i = 0; i < slots.length; i++) {
    const m = slots[i]
    const x = m.elements[12]
    const z = m.elements[14]
    const ix = Math.min(cell - 1, Math.floor(((x - minX) / w) * cell))
    const iz = Math.min(cell - 1, Math.floor(((z - minZ) / d) * cell))
    const key = iz * cell + ix
    if (!buckets.has(key)) buckets.set(key, [])
    buckets.get(key)!.push(i)
  }
  const cellW = w / cell
  const cellD = d / cell
  return [...buckets.entries()].map(([key, idx]) => {
    const ix = key % cell
    const iz = Math.floor(key / cell)
    return {
      idx,
      cx: minX + (ix + 0.5) * cellW,
      cz: minZ + (iz + 0.5) * cellD,
      r: Math.hypot(cellW, cellD) / 2,
      // 块矩形尺寸（元素层亚圆撒布按矩形覆盖；旧消费方忽略即可）
      w: cellW,
      d: cellD,
    }
  })
}

/**
 * 分块目标数 → cell 网格数（chunk 流送）：按「每块期望树数」自适应块粒度——
 * 树总量越大块越细，近/中环块内树数不随覆盖面积膨胀（近环高模预算稳定）。
 * 返回 ≥1（cell=1 = 全量单块，退化为旧版无分块语义）。
 */
export function chunkCellForSlotCount(n: number, targetPerChunk = 48): number {
  return Math.max(1, Math.round(Math.sqrt(Math.max(n, 1) / Math.max(targetPerChunk, 1))))
}

/**
 * 多物种成片混交（用户「可以选取多种树进行分布」——拍板
 * **成片混交**：块内单一物种、相邻块不同 = 成片树林感；多物种**由用户决定是否启用**，
 * speciesMix 非空才走此路径）：
 * 把 partitionSlots 产出的块按 weight 轮盘独立抽给各物种（Rng(`block-mix:${seed}`)
 * 可复现——同配置同种子 = 同一次块分配）；
 * 返回 [块下标 → 物种下标]（长度 = blocks.length）；
 * 调用方按物种分组其块（idx 引用各自槽位）→ 每物种独立 slots/chunks 实例化
 * SeedthreeStreamer（核心流送/桶机制零改动）。
 * 防御：blocks 空 → []；权重和 ≤ 0 → 全部物种 0。
 */
export function assignBlocksToSpecies(
  blocks: Array<{ idx: number[] }>,
  weights: number[],
  blockSeed: number,
): number[] {
  const w = weights.map(x => Math.max(0, x))
  const total = w.reduce((a, b) => a + b, 0)
  if (blocks.length === 0) return []
  if (total <= 0) return blocks.map(() => 0)
  const rng = new Rng(`block-mix:${blockSeed}`)
  const out: number[] = new Array(blocks.length)
  for (let i = 0; i < blocks.length; i++) {
    let r = rng.range(0, total)
    let chosen = w.length - 1
    for (let s = 0; s < w.length; s++) {
      r -= w[s]
      if (r < 0) {
        chosen = s
        break
      }
    }
    out[i] = chosen
  }
  return out
}

/**
 * 多物种**槽位级**轮盘（小区域退化路径 块数 < 4×物种数时
 * 块级成片退化为「整块单一物种」（如 cell=1 的单块 mesh、11~52 棵树 → 整片一种树，
 * 用户预期「多种树分布」落空）——该情形改为**每槽位独立轮盘**：区域内交错混合、
 * 比例贴近权重。
 * 返回 [槽位下标 → 物种下标]（Uint8Array，长度 = slotCount）；可复现（Rng(`${domain}:${seed}`)）。
 * domain 参数（随机混交方案 §3.2）：缺省 'slot-mix' = 小区域退化路径
 * 既有语义（既有调用零改动）；随机混交传 'chunk-slot-mix'（独立种子域，与
 * block-mix / slot-mix 隔离——切换模式不污染既有分布）。
 */
export function assignSlotsToSpecies(
  slotCount: number,
  weights: number[],
  seed: number,
  domain = 'slot-mix',
): Uint8Array {
  const w = weights.map(x => Math.max(0, x))
  const total = w.reduce((a, b) => a + b, 0)
  const out = new Uint8Array(Math.max(0, slotCount))
  if (slotCount <= 0 || total <= 0) return out
  const rng = new Rng(`${domain}:${seed}`)
  for (let i = 0; i < slotCount; i++) {
    let r = rng.range(0, total)
    let chosen = w.length - 1
    for (let s = 0; s < w.length; s++) {
      r -= w[s]
      if (r < 0) {
        chosen = s
        break
      }
    }
    out[i] = chosen
  }
  return out
}

/**
 * 随机混交分组（方案 §3.2，用户「增加一个不是成片混交的随机混交模式」）：
 * 把「逐棵物种归属」（assignSlotsToSpecies 的产出）按 (块 × 物种) 聚合为每物种的
 * 块子集——块粒度与块包围体不变（子块沿用原块 cx/cz/r），只有非空子块产出。
 * 纯函数、无随机（随机性全在 assignSlotsToSpecies 的 Rng 域内）。
 * 返回：speciesSlotsIdx[s] = 该物种槽位的全局下标（按块顺序拼接）；
 *       speciesChunks[s][k] = { idx: 该槽位在 speciesSlotsIdx[s] 内的**物种内累进下标**
 *       （start + k，与成片分支同构——SeedthreeStreamer 以 blocks[bi].idx 引用本
 *       streamer 的 slots，故子块 idx 既不是全局下标、也不是「块内从 0 计」），
 *       cx/cz/r: 沿用原块 }。
 * 防御：chunks 空 → 两个空数组；owned[gi] 越界（<0 / ≥ speciesCount / undefined）→
 * 该槽位跳过。
 */
export function groupChunkSlotsBySpecies(
  chunks: Array<{ idx: number[]; cx: number; cz: number; r: number }>,
  owned: Uint8Array,
  speciesCount: number,
): {
  speciesSlotsIdx: number[][]
  speciesChunks: Array<Array<{ idx: number[]; cx: number; cz: number; r: number }>>
} {
  const speciesSlotsIdx: number[][] = Array.from({ length: speciesCount }, () => [])
  const speciesChunks: Array<Array<{ idx: number[]; cx: number; cz: number; r: number }>> =
    Array.from({ length: speciesCount }, () => [])
  for (const c of chunks) {
    // 块内按归属分组（保持块内原顺序；越界归属跳过）
    const grouped: number[][] = Array.from({ length: speciesCount }, () => [])
    for (const gi of c.idx) {
      const s = owned[gi]
      if (s >= 0 && s < speciesCount) grouped[s].push(gi)
    }
    for (let s = 0; s < speciesCount; s++) {
      if (grouped[s].length === 0) continue
      const start = speciesSlotsIdx[s].length
      for (const gi of grouped[s]) speciesSlotsIdx[s].push(gi)
      speciesChunks[s].push({
        idx: grouped[s].map((_, k) => start + k),
        cx: c.cx,
        cz: c.cz,
        r: c.r,
      })
    }
  }
  return { speciesSlotsIdx, speciesChunks }
}

/**
 * 元素层区域分区（「纯元素预设」——树开关关闭、仅草/灌木/岩石/
 * 枯枝时无树槽位可用，不能走 partitionSlots(slots)）：
 * 按放置区域（mesh 包围盒矩形 / 手动半径圆盘外接正方形）密铺与 partitionSlots 同构的
 * 块网格（idx 空、w/d 精确、r=对角线一半），供 SeedthreeElementStreamer 消费：
 * - 块边长目标 targetBlockSize（默认 128m）：对齐元素层 SCATTER_RADIUS=64（块边长
 *   ≤128 时 subCircles n≤2，亚圆半径 < 210m vendor 撒布上限，无截断）；
 * - 与树的近/中环/远环无关（元素仅为近/中环内可见，middleRadius 由 rings 配置）；
 * - 非 bounds 圆盘中心取原点（对齐 generateSlots 旧半径语义；generateSlotsPoisson
 *   的非 bounds 平移留在树路径，两处区域由 placement 配置保证一致）。
 */
export function partitionAreaForElements(opts: {
  useMeshBounds: boolean
  bounds: PlacementBounds | null
  radius: number
  targetBlockSize?: number
}): Array<{ idx: number[]; cx: number; cz: number; r: number; w: number; d: number }> {
  const target = Math.max(1, opts.targetBlockSize ?? 128)
  let minX: number
  let maxX: number
  let minZ: number
  let maxZ: number
  if (opts.useMeshBounds && opts.bounds) {
    minX = opts.bounds.minX
    maxX = opts.bounds.maxX
    minZ = opts.bounds.minZ
    maxZ = opts.bounds.maxZ
  } else {
    const r = Math.max(opts.radius, 1)
    minX = -r
    maxX = r
    minZ = -r
    maxZ = r
  }
  const w = maxX - minX
  const d = maxZ - minZ
  if (!Number.isFinite(w) || !Number.isFinite(d) || w <= 0 || d <= 0) return []
  const nx = Math.max(1, Math.ceil(w / target))
  const nz = Math.max(1, Math.ceil(d / target))
  const cw = w / nx
  const cd = d / nz
  const blocks: Array<{ idx: number[]; cx: number; cz: number; r: number; w: number; d: number }> =
    []
  for (let gz = 0; gz < nz; gz++) {
    for (let gx = 0; gx < nx; gx++) {
      blocks.push({
        idx: [],
        cx: minX + (gx + 0.5) * cw,
        cz: minZ + (gz + 0.5) * cd,
        r: Math.hypot(cw, cd) / 2,
        w: cw,
        d: cd,
      })
    }
  }
  return blocks
}

export function splitSlotsIntoChunks(
  slots: THREE.Matrix4[],
  cell: number,
): Array<{
  slotsSub: THREE.Matrix4[]
  slotIdxs: number[]
  cx: number
  cz: number
  r: number
}> | null {
  if (cell <= 1) return null
  return partitionSlots(slots, cell).map(p => ({
    slotsSub: p.idx.map(i => slots[i]),
    slotIdxs: p.idx,
    cx: p.cx,
    cz: p.cz,
    r: p.r,
  }))
}

export function expandTreeLevel(
  exemplar: THREE.Object3D,
  slots: THREE.Matrix4[],
  seed: number,
  /** 分块流送（用户验收增强）：cell×cell 网格分块 + 距离显隐元数据 */
  chunk?: { cell: number; viewDistance: number },
): THREE.Group {
  const rng = new Rng(`poc-expand:${seed}`)
  const g = new THREE.Group()
  g.name = 'SeedthreeTrees'

  /** 按 (x,z) 将槽位分为 cell×cell 块（子集 + 块中心/半径） */
  const splitChunks = (): Array<{
    slotsSub: THREE.Matrix4[]
    cx: number
    cz: number
    r: number
  }> | null => {
    if (!chunk) return null
    return splitSlotsIntoChunks(slots, chunk.cell)
  }

  /** 展平 exemplar 到目标 group（槽位子集，距离分块用） */
  const flattenInto = (target: THREE.Group, slotsSub: THREE.Matrix4[]) => {
    const n = slotsSub.length
    if (n === 0) return

    const flattenInstancedBucket = (inst: THREE.InstancedMesh) => {
      const k = inst.count
      const total = k * n
      const geo = inst.geometry.clone()
      // 每实例厚度随机（0.4~1.0）
      const thick = new Float32Array(total)
      for (let t = 0; t < total; t++) thick[t] = 0.4 + 0.6 * rng.next()
      geo.setAttribute('aThickness', new THREE.InstancedBufferAttribute(thick, 1))
      // 每实例树原点（槽位位置）—— 卡片材质 aTreeOrigin 读此
      const origins = new Float32Array(total * 3)
      for (let i = 0; i < n; i++) {
        const m = slotsSub[i].elements
        for (let j = 0; j < k; j++) {
          origins[(i * k + j) * 3] = m[12]
          origins[(i * k + j) * 3 + 1] = m[13]
          origins[(i * k + j) * 3 + 2] = m[14]
        }
      }
      geo.setAttribute('aTreeOrigin', new THREE.InstancedBufferAttribute(origins, 3))
      // 其余 per-instance 属性 tile 每槽 k 份（aWindVec/aAnchorPos 原值近似）
      const rebuilt = new Set(['aThickness', 'aTreeOrigin'])
      for (const [name, attr] of Object.entries(inst.geometry.attributes)) {
        if (
          !(attr as THREE.InstancedBufferAttribute).isInstancedBufferAttribute ||
          rebuilt.has(name)
        )
          continue
        const src = attr as THREE.InstancedBufferAttribute
        type TypedArrayCtor = new (
          n: number,
        ) => Float32Array | Uint16Array | Uint32Array | Int16Array | Int32Array
        const arr = new (src.array.constructor as TypedArrayCtor)(total * src.itemSize)
        for (let i = 0; i < n; i++) {
          arr.set(src.array.subarray(0, k * src.itemSize), i * k * src.itemSize)
        }
        geo.setAttribute(name, new THREE.InstancedBufferAttribute(arr, src.itemSize))
      }
      // 实例矩阵：slot × 桶内实例 组合（冻结于 exemplar 初始状态）
      const im = new THREE.InstancedMesh(geo, inst.material, total)
      im.frustumCulled = false
      const cardM = new THREE.Matrix4()
      const out = new THREE.Matrix4()
      for (let i = 0; i < n; i++) {
        for (let j = 0; j < k; j++) {
          inst.getMatrixAt(j, cardM)
          out.multiplyMatrices(slotsSub[i], cardM)
          im.setMatrixAt(i * k + j, out)
        }
      }
      im.instanceMatrix.needsUpdate = true
      target.add(im)
    }

    const visit = (node: THREE.Object3D) => {
      for (const child of node.children) {
        const mesh = child as THREE.Mesh
        if ((mesh as THREE.InstancedMesh).isInstancedMesh) {
          flattenInstancedBucket(mesh as THREE.InstancedMesh)
        } else if (mesh.isMesh) {
          // bark 骨架桶（仅骨架；卡片/刺等 instanced 由桶处理）
          const geo = mesh.geometry.clone()
          geo.setAttribute(
            'aWindVec',
            new THREE.InstancedBufferAttribute(new Float32Array(n * 3), 3),
          )
          geo.setAttribute(
            'aAnchorPos',
            new THREE.InstancedBufferAttribute(new Float32Array(n * 3), 3),
          )
          const im = new THREE.InstancedMesh(geo, mesh.material, n)
          im.frustumCulled = false
          for (let i = 0; i < n; i++) im.setMatrixAt(i, slotsSub[i])
          im.instanceMatrix.needsUpdate = true
          target.add(im)
        } else if (child.children.length > 0) {
          // 嵌套群组（卡片桶封装层级）：递归处理
          visit(child)
        }
      }
    }
    visit(exemplar)
  }

  const chunks = splitChunks()
  if (!chunks) {
    flattenInto(g, slots)
  } else {
    const chunkObjs: Array<{
      obj: THREE.Group
      x: number
      z: number
      r: number
      slots: THREE.Matrix4[]
    }> = []
    for (let i = 0; i < chunks.length; i++) {
      const c = chunks[i]
      const cg = new THREE.Group()
      cg.name = `S3Chunk_${i}`
      flattenInto(cg, c.slotsSub)
      cg.userData = { chunkCX: c.cx, chunkCZ: c.cz, chunkR: c.r }
      g.add(cg)
      chunkObjs.push({ obj: cg, x: c.cx, z: c.cz, r: c.r, slots: c.slotsSub })
    }
    g.userData.chunkMeta = { viewDistance: chunk!.viewDistance, chunks: chunkObjs }
  }
  return g
}

/**
 * 流送辅助（增强 ）：把 exemplar 展平到目标 group（供近距 LOD1 层·
 * 块级懒生成复用；材质降级由调用方处理）。
 */
export function flattenTreeLevelTo(
  target: THREE.Group,
  exemplar: THREE.Object3D,
  slotsSub: THREE.Matrix4[],
  seed: number,
): void {
  const rng = new Rng(`poc-expand:${seed}`)
  const n = slotsSub.length
  const visit = (node: THREE.Object3D) => {
    for (const child of node.children) {
      const mesh = child as THREE.Mesh
      if ((mesh as THREE.InstancedMesh).isInstancedMesh) {
        const inst = mesh as THREE.InstancedMesh
        const k = inst.count
        const total = k * n
        const geo = inst.geometry.clone()
        const thick = new Float32Array(total)
        for (let t = 0; t < total; t++) thick[t] = 0.4 + 0.6 * rng.next()
        geo.setAttribute('aThickness', new THREE.InstancedBufferAttribute(thick, 1))
        const origins = new Float32Array(total * 3)
        for (let i = 0; i < n; i++) {
          const m = slotsSub[i].elements
          for (let j = 0; j < k; j++) {
            origins[(i * k + j) * 3] = m[12]
            origins[(i * k + j) * 3 + 1] = m[13]
            origins[(i * k + j) * 3 + 2] = m[14]
          }
        }
        geo.setAttribute('aTreeOrigin', new THREE.InstancedBufferAttribute(origins, 3))
        const im = new THREE.InstancedMesh(geo, inst.material, total)
        im.frustumCulled = false
        const cardM = new THREE.Matrix4()
        const out = new THREE.Matrix4()
        for (let i = 0; i < n; i++) {
          for (let j = 0; j < k; j++) {
            inst.getMatrixAt(j, cardM)
            out.multiplyMatrices(slotsSub[i], cardM)
            im.setMatrixAt(i * k + j, out)
          }
        }
        im.instanceMatrix.needsUpdate = true
        target.add(im)
      } else if (mesh.isMesh) {
        const geo = mesh.geometry.clone()
        geo.setAttribute('aWindVec', new THREE.InstancedBufferAttribute(new Float32Array(n * 3), 3))
        geo.setAttribute(
          'aAnchorPos',
          new THREE.InstancedBufferAttribute(new Float32Array(n * 3), 3),
        )
        const im = new THREE.InstancedMesh(geo, mesh.material, n)
        im.frustumCulled = false
        for (let i = 0; i < n; i++) im.setMatrixAt(i, slotsSub[i])
        im.instanceMatrix.needsUpdate = true
        target.add(im)
      } else if (child.children.length > 0) {
        visit(child)
      }
    }
  }
  visit(exemplar)
}

/**
 * 流送桶（对齐示例项目 rebinForest ）：一个 LOD 层一个「桶集合」——
 * 骨架 InstancedMesh（容量=N）+ 卡片 InstancedMesh（容量=N×k，k=exemplar 卡片实例数），
 * 每帧 rebinTreeBuckets 按 slot 到相机距离重写 count + 实例矩阵（per-tree 距离判定，
 * 与示例项目 forest 的「近=LOD2 几何/billboard 卡」重分语义一致；此处桌面三层
 * LOD0/LOD1/LOD2 各一套桶，距离阈值来自词表 lod1Dist/lod2Dist）。
 * 好处：只在构建时克隆一次几何，运行时只是矩阵重写（无新几何分配），
 * 远树不灭、只是换桶——视觉上是「同形态连续位移切换」，无 pop 闪烁。
 */
export interface TreeBucketSet {
  /** 骨架桶（每 slot 1 实例；骨架 mesh 材质/几何与 exemplar 共享克隆） */
  skeleton: THREE.InstancedMesh | null
  /** 卡片桶（每 slot k 实例；foliage 桶） */
  cards: Array<{ im: THREE.InstancedMesh; k: number }>
  /** 层签名（rebin 跳过无变化层；内部使用） */
  _lastSig?: string
}

/** 只记本侧实际生成的静态边界；弱键不延长私有mesh的存活期。 */
const staticBucketBounds = new WeakMap<
  THREE.InstancedMesh,
  {
    count: number
    matrix: THREE.InstancedBufferAttribute
    array: THREE.BufferAttribute['array']
    version: number
    geometry: THREE.BufferGeometry
    source: THREE.Sphere
    bounds: THREE.Sphere
  }
>()

/**
 * 构建一个 LOD 层的桶集合（容量=slots.length；实例矩阵/风属性按槽位懒填）。
 * aThickness/aTreeOrigin 等 per-instance 属性按每槽 k 份分配（对齐 flatten 语义），
 * 数值在首次 rebin 填入——构建侧只建缓冲，不写矩阵（区分「已展开」与「等待重分」）。
 */
export function createTreeBucketSet(
  exemplar: THREE.Object3D,
  capacity: number,
  seed: number,
  opts?: { enableCanopyLighting?: boolean },
): TreeBucketSet {
  const { set, thickness, steps } = allocateTreeBucketSet(exemplar, capacity, opts)
  steps.next()
  initializeTreeThicknessSteps(thickness, seed, Infinity).next()
  return set
}

/** 大桶私有候选随后会完整填充；首次上传前省去将被覆盖的单位矩阵预写。 */
function createBucketMesh(
  geometry: THREE.BufferGeometry,
  material: THREE.Material | THREE.Material[],
  count: number,
  stepped: boolean,
): THREE.InstancedMesh {
  if (!stepped || count <= 1024) return new THREE.InstancedMesh(geometry, material, count)
  const mesh = new THREE.InstancedMesh(geometry, material, 0)
  try {
    mesh.instanceMatrix = new THREE.InstancedBufferAttribute(new Float32Array(count * 16), 16)
    mesh.count = count
    return mesh
  } catch (error) {
    mesh.dispose()
    geometry.dispose()
    throw error
  }
}

/** 只分配私有缓冲；随机厚度按原mesh遍历顺序交给同步或分片初始化。 */
function allocateTreeBucketSet(
  exemplar: THREE.Object3D,
  capacity: number,
  opts?: { enableCanopyLighting?: boolean },
  stepped = false,
): { set: TreeBucketSet; thickness: Float32Array[]; steps: Generator<void> } {
  const set: TreeBucketSet = { skeleton: null, cards: [] }
  const thickness: Float32Array[] = []
  const sources: THREE.Mesh[] = []
  const visit = (node: THREE.Object3D) => {
    for (const child of node.children) {
      const mesh = child as THREE.Mesh
      if ((mesh as THREE.InstancedMesh).isInstancedMesh || mesh.isMesh) sources.push(mesh)
      else if (child.children.length > 0) visit(child)
    }
  }
  visit(exemplar)
  // 与最终桶一致：叶片全部保留，普通mesh仅保留最后一个骨架；小桶不额外让出。
  const rows =
    capacity *
    (Number(sources.some(mesh => !(mesh as THREE.InstancedMesh).isInstancedMesh)) +
      sources.reduce((n, mesh) => {
        const inst = mesh as THREE.InstancedMesh
        return n + (inst.isInstancedMesh ? inst.count : 0)
      }, 0))
  function* allocate(): Generator<void> {
    for (const mesh of sources) {
      if ((mesh as THREE.InstancedMesh).isInstancedMesh) {
        const inst = mesh as THREE.InstancedMesh
        const k = inst.count
        const total = k * capacity
        const geo = inst.geometry.clone()
        const thick = new Float32Array(total)
        thickness.push(thick)
        geo.setAttribute('aThickness', new THREE.InstancedBufferAttribute(thick, 1))
        geo.setAttribute(
          'aTreeOrigin',
          new THREE.InstancedBufferAttribute(new Float32Array(total * 3), 3),
        )
        // 仅普通 foliage / branch-card 树冠需要冠体法线；丝兰 cone 等 SSS 形态
        // 不具备冠体语义。远环及旧 rebin 路径不启用，避免额外实例属性内存。
        const isTreeCanopy = inst.name === 'foliage' || /^cards\d/.test(inst.name)
        let crownCenter: THREE.Vector3 | null = null
        let needsCrownBounds = false
        if (opts?.enableCanopyLighting && isTreeCanopy) {
          // 使用当前 LOD 的真实树冠中心，让迎光、侧光与背光面形成冠体转折。
          // 近中环与近源捕获共用此原点；每槽经 slot 矩阵变换。
          crownCenter = new THREE.Vector3()
          if (inst.boundingBox) inst.boundingBox.getCenter(crownCenter)
          else needsCrownBounds = true
          geo.setAttribute(
            'aCanopyOrigin',
            new THREE.InstancedBufferAttribute(new Float32Array(total * 3), 3),
          )
        }
        const im = createBucketMesh(geo, inst.material, total, stepped)
        // 对齐森林覆盖：桶一律 frustumCulled=false——
        // 桶是「任意距离子集」，包围球覆盖大片区域，相机旋转/缩放时整桶被视锥
        // 误剔 → 「移动视角大面积剔除」。可见性只由三环流送决定（同 forest
        // buildGroups / billboard 池策略：靠 chunk 流送边界控制开销）。
        // DynamicDrawUsage：rebin 每帧重写实例矩阵（对齐 forest billboards 池）。
        im.frustumCulled = false
        im.instanceMatrix.setUsage(THREE.DynamicDrawUsage)
        // 先登记资源：模板容量分配或复制失败时，父生成器同样可以释放私有候选。
        set.cards.push({ im, k })
        // 缓存 exemplar 每卡片实例矩阵（rebin 直接 slot×card 组合）
        const cards: Array<THREE.Matrix4> = new Array(k)
        im.userData.cards = cards
        const rowBudget = stepped && rows > 1024 ? 1024 : Infinity
        if (needsCrownBounds) {
          const bounds = yield* copyColdCanopyTemplatesSteps(inst, cards, rowBudget)
          bounds.getCenter(crownCenter!)
          inst.boundingBox ??= bounds // 完整扫描才缓存；取消不留下局部边界。
        } else {
          // 已缓存/非冠体保持原复制热路径，避免每行携带冷边界状态。
          let remaining = rowBudget
          let sliceStarted = performance.now()
          for (let j = 0; j < k; j++) {
            const card = new THREE.Matrix4()
            inst.getMatrixAt(j, card)
            cards[j] = card // 固定容量逐行写入，避免模板数组扩容；每卡仍是独立矩阵。
            if (
              j + 1 < k &&
              (--remaining === 0 || (remaining % 64 === 0 && performance.now() - sliceStarted >= 2))
            ) {
              yield
              remaining = rowBudget
              sliceStarted = performance.now()
            }
          }
        }
        if (crownCenter) im.userData.canopyCenterLocal = crownCenter
        // 旗帜标记：LOD 高模桶的叶片/卡片桶（与远层卡桶/卡池一致，供 bloom 独立排除「树卡片」）
        im.userData.isTreeCard = true
      } else if (mesh.isMesh) {
        const geo = mesh.geometry.clone()
        geo.setAttribute(
          'aWindVec',
          new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3), 3),
        )
        geo.setAttribute(
          'aAnchorPos',
          new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3), 3),
        )
        const im = createBucketMesh(geo, mesh.material, capacity, stepped)
        im.frustumCulled = false
        im.instanceMatrix.setUsage(THREE.DynamicDrawUsage)
        // t32（V12）：既有行为 = 只保留最后一个骨架 mesh；被替换掉的实例网及其
        // cloned 几何必须显式释放，否则桶每次重建都会遗留几何 + 实例矩阵 buffer。
        if (set.skeleton) {
          set.skeleton.geometry.dispose()
          set.skeleton.dispose()
        }
        set.skeleton = im
      }
      // 单个Three构造不可拆；仅在私有大桶的mesh之间给调度器检查预算的机会。
      if (stepped && rows > 1024) yield
    }
  }
  return { set, thickness, steps: allocate() }
}

/** 冷冠体才进入这个循环；复用一次来源读取，保持Three逐实例Box3累积顺序。 */
function* copyColdCanopyTemplatesSteps(
  inst: THREE.InstancedMesh,
  cards: THREE.Matrix4[],
  rowBudget: number,
): Generator<void, THREE.Box3> {
  if (!inst.geometry.boundingBox) inst.geometry.computeBoundingBox()
  const sourceBounds = inst.geometry.boundingBox!
  const bounds = new THREE.Box3()
  const transformedBounds = new THREE.Box3()
  const k = inst.count
  let remaining = rowBudget
  let sliceStarted = performance.now()
  for (let j = 0; j < k; j++) {
    const card = new THREE.Matrix4()
    inst.getMatrixAt(j, card)
    cards[j] = card
    bounds.union(transformedBounds.copy(sourceBounds).applyMatrix4(card))
    if (
      j + 1 < k &&
      (--remaining === 0 || (remaining % 64 === 0 && performance.now() - sliceStarted >= 2))
    ) {
      yield
      remaining = rowBudget
      sliceStarted = performance.now()
    }
  }
  return bounds
}

/** 一个桶共用同一Rng，跨mesh保持原连续序列；小桶与公开同步创建不让出。 */
function* initializeTreeThicknessSteps(
  buffers: Float32Array[],
  seed: number,
  rowBudget: number,
): Generator<void> {
  const rng = new Rng(`poc-expand:${seed}`)
  let remaining = rowBudget
  let sliceStarted = performance.now()
  for (const buffer of buffers) {
    for (let row = 0; row < buffer.length; row++) {
      buffer[row] = 0.4 + 0.6 * rng.next()
      if (--remaining === 0 || (remaining % 64 === 0 && performance.now() - sliceStarted >= 2)) {
        yield
        remaining = rowBudget
        sliceStarted = performance.now()
      }
    }
  }
}

/** 仅供烘焙的一株近环等价桶；几何与材质私有，借用叶片纹理不释放。 */
export function prepareNearSourceCapture(
  exemplar: THREE.Object3D,
  seed = 0,
): {
  source: THREE.Object3D
  release: () => void
} {
  const wrapper = new THREE.Group()
  wrapper.add(exemplar.clone(true))
  const set = createStaticTreeBucketSet(wrapper, [new THREE.Matrix4()], seed, {
    enableCanopyLighting: true,
  })
  const group = new THREE.Group()
  const meshes = [set.skeleton, ...set.cards.map(c => c.im)].filter(
    (m): m is THREE.InstancedMesh => !!m,
  )
  meshes.forEach(m => {
    m.frustumCulled = false
    group.add(m)
  })
  const materials: THREE.Material[] = []
  let released = false
  const release = () => {
    if (released) return
    released = true
    materials.forEach(m => m.dispose())
    meshes.forEach(m => {
      m.geometry.dispose()
      m.dispose()
      group.remove(m)
    })
  }
  try {
    degradeSeedthreeMaterials(group, {
      enableCanopyLighting: true,
      onDegraded: m => materials.push(m),
    })
    group.updateMatrixWorld(true)
    return { source: group, release }
  } catch (error) {
    release()
    throw error
  }
}

/**
 * 按 slot 到相机距离把树重分到桶（rebin 模式，对齐示例项目 rebinForest）：
 * 每个 slot 独立判定（d<lod1Dist → 近层 / d<lod2Dist → 中层 / d<view+r → 远层 / 超 view 隐藏）。
 * 调用方先算好每层要含哪些 slot 的下标，逐层传入；本函数只做矩阵重写 + count 裁剪。
 * 性能（按需加载加固，对齐森林覆盖）：
 * - 层签名未变（idx 相同）→ 跳过矩阵重写（相机静止/层稳定时零开销）；
 * - 桶 frustumCulled=false（对齐森林覆盖），可见性只由流送环决定 → 无需
 *   computeBoundingSphere（省去每次 rebin 的按实例包围球重算）。
 */
export function rebinTreeBucketSet(
  set: TreeBucketSet,
  slotIndices: number[],
  slots: THREE.Matrix4[],
): void {
  const n = slotIndices.length
  // 层签名：idx 数组内容未变 → 无需重写（上次 rebin 的矩阵/贴图仍有效）
  const sig = slotIndices.length > 0 ? (slotIndices.join(',') as string) : ''
  if (set._lastSig === sig) return
  set._lastSig = sig
  if (set.skeleton) {
    const im = set.skeleton
    for (let i = 0; i < n; i++) im.setMatrixAt(i, slots[slotIndices[i]])
    im.count = n
    im.instanceMatrix.needsUpdate = true
  }
  for (const { im, k } of set.cards) {
    const cards = im.userData.cards as THREE.Matrix4[]
    const total = k * n
    const out = new THREE.Matrix4()
    const orig = im.geometry.attributes.aTreeOrigin as THREE.InstancedBufferAttribute | undefined
    const canopy = im.geometry.attributes.aCanopyOrigin as
      THREE.InstancedBufferAttribute | undefined
    const crownCenter = im.userData.canopyCenterLocal as THREE.Vector3 | undefined
    let w = 0
    const transformedCrown = new THREE.Vector3()
    for (let i = 0; i < n; i++) {
      const slot = slots[slotIndices[i]].elements
      if (canopy && crownCenter)
        transformedCrown.copy(crownCenter).applyMatrix4(slots[slotIndices[i]])
      for (let j = 0; j < k; j++) {
        out.multiplyMatrices(slots[slotIndices[i]], cards[j])
        im.setMatrixAt(w, out)
        if (orig) orig.setXYZ(w, slot[12], slot[13], slot[14])
        if (canopy) canopy.setXYZ(w, transformedCrown.x, transformedCrown.y, transformedCrown.z)
        w++
      }
    }
    im.count = total
    im.instanceMatrix.needsUpdate = true
    if (orig) orig.needsUpdate = true
    if (canopy) canopy.needsUpdate = true
  }
}

/**
 * 静态填满桶（chunk 流送 ）：把全部槽位一次性写入桶（骨架 count=N、
 * 卡片 count=k×N），运行期不再重写——chunk 桶内容只在「块级 tier 切换」时整体重建，
 * 无 per-tree rebin 的全量矩阵重写/上传（大面积流送的运行时零矩阵开销）。
 * 与 rebinTreeBucketSet 的差异：无层签名、每次调用无条件全量写入（桶构建后仅调用一次）。
 */
function composeTreeCardMatrix(
  out: THREE.Matrix4,
  slot: THREE.Matrix4,
  card: THREE.Matrix4,
  alignToTerrain: boolean,
  slotNormals: TreeSlotNormals | null,
  position: THREE.Vector3,
  rotation: THREE.Quaternion,
  scale: THREE.Vector3,
  align: THREE.Quaternion,
  finalRotation: THREE.Quaternion,
): void {
  const normal = alignToTerrain ? slotNormals?.get(slot) : undefined
  if (!normal || normal.lengthSq() < 1e-8) {
    out.multiplyMatrices(slot, card)
    return
  }
  slot.decompose(position, rotation, scale)
  align.setFromUnitVectors(TREE_SLOT_UP, normal)
  finalRotation.copy(align).multiply(rotation)
  out.compose(position, finalRotation, scale).multiply(card)
}

export function fillTreeBucketSet(
  set: TreeBucketSet,
  slots: THREE.Matrix4[],
  slotNormals: TreeSlotNormals | null = null,
): void {
  fillTreeBucketSetSteps(set, slots, slotNormals, Infinity).next()
}

/** 同步与候选共用填充实现；每64行检查2ms目标，每步最多1024行。 */
function* fillTreeBucketSetSteps(
  set: TreeBucketSet,
  slots: THREE.Matrix4[],
  slotNormals: TreeSlotNormals | null,
  rowBudget: number,
): Generator<void> {
  let remaining = rowBudget
  let sliceStarted = performance.now()
  const n = slots.length
  if (set.skeleton) {
    const im = set.skeleton
    im.count = n
    if (n > 0) {
      for (let i = 0; i < n; i++) {
        im.setMatrixAt(i, slots[i])
        if (--remaining === 0 || (remaining % 64 === 0 && performance.now() - sliceStarted >= 2)) {
          yield
          remaining = rowBudget
          sliceStarted = performance.now()
        }
      }
      im.instanceMatrix.needsUpdate = true
    }
  }
  for (const { im, k } of set.cards) {
    const total = k * n
    im.count = total
    if (n === 0) {
      im.instanceMatrix.needsUpdate = true
      continue
    }
    const cards = im.userData.cards as THREE.Matrix4[]
    const out = new THREE.Matrix4()
    const position = new THREE.Vector3()
    const rotation = new THREE.Quaternion()
    const scale = new THREE.Vector3()
    const align = new THREE.Quaternion()
    const finalRotation = new THREE.Quaternion()
    const alignToTerrain = im.userData.isTreeCardTop === true
    const orig = im.geometry.attributes.aTreeOrigin as THREE.InstancedBufferAttribute | undefined
    const canopy = im.geometry.attributes.aCanopyOrigin as
      THREE.InstancedBufferAttribute | undefined
    const referenceNormal = im.geometry.attributes.aReferenceGroundNormal as
      THREE.InstancedBufferAttribute | undefined
    const crownCenter = im.userData.canopyCenterLocal as THREE.Vector3 | undefined
    const transformedCrown = new THREE.Vector3()
    let w = 0
    for (let i = 0; i < n; i++) {
      const slot = slots[i].elements
      if (canopy && crownCenter) transformedCrown.copy(crownCenter).applyMatrix4(slots[i]!)
      for (let j = 0; j < k; j++) {
        composeTreeCardMatrix(
          out,
          slots[i]!,
          cards[j]!,
          alignToTerrain,
          slotNormals,
          position,
          rotation,
          scale,
          align,
          finalRotation,
        )
        im.setMatrixAt(w, out)
        if (orig) orig.setXYZ(w, slot[12], slot[13], slot[14])
        if (referenceNormal) {
          const normal = slotNormals?.get(slots[i]!)
          referenceNormal.setXYZ(w, normal?.x ?? 0, normal?.y ?? 1, normal?.z ?? 0)
        }
        if (canopy) canopy.setXYZ(w, transformedCrown.x, transformedCrown.y, transformedCrown.z)
        w++
        if (--remaining === 0 || (remaining % 64 === 0 && performance.now() - sliceStarted >= 2)) {
          yield
          remaining = rowBudget
          sliceStarted = performance.now()
        }
      }
    }
    im.instanceMatrix.needsUpdate = true
    if (orig) orig.needsUpdate = true
    if (canopy) canopy.needsUpdate = true
    if (referenceNormal) referenceNormal.needsUpdate = true
  }
}

/**
 * 构建并静态填满一个 LOD 层桶（chunk 流送用）：createTreeBucketSet + fillTreeBucketSet
 * 一步到位——桶内容 = chunk 内当前子集；后续容量内变化由updateStaticTreeBucketSet复用。
 * 注意：桶材质 = exemplar 共享材质（TSL/NodeMaterial），调用方（SeedthreeStreamer）
 * 构建后必须 degradeSeedthreeMaterials 降级，否则生产栈叶片/枝干不可见（实测）。
 */
export function createStaticTreeBucketSet(
  exemplar: THREE.Object3D,
  slots: THREE.Matrix4[],
  seed: number,
  opts?: { enableCanopyLighting?: boolean },
): TreeBucketSet {
  const set = createTreeBucketSet(exemplar, slots.length, seed, opts)
  fillTreeBucketSet(set, slots)
  // （性能评估）：静态桶（构建后零运行时重写、外层为 chunk 内槽位
  // 子集）的包络一次算死——computeBoundingSphere 按实例矩阵求包络（three r159+
  // InstancedMesh 支持）+ 余量（风摆/贴合误差）后开启视锥剔除：视野外 chunk 桶不再
  // 进绘制。原「桶一律 frustumCulled=false」是为防「实例扩散 + 几何包围球小」误剔的
  // 刻意设计（见 rebinTreeBucketSet.test 注释），静态桶下可安全收紧；桶重建（子集
  // 变化 → 本函数重入）包络同步更新。legacy rebinTreeBucketSet/createTreeBucketSet
  // 路径不改（保持其测试与行为）。
  enableStaticBucketCulling(set)
  return set
}

/**
 * 未挂载静态候选：小桶同步完成，大桶在分配及填充片之间让出，done后才可提交。
 * 调用return(undefined)取消时仅释放私有几何与实例缓冲，不释放借用的exemplar材质/贴图。
 * 分配、几何自身包围体仍为同步段，2ms是扫描/填充目标，不是整个建桶的硬时限。
 */
export function* buildStaticTreeBucketSetSteps(
  exemplar: THREE.Object3D,
  slots: THREE.Matrix4[],
  seed: number,
  opts?: { enableCanopyLighting?: boolean },
): Generator<void, TreeBucketSet | undefined, void> {
  const { set, thickness, steps } = allocateTreeBucketSet(exemplar, slots.length, opts, true)
  let handedOff = false
  try {
    yield* steps
    const rows =
      slots.length * (Number(!!set.skeleton) + set.cards.reduce((n, card) => n + card.k, 0))
    if (rows > 1024) {
      yield* initializeTreeThicknessSteps(thickness, seed, 1024)
      yield* fillTreeBucketSetSteps(set, slots, null, 1024)
      yield* staticBucketCullingSteps(set, 1024)
    } else {
      initializeTreeThicknessSteps(thickness, seed, Infinity).next()
      fillTreeBucketSet(set, slots)
      enableStaticBucketCulling(set)
    }
    handedOff = true
    return set
  } finally {
    if (!handedOff) {
      for (const mesh of [set.skeleton, ...set.cards.map(card => card.im)]) {
        mesh?.geometry.dispose()
        mesh?.dispose()
      }
    }
  }
}

/** 仅整理树行区间；不同属性再按k和itemSize换算，不修改调用方的行序列。 */
function markRows(attribute: THREE.BufferAttribute, k: number, rowRanges: readonly { start: number; count: number }[]) {
  if (!rowRanges.length) return
  const stride = k * attribute.itemSize
  if (!attribute.updateRanges.length) {
    // 行区间已经有序且合并，首批上传不必为每个属性重新排序。
    for (const range of rowRanges)
      attribute.addUpdateRange(range.start * stride, range.count * stride)
  } else {
    const ranges = [
      ...attribute.updateRanges,
      ...rowRanges.map(range => ({
        start: range.start * stride,
        count: range.count * stride,
      })),
    ].sort((a, b) => a.start - b.start)
    const merged: Array<{ start: number; count: number }> = []
    for (const range of ranges) {
      const last = merged.at(-1)
      if (last && range.start <= last.start + last.count)
        last.count = Math.max(last.count, range.start + range.count - last.start)
      else merged.push({ ...range })
    }
    attribute.clearUpdateRanges()
    for (const range of merged) attribute.addUpdateRange(range.start, range.count)
  }
  attribute.needsUpdate = true
}

function mergeTreeRowRanges(rows: readonly number[]): Array<{ start: number; count: number }> {
  const ranges: Array<{ start: number; count: number }> = []
  if (!rows.length) return ranges
  for (const row of [...rows].sort((a, b) => a - b)) {
    const last = ranges.at(-1)
    if (last && row <= last.start + last.count)
      last.count = Math.max(last.count, row - last.start + 1)
    else ranges.push({ start: row, count: 1 })
  }
  return ranges
}

/**
 * 同一静态桶容量内复用：骨架/叶片行与原点属性共同更新，缩短活跃count并刷新包围体。
 * 超容量或行描述不完整时返回false且不改旧表示，调用方继续走完整候选换层。
 */
export function updateStaticTreeBucketSet(
  set: TreeBucketSet,
  slots: THREE.Matrix4[],
  changedRows: readonly number[],
  sourceRows: readonly number[] = [],
): boolean {
  const n = slots.length
  const meshes = [...(set.skeleton ? [{ im: set.skeleton, k: 1 }] : []), ...set.cards]
  if (
    !meshes.length ||
    changedRows.some(row => !Number.isInteger(row) || row < 0 || row >= n) ||
    changedRows.some(
      row =>
        sourceRows[row] != null &&
        sourceRows[row] !== -1 &&
        (!Number.isInteger(sourceRows[row]) ||
          sourceRows[row]! < 0 ||
          meshes.some(({ im, k }) => (sourceRows[row]! + 1) * k > im.instanceMatrix.count)),
    ) ||
    meshes.some(({ im, k }) => !Number.isInteger(k) || k < 1 || n * k > im.instanceMatrix.count) ||
    set.cards.some(({ im, k }) => {
      const cards = im.userData.cards as THREE.Matrix4[] | undefined
      return !cards || cards.length !== k || cards.some(card => !card?.isMatrix4)
    })
  )
    return false
  for (const { im, k } of set.cards) {
    for (const name of ['aTreeOrigin', 'aCanopyOrigin', 'aThickness']) {
      const attribute = im.geometry.getAttribute(name)
      if (attribute && n * k > attribute.count) return false
      if (
        attribute &&
        changedRows.some(
          row => sourceRows[row]! >= 0 && (sourceRows[row]! + 1) * k > attribute.count,
        )
      )
        return false
    }
  }

  // 无改行且边界输入完全相同，不重复扫描每株的全部叶实例；非法描述仍先拒绝。
  if (
    !changedRows.length &&
    meshes.every(({ im, k }) => {
      const previous = staticBucketBounds.get(im)
      return (
        previous &&
        im.count === n * k &&
        previous.count === im.count &&
        previous.matrix === im.instanceMatrix &&
        previous.array === im.instanceMatrix.array &&
        previous.version === im.instanceMatrix.version &&
        previous.geometry === im.geometry &&
        im.frustumCulled &&
        im.geometry.boundingSphere?.equals(previous.source) &&
        im.boundingSphere?.equals(previous.bounds)
      )
    })
  )
    return true

  // 合并而非丢弃尚未上传的范围；同帧连续换层/交接不会漏掉前一次改写。
  const changedRanges = mergeTreeRowRanges(changedRows)
  if (set.skeleton) {
    const im = set.skeleton
    for (const row of changedRows) im.setMatrixAt(row, slots[row]!)
    im.count = n
    markRows(im.instanceMatrix, 1, changedRanges)
  }
  const matrix = new THREE.Matrix4()
  const crown = new THREE.Vector3()
  for (const { im, k } of set.cards) {
    const cards = im.userData.cards as THREE.Matrix4[]
    const origin = im.geometry.getAttribute('aTreeOrigin') as
      THREE.InstancedBufferAttribute | undefined
    const canopy = im.geometry.getAttribute('aCanopyOrigin') as
      THREE.InstancedBufferAttribute | undefined
    const center = im.userData.canopyCenterLocal as THREE.Vector3 | undefined
    const thickness = im.geometry.getAttribute('aThickness') as
      THREE.InstancedBufferAttribute | undefined
    const copiedRows = thickness
      ? changedRows.filter(
          row => sourceRows[row] != null && sourceRows[row]! >= 0 && sourceRows[row] !== row,
        )
      : []
    // 先取快照再回填，避免挪行相互覆盖；同株厚度随树走，不随GPU缓冲行变化。
    const values = new Array<number>(copiedRows.length * k)
    for (let i = 0; i < copiedRows.length; i++) {
      const source = sourceRows[copiedRows[i]!]! * k
      for (let leaf = 0; leaf < k; leaf++) values[i * k + leaf] = thickness!.getX(source + leaf)
    }
    for (let i = 0; i < copiedRows.length; i++) {
      const target = copiedRows[i]! * k
      for (let leaf = 0; leaf < k; leaf++) thickness!.setX(target + leaf, values[i * k + leaf]!)
    }
    for (const row of changedRows) {
      const slot = slots[row]!
      if (canopy && center) crown.copy(center).applyMatrix4(slot)
      for (let leaf = 0; leaf < k; leaf++) {
        const target = row * k + leaf
        matrix.multiplyMatrices(slot, cards[leaf]!)
        im.setMatrixAt(target, matrix)
        origin?.setXYZ(target, slot.elements[12]!, slot.elements[13]!, slot.elements[14]!)
        canopy?.setXYZ(target, crown.x, crown.y, crown.z)
      }
    }
    im.count = n * k
    markRows(im.instanceMatrix, k, changedRanges)
    if (origin) markRows(origin, k, changedRanges)
    if (canopy) markRows(canopy, k, changedRanges)
    if (thickness && copiedRows.length)
      markRows(
        thickness,
        k,
        copiedRows.length === changedRows.length ? changedRanges : mergeTreeRowRanges(copiedRows),
      )
  }
  enableStaticBucketCulling(set)
  return true
}

/** 静态桶保守剔除：按实例矩阵包络 + 余量，开 frustumCulled（余量防风摆边缘误剔） */
function enableStaticBucketCulling(set: TreeBucketSet): void {
  staticBucketCullingSteps(set, Infinity).next()
}

/** 与Three r184逐实例合并同序；只有未挂载的大桶候选会在扫描期间让出。 */
function* staticBucketCullingSteps(set: TreeBucketSet, rowBudget: number): Generator<void> {
  const margin = 2 // m：风摆/叶片位移/贴合误差余量（保守取值，宁可多画不可丢树）
  const matrix = new THREE.Matrix4()
  const sphere = new THREE.Sphere()
  let remaining = rowBudget
  let sliceStarted = performance.now()
  const ims = [set.skeleton, ...set.cards.map(c => c.im)]
  for (const im of ims) {
    if (!im) continue
    if (rowBudget === Infinity) im.computeBoundingSphere()
    else {
      if (!im.geometry.boundingSphere) im.geometry.computeBoundingSphere()
      const source = im.geometry.boundingSphere!
      im.boundingSphere ??= new THREE.Sphere()
      im.boundingSphere.makeEmpty()
      for (let row = 0; row < im.count; row++) {
        im.getMatrixAt(row, matrix)
        sphere.copy(source).applyMatrix4(matrix)
        im.boundingSphere.union(sphere)
        if (--remaining === 0 || (remaining % 64 === 0 && performance.now() - sliceStarted >= 2)) {
          yield
          remaining = rowBudget
          sliceStarted = performance.now()
        }
      }
    }
    if (im.boundingSphere) im.boundingSphere.radius += margin
    im.frustumCulled = true
    if (im.boundingSphere && im.geometry.boundingSphere) {
      staticBucketBounds.set(im, {
        count: im.count,
        matrix: im.instanceMatrix,
        array: im.instanceMatrix.array,
        version: im.instanceMatrix.version,
        geometry: im.geometry,
        source: im.geometry.boundingSphere.clone(),
        bounds: im.boundingSphere.clone(),
      })
    }
  }
}

/**
 * 树图池增量行重写（对齐森林 billboard 池语义）：
 * 池为「固定槽位」布局（slot i → 交叉行 i×k..i×k+k-1 + 顶片行 i；全局一份），
 * visible=true 写 slot×卡片矩阵（树图显示）、false 置零（树换层/隐藏 → 图隐藏）；
 * 只重写变化行 + 局部上传范围（BufferAttribute.addUpdateRange，three r159+）——
 * 避免整池全量矩阵重写/上传（大面积卡点②），树级分层时池行随层变化增量更新。
 */
export function updateFarCardRows(
  set: TreeBucketSet,
  slots: THREE.Matrix4[],
  updates: Array<{ slot: number; visible: boolean }>,
  slotNormals: TreeSlotNormals | null = null,
): void {
  const ranges = mergeTreeRowRanges(updates.map(update => update.slot))
  const zero = new THREE.Matrix4().makeScale(0, 0, 0)
  for (const { im, k } of set.cards) {
    const cards = im.userData.cards as THREE.Matrix4[]
    const position = new THREE.Vector3()
    const rotation = new THREE.Quaternion()
    const scale = new THREE.Vector3()
    const align = new THREE.Quaternion()
    const finalRotation = new THREE.Quaternion()
    const alignToTerrain = im.userData.isTreeCardTop === true
    const orig = im.geometry.attributes.aTreeOrigin as THREE.InstancedBufferAttribute | undefined
    const referenceNormal = im.geometry.attributes.aReferenceGroundNormal as
      THREE.InstancedBufferAttribute | undefined
    const out = new THREE.Matrix4()
    for (const u of updates) {
      const base = u.slot * k
      if (u.visible) {
        const slotEl = slots[u.slot].elements
        for (let j = 0; j < k; j++) {
          composeTreeCardMatrix(
            out,
            slots[u.slot]!,
            cards[j]!,
            alignToTerrain,
            slotNormals,
            position,
            rotation,
            scale,
            align,
            finalRotation,
          )
          im.setMatrixAt(base + j, out)
          if (orig) orig.setXYZ(base + j, slotEl[12], slotEl[13], slotEl[14])
          if (referenceNormal) {
            const normal = slotNormals?.get(slots[u.slot]!)
            referenceNormal.setXYZ(base + j, normal?.x ?? 0, normal?.y ?? 1, normal?.z ?? 0)
          }
        }
      } else {
        for (let j = 0; j < k; j++) {
          im.setMatrixAt(base + j, zero)
          if (orig) orig.setXYZ(base + j, 0, 0, 0)
        }
      }
    }
    markRows(im.instanceMatrix, k, ranges)
    if (orig) markRows(orig, k, ranges)
    if (referenceNormal) markRows(referenceNormal, k, ranges)
  }
}

/**
 * 交付缺陷修复（实测）：TSL/NodeMaterial 材质在孪生台生产栈
 * （fiber 8.18 bundle + WebGL2）不渲染 → 按 降级链 a 启用标准 PBR 材质
 * （几何/种子/贴图保留，丢 SSS/SPOM/TSL 特效）。对流送块桶同样适用——
 * SeedthreeStreamer 构建 LOD 桶后必须调用（卡桶材质是烘焙新造标准材质，无需降级）。
 * 单一实现：renderer 与 streamer 共用，不再各自内联。
 */
/**
 * 从 TSL NodeMaterial 节点图提取贴图：生产 bundle（build-client 把
 * `three/webgpu` 显式映射到 `build/three.webgpu.js` 压缩版）的 NodeMaterial **没有
 * `.map` getter**（jsm 源码版有）——vendor 构造传的 `{ map: tex }` 只写入
 * `colorNode` 节点树（`texture` → TextureNode）。degrade 前递归遍历 colorNode
 * 找 `isTextureNode` 取 `.texture/.value`（seen 防环）。
 */
function extractTextureFromNode(node: unknown, seen = new Set<unknown>()): THREE.Texture | null {
  if (!node || typeof node !== 'object' || seen.has(node)) return null
  seen.add(node)
  const n = node as {
    isTextureNode?: boolean
    texture?: THREE.Texture | null
    value?: THREE.Texture | null
  }
  if (n.isTextureNode) {
    const t = (n.texture ?? n.value) as THREE.Texture | null | undefined
    if (t && (t as { isTexture?: boolean }).isTexture) return t
  }
  for (const key of Object.keys(n as object)) {
    const v = (n as unknown as Record<string, unknown>)[key]
    if (v && typeof v === 'object') {
      const t = extractTextureFromNode(v, seen)
      if (t) return t
    }
  }
  return null
}

/** degrade 选项（桶级材质释放跟踪） */
export interface DegradeOptions {
  wind?: WindUniforms
  /** 每个新造标准材质建好时回调一次（调用方按桶记录，detach 时 release） */
  onDegraded?: (mat: THREE.Material) => void
  /** 仅近/中环实体树桶：启用逐树冠体法线与受阴影约束的叶片背光。 */
  enableCanopyLighting?: boolean
}

/**
 * WebGL 的 SeedThree 实体叶片受光。Three 的标准直接光和阴影仍是唯一太阳路径；
 * 这里只替换卡片几何法线为逐树冠体法线，并在方向光的阴影乘法之后补少量透光。
 * 仅静态近/中环桶调用；烘焙、elements、树干和远环不会装此 hook。
 */
function installCanopyLighting(material: THREE.MeshStandardMaterial, source: THREE.Material): void {
  const transmission = source.userData.gltfDiffuseTransmission as
    { color?: number[]; map?: THREE.Texture | null } | undefined
  const tr = transmission?.color ?? [0, 0, 0]
  const transmissionColor = new THREE.Color().setRGB(tr[0] ?? 0, tr[1] ?? 0, tr[2] ?? 0)
  const transmissionMap = material.map ? transmission?.map : null
  material.userData.seedthreeCanopyLighting = true
  // 仅保存可序列化的只读色值；捕获对象借用原透光图，不把 Texture 塞入 userData。
  material.userData.seedthreeLeafTransmissionColor = transmissionColor.toArray()
  material.customProgramCacheKey = () => `seedthree-canopy-v1:${transmissionMap ? 1 : 0}`
  material.onBeforeCompile = shader => {
    const begin = '#include <begin_vertex>'
    const normalBegin = '#include <normal_fragment_begin>'
    const normalMaps = '#include <normal_fragment_maps>'
    const lights = '#include <lights_fragment_begin>'
    const lightChunk = THREE.ShaderChunk.lights_fragment_begin
    const dirStart = lightChunk.indexOf('#if ( NUM_DIR_LIGHTS > 0 )')
    const dirEnd = lightChunk.indexOf('\n#endif', dirStart)
    const directCall =
      'RE_Direct( directLight, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight );'
    const directionBlock =
      dirStart >= 0 && dirEnd > dirStart ? lightChunk.slice(dirStart, dirEnd) : ''
    if (
      !shader.vertexShader.includes(begin) ||
      !shader.fragmentShader.includes(normalBegin) ||
      !shader.fragmentShader.includes(normalMaps) ||
      !shader.fragmentShader.includes(lights) ||
      !directionBlock.includes(directCall) ||
      !directionBlock.includes('directLight.color *=')
    ) {
      // Three 升级导致 chunk 锚点变化时显式诊断，安全回退到标准受光，避免静默缺光。
      console.error('SeedThree 近中环叶片受光注入失败：Three shader 锚点不匹配，已回退标准材质')
      return
    }

    shader.uniforms.seedthreeLeafTransmissionColor = { value: transmissionColor }
    if (transmissionMap) shader.uniforms.seedthreeLeafTransmissionMap = { value: transmissionMap }
    shader.vertexShader = `attribute vec3 aCanopyOrigin;
attribute float aThickness;
varying vec3 vSeedthreeCanopyVector;
varying float vSeedthreeLeafThickness;
${shader.vertexShader}`.replace(
      begin,
      `${begin}
vSeedthreeCanopyVector = ( modelMatrix * instanceMatrix * vec4( transformed, 1.0 ) ).xyz
  - ( modelMatrix * vec4( aCanopyOrigin, 1.0 ) ).xyz;
vSeedthreeLeafThickness = aThickness;`,
    )
    const transSample = transmissionMap
      ? 'texture2D( seedthreeLeafTransmissionMap, vMapUv ).r'
      : '1.0'
    const transUniform = transmissionMap ? 'uniform sampler2D seedthreeLeafTransmissionMap;' : ''
    const leafTransmission = `
vec3 seedthreeLeafTransmission = directLight.color
  * BRDF_Lambert( material.diffuseContribution )
  * seedthreeLeafTransmissionColor
  * ( 0.16 * vSeedthreeLeafThickness * ${transSample} )
  * pow( max( -dot( geometryNormal, directLight.direction ), 0.0 ), 2.0 );
reflectedLight.directDiffuse += seedthreeLeafTransmission;`
    const patchedDirection = directionBlock.replace(directCall, `${directCall}${leafTransmission}`)
    const patchedLights = lightChunk.replace(directionBlock, patchedDirection)
    shader.fragmentShader = `varying vec3 vSeedthreeCanopyVector;
varying float vSeedthreeLeafThickness;
uniform vec3 seedthreeLeafTransmissionColor;
${transUniform}
${shader.fragmentShader}`
      .replace(normalBegin, `${normalBegin}\nvec3 leafFlatNormal = normal;`)
      .replace(
        normalMaps,
        `${normalMaps}
vec3 seedthreeCanopyWorld = normalize( normalize( vSeedthreeCanopyVector ) + vec3( 0.0, 0.45, 0.0 ) );
vec3 seedthreeCanopyView = normalize( ( viewMatrix * vec4( seedthreeCanopyWorld, 0.0 ) ).xyz );
normal = normalize( seedthreeCanopyView + ( normal - leafFlatNormal ) * 0.9 );`,
      )
      .replace(lights, patchedLights)
  }
}

export function degradeSeedthreeMaterials(group: THREE.Object3D, opts?: DegradeOptions): void {
  group.traverse(o => {
    if (!(o as THREE.Mesh).isMesh) return
    const src = (o as THREE.Mesh).material as THREE.Material & {
      map?: THREE.Texture | null
      color?: THREE.Color
      colorNode?: unknown
      normalMap?: THREE.Texture | null
      normalNode?: unknown
      roughnessMap?: THREE.Texture | null
      roughness?: number
      metalness?: number
    }
    // （用户「树木都变白了/叶子白膜卡片」）：生产 bundle 的
    // NodeMaterial 无 .map getter（vendor 贴图只进 colorNode 节点图）——`src.map`
    // 恒 undefined，「保留 src?.color」落空为**保留叶子 SSS 内部 tint**
    // （0xDFE8C8 淡黄绿 ≈ 白膜）+ 贴图全丢 → 树发白/白膜卡。修复：
    // ① 从 colorNode 提取真实贴图（extractTextureFromNode）；
    // ② **有贴图 → 强制白（贴图自着色）；无贴图 → 保留源色（岩石灰岩 0x8a8578，
    // 目标不变）**。
    const srcMap = src?.map ?? extractTextureFromNode(src?.colorNode)
    // （性能评估）：按材质用途区分面剔除——叶片/草/灌木/树卡/刺
    // （vendor MeshSSSNodeMaterial 系，多为单面卡面，双面是外观必需）保留 DoubleSide；
    // 树干/枝条/岩石/枯枝（MeshStandardNodeMaterial 系，闭合几何）改 FrontSide 减少
    // 片元处理。未知/无标记材质回退 DoubleSide（与旧行为一致，防视觉回归）。
    const srcTyped = src as THREE.Material & {
      isMeshSSSNodeMaterial?: boolean
      isMeshStandardNodeMaterial?: boolean
      /** vendor makeFoliageMaterial 在 color 属性上挂物种 tint（叶色单一色源） */
    }
    // Three r184 的真实 SSS 类只声明 type，未提供 isMeshSSSNodeMaterial。
    // 仅查模拟标记会把叶片误分为实体：丢叶色、双面、树冠法线、法线图及透光。
    const leafLike = src.type === 'MeshSSSNodeMaterial' || !!srcTyped.isMeshSSSNodeMaterial
    const solidLike = !!srcTyped.isMeshStandardNodeMaterial && !leafLike
    // 叶色传递（树卡颜色交接 §三.2）：vendor 叶卡 = **叶贴图 × 物种 tint**
    // （makeFoliageMaterial `color: new Color(c.tint)`；TSL colorNode 里
    // `texture × tint.convertSRGBToLinear()`）。降级保留该乘色，不再强制白——
    // 「有贴图→强制白」是贴图全丢时代的白膜保护（src.color 落空 = 保留 SSS 内部
    // tint 而贴图丢失），贴图提取修复后强制白反而把冠层洗白/发黄（用户实测「颜色没有变」）。
    // 树皮/枝干/岩石（Standard 系/未知类型）维持现行为（有贴图→白，无贴图→源色）——
    // 树皮贴图自着色，误乘叶 tint 会整树偏绿。tint 从 src.color 单一色源取，不新建常量。
    const color: THREE.ColorRepresentation = srcMap
      ? leafLike
        ? (src?.color ?? 0xffffff)
        : 0xffffff
      : (src?.color ?? 0xffffff)
    const canopyLighting =
      opts?.enableCanopyLighting === true &&
      leafLike &&
      !!(o as THREE.Mesh).geometry?.getAttribute('aCanopyOrigin')
    const degraded = new THREE.MeshStandardMaterial({
      map: srcMap ?? null,
      normalMap:
        canopyLighting || solidLike
          ? (src.normalMap ?? extractTextureFromNode(src.normalNode))
          : null,
      roughnessMap: canopyLighting || solidLike ? (src.roughnessMap ?? null) : null,
      color,
      roughness: leafLike || solidLike ? (src.roughness ?? 0.9) : 0.9,
      metalness: leafLike || solidLike ? (src.metalness ?? 0) : 0,
      side: leafLike ? THREE.DoubleSide : solidLike ? THREE.FrontSide : THREE.DoubleSide,
      transparent: src.transparent ?? false,
      alphaTest: src.alphaTest ?? 0,
    })
    if (canopyLighting) installCanopyLighting(degraded, src)
    if (opts?.wind) installVegetationWind(o as THREE.Mesh, degraded, opts.wind)
    ;(o as THREE.Mesh).material = degraded
    opts?.onDegraded?.(degraded)
  })
}

// ── 风（§4.1 风行：作用域桥在独立小模块 wind-scope（烘焙链与本模块共用、无循环）；
//    本处 re-export 保持既有公开面） ──
export {
  applySeedthreeWind,
  getSeedthreeWind,
  runWithSeedthreeWindScope,
  seedthreeWindFor,
  NEUTRAL_SEEDTHREE_WIND,
} from './wind-scope'
import { NEUTRAL_SEEDTHREE_WIND, runWithSeedthreeWindScope } from './wind-scope'

/**
 * 烘焙依赖快照：**本格风由触发点显式传入**（`opts.bakeDeps.wind`，
 * 生产在 SeedThreeRenderer 侧以 `seedthreeWindFor(gl)` 取本格解析结果），供离屏烘焙在
 * 自己的同步绘制段安装（far-cards/baker.ts、canopy/reference-baker.ts 的
 * runWithSeedthreeWindScope）。
 *
 * 不在此处读 vendor 全局风：触发点（SeedThreeRenderer 的 build 尾 ensure、画质变更
 * useEffect）位于**风作用域之外**，`getSeedthreeWind` 读到的是 vendor 基线（所有
 * 作用域 try/finally 已复位，作用域外恒为基线）而非本格值。缺省按「无本格结果」取
 * 零风（NEUTRAL_SEEDTHREE_WIND），不回落基线。
 */
function bakeDepsFor(opts: { bakeDeps?: BakerDeps }): BakerDeps {
  return {
    ...opts.bakeDeps,
    wind: opts.bakeDeps?.wind ?? NEUTRAL_SEEDTHREE_WIND,
  }
}

// ── 元素层（草/灌木/岩石/枯枝；vendor 构建器 + 地形 sampler） ────────────────

export type SeedthreeElementKind = 'grass' | 'shrubs' | 'rocks' | 'fallenLimbs'

export interface ElementLayerOptions {
  kind: SeedthreeElementKind
  count: number
  seed: number
  /** 撒布内半径（vendor flatRadius：清空树干区） */
  flatRadius: number
  /** 撒布外半径（vendor sampler.R 推导） */
  maxRadius: number
  heightAt: HeightAt | null
  /** 资产基址（loadTexture 用；资产缺失 → 层返回 null 不白屏） */
  assetBase: string
  /** 程序化兜底：贴图缺失时用 canvas 程序化形态（草叶/灌木叶簇/树皮）；
   *  缺省 true（贴图补齐后自动优先真贴图）；岩石无贴图依赖（程序化几何+灰岩色），不参与 */
  fallback?: boolean
  /**
   * 尺寸范围（元素 scale 方案）：每个实例按种子在 min..max 取一个
   * 均匀缩放倍率（1 = 默认大小）。缺省 / {1,1} = 历史视觉不变（无附加随机流）。
   */
  scale?: { min: number; max: number } | null
}

/** 有限哨兵：避免把 NaN 传入 vendor 后污染实例包围盒。 */
const MISSING_ELEMENT_HEIGHT = -1e20

/** 元素贴地抬升（m）：避免草、灌木、岩石和枯枝过度嵌入地形表面。 */
export const SEEDTHREE_ELEMENT_SURFACE_LIFT = 0.12

// ── 元素尺寸范围（scale 方案）─────────────────────────────────
// vendor 零改动边界：实例矩阵由 vendor 生成后（discard 前）在此适配层按确定性
// 倍率应用用户 scale。r 只依赖 (块种子, mesh 遍历序, 实例序) 派生 → 同一预设、
// 种子、块与实例索引重建后矩阵逐位一致（重载/重进可见距离不闪变）。
// 语义：不提供非均匀 XYZ 缩放——r 为各轴等比倍率（保持 vendor 原生形态比例）。

/**
 * 把每个实例矩阵的缩放列等比乘以种子派生倍率 r ∈ [min,max]。
 * - 1..1（或 min===max=1）直接跳过：不改任何矩阵，历史视觉逐位一致；
 * - min===max≠1：固定倍率（无附加随机流，每实例同一 r）；
 * - 只做矩阵列缩放：位置/旋转不动——草、灌木底部锚点在 y=0，等比放大不改变贴地点。
 * 导出供元素 scale 单测直接喂手搓矩阵验证（生产路径经 buildVegetationElements）。
 */
export function applyElementScaleToGroup(
  group: THREE.Object3D,
  opts: { seed: number; scale?: { min: number; max: number } | null },
): void {
  const scale = opts.scale
  const min = scale?.min ?? 1
  const max = scale?.max ?? 1
  // 防御：契约层已归一化，此处再拦一道（非法 → 不缩放，保持旧行为）
  if (!(Number.isFinite(min) && Number.isFinite(max)) || min <= 0 || max <= 0) return
  if (min === 1 && max === 1) return
  const fixed = min === max ? min : null
  const m = new THREE.Matrix4()
  let meshOrdinal = 0
  group.traverse(o => {
    const im = o as THREE.InstancedMesh
    if (!im.isInstancedMesh) return
    // 每 mesh 一条独立稳定流：第 i 个实例的 r = 该流第 i 个值（确定性）
    const rng = fixed === null ? new Rng(`elem-scale:${opts.seed}:${meshOrdinal}`) : null
    for (let i = 0; i < im.count; i++) {
      const r = fixed ?? min + (max - min) * rng!.next()
      im.getMatrixAt(i, m)
      const e = m.elements
      // 旋转列（正交）等比 ×r：等价 compose(位置, 旋转, 缩放×r)
      e[0] *= r
      e[1] *= r
      e[2] *= r
      e[4] *= r
      e[5] *= r
      e[6] *= r
      e[8] *= r
      e[9] *= r
      e[10] *= r
      im.setMatrixAt(i, m)
    }
    if (im.count > 0) im.instanceMatrix.needsUpdate = true
    meshOrdinal++
  })
}

/**
 * 枯枝按**最终尺寸**再贴地（scale 方案；vendor 零改动）：
 * vendor 生成器座地（两端沿长轴采样 → 坡向俯仰 → 包围盒最低角点座落）基于
 * 生成期的随机尺寸 s；用户 scale 等比放大/缩小后必须重算——
 * - 两端采样间距 = 包围盒 X 跨度 × 最终尺寸（scale 参与两端高度采样）；
 * - 俯仰角随两端地表差 / 最终半长重算（坡向参与）；
 * - 包围盒 8 角点按最终尺寸+旋转求最低点，使最低点贴地（不悬空、不整体穿地）。
 * heightAt 与元素采样同语义：返回（含贴地抬升的）地表高度；哨兵视为未命中。
 * 导出供元素 scale 单测直接验证枯枝贴地（生产路径经 buildVegetationElements）。
 */
export function reseatFallenLimbsToSurface(
  group: THREE.Object3D,
  heightAt: (x: number, z: number) => number,
): void {
  const m = new THREE.Matrix4()
  const pos = new THREE.Vector3()
  const quat = new THREE.Quaternion()
  const scl = new THREE.Vector3()
  const qYaw = new THREE.Quaternion()
  const qTilt = new THREE.Quaternion()
  const qFinal = new THREE.Quaternion()
  const euler = new THREE.Euler()
  const heading = new THREE.Vector3()
  const corner = new THREE.Vector3()
  group.traverse(o => {
    const im = o as THREE.InstancedMesh
    if (!im.isInstancedMesh) return
    const geo = im.geometry
    if (!geo.boundingBox) geo.computeBoundingBox()
    const bb = geo.boundingBox!
    const spanX = bb.max.x - bb.min.x
    for (let i = 0; i < im.count; i++) {
      im.getMatrixAt(i, m)
      m.decompose(pos, quat, scl)
      const s = Math.max(scl.x, scl.y, scl.z) // vendor 恒均匀尺寸；取最大分量防浮点残差
      if (!Number.isFinite(s) || s <= 0) continue
      // 长轴方向 = 局部 +X 的水平投影（枯枝生成后平躺沿 X，再 yaw/pitch）
      heading.set(1, 0, 0).applyQuaternion(quat)
      heading.y = 0
      const hLen = heading.length()
      if (hLen < 1e-6) continue
      heading.divideScalar(hLen)
      const half = (spanX * s) / 2
      const hA = heightAt(pos.x - heading.x * half, pos.z - heading.z * half)
      const hB = heightAt(pos.x + heading.x * half, pos.z + heading.z * half)
      const hC = heightAt(pos.x, pos.z)
      const ok = (v: number): boolean => Number.isFinite(v) && v > MISSING_ELEMENT_HEIGHT / 2
      const samples = [hA, hB, hC].filter(ok)
      if (!samples.length) continue // 全部未命中：保留原矩阵（后续 discard 按哨兵剔除）
      const ground = Math.min(...samples)
      qFinal.copy(quat)
      if (ok(hA) && ok(hB)) {
        // 两端均有采样 → 按最终半长重算坡向俯仰（放大/缩小后须覆盖更长/更短范围）
        const pitch = Math.atan2(hB - hA, half * 2)
        // 从既有姿态拆 yaw/roll（vendor 语义：qYaw(Y) × qTilt(X roll, Z −pitch)）
        euler.setFromQuaternion(quat, 'YXZ')
        qYaw.setFromEuler(new THREE.Euler(0, euler.y, 0))
        qTilt.setFromEuler(new THREE.Euler(euler.x, 0, -pitch))
        qFinal.copy(qYaw).multiply(qTilt)
      }
      // 最低角点：包围盒 8 角点 × 最终尺寸 × 最终姿态（与 vendor 座落同语义）
      let minY = Infinity
      for (let cx = 0; cx <= 1; cx++) {
        for (let cy = 0; cy <= 1; cy++) {
          for (let cz = 0; cz <= 1; cz++) {
            corner
              .set(cx ? bb.max.x : bb.min.x, cy ? bb.max.y : bb.min.y, cz ? bb.max.z : bb.min.z)
              .multiplyScalar(s)
              .applyQuaternion(qFinal)
            if (corner.y < minY) minY = corner.y
          }
        }
      }
      pos.y = ground - minY - 0.015
      m.compose(pos, qFinal, scl)
      im.setMatrixAt(i, m)
    }
    if (im.count > 0) im.instanceMatrix.needsUpdate = true
  })
}

/**
 * 移除元素生成器中坐标含非有限值的实例。
 *
 * SeedThree vendor 元素生成器假定 sampler.heightAt 恒返回有限数字；本项目的地形采样
 * 则以 null 表示「未命中」。适配层将未命中转换为有限哨兵后，经此处压缩实例，避免 JS
 * 将 null 隐式转为 0 而把草、灌木、岩石和枯枝落到世界 y=0。
 */
export function discardInvalidElementInstances(group: THREE.Object3D): void {
  const matrix = new THREE.Matrix4()
  group.traverse(obj => {
    if (!(obj as THREE.InstancedMesh).isInstancedMesh) return
    const mesh = obj as THREE.InstancedMesh
    const instanceAttributes = Object.values(mesh.geometry.attributes).filter(
      (attribute): attribute is THREE.InstancedBufferAttribute =>
        attribute instanceof THREE.InstancedBufferAttribute,
    )
    if (mesh.instanceColor) instanceAttributes.push(mesh.instanceColor)

    let write = 0
    for (let read = 0; read < mesh.count; read++) {
      mesh.getMatrixAt(read, matrix)
      if (
        !matrix.elements.every(Number.isFinite) ||
        matrix.elements[13] <= MISSING_ELEMENT_HEIGHT / 2
      )
        continue
      if (write !== read) {
        mesh.setMatrixAt(write, matrix)
        for (const attribute of instanceAttributes) {
          const from = read * attribute.itemSize
          const to = write * attribute.itemSize
          for (let component = 0; component < attribute.itemSize; component++) {
            attribute.array[to + component] = attribute.array[from + component]!
          }
        }
      }
      write++
    }
    if (write === mesh.count) return
    mesh.count = write
    mesh.instanceMatrix.needsUpdate = true
    instanceAttributes.forEach(attribute => {
      attribute.needsUpdate = true
    })
    mesh.computeBoundingSphere()
  })
}

/**
 * 元素层纹理 URL 缓存（性能评估）：元素资产集固定（grass_tuft/
 * rock_*、bark/white_oak_*、leaves/white_oak_single_* 等约 10 个 URL，缺失走程序化
 * 兜底），进程级缓存——同一 URL 永远共享同一 THREE.Texture 对象（GPU 只上传一次），
 * 消除块频繁进出显示范围时的「重复加载 + GPU 抖动」。缓存不释放（有界小集合；
 * 释放时机只有覆盖级，收益不成比例）。配套：元素销毁走 disposeElementGroup
 * （不释放 map），防止误释共享缓存纹理。失败结果不缓存（资产补齐后可重试）。
 */
const elementTextureCache = new Map<string, Promise<THREE.Texture | null>>()

const loadTex = async (url: string, srgb: boolean): Promise<THREE.Texture | null> => {
  let p = elementTextureCache.get(url)
  if (!p) {
    p = (async () => {
      try {
        const tex = await new THREE.TextureLoader().loadAsync(url)
        if (srgb) tex.colorSpace = THREE.SRGBColorSpace
        return tex
      } catch {
        return null
      }
    })()
    elementTextureCache.set(url, p)
    void p.then(tex => {
      if (!tex) elementTextureCache.delete(url)
    })
  }
  return p
}

/**
 * 程序化草叶贴图兜底（用户反馈「草没效果」）：资产子集缺
 * grass_turf 贴图时 canvas 绘制曲线草叶（绿色渐变 + alpha 边缘），CanvasTexture
 * （Image 类默认 flipY=true，与 PNG 加载纹理同语义）；渲染上下文不可用 → null（草层降级）。
 */
function makeProceduralTuftTexture(size = 128): THREE.CanvasTexture | null {
  if (typeof document === 'undefined') return null
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  ctx.clearRect(0, 0, size, size)
  const blades = 6
  for (let i = 0; i < blades; i++) {
    const t = i / (blades - 1) - 0.5
    const baseX = size * (0.5 + t * 0.55)
    const topX = size * (0.5 + t * 0.9 + (i % 2 ? 0.08 : -0.06))
    const hue = 96 + ((i * 17) % 30)
    ctx.beginPath()
    ctx.moveTo(baseX, size)
    ctx.quadraticCurveTo(baseX + (topX - baseX) * 0.25, size * 0.55, topX, size * 0.08)
    ctx.quadraticCurveTo(baseX + (topX - baseX) * 0.25 + 2, size * 0.55, baseX + size * 0.03, size)
    ctx.closePath()
    ctx.fillStyle = `hsl(${hue}, 55%, ${28 + ((i * 9) % 18)}%)`
    ctx.fill()
  }
  return new THREE.CanvasTexture(canvas)
}

/**
 * 程序化灌木叶簇贴图兜底（用户「哪些有程序化兜底的，可以勾选启用」）：
 * leaves/white_oak_single_* 缺失时 canvas 绘制 8~10 片椭圆叶片簇（绿色渐变 + alpha），
 * 供 buildScrub 卡片消费；渲染上下文不可用 → null（灌木层降级）。
 */
function makeProceduralShrubTexture(size = 128): THREE.CanvasTexture | null {
  if (typeof document === 'undefined') return null
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  ctx.clearRect(0, 0, size, size)
  for (let i = 0; i < 10; i++) {
    const cx = 24 + ((i * 37) % 80)
    const cy = 30 + ((i * 53) % 70)
    const rw = 14 + ((i * 11) % 10)
    const rh = 8 + ((i * 7) % 6)
    const rot = ((i * 41) % 360) * (Math.PI / 180)
    const hue = 92 + ((i * 13) % 26)
    ctx.save()
    ctx.translate(cx, cy)
    ctx.rotate(rot)
    ctx.beginPath()
    ctx.ellipse(0, 0, rw, rh, 0, 0, Math.PI * 2)
    ctx.fillStyle = `hsl(${hue}, 48%, ${26 + ((i * 11) % 20)}%)`
    ctx.fill()
    ctx.restore()
  }
  return new THREE.CanvasTexture(canvas)
}

/**
 * 程序化树皮贴图兜底：bark/white_oak_* 缺失时 canvas 绘制棕灰色竖条纹理
 * （枯枝枝干用）；渲染上下文不可用 → null（枯枝层降级）。
 */
function makeProceduralBarkTexture(size = 128): THREE.CanvasTexture | null {
  if (typeof document === 'undefined') return null
  const canvas = document.createElement('canvas')
  canvas.width = size
  canvas.height = size
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  ctx.fillStyle = '#6b5843'
  ctx.fillRect(0, 0, size, size)
  for (let i = 0; i < 26; i++) {
    const x = (i * 37) % size
    const w = 2 + ((i * 7) % 4)
    const shade = 58 + ((i * 23) % 26)
    ctx.fillStyle = `hsl(28, ${22 + ((i * 9) % 14)}%, ${shade * 0.5}%)`
    ctx.fillRect(x, (i * 29) % size, w, size * 0.4)
  }
  return new THREE.CanvasTexture(canvas)
}

/**
 * 岩石按**最终尺寸**足迹座地（scale 方案修复；vendor 零改动兜底）：
 * 真实宿主在挂载前会执行 alignRocksToSurface（按最终 scale 半嵌、贴坡），
 * 本函数仅供**无 surfaceAt** 的宿主（高度采样地表）在尺寸非默认时使用——vendor
 * 生成期座地（seatHeight + 中心抬升 ~0.2×s）基于生成期尺寸 s；用户 scale 等比放大/
 * 缩小时若只按中心点重算 y，起伏坡地上放大的巨石会在坡下缘悬空、坡上缘穿地。
 * 修复语义（对齐 vendor rocks.js seatHeight）：
 * - 巨石（castShadow=true）：以最终尺寸 s 为采样半径依据，对中心及 X/Z 四方向
 *   5 个地表点取**最低有效点**作为座地基准，中心 y = 最低地表 − 0.4×最终尺寸
 *   （半嵌比同 align；最低点基准保证坡下缘不悬空、坡上缘不穿地）；
 * - 碎石（castShadow=false，scree）：尺寸小且原语义即「沉入 dirt 0.3×s」，保持
 *   中心点公式（避免 12000 实例 × 5 次采样的构建期成本，悬空风险可忽略）；
 * - 采样点落在山体外（哨兵/非有限）→ 该点忽略；全部无效 → 保留原矩阵。
 * 默认 1..1（或已由 alignRocksToSurface 重算过 y 的场景）不受影响：调用方只应在
 * scale 非默认且不打算跑 align 时使用。矩阵其余（位置 x/z、旋转、缩放列）不动。
 * 导出供元素 scale 单测直接验证（生产路径经 buildVegetationElements）。
 */
export function reseatRocksToTerrain(
  group: THREE.Object3D,
  surfaceY: (x: number, z: number) => number,
): void {
  const m = new THREE.Matrix4()
  const pos = new THREE.Vector3()
  const quat = new THREE.Quaternion()
  const scl = new THREE.Vector3()
  const finiteOk = (v: number): boolean => Number.isFinite(v) && v > MISSING_ELEMENT_HEIGHT / 2
  /** 5 点足迹（中心 + X/Z 四向）最低地表；半径 = 0.8×最终尺寸（对齐 vendor seatHeight） */
  const lowestFootprintY = (x: number, z: number, fr: number): number | null => {
    const y0 = surfaceY(x, z)
    const y1 = surfaceY(x + fr, z)
    const y2 = surfaceY(x - fr, z)
    const y3 = surfaceY(x, z + fr)
    const y4 = surfaceY(x, z - fr)
    const ys = [y0, y1, y2, y3, y4].filter(finiteOk)
    return ys.length ? Math.min(...ys) : null
  }
  group.traverse(o => {
    const im = o as THREE.InstancedMesh
    if (!im.isInstancedMesh) return
    const isBoulder = im.castShadow === true
    const embedRatio = isBoulder ? 0.4 : 0.3
    for (let i = 0; i < im.count; i++) {
      im.getMatrixAt(i, m)
      m.decompose(pos, quat, scl)
      const s = Math.max(scl.x, scl.y, scl.z)
      if (!Number.isFinite(s) || s <= 0) continue
      const baseY =
        isBoulder && s > 0
          ? lowestFootprintY(pos.x, pos.z, 0.8 * s)
          : (() => {
              const y = surfaceY(pos.x, pos.z)
              return finiteOk(y) ? y : null
            })()
      if (baseY === null) continue
      pos.y = baseY - embedRatio * s
      m.compose(pos, quat, scl)
      im.setMatrixAt(i, m)
    }
    if (im.count > 0) im.instanceMatrix.needsUpdate = true
  })
}

/**
 * 岩石 surfaceAt 路径的**最终尺寸足迹修正**（scale 方案修复）：
 * alignRocksToSurface（中心点贴坡）之后调用——对非默认尺寸的巨石按其最终半径
 * 沿 X/Z 四方向采样，取 y 最低的有效表面点作为座地基准，把中心 y 抬到
 * 「最低足迹点 + 统一抬升 − 0.4×最终尺寸」的半嵌位（姿态保留 align 的贴坡结果）。
 * - 近垂直面/墙面：四方向采样多落在山体外（null）→ 退化为仅中心点 → 与 align
 *   结果一致，贴墙语义不变、不因坡度淘汰；
 * - 碎石（scree，castShadow=false）：保持 align/原语义，不做足迹修正（成本与风险同上）；
 * - 默认 1..1 不应走到本函数（调用方只在 scale 非默认时调用）。
 * query 为「组局部→世界」SurfaceSample 采样（同 alignRocksToSurface 语义）。
 */
export function reseatRocksFootprintToSurface(
  group: THREE.Object3D,
  query: (lx: number, lz: number) => SurfaceSample | null,
): void {
  const m = new THREE.Matrix4()
  const pos = new THREE.Vector3()
  const quat = new THREE.Quaternion()
  const scl = new THREE.Vector3()
  group.traverse(o => {
    const im = o as THREE.InstancedMesh
    if (!im.isInstancedMesh) return
    if (im.castShadow !== true) return // 仅巨石；碎石不做足迹修正
    for (let i = 0; i < im.count; i++) {
      im.getMatrixAt(i, m)
      m.decompose(pos, quat, scl)
      const s = Math.max(scl.x, scl.y, scl.z)
      if (!Number.isFinite(s) || s <= 0) continue
      const fr = 0.8 * s
      const pts = [
        query(pos.x, pos.z),
        query(pos.x + fr, pos.z),
        query(pos.x - fr, pos.z),
        query(pos.x, pos.z + fr),
        query(pos.x, pos.z - fr),
      ]
      let lowest: SurfaceSample | null = null
      for (const p of pts) {
        if (!p || !Number.isFinite(p.y)) continue
        if (!lowest || p.y < lowest.y) lowest = p
      }
      if (!lowest) continue // 全部未命中：保留 align 结果（后续 discard 按哨兵剔除）
      pos.y = lowest.y + SEEDTHREE_ELEMENT_SURFACE_LIFT - 0.4 * s
      m.compose(pos, quat, scl)
      im.setMatrixAt(i, m)
    }
    if (im.count > 0) im.instanceMatrix.needsUpdate = true
  })
}

/** 构建元素层（grass/shrubs/rocks/fallenLimbs）；资产缺失 → null（降级不白屏） */
export async function buildVegetationElements(
  opts: ElementLayerOptions,
): Promise<THREE.Object3D | null> {
  const sampleHeight = opts.heightAt
    ? (x: number, z: number) => {
        const height = opts.heightAt!(x, z)
        return height === null ? MISSING_ELEMENT_HEIGHT : height + SEEDTHREE_ELEMENT_SURFACE_LIFT
      }
    : () => SEEDTHREE_ELEMENT_SURFACE_LIFT
  const sampler = {
    heightAt: sampleHeight,
    rocknessAt: () => 0,
    R: Math.max(opts.maxRadius * 2, 1),
  }
  const flatR = Math.min(opts.flatRadius, opts.maxRadius * 0.8)
  const clean = <T extends THREE.Object3D | null>(obj: T): T => {
    if (obj) discardInvalidElementInstances(obj)
    return obj
  }
  /**
   * scale 方案收尾：先剔除非法实例（discard 压缩 count），再按确定性
   * 种子倍率应用用户尺寸范围；枯枝的 vendor 座地基于生成期尺寸，需按最终尺寸
   * 重算贴地（scale 参与两端采样/坡向/最低点）。调用方在挂载前还会对岩石执行
   * alignRocksToSurface——本处返回的矩阵已含最终 scale，贴坡半嵌基于最终尺寸。
   */
  const finalize = (obj: THREE.Object3D | null): THREE.Object3D | null => {
    if (!obj) return null
    clean(obj)
    const { min: scMin, max: scMax } = opts.scale ?? { min: 1, max: 1 }
    const scIsDefault =
      !(Number.isFinite(scMin) && Number.isFinite(scMax)) || (scMin === 1 && scMax === 1)
    applyElementScaleToGroup(obj, { seed: opts.seed, scale: opts.scale })
    if (scIsDefault) return obj // 默认 1..1：历史矩阵逐位不变
    // 枯枝/岩石 vendor 座地基于生成期尺寸；非默认范围须按最终尺寸重算贴地。
    // 岩石真实宿主还会在挂载前跑 alignRocksToSurface（surfaceAt 路径，覆盖 y）——
    // 此处的 heightAt 兜底仅服务于无 surfaceAt 的宿主，两路径互不叠加。
    if (opts.kind === 'fallenLimbs') reseatFallenLimbsToSurface(obj, sampleHeight)
    else if (opts.kind === 'rocks') reseatRocksToTerrain(obj, sampleHeight)
    return obj
  }

  switch (opts.kind) {
    case 'rocks': {
      // 岩石 = 程序化几何 + 岩石 PBR（上游 main.js buildBiome 加载 ground/rock_albedo
      // 根贴图（温带）/ desert_rock_albedo（沙漠）；旧名
      // `${base}rocks_albedo.png` 为**虚构路径**（上游无此文件）→ 恒 404 → 灰岩色兜底；
      // 实读文件为 ground/rock_albedo.png（同步完整资产后生效），normal/roughness 同组。
      // 贴图缺失仍降级灰岩色 0x8a8578（语义保留）。
      const rockTexture = await loadTex(`${opts.assetBase}ground/rock_albedo.png`, true)
      const rockNormal = await loadTex(`${opts.assetBase}ground/rock_normal.png`, false)
      const rockRoughness = await loadTex(`${opts.assetBase}ground/rock_roughness.png`, false)
      return finalize(
        buildRocks({
          rockTexture,
          rockNormal,
          rockRoughness,
          seed: opts.seed,
          flatRadius: flatR,
          count: opts.count,
          sampler,
        }) as THREE.Group | null,
      )
    }
    case 'fallenLimbs': {
      // 枯枝 = 白橡树树皮 PBR（资产子集内；dead wood 独立静态材质，不随风）
      let barkTexture = await loadTex(`${opts.assetBase}bark/white_oak_albedo.png`, true)
      if (!barkTexture && (opts.fallback ?? true)) {
        // 程序化树皮兜底（贴图缺失可勾选启用）
        barkTexture = makeProceduralBarkTexture()
        if (barkTexture)
          console.warn('[SeedThreeRenderer] 枯枝贴图缺失（bark/white_oak_*），使用程序化树皮兜底')
      }
      if (!barkTexture) {
        console.warn('[SeedThreeRenderer] 枯枝层贴图缺失（bark/white_oak_*）且程序化兜底失败，跳过')
        return null
      }
      const barkNormal = await loadTex(`${opts.assetBase}bark/white_oak_normal.png`, false)
      const barkRoughness = await loadTex(`${opts.assetBase}bark/white_oak_roughness.png`, false)
      return finalize(
        buildFallenLimbs({
          barkTexture,
          barkNormal,
          barkRoughness,
          sampler,
          seed: opts.seed,
          flatRadius: flatR,
          count: opts.count,
        }) as THREE.Group | null,
      )
    }
    case 'grass': {
      // 草 = 须 tuftTexture 交叉四边形簇；旧名 `${base}grass_tuft_albedo.png`
      // 为**虚构路径**（上游真名 leaves/grass_tuft.png——无 _albedo 后缀）→ 恒 404 → 程序化
      // 草叶兜底；实读 leaves/grass_tuft{,_normal,_roughness}.png 三张（同步完整资产后生效），
      // 缺失仍走 canvas 兜底（fallback 语义保留）。
      let tuftTexture = await loadTex(`${opts.assetBase}leaves/grass_tuft.png`, true)
      if (!tuftTexture && (opts.fallback ?? true)) {
        tuftTexture = makeProceduralTuftTexture()
        if (tuftTexture)
          console.warn('[SeedThreeRenderer] 草贴图缺失（leaves/grass_tuft*），使用程序化草叶兜底')
      }
      if (!tuftTexture) {
        console.warn(
          '[SeedThreeRenderer] 草贴图缺失（leaves/grass_tuft*）且程序化兜底未启用/失败，草层跳过',
        )
        return null
      }
      const tuftNormal = await loadTex(`${opts.assetBase}leaves/grass_tuft_normal.png`, false)
      const tuftRoughness = await loadTex(`${opts.assetBase}leaves/grass_tuft_roughness.png`, false)
      return finalize(
        buildGrass({
          tuftTexture,
          tuftNormal,
          tuftRoughness,
          seed: opts.seed,
          flatRadius: flatR,
          count: opts.count,
          sampler,
        }) as THREE.InstancedMesh | null,
      )
    }
    case 'shrubs': {
      // 灌木 = 卡片图集（首期复用白橡树叶卡；上游 scrub 词表 texture/normal）
      let texture = await loadTex(`${opts.assetBase}leaves/white_oak_single_albedo.png`, true)
      if (!texture && (opts.fallback ?? true)) {
        // 程序化叶簇兜底
        texture = makeProceduralShrubTexture()
        if (texture)
          console.warn(
            '[SeedThreeRenderer] 灌木贴图缺失（leaves/white_oak_single_*），使用程序化叶簇兜底',
          )
      }
      if (!texture) {
        console.warn(
          '[SeedThreeRenderer] 灌木贴图缺失（leaves/white_oak_single_*）且程序化兜底未启用/失败，灌木层跳过',
        )
        return null
      }
      const normal = await loadTex(`${opts.assetBase}leaves/white_oak_single_normal.png`, false)
      return finalize(
        buildScrub({
          shrubs: [
            { texture, normal, tint: [0.4, 0.55, 0.3], height: 1, share: 1, planes: 3, width: 1.2 },
          ],
          sampler,
          seed: opts.seed,
          flatRadius: flatR,
          count: opts.count,
        }) as THREE.Group | null,
      )
    }
  }
}

/**
 * 岩石贴坡（用户「岩石在陡坡和墙壁上有分布异常」「90 度都不淘汰」）：
 * 对 buildRocks 返回的组做**全坡度姿态对齐**——巨石姿态贴合表面法线（保留随机 yaw）、
 * 座地沿法线半嵌，**不淘汰任何坡度**（陡坡 / 90° 墙面都保留并贴附）。
 * - 表面采样：水平面重心插值、垂直/近垂直面最近点（terrain.createTerrainSurfaceSampler）——
 *   否则垂直面 XZ 投影退化 → heightAt null → 石头沉底 y≈0（分布异常根因）；
 * - query 回调为「组局部→世界」包装（elements.ts buildOne 提供）：输入组局部坐标、输出世界 SurfaceSample；
 * - offsetX/offsetZ 为组平移（世界系），用于把目标世界中心转回组局部坐标；
 * - 巨石组（castShadow=true）与碎石组（castShadow=false，scree=0 时不存在）统一处理；
 * - 采样 null（cell 无候选三角形，山体外）→ 保留原实例不动（不剔除任何坡度）。
 */
export function alignRocksToSurface(
  group: THREE.Object3D,
  query: (lx: number, lz: number) => SurfaceSample | null,
  offsetX: number,
  offsetZ: number,
): void {
  const UP = new THREE.Vector3(0, 1, 0)
  const pos = new THREE.Vector3()
  const quat = new THREE.Quaternion()
  const scl = new THREE.Vector3()
  const target = new THREE.Vector3()
  const normal = new THREE.Vector3()
  const euler = new THREE.Euler()
  const qYaw = new THREE.Quaternion()
  const qAlign = new THREE.Quaternion()
  const qFinal = new THREE.Quaternion()
  group.traverse(obj => {
    const im = obj as THREE.InstancedMesh
    if (!im.isInstancedMesh) return
    const m = new THREE.Matrix4()
    for (let i = 0; i < im.count; i++) {
      im.getMatrixAt(i, m)
      m.decompose(pos, quat, scl)
      const sample = query(pos.x, pos.z)
      if (!sample) continue
      // 姿态：保留原随机 yaw，再叠加「上方向→法线」对齐（全坡度贴附，含 90° 墙面）
      euler.setFromQuaternion(quat, 'YXZ')
      qYaw.setFromEuler(new THREE.Euler(0, euler.y, 0))
      qAlign.setFromUnitVectors(UP, normal.set(sample.nx, sample.ny, sample.nz))
      qFinal.copy(qAlign).multiply(qYaw)
      // 座地：目标世界中心 = 表面点 + 统一抬升 − 法线×半嵌深度（约 0.4×半径），
      // 再转回组局部（组只平移 offset）。
      const embed = 0.4 * Math.max(scl.x, scl.y, scl.z)
      target
        .set(sample.x, sample.y, sample.z)
        .addScaledVector(normal, SEEDTHREE_ELEMENT_SURFACE_LIFT - embed)
      pos.set(target.x - offsetX, target.y, target.z - offsetZ)
      m.compose(pos, qFinal, scl)
      im.setMatrixAt(i, m)
    }
    im.instanceMatrix.needsUpdate = true
  })
}

/** 释放网格资源（几何 + 材质；t32：InstancedMesh 需额外释放 mesh 级实例 buffer） */
function releaseMeshGeometry(mesh: THREE.Mesh): void {
  mesh.geometry?.dispose()
  // t32（V12）：InstancedMesh 的 instanceMatrix/instanceColor GPU buffer 只由
  // instancedMesh.dispose() 释放（three r184 WebGLObjects.onInstancedMeshDispose），
  // geometry.dispose() 不覆盖 → 展开/销毁往返会净增 buffer（实测跨层往返 +2736/20 次）。
  const inst = mesh as THREE.InstancedMesh
  if (inst.isInstancedMesh) inst.dispose()
}

/** 释放植被组资源（几何/材质/贴图；共享材质按覆盖实例独立释放） */
export function disposeVegetationGroup(group: THREE.Object3D): void {
  group.traverse(obj => {
    const mesh = obj as THREE.Mesh
    if (!mesh.isMesh) return
    releaseMeshGeometry(mesh)
    const mat = mesh.material
    if (Array.isArray(mat)) {
      mat.forEach(disposeMaterialSafe)
    } else if (mat) {
      disposeMaterialSafe(mat)
    }
  })
}

/**
 * 释放元素组资源（性能评估）：与 disposeVegetationGroup 的差异——
 * **不释放材质贴图**。元素纹理走进程级 URL 缓存（elementTextureCache，跨构建共享），
 * 随单个材质释放会被误释。仅释放几何与材质对象（材质为 per-构建 degrade 产物，非共享）。
 */
export function disposeElementGroup(group: THREE.Object3D): void {
  group.traverse(obj => {
    const mesh = obj as THREE.Mesh
    if (!mesh.isMesh) return
    releaseMeshGeometry(mesh)
    const mat = mesh.material
    if (Array.isArray(mat)) mat.forEach(m => m.dispose())
    else if (mat) mat.dispose()
  })
}

function disposeMaterialSafe(mat: THREE.Material): void {
  const m = mat as THREE.Material & {
    map?: THREE.Texture | null
    normalMap?: THREE.Texture | null
    roughnessMap?: THREE.Texture | null
  }
  m.map?.dispose()
  m.normalMap?.dispose()
  m.roughnessMap?.dispose()
  m.dispose?.()
}

// ── 卡片层（crossplane billboard impostor，WebGL2 安全版 ） ────────
// 对齐 SeedThree 示例 BB 层语义（SpeedTree far LOD billboard-cloud），但走
// WebGL2 标准 PBR 离屏烘焙（示例 impostor.js 是 WebGPU/TSL 专属：three/webgpu
// RenderTarget + MRT + readRenderTargetPixelsAsync —— 孪生台生产栈为 WebGL2，
// 实测 TSL/NodeMaterial 不渲染，故自建等价物）：
// 1) 把 LOD0 exemplar（降级标准 PBR 后）渲染到离屏 WebGLRenderTarget（α 透明背景）；
// 2) readPixels 回读 → CanvasTexture（albedo + alpha 卡）；
// 3) 构建 crossplane 卡（2 片正交 quad，半透明 alphaTest）作为远层桶内容。
// 一次性烘焙（每 mesh 绑定一次），性能 ≈ 渲染 1 帧 32.9k tris。

/** M3 节能档：单方向卡片集合（每方向独立纹理 + 每桶材质工厂 + 体积法线参数） */
export interface FarCardViewSet {
  /** 模板网格（k=1：`userData.cards = [该方向旋转矩阵]`；几何/材质由 `disposeFarCardTemplate` 释放） */
  mesh: THREE.InstancedMesh
  /** 该方向的中性底色（AO 已预合成；贴图由资产缓存唯一持有） */
  texture: THREE.Texture
  /** 每桶材质工厂（纹理共享、材质每视口/每桶私有，§7.3） */
  createMaterial: () =>
    THREE.MeshBasicMaterial | THREE.MeshLambertMaterial | THREE.MeshStandardMaterial
  /** 外环专用：实际桶网格创建后安装独立阴影深度材质；旧远卡不提供。 */
  attachShadow?: (mesh: THREE.InstancedMesh) => void
  /** 体积法线参数（卡片局部空间的树冠中心/半径；每视图一份） */
  volume: FarCardVolumeParams
  /** 源键（实例色调派生用；§5.3 专用盐不消耗撒布随机序列） */
  sourceKey: string
}

export interface TreeCardSet {
  /** crossplane 卡集合（legacy：单片 InstancedMesh 容量=slots；节能档 = views[0].mesh 别名） */
  cards: THREE.InstancedMesh
  /** 卡贴图（legacy：随 bucket 释放；节能档 = views[0].texture，由资产缓存释放） */
  texture: THREE.Texture
  /** crossplane 烘焙画幅宽高（世界米；用于远卡池剔除） */
  size: { w: number; h: number }
  /** 水平俯视投影片尺寸（世界米；保留树冠实际横向范围） */
  topSize?: { w: number; h: number }
  /**
   * legacy 水平顶片的**真实俯视捕获贴图**（正交相机从冠顶向下）。
   * 存在时 `createFarCardBucket` 顶片用它（不再用正面图旋转）；缺省回退正面图
   * （旧缓存/测试形态兼容）。归卡集合缓存所有（disposeTreeCardSet 释放）。
   */
  topTexture?: THREE.Texture
  /** 兼容档中性底色的动态受光材质；每桶独立创建，避免跨视口太阳 uniform 串色。 */
  createLitMaterial?: (top: boolean) => THREE.MeshBasicMaterial
  /** 节能档：按方向独立捕获的卡片集合（存在时 createFarCardBucket 按视图建桶） */
  views?: FarCardViewSet[]
}

/**
 * 远景树卡的烘焙画幅与几何布局。
 *
 * 贴图由正交相机以正方形画幅烘焙，几何必须使用同一画幅尺寸，并以源模型的
 * Y 中心平移；这样源模型 local y=0 会精确映射到卡片 local y=0。不能再把正方形
 * 贴图塞进按树高裁短的平面，否则宽冠物种的透明上下留白会把可见树根推离地面。
 */
export function getTreeCardLayout(
  box: THREE.Box3,
  maxSize?: number,
): {
  frameSize: number
  originY: number
  topSize: { w: number; h: number }
} {
  const span = box.getSize(new THREE.Vector3())
  const horizontal = Math.max(span.x, span.z, 1)
  const frameSize = Math.max(maxSize ?? 0, horizontal, span.y, 1) * 1.15
  return {
    frameSize,
    originY: box.getCenter(new THREE.Vector3()).y,
    topSize: { w: horizontal * 1.15, h: span.y * 1.15 },
  }
}

/**
 * 顶片真实俯视捕获布局（树卡颜色/俯视交接 §三.3）：
 * legacy 水平顶片不再复用正面烘焙图旋转（那是把正面受光图平躺，俯视下冠形/明暗
 * 全错）。俯视正交相机从冠顶正上方垂直向下捕获，画幅与正面 horizontal 画幅同式
 * （`max(span.x, span.z, 1) × 1.15`，含 maxSize 保护）。
 * 屏幕方向约定：相机 up = 世界 −Z ⇒ 贴图「上」= 树冠 −Z 方向；readPixels 行序与
 * `PlaneGeometry.rotateX(-π/2)` 的 UV 天然对齐（同正面卡的行序结论，无需翻转）。
 */
export function getTreeCardTopViewLayout(
  box: THREE.Box3,
  maxSize?: number,
): {
  /** 正交半画幅（世界米；贴图正方形边长 = halfSpan×2） */
  halfSpan: number
  /** 相机高度（冠顶 + 一个树高余量，near 之上） */
  camHeight: number
  /** 视线目标高度（树冠垂直中点；避免树冠以下空体积浪费画幅） */
  centerY: number
  near: number
  far: number
} {
  const span = box.getSize(new THREE.Vector3())
  const center = box.getCenter(new THREE.Vector3())
  const horizontal = Math.max(span.x, span.z, 1)
  const halfSpan = (Math.max(maxSize ?? 0, horizontal) * 1.15) / 2
  const camHeight = box.max.y + Math.max(span.y, 1)
  return {
    halfSpan,
    camHeight,
    centerY: center.y,
    near: 0.1,
    far: Math.max(span.y, 1) * 3 + 10,
  }
}

/**
 * 节能档资产 → `TreeCardSet` 形状的**模板**（方案 §6.1 / §7.2）：
 * 每个捕获方向一份几何/材质/旋转矩阵；桶由 `createFarCardBucket` 按视图派生。
 *
 * 材质在这里**只作模板**：真正的每桶材质由 `createMaterial` 重新创建（§7.3 材质每视口私有，
 * 且 `Material.clone` 不复制 `onBeforeCompile`，克隆会丢掉着色注入）。
 * 贴图不在此释放——资产缓存唯一持有（`disposeFarCardTemplate` 只清几何/材质）。
 */
export function farCardAssetToTreeCardSet(
  asset: FarCardAsset,
  viewportContext: FarCardViewportContext,
): TreeCardSet {
  const layout = computeFarCardLayout(box3Like(asset.bounds))
  // 均衡档：单卡 + 图集材质。与节能档「每视图一张卡、卡有固定 yaw」不同，
  //   均衡卡每树只有一张，朝向相机由视口 uniform/材质完成（不逐树改写矩阵），
  //   视图选择（uvRect 单元）由 createBalancedFarCardMaterial/updateBalancedMaterialViewport
  //   按观察方向更新——因此模板只建 1 个 FarCardViewSet（identity 卡），桶路径与
  //   legacy 一致（单 mesh × slots），16 视图只体现在资产 views 元数据与图集纹理。
  if (asset.descriptor.quality === 'balanced') {
    const volume: FarCardVolumeParams = {
      canopyCenterLocal: canopyCenterLocal(layout, 0),
      canopyRadius: layout.canopyRadius,
      upBias: FAR_CARD_VOLUME_CONSTANTS.upBias,
    }
    const frameSize = asset.views[0]?.extent[0] ?? layout.frameSize
    const geometry = new THREE.PlaneGeometry(frameSize, frameSize)
    geometry.translate(0, layout.originY, 0)
    const mesh = new THREE.InstancedMesh(
      geometry,
      createBalancedFarCardMaterial(asset, viewportContext, { volume }),
      1,
    )
    mesh.count = 0
    mesh.userData.cards = [new THREE.Matrix4()] // identity：朝向由材质/视口 uniform 处理
    mesh.userData.isTreeCard = true
    const first: FarCardViewSet = {
      mesh,
      texture: asset.textures[0]!,
      createMaterial: () => createBalancedFarCardMaterial(asset, viewportContext, { volume }),
      volume,
      sourceKey: asset.descriptor.sourceKey,
    }
    return {
      cards: first.mesh,
      texture: first.texture,
      size: { w: frameSize, h: frameSize },
      views: [first],
    }
  }

  const views: FarCardViewSet[] = asset.views.map((view, i) => {
    const yaw = yawFromRight(view.right)
    const volume: FarCardVolumeParams = {
      canopyCenterLocal: canopyCenterLocal(layout, yaw),
      canopyRadius: layout.canopyRadius,
      upBias: FAR_CARD_VOLUME_CONSTANTS.upBias,
    }
    const geometry = new THREE.PlaneGeometry(layout.frameSize, layout.frameSize)
    // 与 legacy 同一 pivot 契约：几何沿 y 平移画幅中心 → 局部 y=0 = 树根 = 槽位地面
    geometry.translate(0, layout.originY, 0)
    const mesh = new THREE.InstancedMesh(
      geometry,
      createFarCardMaterialImpl(asset, viewportContext, { viewIndex: i, volume }),
      1,
    )
    mesh.count = 0
    mesh.userData.cards = [new THREE.Matrix4().makeRotationY(yaw)]
    mesh.userData.isTreeCard = true
    return {
      mesh,
      texture: asset.textures[i] ?? asset.textures[0]!,
      createMaterial: () =>
        createFarCardMaterialImpl(asset, viewportContext, { viewIndex: i, volume }),
      volume,
      sourceKey: asset.descriptor.sourceKey,
    }
  })
  const first = views[0]!
  return {
    cards: first.mesh,
    texture: first.texture,
    size: { w: layout.frameSize, h: layout.frameSize },
    views,
  }
}

/** 远卡桶来源（取用/释放成对；`release` 幂等由缓存引用计数保证） */
export interface FarCardBucketSource {
  /** 缓存键（legacy = `sourceKey|far`；节能/均衡 = descriptor 全字段键） */
  key: string
  cardSet: TreeCardSet
  /** 节能/均衡档资产（legacy 为 null） */
  asset: FarCardAsset | null
  /** 实际生效档位（§7.4：请求不可满足时回退，descriptor 记实际档位） */
  effectiveQuality: FarCardQuality
  /** 回退原因（实际 = 请求时 null；供 UI 显示，调用方只记录一次） */
  fallbackReason: string | null
  release: () => void
}

/** 测试/诊断：清空预算记账 */
export function __resetFarCardBudgetForTests(): void {
  resetFarCardBudget()
}

/** 已驻留和在途预留的字节；正式路径传 renderer，字符串仅兼容旧调用／单测。 */
export function farCardUsedBytes(owner: FarCardBudgetOwner): number {
  return farCardBudgetStats(owner).used
}
export { farCardBudgetStats } from './far-cards/budget'

/** 请求图集尺寸和实际 mip 级数的字节预留，与当前 baker 契约同源。 */
function estimateRequestedAssetBytes(quality: FarCardQuality): number {
  if (quality === 'balanced') {
    const unit = NEAR_SOURCE_CONTRACT.defaultCaptureResolution
    const width = unit * NEAR_SOURCE_GRID.azimuth
    const height = unit * NEAR_SOURCE_GRID.elevation
    return 2 * estimateTextureMipBytes(width, height, Math.floor(Math.log2(unit / 4)) + 1)
  }
  const unit = LOW_QUALITY_CONTRACT.defaultCaptureResolution
  return 3 * estimateTextureMipBytes(unit, unit, Math.floor(Math.log2(unit)) + 1)
}

/**
 * 兼容档（legacy）桶来源：旧键 `sourceKey|far` + 旧 512 卡烘焙。
 * 供「显式 legacy 请求」与「能力不可用的回退落档」共用——保证 decision 档位与
 * 实际落档一致（t29：不再把 legacy 决策静默改判为 low）。
 */
async function acquireLegacyFarCardBucketSource(opts: {
  sourceKey: string
  source: THREE.Object3D
  capacity?: number
  signal?: AbortSignal
  degrade?: (g: THREE.Object3D) => void
  fallbackReason: string | null
  /** 本格风（触发点显式传入；缺省 = 无本格结果的零风，不回落 vendor 基线） */
  wind?: { strength: number; speed: number }
}): Promise<FarCardBucketSource | null> {
  const key = opts.sourceKey + '|far'
  const capacity = Math.max(1, opts.capacity ?? 1)
  const cardSet = await acquireSeedthreeFarCard(
    key,
    async () => {
      try {
        return await bakeTreeCard(opts.source, capacity, {
          size: 512,
          degrade: opts.degrade,
          wind: opts.wind,
        })
      } catch (e) {
        console.warn('[SeedThreeRenderer] 卡片烘焙失败，远层回退几何桶:', e)
        return null
      }
    },
    { signal: opts.signal },
  )
  if (!cardSet) return null
  return {
    key,
    cardSet,
    asset: null,
    effectiveQuality: 'legacy',
    fallbackReason: opts.fallbackReason,
    release: () => releaseSeedthreeFarCard(key, cardSet),
  }
}

/**
 * 按画质取用远卡桶来源（M3/M4 接线入口，供 `SeedThreeRenderer` 远卡块调用）。
 *
 * - `legacy`：旧键 `sourceKey|far` + 旧烘焙（行为与接线前**逐字节一致**）；
 * - `low`：descriptor 全字段键 + 中性底色/烘焙 AO；
 * - `balanced`：近环同源 32 视图双图集单卡；
 * - 按真实 renderer 聚合，首个 await 前同步预留，同键共享及在途只计一次；
 * - 均衡回退 low 使用同次 64 MiB 额度；连回退也无法准入时返回 null 并明确预算原因；
 * - 结算按实际 mip 字节复核，共用纹理全部销毁后归还驻留账，release 幂等。
 */
export async function acquireFarCardBucketSource(opts: {
  sourceKey: string
  quality: FarCardQuality
  source: THREE.Object3D
  /** 与近环桶一致的厚度随机源，不消耗放置随机序列。 */
  captureSeed?: number
  /** legacy 模板容量（节能档忽略） */
  capacity?: number
  signal?: AbortSignal
  viewportContext: FarCardViewportContext
  /** 正式调用必须传真实 renderer；兼容调用暂回退 viewportId。 */
  budgetOwner?: object
  /** 预算拒绝与烘焙失败分开，调用方据此避免预算耗尽时新增远层几何。 */
  onUnavailable?: (failure: { kind: 'budget' | 'bake'; reason: string }) => void
  degrade?: (g: THREE.Object3D) => void
  /** 烘焙上下文依赖（单测注入假渲染器；生产不传 = 真实 WebGLRenderer 单例） */
  bakeDeps?: BakerDeps
  /** 能力（生产由 renderer 提供；缺省按 WebGL2 + 16384 纹理上限） */
  capability?: { webgl2: boolean; maxTextureSize: number }
}): Promise<FarCardBucketSource | null> {
  // §4.1 风行：触发点（同步段在本格风作用域内）快照本格风，供烘焙同步绘制段安装
  const bakeDeps = bakeDepsFor(opts)
  const { sourceKey, source, signal, viewportContext, degrade } = opts
  if (opts.quality === 'legacy') {
    return acquireLegacyFarCardBucketSource({
      sourceKey,
      source,
      capacity: opts.capacity,
      signal,
      degrade,
      fallbackReason: null,
      // 本格风随请求下行（bakeTreeCard 卡片捕获同步绘制段安装）
      wind: bakeDeps.wind,
    })
  }

  // §7.4/§8：请求均衡前做能力/预算判定；决策档位 = 实际落档（t29 一致性修复）
  const capability = opts.capability ?? { webgl2: true, maxTextureSize: 16384 }
  if (signal?.aborted) return null
  const owner = opts.budgetOwner ?? viewportContext.viewportId
  const limit = FAR_CARD_BUDGET_BYTES[opts.quality]
  const descriptorFor = (quality: 'balanced' | 'low') => {
    const contract = quality === 'balanced' ? NEAR_SOURCE_CONTRACT : LOW_QUALITY_CONTRACT
    return makeFarCardDescriptor({
      sourceKey:
        quality === 'balanced' ? `${sourceKey}|capture-seed=${opts.captureSeed ?? 0}` : sourceKey,
      quality,
      captureResolution: contract.defaultCaptureResolution,
      directionSetVersion: contract.directionSetVersion,
      channelLayoutVersion: contract.channelLayoutVersion,
      pipelineVersion: contract.pipelineVersion,
      mipPolicyVersion: quality === 'balanced' ? NEAR_SOURCE_CONTRACT.mipPolicyVersion : undefined,
    })
  }
  const requestedDescriptor = descriptorFor(opts.quality)
  const lowDescriptor = descriptorFor('low')
  const used = farCardUsedBytes(owner)
  const requestedBytes = estimateRequestedAssetBytes(opts.quality)
  const lowBytes = estimateRequestedAssetBytes('low')
  const decision = resolveFarCardQuality(opts.quality, {
    capability,
    usedGpuBytes: used,
    estimatedAssetBytes: requestedBytes,
    estimatedAssetBytesAtLow: lowBytes,
    requestedAssetAlreadyCharged: farCardBudgetHas(owner, farCardCacheKey(requestedDescriptor)),
    lowAssetAlreadyCharged: farCardBudgetHas(owner, farCardCacheKey(lowDescriptor)),
    atlasMaxDimension:
      opts.quality === 'balanced'
        ? NEAR_SOURCE_CONTRACT.defaultCaptureResolution * NEAR_SOURCE_GRID.azimuth
        : undefined,
    captureResolution:
      opts.quality === 'balanced'
        ? NEAR_SOURCE_CONTRACT.defaultCaptureResolution
        : LOW_QUALITY_CONTRACT.defaultCaptureResolution,
  })
  if (decision.fallbackReason) {
    console.warn(`[SeedThreeRenderer] 远卡画质回退：${decision.fallbackReason}`)
  }
  if (decision.quality === null) {
    opts.onUnavailable?.({ kind: 'budget', reason: decision.fallbackReason! })
    return null
  }
  // 能力不可用 → 落兼容档（旧键 + 旧烘焙），与 decision/文案一致
  if (decision.quality === 'legacy') {
    const lease = reserveFarCardBytes(
      owner,
      sourceKey + '|far',
      2 * estimateTextureMipBytes(512, 512, 10),
      limit,
    )
    if (!lease) {
      opts.onUnavailable?.({ kind: 'budget', reason: '兼容回退图集也无法准入，停止新增远卡分配' })
      return null
    }
    let transferred = false
    let fallback: FarCardBucketSource | null = null
    try {
      fallback = await acquireLegacyFarCardBucketSource({
        sourceKey,
        source,
        capacity: opts.capacity,
        signal,
        degrade,
        fallbackReason: decision.fallbackReason,
      })
      if (!fallback || signal?.aborted) return null
      if (
        !lease.commit(
          estimateFarCardTextureBytes([
            fallback.cardSet.texture,
            ...(fallback.cardSet.topTexture ? [fallback.cardSet.topTexture] : []),
          ]),
        )
      ) {
        opts.onUnavailable?.({ kind: 'budget', reason: '兼容图集实际尺寸超过可用预算' })
        return null
      }
      lease.retainUntilTextureDispose([
        fallback.cardSet.texture,
        ...(fallback.cardSet.topTexture ? [fallback.cardSet.topTexture] : []),
      ])
      transferred = true
      const ready = fallback
      let released = false
      return {
        ...ready,
        release: () => {
          if (released) return
          released = true
          try {
            ready.release()
          } finally {
            lease.release()
          }
        },
      }
    } catch (error) {
      opts.onUnavailable?.({
        kind: 'bake',
        reason: `兼容图集申请失败：${error instanceof Error ? error.message : String(error)}`,
      })
      return null
    } finally {
      if (!transferred) {
        fallback?.release()
        lease.release()
      }
    }
  }
  const effectiveQuality = decision.quality === 'balanced' ? 'balanced' : 'low'
  const descriptor = effectiveQuality === 'balanced' ? requestedDescriptor : lowDescriptor
  const key = farCardCacheKey(descriptor)
  const lease = reserveFarCardBytes(
    owner,
    key,
    estimateRequestedAssetBytes(effectiveQuality),
    limit,
  )
  if (!lease) {
    opts.onUnavailable?.({ kind: 'budget', reason: '远卡在途预留不足，停止新增分配' })
    return null
  }
  let asset: FarCardAsset | null = null,
    cardSet: TreeCardSet | null = null,
    transferred = false
  try {
    asset = await acquireFarCardAsset(
      descriptor,
      request =>
        effectiveQuality === 'balanced'
          ? bakeBalancedFarCardAsset(
              request,
              { prepareSource: src => prepareNearSourceCapture(src, opts.captureSeed) },
              bakeDeps,
            )
          : bakeFarCardAsset(request, { degrade }, bakeDeps),
      { source, signal },
    )
    if (!asset || signal?.aborted) {
      if (!signal?.aborted) opts.onUnavailable?.({ kind: 'bake', reason: '远卡图集烘焙失败' })
      return null
    }
    if (!lease.commit(estimateFarCardTextureBytes(asset.textures))) {
      opts.onUnavailable?.({ kind: 'budget', reason: '远卡图集实际字节超过可用预算' })
      return null
    }
    cardSet = farCardAssetToTreeCardSet(asset, viewportContext)
    lease.retainUntilTextureDispose(asset.textures)
    transferred = true
    const readyAsset = asset,
      readyCards = cardSet
    let released = false
    return {
      key,
      cardSet: readyCards,
      asset: readyAsset,
      effectiveQuality,
      fallbackReason: decision.fallbackReason,
      release: () => {
        if (released) return
        released = true
        try {
          disposeFarCardTemplate(readyCards)
        } finally {
          lease.release()
          releaseFarCardAsset(key, readyAsset)
        }
      },
    }
  } catch (error) {
    opts.onUnavailable?.({
      kind: 'bake',
      reason: `远卡图集申请失败：${error instanceof Error ? error.message : String(error)}`,
    })
    return null
  } finally {
    if (!transferred) {
      if (cardSet) disposeFarCardTemplate(cardSet)
      if (asset) releaseFarCardAsset(key, asset)
      lease.release()
    }
  }
}

// ── 更远环树卡（canopy）：独立资产申请入口（与旧卡键/预算完全隔离） ──────

/**
 * canopy 预算域（复审修订）：按 **budgetOwner（真实 WebGLRenderer 实例）** 分桶——
 * 同一 renderer 上全部绑定 Mesh 共用一个 128 MiB 额度，不再每 Mesh 一份。
 * - `used`：已预留/已入账字节（**含申请中预留**——非 await 并发申请互见彼此的预留，
 *   同 Mesh 多物种、跨 Mesh 并发都不会击穿上限）；
 * - `byAsset`：资产键 → { charged, refs }。同键资产（同 source/档/契约）跨 Mesh 共享
 *   同一份图集纹理：**只计一次**，refs 记引用数；引用计数归零才扣减（与缓存释放对称）。
 *   共享命中路径跳过预算判定（资源已在账，不因重复计费误降级）。
 */
interface OuterRingBudgetDomain {
  used: number
  byAsset: Map<string, { charged: number; refs: number }>
  /**
   * 同键进行中申请（canopy-budget 回归修补）：首个申请在判定后、结算前登记
   * { 键 → 预留字节 }；期间到达的**同键**并发申请并入等待（共享该预留与最终
   * byAsset 计费），不再各自判定+预留——否则 4×fine 并发会按 4 份预留误判
   * 第 4 份超预算回退 standard。创建方结算/回退时删除；竞态窗口（创建方 abort
   * 回退后并入者才醒）由并入方的 byAsset 复查兜底。
   */
  pending: Map<string, { reserved: number }>
}

const outerRingBudgetDomains = new WeakMap<object, OuterRingBudgetDomain>()

function outerRingDomainOf(owner: object): OuterRingBudgetDomain {
  let dom = outerRingBudgetDomains.get(owner)
  if (!dom) {
    dom = { used: 0, byAsset: new Map(), pending: new Map() }
    outerRingBudgetDomains.set(owner, dom)
    domainRegistry.push(owner)
  }
  return dom
}

/** 测试/诊断：清空全部预算域（WeakMap 无 clear；逐键删除） */
export function __resetOuterRingBudgetForTests(): void {
  for (const k of [...domainsKeys()]) outerRingBudgetDomains.delete(k)
}

function domainsKeys(): object[] {
  // WeakMap 不可枚举——测试改用 owner 注册表跟踪（见 outerRingDomainOf）
  return domainRegistry
}

/** WeakMap 不可枚举的补偿：域所有者注册表（仅测试/诊断消费） */
const domainRegistry: object[] = []

/** 该预算域已占用字节（诊断；起以 renderer 实例为域键） */
export function outerRingUsedBytesOf(owner: object): number {
  return outerRingBudgetDomains.get(owner)?.used ?? 0
}

/**
 * 结构化申请结果（复审修订）：不再用裸 null 表达失败——状态、请求档、实际档、
 * 原因一一显式；`cancelled` 区分正常取消（teardown/切配置），不计为失败。
 * release 仅 ready 时非空；unavailable/failed/cancelled 无资源可释。
 */
export interface OuterRingAcquireOutcome {
  status: 'ready' | 'unavailable' | 'failed' | 'cancelled'
  requested: OuterRingCardQuality
  effectiveQuality: OuterRingCardQuality | null
  fallbackReason: string | null
  key: string | null
  cardSet: TreeCardSet | null
  asset: OuterRingCardAsset | null
  release: (() => void) | null
}

/**
 * canopy 资产 → `TreeCardSet` 形状模板。
 * **双交叉卡**（用户「俯视稀疏/立体感不足」；全向 billboard 实验收敛后的方案）：
 * front(+Z) 与 side(+X) 两张正交竖直卡——任意水平方向总有一张接近正对视线，俯视时
 * 两卡投影互补偿，覆盖密度翻倍、轮廓立体（vendor impostor front+side 同构，预览页
 * 真三维树冠的卡化近似）。16 方向图集原样复用：每卡按**自身朝向的观察方向**做 1-3
 * 视图混合（per-view，见 updateOuterRingBucketViewport 的方向旋转）。材质在此只作
 * 模板——每桶材质由 `createMaterial` 重新创建（视口私有）。
 */
export function outerRingAssetToTreeCardSet(
  asset: OuterRingCardAsset,
  viewportContext: OuterRingViewportContext,
): TreeCardSet {
  const layout = computeFarCardLayout(box3Like(asset.bounds))
  const crossDirs: Array<[number, number, number]> = asset.reference
    ? [[0, 0, 1]]
    : [
        [0, 0, 1],
        [1, 0, 0],
      ]
  const views = crossDirs.map(dir => {
    const forward: [number, number, number] = [-dir[0], -dir[1], -dir[2]]
    const cx = forward[1] * 0 - forward[2] * 1
    const cy = forward[2] * 0 - forward[0] * 0
    const cz = forward[0] * 1 - forward[1] * 0
    const rl = Math.hypot(cx, cy, cz) || 1
    const right: [number, number, number] = [cx / rl, cy / rl, cz / rl]
    const yaw = yawFromRight(right)
    const volume: FarCardVolumeParams = {
      canopyCenterLocal: canopyCenterLocal(layout, yaw),
      canopyRadius: layout.canopyRadius,
      upBias: FAR_CARD_VOLUME_CONSTANTS.upBias,
    }
    const geometry = asset.reference
      ? new THREE.PlaneGeometry(1, 1)
      : new THREE.PlaneGeometry(layout.frameSize, layout.frameSize)
    if (!asset.reference) geometry.translate(0, layout.originY, 0)
    const mesh = new THREE.InstancedMesh(
      geometry,
      createOuterRingMaterial(asset, viewportContext, { volume, viewDirection: dir, cardYaw: yaw }),
      1,
    )
    mesh.count = 0
    mesh.userData.cards = [new THREE.Matrix4().makeRotationY(yaw)]
    mesh.userData.isTreeCard = true
    return {
      mesh,
      texture: asset.textures[0]!,
      createMaterial: () =>
        createOuterRingMaterial(asset, viewportContext, {
          volume,
          viewDirection: dir,
          cardYaw: yaw,
        }),
      volume,
      sourceKey: asset.descriptor.sourceKey,
      attachShadow: (im: THREE.InstancedMesh) => {
        attachOuterRingShadowMaterial(im, asset, viewportContext)
      },
    }
  })
  const first = views[0]!
  return {
    cards: first.mesh,
    texture: asset.textures[0]!,
    size: {
      w: asset.reference?.span ?? layout.frameSize,
      h: asset.reference?.span ?? layout.frameSize,
    },
    views,
  }
}

// CanopySunFrame / OuterRingCardAsset 类型权威在 canopy/types（材质与 engine 共用，防循环 import）
export type { CanopySunFrame, OuterRingCardAsset } from './canopy/types'

export function resolveSceneSunFrame(scene: THREE.Scene): CanopySunFrame | null {
  let sun: THREE.DirectionalLight | null = null
  scene.traverse(obj => {
    const l = obj as THREE.DirectionalLight
    if (sun || !l.isDirectionalLight) return
    if (!l.visible || !(l.intensity > 0)) return
    for (let p = l.parent; p; p = p.parent) if (!p.visible) return
    sun = l
  })
  if (!sun) return null
  const light = sun as THREE.DirectionalLight
  light.updateWorldMatrix(true, false)
  light.target.updateWorldMatrix(true, false)
  const dir = new THREE.Vector3().setFromMatrixPosition(light.matrixWorld)
  const tgt = new THREE.Vector3().setFromMatrixPosition(light.target.matrixWorld)
  dir.sub(tgt)
  if (dir.lengthSq() < 1e-12) return null
  dir.normalize()
  const frame: CanopySunFrame = {
    direction: [dir.x, dir.y, dir.z],
    color: [light.color.r, light.color.g, light.color.b],
    intensity: Math.max(0, light.intensity),
  }
  return frame
}

/**
 * 按画质取用更远环树卡桶来源（接线入口；/P1-4 复审修订版）。
 *
 * - **预算域 = budgetOwner（真实 renderer）**：同 renderer 全部 Mesh 共用一个
 *   128 MiB 额度；申请前同步**预留**估算字节（非 await 并发互见），失败/取消/
 *   烘焙异常对称回退，入账按实际 charged 修正差额；
 * - **同键共享不重复计费、不重复判定**：同 source+档+契约的资产已驻留时直接
 *   缓存命中（refs++），跳过预算判定——多 Mesh 共用不会误降级；
 * - **结构化结果**：ready/unavailable/failed/cancelled + 请求档/实际档/原因；
 * - 旧卡（far-cards）路径与预算零改动。
 */
export async function acquireOuterRingBucketSource(opts: {
  sourceKey: string
  quality: OuterRingCardQuality
  source: THREE.Object3D
  /** 预算域所有者：真实 WebGLRenderer 实例（同实例的申请共用一个额度） */
  budgetOwner: object
  signal?: AbortSignal
  viewportContext: OuterRingViewportContext
  degrade?: (g: THREE.Object3D) => void
  bakeDeps?: BakerDeps
  capability?: { webgl2: boolean; maxTextureSize: number }
}): Promise<OuterRingAcquireOutcome> {
  // §4.1 风行：触发点快照本格风（同上）
  const bakeDeps = bakeDepsFor(opts)
  const requested = opts.quality
  const capability = opts.capability ?? { webgl2: true, maxTextureSize: 16384 }
  const requestedDescriptor = makeOuterRingCardDescriptor({
    sourceKey: opts.sourceKey,
    quality: requested,
    captureResolution: OUTER_RING_CAPTURE_RESOLUTION[requested],
  })

  // 同键资产已在域内（跨 Mesh 共享）：直接缓存命中，不重复判定/计费
  const dom = outerRingDomainOf(opts.budgetOwner)
  const requestedKey = outerRingCardCacheKey(requestedDescriptor)
  const preCharged = dom.byAsset.get(requestedKey)
  if (preCharged) {
    const sharedAsset = await acquireOuterRingCardAsset(
      requestedDescriptor,
      req =>
        bakeOuterRingCardAsset(
          req as OuterRingCardBakeRequest,
          { degrade: opts.degrade },
          opts.bakeDeps,
        ),
      { source: opts.source, signal: opts.signal },
    )
    if (!sharedAsset) {
      return {
        status: 'cancelled',
        requested,
        effectiveQuality: null,
        fallbackReason: null,
        key: null,
        cardSet: null,
        asset: null,
        release: null,
      }
    }
    if (dom.byAsset.get(requestedKey) !== preCharged) {
      // await 期间最后一个旧引用可能已释放：先还本次缓存引用，再重新申请并入账。
      releaseOuterRingCardAsset(requestedKey, sharedAsset)
      return acquireOuterRingBucketSource({ ...opts, bakeDeps })
    }
    preCharged.refs++
    const sharedCards = outerRingAssetToTreeCardSet(sharedAsset, opts.viewportContext)
    return {
      status: 'ready',
      requested,
      effectiveQuality: requested,
      fallbackReason: null,
      key: requestedKey,
      cardSet: sharedCards,
      asset: sharedAsset,
      release: () => {
        disposeFarCardTemplate(sharedCards)
        preCharged.refs--
        if (preCharged.refs <= 0) {
          dom.byAsset.delete(requestedKey)
          dom.used = Math.max(0, dom.used - preCharged.charged)
        }
        releaseOuterRingCardAsset(requestedKey, sharedAsset)
      },
    }
  }

  // 同键并发去重（canopy-budget 回归）：首个申请已为该键预留并等待烘焙时，后来者
  // 共享其预留与最终计费，只等同一份资产、不重复判定/预留。
  const pendingEntry = dom.pending.get(requestedKey)
  if (pendingEntry) {
    const sharedAsset = await acquireOuterRingCardAsset(
      requestedDescriptor,
      req =>
        bakeOuterRingCardAsset(
          req as OuterRingCardBakeRequest,
          { degrade: opts.degrade },
          opts.bakeDeps,
        ),
      { source: opts.source, signal: opts.signal },
    )
    if (!sharedAsset) {
      // 创建方负责其预留回退与 pending 清理；本方无账目动作（取消不计失败）
      return {
        status: 'cancelled',
        requested,
        effectiveQuality: null,
        fallbackReason: null,
        key: null,
        cardSet: null,
        asset: null,
        release: null,
      }
    }
    const settled = dom.byAsset.get(requestedKey)
    if (!settled) {
      // 创建方已取消并回退预留：重判前归还等待者取得的缓存引用。
      releaseOuterRingCardAsset(requestedKey, sharedAsset)
      return acquireOuterRingBucketSource({ ...opts, bakeDeps })
    }
    settled.refs++
    const sharedCards = outerRingAssetToTreeCardSet(sharedAsset, opts.viewportContext)
    return {
      status: 'ready',
      requested,
      effectiveQuality: requested,
      fallbackReason: null,
      key: requestedKey,
      cardSet: sharedCards,
      asset: sharedAsset,
      release: () => {
        disposeFarCardTemplate(sharedCards)
        const cur = dom.byAsset.get(requestedKey)
        if (cur) {
          cur.refs--
          if (cur.refs <= 0) {
            dom.byAsset.delete(requestedKey)
            dom.used = Math.max(0, dom.used - cur.charged)
          }
        }
        releaseOuterRingCardAsset(requestedKey, sharedAsset)
      },
    }
  }

  // 预算/能力判定（用当前含预留的占用）→ 同步预留 → 异步结算对称回退
  const decision = resolveOuterRingQuality(requested, {
    capability,
    usedGpuBytes: dom.used,
    reference: opts.sourceKey.startsWith('s3canopy-reference|'),
  })
  if (decision.fallbackReason) {
    console.warn(`[SeedThreeRenderer] 更远环画质回退：${decision.fallbackReason}`)
  }
  if (decision.quality === null) {
    return {
      status: 'unavailable',
      requested,
      effectiveQuality: null,
      fallbackReason: decision.fallbackReason,
      key: null,
      cardSet: null,
      asset: null,
      release: null,
    }
  }
  const effectiveQuality = decision.quality
  const descriptor =
    effectiveQuality === requested
      ? requestedDescriptor
      : makeOuterRingCardDescriptor({
          sourceKey: opts.sourceKey,
          quality: effectiveQuality,
          captureResolution: OUTER_RING_CAPTURE_RESOLUTION[effectiveQuality],
        })
  const key = outerRingCardCacheKey(descriptor)
  const reserved = estimateOuterRingAssetBytes(
    effectiveQuality,
    opts.sourceKey.startsWith('s3canopy-reference|'),
  )
  dom.used += reserved
  // 登记同键进行中申请（在首个 await 前同步完成 ⇒ 同 tick 后续同键申请必见）；
  // 结算/回退/异常路径都要删除，删除前并入者只能经 byAsset 复查路径拿资产。
  const creatorPending = { reserved }
  dom.pending.set(key, creatorPending)
  let asset: OuterRingCardAsset | null = null
  try {
    asset = await acquireOuterRingCardAsset(
      descriptor,
      req =>
        bakeOuterRingCardAsset(
          req as OuterRingCardBakeRequest,
          { degrade: opts.degrade },
          opts.bakeDeps,
        ),
      { source: opts.source, signal: opts.signal },
    )
  } catch (err) {
    dom.used = Math.max(0, dom.used - reserved)
    dom.pending.delete(key)
    throw err
  }
  if (!asset) {
    // 取消（resolve null）或烘焙失败：canopy 缓存对两者都 resolve null 且不落缓存；
    // 回退预留并按 signal 区分状态返回。
    dom.used = Math.max(0, dom.used - reserved)
    dom.pending.delete(key)
    if (opts.signal?.aborted) {
      return {
        status: 'cancelled',
        requested,
        effectiveQuality: null,
        fallbackReason: null,
        key: null,
        cardSet: null,
        asset: null,
        release: null,
      }
    }
    return {
      status: 'failed',
      requested,
      effectiveQuality,
      fallbackReason: `更远环图集烘焙失败（${effectiveQuality}）`,
      key: null,
      cardSet: null,
      asset: null,
      release: null,
    }
  }
  const charged = asset.estimatedGpuBytes || reserved
  // 入账：按实际 charged 修正预留差额；byAsset 以资产键去重（同键并发已由 pending
  // 分流等待，创建方结算前并入者不会触碰 byAsset；此处保留防御式复查）
  const existing = dom.byAsset.get(key)
  if (existing) {
    existing.refs++
    dom.used = Math.max(0, dom.used - reserved)
  } else {
    dom.used = Math.max(0, dom.used - reserved + charged)
    dom.byAsset.set(key, { charged, refs: 1 })
  }
  dom.pending.delete(key)
  const cardSet = outerRingAssetToTreeCardSet(asset, opts.viewportContext)
  return {
    status: 'ready',
    requested,
    effectiveQuality,
    fallbackReason: decision.fallbackReason,
    key,
    cardSet,
    asset,
    release: () => {
      disposeFarCardTemplate(cardSet)
      const entry = dom.byAsset.get(key)
      if (entry) {
        entry.refs--
        if (entry.refs <= 0) {
          dom.byAsset.delete(key)
          dom.used = Math.max(0, dom.used - entry.charged)
        }
      }
      releaseOuterRingCardAsset(key, asset)
    },
  }
}

/**
 * 参考页四种白橡冠形在同一最远环混交。每个树位稳定选择一种冠形，颜色/影图
 * 同步筛选，仍由现有 streamer 决定该树位归属；资产未齐时不接管旧远环。
 */
export async function acquireReferenceOuterRingForest(
  opts: Omit<Parameters<typeof acquireOuterRingBucketSource>[0], 'source' | 'sourceKey'> & {
    sources: Array<{ sourceKey: string; source: THREE.Object3D }>
    /** 单测注入申请器；正式路径仍使用同一缓存与预算域。 */
    acquire?: typeof acquireOuterRingBucketSource
  },
): Promise<OuterRingAcquireOutcome> {
  const { sources, acquire = acquireOuterRingBucketSource, ...common } = opts
  const requested = common.quality
  // 四冠形一起预算，不能先拿三份精细档后才发现第四份无空间。
  const dom = outerRingDomainOf(common.budgetOwner)
  const additionalBytes = (q: OuterRingCardQuality) =>
    sources.reduce((sum, source) => {
      const key = outerRingCardCacheKey(
        makeOuterRingCardDescriptor({ sourceKey: source.sourceKey, quality: q }),
      )
      return (
        sum +
        (dom.byAsset.has(key) || dom.pending.has(key)
          ? 0
          : estimateOuterRingAssetBytes(q, source.sourceKey.startsWith('s3canopy-reference|')))
      )
    }, 0)
  const quality =
    requested === 'fine' && dom.used + additionalBytes(requested) > OUTER_RING_BUDGET_BYTES
      ? 'standard'
      : requested
  const budgetReason =
    quality !== requested ? '四种参考白橡树冠图集超出预算：精细档退到标准档' : null
  const entries: OuterRingAcquireOutcome[] = []
  try {
    for (const source of sources) {
      const out = await acquire({ ...common, ...source, quality })
      if (out.status !== 'ready' || !out.cardSet || !out.asset) {
        entries.forEach(e => e.release?.())
        return { ...out, requested }
      }
      entries.push(out)
    }
  } catch (err) {
    entries.forEach(e => e.release?.())
    throw err
  }
  const first = entries[0]
  if (!first?.cardSet || !first.asset) {
    return {
      status: 'failed',
      requested,
      effectiveQuality: null,
      fallbackReason: '参考白橡树冠源为空',
      key: null,
      cardSet: null,
      asset: null,
      release: null,
    }
  }
  const views = entries.flatMap((entry, index) =>
    (entry.cardSet?.views ?? []).map(view => ({
      ...view,
      createMaterial: () => {
        const material = view.createMaterial()
        const uniforms = material.userData.canopyUniforms as {
          uVariantIndex: { value: number }
          uVariantCount: { value: number }
        }
        uniforms.uVariantIndex.value = index
        uniforms.uVariantCount.value = entries.length
        return material
      },
    })),
  )
  const cardSet: TreeCardSet = {
    ...first.cardSet,
    views,
    size: {
      w: Math.max(...entries.map(e => e.cardSet!.size.w)),
      h: Math.max(...entries.map(e => e.cardSet!.size.h)),
    },
  }
  let released = false
  return {
    ...first,
    requested,
    key: entries.map(e => e.key).join('||'),
    effectiveQuality: entries.every(e => e.effectiveQuality === 'fine') ? 'fine' : 'standard',
    fallbackReason:
      [budgetReason, ...entries.map(e => e.fallbackReason)].filter(Boolean).join('；') || null,
    cardSet,
    release: () => {
      if (released) return
      released = true
      entries.forEach(e => e.release?.())
    },
  }
}

/**
 * 离屏烘焙 LOD0 exemplar 为树冠卡。返回 null = 烘焙失败（调用方降级）。
 * 需要 WebGL2 上下文可用（客户端构建时主 renderer 已存在）。
 *
 * 烘焙上下文改为 `baker.ts` 单例（§7.4「最多一个临时 baker context」）——
 * 同批复用、串行互斥、空闲释放；不再每次烘焙新建 `WebGLRenderer`（旧实现高频创建
 * 触发浏览器上下文封锁，见 §11 追加要求）。
 */
export async function bakeTreeCard(
  exemplar: THREE.Object3D,
  capacity: number,
  opts: {
    /** 视角贴图尺寸（正方形） */
    size?: number
    /** 卡最大世界尺寸（m） */
    maxSize?: number
    /** 降级材质处理（把 TSL/NodeMaterial 换成标准 PBR；传 null 表示已降级） */
    degrade?: (g: THREE.Object3D) => void
    /**
     * 本格风：卡片捕获同步绘制段安装本格风。由触发点显式传入
     * （生产 = `seedthreeWindFor(gl)` 经 acquire 下行）；缺省 = 无本格结果的零风，
     * 不读 vendor 全局风（作用域外恒为基线，不是本格值）。
     */
    wind?: { strength: number; speed: number }
  } = {},
): Promise<TreeCardSet | null> {
  const RT_SIZE = opts.size ?? 512
  // §4.1 风行：卡片捕获同步绘制段安装本格风（front + top 两次正交渲染共用同一快照）
  const cardWind = opts.wind ?? NEUTRAL_SEEDTHREE_WIND
  return withBakeSession(undefined, async renderer => {
    renderer.setSize(RT_SIZE, RT_SIZE)
    renderer.setClearColor(0x000000, 0)

    const scene = new THREE.Scene()
    const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 100)
    // 相机看向 exemplar 中心（树冠正面）
    const src = exemplar.clone(true)
    if (opts.degrade) opts.degrade(src)
    // 兼容档捕获中性底色：PI 环境辐照度抵消 Standard 的 1/PI 漫反射，
    // 不把固定方向光烘进贴图；太阳只在卡片运行时计算一次。
    scene.add(new THREE.AmbientLight(0xffffff, Math.PI))
    const box = new THREE.Box3().setFromObject(src)
    const center = box.getCenter(new THREE.Vector3())
    const layout = getTreeCardLayout(box, opts.maxSize)
    // 树冠卡：正面看（相机 -Z 朝树心），正交视野与卡片几何同为 frameSize×frameSize。
    cam.position.set(center.x, center.y, center.z + layout.frameSize * 2)
    cam.lookAt(center)
    cam.zoom = 1
    cam.updateProjectionMatrix()
    cam.left = -layout.frameSize / 2
    cam.right = layout.frameSize / 2
    cam.top = layout.frameSize / 2
    cam.bottom = -layout.frameSize / 2
    cam.updateProjectionMatrix()
    scene.add(src)
    runWithSeedthreeWindScope(cardWind, () => {
      renderer.render(scene, cam)
    })

    const gl = renderer.getContext()
    const px = new Uint8Array(RT_SIZE * RT_SIZE * 4)
    gl.readPixels(0, 0, RT_SIZE, RT_SIZE, gl.RGBA, gl.UNSIGNED_BYTE, px)

    // 像素管线：读回字节是 **sRGB 编码域预乘**（M0 实测
    //    `max(R,G,B) > A` 计数为 0；成因 = 默认 outputColorSpace=SRGBColorSpace +
    //    编码域 4×MSAA resolve）。pixels.ts 一次性恢复 straight、向透明区传播 RGB
    //    （防硬件双线性采样把透明区黑色渗入叶缘）、并逐级生成**手工 mip**（含覆盖率补偿）。
    //    不再使用自动 generateMipmaps：自动 mipmap 无法做 Alpha 加权过滤与覆盖率保持。
    // 通道色彩空间契约（多视角/图集复用前显式化，勿复制 sRGB 硬编码）：
    //    底色 albedo = `SRGBColorSpace`（下方 tex.colorSpace，解码一次）；法线/AO 通道
    //    必须用 `NoColorSpace`，且法线过滤后重新归一化（见 pixels.ts
    //    `BAKE_CHANNEL_CONTRACT`；M3/M4 接入时按该契约新建纹理）。
    const payload = bakePostProcess(px, RT_SIZE)
    // 修复（用户实测「树图上下颠倒」）：readPixels 行序 = GL/屏幕坐标，
    // 第 0 行 = 屏幕底部（相机 +Y 朝上 → 树根行），树头行在数组末尾。
    // DataTexture 默认 flipY=false：纹理 v=0 ↔ 数组第 0 行；PlaneGeometry 底部顶点 v=0、
    // 顶部 v=1 → 底部(v=0) 贴数组第 0 行（树根）、顶部(v=1) 贴数组末行（树头）——
    // **行序与几何 UV 天然对齐，无需翻转**（此前多做了一次行翻转 → 上下颠倒）。
    const tex = new THREE.DataTexture(payload.base, RT_SIZE, RT_SIZE)
    // 手工 mip：r184 WebGLTextures 按索引逐级上传（`texSubImage2D(..., i, ...)`），
    // 且 `texStorage2D` 用 `mipmaps[0]` 尺寸分配 —— 整链必须包含 level 0。
    tex.mipmaps = payload.mipmaps.map(level => ({
      data: level.data,
      width: level.width,
      height: level.height,
    }))
    tex.needsUpdate = true
    tex.magFilter = THREE.LinearFilter
    tex.minFilter = THREE.LinearMipmapLinearFilter
    tex.generateMipmaps = false
    tex.colorSpace = THREE.SRGBColorSpace

    // 顶片真实俯视捕获（树卡颜色/俯视交接 §三.3）：legacy 水平顶片
    // 不再复用正面图旋转——从冠顶正上方做第二次正交渲染（同一烘焙光源/同一
    // bakePostProcess 像素契约，含手工 mip + straight + 透明区扩张），产出独立
    // topTexture。贴图方向：相机 up=−Z ⇒ 贴图「上」= 世界 −Z，与 rotateX(-π/2)
    // 几何的 UV 天然对齐（同正面卡行序结论，无需翻转）。
    const topLayout = getTreeCardTopViewLayout(box, opts.maxSize)
    const topCam = new THREE.OrthographicCamera(
      -topLayout.halfSpan,
      topLayout.halfSpan,
      topLayout.halfSpan,
      -topLayout.halfSpan,
      topLayout.near,
      topLayout.far,
    )
    topCam.position.set(center.x, topLayout.camHeight, center.z)
    topCam.up.set(0, 0, -1)
    topCam.lookAt(center.x, topLayout.centerY, center.z)
    topCam.updateProjectionMatrix()
    runWithSeedthreeWindScope(cardWind, () => {
      renderer.render(scene, topCam)
    })
    const topPx = new Uint8Array(RT_SIZE * RT_SIZE * 4)
    gl.readPixels(0, 0, RT_SIZE, RT_SIZE, gl.RGBA, gl.UNSIGNED_BYTE, topPx)
    const topPayload = bakePostProcess(topPx, RT_SIZE)
    const topTex = new THREE.DataTexture(topPayload.base, RT_SIZE, RT_SIZE)
    topTex.mipmaps = topPayload.mipmaps.map(level => ({
      data: level.data,
      width: level.width,
      height: level.height,
    }))
    topTex.needsUpdate = true
    topTex.magFilter = THREE.LinearFilter
    topTex.minFilter = THREE.LinearMipmapLinearFilter
    topTex.generateMipmaps = false
    topTex.colorSpace = THREE.SRGBColorSpace

    // crossplane 卡：几何复用正交烘焙的完整画幅，并在 Y 轴上还原源模型中心。
    // 因此贴图像素所表示的 local y 与卡片几何 local y 一致，树根 y=0 永远贴地。
    // 改造①（参照森林覆盖远环树图观感）：3 片交叉（正面 + 2 斜
    // 60°）替代 2 片——远树侧观不再退化为"单面卡"，切换近/中/远时无明显跳变。
    // 材质 MeshStandardMaterial（受光照）替代 MeshBasicMaterial（贴图平光）——
    // 与近/中层 LOD0/LOD1（PBR 受光）外观连续，切换无明暗突变。
    const geo = new THREE.PlaneGeometry(layout.frameSize, layout.frameSize)
    geo.translate(0, layout.originY, 0)
    // 材质对齐森林覆盖 billboard：
    // ① transparent:false + alphaTest discard + alphaToCoverage + depthWrite:true——
    //    交叉卡互相之间不参与透明排序（transparent:true 时 3 片交叉面每帧排序，
    //    叶片边缘随视角闪烁 = “图会闪”）；② depthWrite:true 后树卡互相遮挡关系正确；
    // ③ 中性捕获 + MeshBasic 自有体积法线受光：保持无 PBR 二次照亮与 Alpha 契约，
    //    又能随场景有效太阳改变亮暗；高强度主光先经材质层压缩以免 Bloom 白边。
    const volumeLayout = computeFarCardLayout(box3Like(box))
    const sideVolume: FarCardVolumeParams = {
      canopyCenterLocal: canopyCenterLocal(volumeLayout, 0),
      canopyRadius: volumeLayout.canopyRadius,
      upBias: FAR_CARD_VOLUME_CONSTANTS.upBias,
    }
    const topVolume: FarCardVolumeParams = {
      canopyCenterLocal: [0, -Math.max(volumeLayout.canopyRadius * 0.45, 0.1), 0],
      canopyRadius: volumeLayout.canopyRadius,
      upBias: FAR_CARD_VOLUME_CONSTANTS.upBias,
    }
    const createLitMaterial = (top: boolean): THREE.MeshBasicMaterial =>
      createFarCardMaterialImpl(
        { textures: [top ? topTex : tex], descriptor: { alphaCutoff: 0.25 } },
        { viewportId: 'legacy' },
        { volume: top ? topVolume : sideVolume, instanceTint: false },
      )
    const mat = createLitMaterial(false)
    const cards = new THREE.InstancedMesh(geo, mat, capacity * 3) // 3 片交叉 × N
    // 远层卡桶不参与视锥剔除（加固）：桶覆盖整场景域，包围球跨视锥
    // 判定不稳（instance 距相机数 km 时球体估算误差 → 整桶误剔 → “树消失”）；
    // 剔除收益低而风险高，卡桶一律常显（轻量：6 tris/树 × 3 片）。
    cards.frustumCulled = false
    cards.instanceMatrix.setUsage(THREE.DynamicDrawUsage)
    cards.userData.cards = [
      new THREE.Matrix4().identity(),
      new THREE.Matrix4().makeRotationY(Math.PI / 3),
      new THREE.Matrix4().makeRotationY((Math.PI * 2) / 3),
    ]
    cards.userData.isTreeCard = true
    cards.count = capacity * 3
    // 不再在此 dispose/forceContextLoss——渲染器是 baker 单例，由空闲释放统一回收
    //   （旧实现每次烘焙新建并强制丢失上下文，高频创建触发浏览器封锁，见 §11 追加要求）。

    return {
      cards,
      texture: tex,
      size: { w: layout.frameSize, h: layout.frameSize },
      topSize: layout.topSize,
      createLitMaterial,
      topTexture: topTex,
    }
  })
}

/**
 * 远景卡池外层保守剔除（性能评估）：按池内槽位坐标 + 卡片最大
 * 尺寸构造**保守包围球**（覆盖交叉卡/顶片的横向与纵向范围 + 风摆余量），并对
 * 池内全部 InstancedMesh 开启 frustumCulled——视野外 chunk 组不再进实例化绘制。
 * 包围球保守（宁可多画），保留「不会因单个实例包围球错误而消失」的语义；
 * 与 createFarCardBucket 自带 frustumCulled=false（每块桶都常显）的区别：
 * 剔除粒度从「整场景一个池」提升为「chunk 组池」，误差可控。
 */
export function applyFarCardCulling(
  set: TreeBucketSet,
  slots: THREE.Matrix4[],
  size: { w: number; h: number },
): void {
  if (!slots.length) return
  const span = Math.max(size.w, size.h)
  const reference = set.cards.some(({ im }) => {
    const material = Array.isArray(im.material) ? im.material[0] : im.material
    return material?.userData.canopyReferenceRecipe === true
  })
  let minX = Infinity
  let minY = Infinity
  let minZ = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  let maxZ = -Infinity
  for (const m of slots) {
    const el = m.elements
    // 示例单元平面由 shader 放大、抬至冠心；包络覆盖槽位缩放与滑条最大 1.5 倍。
    const slotScale = reference
      ? Math.max(Math.hypot(el[0], el[1], el[2]), Math.hypot(el[4], el[5], el[6]))
      : 1
    const r = span * (reference ? 1.5 * slotScale : 1) + 0.5
    const x = el[12]
    const y = el[13]
    const z = el[14]
    minX = Math.min(minX, x - r)
    maxX = Math.max(maxX, x + r)
    minY = Math.min(minY, y - r)
    maxY = Math.max(maxY, y + r)
    minZ = Math.min(minZ, z - r)
    maxZ = Math.max(maxZ, z + r)
  }
  const sphere = new THREE.Sphere(
    new THREE.Vector3((minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2),
    Math.hypot((maxX - minX) / 2, (maxY - minY) / 2, (maxZ - minZ) / 2),
  )
  for (const c of set.cards) {
    c.im.boundingSphere = sphere.clone()
    c.im.frustumCulled = true
  }
}

/**
 * 构建一块「远层卡桶」（chunk 流送 ）：bakeTreeCard 产物是共享
 * 几何/材质/贴图（每覆盖实例烘焙一次），每块桶必须独立 InstancedMesh（独立
 * count/矩阵）——几何 per-块 clone（释放时各自 dispose），材质/贴图共享
 * （不随块释放，随覆盖 teardown 统一释放）。
 * 卡片矩阵 = 槽位 × 交叉/水平片（fillTreeBucketSet 按 userData.cards 组合）。
 * 修复（用户确认「树图就应该交叉的」）：构建后必须 fillTreeBucketSet
 * 全量填充——此前只建了 InstancedMesh 未写实例矩阵（单位矩阵 → 3 片交叉卡完全重合
 * z-fighting 重叠闪、全部树图堆在槽位 0 且不交叉）；fill 后恢复 语义：
 * 3 片交叉（0°/60°/120° 绕 Y）+ 水平树冠投影片。
 * （用户确认后定稿）：**保留** 俯视可读加固」的水平树冠投影片
 * （topIm）——高俯视角下竖直交叉卡退化为边线时树冠轮廓由水平片兜底；顶片不再
 * 用几何高度偏移防闪烁，而使用独立材质的 depth offset，因此始终贴合槽位地面高度。
 * 池行置零版本（另一定稿会话）的 updateFarCardRows 同步按
 * 「slot i → 交叉行 + 顶片行」语义消费（src.userData.cards 3 张 + 顶片 1 张）。
 */
/**
 * 远卡桶双遍覆盖率接入（专项方案 §4 任务 C）。
 *
 * 在每个**实际绘制的远卡 InstancedMesh**上安装公共接缝：
 * - legacy 交叉卡（共享模板材质）、legacy 顶卡（clone + polygonOffset）、
 *   节能逐方向桶、均衡档桶（后两者同经 views 路径）——全部经本函数覆盖；
 * - **near/middle 实体树桶**（`createTreeBucketSet`）**不调用**本函数。
 *
 * 释放链：不新增显式调用点，改为监听 `InstancedMesh` 自身的 `'dispose'` 事件——
 * three r184 的 `InstancedMesh.dispose` 会 `dispatchEvent({type:'dispose'})`，而
 * `streamer.ts` 释放池时本就逐个 `c.im.dispose`；接缝据此自动卸载并恢复颜色材质属性，
 * 从而无需改动释放链代码（也就不会引入「忘记卸载」的路径）。
 * 共享材质由接缝内部引用计数，**最后一个**卸载者才恢复属性。
 */
export function installFarCardBucketCoverage(set: TreeBucketSet): void {
  for (const { im } of set.cards) {
    const material = Array.isArray(im.material) ? im.material[0] : im.material
    if (material?.userData.canopyReferenceRecipe) continue
    const existing = im.userData.farCardCoverageUninstall as (() => void) | undefined
    if (existing) continue // 幂等：同一桶重复接入不累积
    const uninstall = installFarCardCoveragePass(im)
    im.userData.farCardCoverageUninstall = uninstall
    im.addEventListener('dispose', () => {
      if (isGpuInvalidating(im)) return
      uninstall()
      delete im.userData.farCardCoverageUninstall
    })
  }
}

export function createFarCardBucket(
  farCard: TreeCardSet,
  slots: THREE.Matrix4[],
  slotNormals: TreeSlotNormals | null = null,
  options: { showHorizontalCard?: boolean } = {},
): TreeBucketSet {
  // 节能档：按方向独立纹理/材质建桶。三张交叉卡各有自己的捕获方向，
  //   不再复用同一正面图；旧的贴地正面图水平片**不参与**新表示（showHorizontalCard
  //   仅兼容档生效，见 §6.1），存储值保留以便回退。
  if (farCard.views && farCard.views.length > 0) {
    return createLowQualityFarCardBucket(farCard.views, slots, slotNormals)
  }
  const src = farCard.cards
  const mat = farCard.createLitMaterial?.(false) ?? src.material
  const cards = src.userData.cards as THREE.Matrix4[]
  const im = new THREE.InstancedMesh(src.geometry.clone(), mat, slots.length * 3)
  im.frustumCulled = false
  im.instanceMatrix.setUsage(THREE.DynamicDrawUsage)
  im.userData.cards = cards
  im.userData.isTreeCard = true
  if (farCard.createLitMaterial) im.userData.ownsMaterial = true
  const cardsForBucket: TreeBucketSet['cards'] = [{ im, k: 3 }]
  if (options.showHorizontalCard !== true) {
    const set: TreeBucketSet = { skeleton: null, cards: cardsForBucket }
    fillTreeBucketSet(set, slots, slotNormals)
    installFarCardBucketCoverage(set)
    return set
  }

  // 俯视可读（观感加固）：水平树冠投影片。必须与槽位同高，不能用 Y 偏移
  // 避免 z-fighting——槽位的随机缩放会把局部偏移放大，远环便会显出离地。
  // 顶片独占材质，使用 polygon offset 在深度缓冲中轻微前移来避免与地面共面闪烁。
  // （树卡颜色/俯视交接 §三.3）：顶片改用**真实俯视捕获贴图**
  // （bakeTreeCard 第二次正交渲染的 topTexture）——不再用正面图平躺（俯视下
  // 冠形/明暗全错，用户实测「水平树卡不像示例」的实现根因）。几何与捕获画幅
  // 一致取正方形（宽=深=topSize.w）；topTexture 缺省（旧缓存/测试形态）回退
  // 正面贴图与旧矩形几何，行为与改前一致。
  const topTexSize = farCard.topTexture ? Math.max(farCard.topSize?.w ?? farCard.size.w, 1) : null
  const topSize = farCard.topSize ?? farCard.size
  const topGeo = new THREE.PlaneGeometry(topTexSize ?? topSize.w, topTexSize ?? topSize.h)
  topGeo.rotateX(-Math.PI / 2)
  const topMat =
    farCard.createLitMaterial?.(true) ??
    (Array.isArray(mat) ? mat.map(m => m.clone()) : mat.clone())
  const topMaterials = (Array.isArray(topMat) ? topMat : [topMat]) as Array<THREE.MeshBasicMaterial>
  for (const material of topMaterials) {
    if (farCard.topTexture) material.map = farCard.topTexture
    material.polygonOffset = true
    material.polygonOffsetFactor = -1
    material.polygonOffsetUnits = -1
  }
  const topIm = new THREE.InstancedMesh(topGeo, topMat, slots.length)
  topIm.frustumCulled = false
  topIm.instanceMatrix.setUsage(THREE.DynamicDrawUsage)
  topIm.userData.cards = [new THREE.Matrix4()]
  topIm.userData.isTreeCard = true
  topIm.userData.isTreeCardTop = true
  topIm.userData.ownsMaterial = true
  const set: TreeBucketSet = {
    skeleton: null,
    cards: [...cardsForBucket, { im: topIm, k: 1 }],
  }
  fillTreeBucketSet(set, slots, slotNormals)
  installFarCardBucketCoverage(set)
  return set
}

/**
 * 节能档桶（，§6.1 / §5.3 / §7.3）：
 * - 每个捕获方向一个 InstancedMesh（k=1，方向矩阵 0°/60°/120°），几何 per-桶 clone、
 *   材质 per-桶新建（`createMaterial`；`ownsMaterial=true` 沿用 streamer 现有释放路径）；
 * - 每实例写入 `aInstanceTint`（每树确定性亮度/色相差异，专用盐派生，**不消耗**撒布随机序列）；
 * - 不生成旧的贴地正面图水平片（§6.1：新档位不参与该开关）。
 * 语义与 legacy 完全一致的地方：`userData.cards` 行布局、`fillTreeBucketSet` 填充、
 * `applyFarCardCulling` 保守剔除、`updateFarCardRows` 增量行重写（零改动）。
 */
function createLowQualityFarCardBucket(
  views: FarCardViewSet[],
  slots: THREE.Matrix4[],
  slotNormals: TreeSlotNormals | null,
): TreeBucketSet {
  const cards: TreeBucketSet['cards'] = []
  for (const view of views) {
    const geometry = view.mesh.geometry.clone()
    const tint = new THREE.InstancedBufferAttribute(new Float32Array(slots.length * 3), 3)
    for (let i = 0; i < slots.length; i++) {
      const [r, g, b] = deriveInstanceTint(view.sourceKey, slotStableId(slots[i]!))
      tint.setXYZ(i, r, g, b)
    }
    geometry.setAttribute('aInstanceTint', tint)
    const im = new THREE.InstancedMesh(geometry, view.createMaterial(), slots.length)
    const bucketMaterial = im.material as THREE.Material
    if (bucketMaterial.userData.nearSource) im.receiveShadow = true
    // 外环化调色批：近源卡同样携带 aReferenceGroundNormal（fillTreeBucketSet
    // 对带此属性的几何统一按槽位写入地面法线）——片元坡向宏观调制（外环 forestLight 的
    // slope 项）数据源；canopyReferenceRecipe 既有行为不变。
    if (bucketMaterial.userData.canopyReferenceRecipe || bucketMaterial.userData.nearSource) {
      geometry.setAttribute(
        'aReferenceGroundNormal',
        new THREE.InstancedBufferAttribute(new Float32Array(slots.length * 3), 3),
      )
    }
    im.frustumCulled = false
    im.instanceMatrix.setUsage(THREE.DynamicDrawUsage)
    im.userData.cards = view.mesh.userData.cards
    im.userData.isTreeCard = true
    im.userData.ownsMaterial = true
    view.attachShadow?.(im)
    cards.push({ im, k: 1 })
  }
  const set: TreeBucketSet = { skeleton: null, cards }
  fillTreeBucketSet(set, slots, slotNormals)
  // 任务 C：节能档逐方向桶与均衡档桶同经此路径 ⇒ 一处覆盖两者（不因目录名 low 漏掉均衡档）
  installFarCardBucketCoverage(set)
  return set
}

/**
 * 均衡档视口更新（§6.2，「相机朝向只更新视口 uniform」）：
 * 按观察方向（树对象空间）为桶内**所有均衡材质**切换 1–3 视图采样矩形与权重，
 * 并同步相机位置 uniform（billboard 顶点用）。只写 uniform——**不重写实例矩阵**。
 * 节能/legacy 桶（材质无 `balancedViewMix`）自动跳过，可安全对任意桶调用。
 */
export function updateBalancedFarCardBucketViewport(
  set: TreeBucketSet,
  asset: FarCardAsset,
  viewportContext: FarCardViewportContext,
  dirTree: readonly [number, number, number],
): void {
  for (const { im } of set.cards) {
    const materials = Array.isArray(im.material) ? im.material : [im.material]
    for (const material of materials) {
      if (material.userData.balancedViewMix === undefined) continue
      updateBalancedMaterialViewport(
        material as THREE.MeshBasicMaterial,
        asset,
        viewportContext,
        dirTree,
      )
    }
  }
}

export function ownedSharedSeedGpuBuffers(
  acquired: Array<{ key: string; ex: THREE.Object3D | TreeCardSet | null; far: boolean }>,
) {
  const result: Array<THREE.BufferGeometry | THREE.InstancedMesh | THREE.Texture> = []
  for (const ref of acquired) {
    if (!ref.far) {
      const entry = exemplarCache.get(ref.key)
      if (entry?.ex === ref.ex)
        result.push(...collectOwnedGroupBuffers(entry.ex), ...ownedCacheGpuTextures(entry.ex))
      continue
    }
    const entry = farCardCache.get(ref.key),
      asset = farCardAssetCache.get(ref.key)
    const card = (entry?.card === ref.ex ? entry.card : ref.ex) as TreeCardSet | null
    if (!card) continue
    result.push(
      ...collectOwnedGroupBuffers(card.cards),
      ...(entry?.card === card ? ownedCacheGpuTextures(card) : []),
      ...(asset ? ownedCacheGpuTextures(asset.asset) : []),
      ...ownedCanopyGpuTextures(ref.key),
    )
    for (const view of card.views ?? []) result.push(...collectOwnedGroupBuffers(view.mesh))
  }
  return result
}
