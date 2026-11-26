import type { WindUniforms } from './webgl-wind'
import { collectOwnedGroupBuffers } from '../rendering/resourceOwners/gpu-asset-owner'
/**
 * SeedThree 元素层流送（；每类元素独立显示距离；
 * 方案 §4 空间范围）——草（几何实例化 + 风）/灌木/岩石/枯枝：
 * - **密度制**：每块元素数 = 块面积 × 密度（自动推导，无「棵树」输入；每块上限防爆）；
 * - **范围：每类元素独立「显示距离」**——块外沿距相机 < 该类 displayRadius →
 *   **全密度**懒建；超出 → 卸载（远环 = 隐藏，用户确认语义；**不要中环**——元素无
 *   LOD 形态，「稀疏中环」无视觉意义）。缺省（config 无 rings）回退流送器
 *   middleRadius（旧语义：全密度至树中环，兼容旧预设数据）；
 * - **空间距离**：显示判据叠加「所在块地形高度区间」的垂直距离
 *   （`element-distance.ts`）——相机就地升高后近处元素也会退场，山地按相对高度判定；
 *   块无有效范围时保守回退水平判断（见 boundsDebug 计数），不解释成隐藏。
 *   高度范围初始化构建并缓存，只在地形 position 版本 / geometry / matrixWorld 变化时重建；
 * - 懒建 + 静态桶：vendor 元素构建器 per-块生成（局部原点撒布 + Group 平移到块中心；
 *   heightAt 经「局部→世界」包装采样——修正 元素按原点撒布/世界采样导致的漂移）；
 * - 每帧 O(块数×4种类) 判定（块数几十~几百，可忽略），相机移动 >2m 节流（静止零开销）；
 *   地形版本/几何变化时相机静止也重算；近中块进入 → 异步懒建（资产缺失/构建失败 →
 *   该层降级跳过，不白屏；移出 → 卸载释放）。
 */
import type * as THREE from 'three'
import {
  alignRocksToSurface,
  buildVegetationElements,
  degradeSeedthreeMaterials,
  disposeElementGroup,
  reseatRocksFootprintToSurface,
} from './engine'
import {
  ELEMENT_SCATTER_RADIUS,
  ElementTerrainBoundsCache,
  elementScatterCircles,
  elementSpatialDistance,
} from './element-distance'
import type { HeightAt, SurfaceAt } from '../forest/terrain'

/**
 * 全局构建预算（卡顿性能批，）：元素层构建改为**跨实例时间片限泵**队列——
 * 块进入显示距离时任务入队，每 16ms 时间片按**成本权重**限量发起（防多块同帧集中构建）。
 * 泵在 update 顶部（相机静止节流之前）+ 尾部各一次：静止帧仍持续消化队列；多 Mesh 实例
 * 共享同一预算。任务泵出时按世代复核（入队后卸载/重挂 → 丢弃）；dispose 清本实例任务。
 * 修正（用户实机「岩石/草不显示」）：批内切批把任务粒度从亚圆细化为
 * 600 株批后，固定「2 个/片」在草（5 万株/亚圆 → 84 批）上把渐进窗口拉长到数秒且双批
 * rocks 达 72ms 长帧——改为**按 kind 构建成本加权的权重预算**（SLICE_WEIGHT_BUDGET=3：
 * rocks 批权重 3 → 每片 1 批 ≈24ms；grass/shrubs/枯枝批权重 1 → 每片 3 批 ≈28ms），
 * 等效耗时账本且免异步计量；另加失配任务提前跳过（移动时废任务快速让路）与队列有界。
 */
const BUILD_SLICE_WEIGHT_BUDGET = 3
const BUILD_SLICE_MS = 16
/** 队列硬上限（超出丢最旧；任务语义幂等且 epoch 兜底，丢弃只延迟不致错） */
const BUILD_QUEUE_MAX = 2000
/**
 * 批内切批：单次 vendor 构建的实例数上限（按 kind 构建成本分档，单批同步段
 * 目标 <30ms：rocks ~0.06ms/株 → 400 株 ≈24ms；grass/灌木/枯枝 ~0.016ms/株 →
 * 1500 株 ≈23ms）；总株数与切批前逐位一致，不改密度结果。
 */
const BUILD_BATCH_INSTANCES: Record<'grass' | 'shrubs' | 'rocks' | 'fallenLimbs', number> = {
  grass: 1500,
  shrubs: 1500,
  rocks: 400,
  fallenLimbs: 1500,
}
/** 每批的成本权重（片预算 3：rocks 独占一片，其余三类每片可 3 批） */
const BUILD_BATCH_WEIGHT: Record<'grass' | 'shrubs' | 'rocks' | 'fallenLimbs', number> = {
  grass: 1,
  shrubs: 1,
  rocks: 3,
  fallenLimbs: 1,
}

interface ElementBuildTask {
  owner: SeedthreeElementStreamer
  weight: number
  run: () => boolean
}

const buildQueue: ElementBuildTask[] = []
let budgetSliceStart = 0
let budgetUsed = 0

function pumpBuildQueue(): void {
  const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
  if (now - budgetSliceStart >= BUILD_SLICE_MS) {
    budgetSliceStart = now
    budgetUsed = 0
  }
  while (buildQueue.length > 0 && budgetUsed < BUILD_SLICE_WEIGHT_BUDGET) {
    const task = buildQueue.shift()!
    // 失配提前跳过：入队后块已卸载/重挂（epoch 进）→ 零成本让路，不占权重
    if (!task.run()) continue
    budgetUsed += task.weight
  }
}

/** 测试钩子：手动开新时间片（真实运行时按时间窗自动推进；仅 __tests__ 消费） */
export function __testResetBuildBudgetFrame(): void {
  budgetSliceStart = 0
  budgetUsed = 0
}

/** 测试钩子：同步排空构建队列（跳过时间片预算立即全部泵出；仅 __tests__ 消费） */
export function __testDrainBuildQueue(): void {
  while (buildQueue.length > 0) {
    buildQueue.shift()!.run()
  }
}

/** 块结构（与 partitionSlots 输出兼容；本地接口避免耦合树流送实现） */
export interface ElementBlock {
  idx: number[]
  cx: number
  cz: number
  r: number
  /** 块矩形尺寸（m，partitionSlots 提供；缺省回退 r×√2 方形） */
  w?: number
  d?: number
}

/** 元素层配置（density = 株/m²；fallback = 贴图缺失时程序化兜底，；rings = 独立显示距离；
 *  scale = 每实例均匀尺寸倍率范围，1 = 当前默认大小） */
export interface ElementKindConfig {
  enabled: boolean
  density: number
  fallback: boolean
  /** 独立显示距离；缺省（undefined）→ 回退流送器 middleRadius 全密度语义 */
  rings?: { displayRadius: number } | null
  /** 尺寸范围（每实例按种子在 min..max 取均匀倍率；1 = 默认大小；缺省 = 1..1 历史不变） */
  scale?: { min: number; max: number } | null
}

export interface ElementStreamerOptions {
  wind?: WindUniforms
  grassWind?: boolean
  deform?: (point: THREE.Vector3) => void
  blocks: ElementBlock[]
  /**
   * 显示距离回退值（m）——元素 config 无 rings 时沿用旧语义：
   * 块外沿距 < 该值 = 全密度显示，0 = 不显示任何元素。
   */
  middleRadius: number
  /** 近中带元素种子（确定性） */
  seed: number
  heightAt: HeightAt | null
  /** 表面点+法线采样器（岩石贴坡用；可空 → 岩石保持 vendor 座地行为） */
  surfaceAt?: SurfaceAt | null
  assetBase: string
  grass: ElementKindConfig
  shrubs: ElementKindConfig
  rocks: ElementKindConfig
  fallenLimbs: ElementKindConfig
  /** 宿主地形 position 版本；变化时重建可见元素，使其重新贴合弯曲后的表面。 */
  terrainVersion?: () => number
  /**
   * ：地形 mesh——块所在**地表高度区间**的来源（世界空间三角形）。
   * 提供后显示判据 = 相机到块空间范围的距离（水平外沿 + 高度区间垂直距离）；
   * 缺省/ null = 全部回退水平距离（旧语义零变化）。几何可被地形弯曲 COW 替换，
   * 故热路径每次重读 `terrain.geometry` 引用，不闭包持有。
   */
  terrain?: THREE.Mesh | null
  /** 每亚圆元素上限（防爆，默认 50000） */
  maxPerBlock?: number
}

type ElementKind = 'grass' | 'shrubs' | 'rocks' | 'fallenLimbs'

const KIND_MAX = 50000

/**
 * 亚圆撒布半径上限（用户反馈「元素在斜坡上没效果」）：
 * vendor 草/灌木撒布半径有 210m 硬上限（sampler.R×0.8），大块（r>131m）时元素只
 * 覆盖块中心、块边缘（常为斜坡）无元素；且每构建 count 上限会随块面积截断密度。
 * 把块矩形拆为边长 ≤ SCATTER_RADIUS×2 的亚圆网格后每亚圆撒布半径 ≤ 1.6×64≈102m
 * （< 210 不截断）、count = density×亚圆面积（无总量截断）——块内全覆盖。
 * 常量与网格规则移入 `element-distance.ts`（`ELEMENT_SCATTER_RADIUS` /
 * `elementScatterCircles`）——块高度范围的查询范围必须覆盖同一撒布外扩，避免两份口径。
 */

/** 块面积近似（外接圆半径 r → 内接方块面积 ≈ 2r² = πr²×0.637） */
function blockArea(r: number): number {
  return Math.PI * r * r * 0.637
}

/** 单块单种类状态（按 kind 独立判定） */
interface KindBlockState {
  /** 当前是否显示（未进显示距离/已卸载） */
  visible: boolean | null
  /** 已挂载元素对象数组（null = 未建/降级/已卸载） */
  objects: THREE.Object3D[] | null
}

/**
 * 元素层流送器（每份植被覆盖一个实例）：update(camera position) 每帧驱动——
 * 每类**独立显示距离**：块外沿距相机 < 该类 displayRadius → 全密度懒建；超出 → 卸载。
 * 判定用「块外沿距（中心距 − 块半径）」——大块（r ≫ middleRadius）时
 * 用户站在块内/块边（距块中心 76~200m、距树仅数米）旧逻辑判定失败 → 树（far 环）
 * 可见、元素全部缺失（「斜坡上没效果」根因）；有符号距离修复。
 * 状态从「块级单 nearMid」改为「块×种类」——4 类元素独立显示距离互不干扰
 * （草 30m 消失 / 岩石 200m 远可见 / 灌木 0 = 隐藏等，各自配置）。
 */
export class SeedthreeElementStreamer {
  private readonly blocks: ElementBlock[]
  private readonly fallbackDisplayRadius: number
  private readonly seed: number
  private readonly heightAt: HeightAt | null
  private readonly surfaceAt: SurfaceAt | null
  private readonly assetBase: string
  private readonly grass: ElementKindConfig
  private readonly shrubs: ElementKindConfig
  private readonly rocks: ElementKindConfig
  private readonly fallenLimbs: ElementKindConfig
  private readonly terrainVersion: (() => number) | null
  private lastTerrainVersion: number | null = null
  private readonly maxPerBlock: number
  /** ：地形 mesh（块高度范围来源）；null = 全部回退水平判断 */
  private readonly terrain: THREE.Mesh | null
  /** 块高度范围缓存（每覆盖一份；初始化构建 + 版本失效重建） */
  private readonly boundsCache = new ElementTerrainBoundsCache()
  /** 块×种类状态（每 kind 独立数组） */
  private readonly state: Record<ElementKind, KindBlockState[]>
  /** 本帧新可见状态缓冲（预分配，避免每帧分配；先算全量再按序应用） */
  private readonly nextVisible: Record<ElementKind, Uint8Array>
  /** 四类元素（固定顺序，判定与状态应用共用） */
  private readonly kindCfgs: Array<[ElementKind, ElementKindConfig]>
  /**
   * 块×种类构建世代（性能评估）：mount 时 +1 并传给异步构建；
   * unmount 时 +1 使 in-flight 构建失效——构建完成时 epoch 失配（快速进出、
   * 重复进入）→ 放弃挂载并释放，**修复原「visible 复真后旧构建仍挂载 → 双挂载」**。
   * 若卸载时已构建对象，则按对象释放（disposeElementGroup，不释放共享缓存贴图）。
   */
  private readonly epochs: Record<ElementKind, number[]>
  private readonly host: THREE.Group
  private lastEye: [number, number, number] = [Infinity, Infinity, Infinity]

  constructor(host: THREE.Group, private readonly opts: ElementStreamerOptions) {
    this.host = host
    this.blocks = opts.blocks
    this.fallbackDisplayRadius = opts.middleRadius
    this.seed = opts.seed
    this.heightAt = opts.heightAt
    this.surfaceAt = opts.surfaceAt ?? null
    this.assetBase = opts.assetBase
    this.grass = opts.grass
    this.shrubs = opts.shrubs
    this.rocks = opts.rocks
    this.fallenLimbs = opts.fallenLimbs
    this.terrainVersion = opts.terrainVersion ?? null
    this.terrain = opts.terrain ?? null
    this.maxPerBlock = opts.maxPerBlock ?? KIND_MAX
    this.kindCfgs = [
      ['grass', opts.grass],
      ['shrubs', opts.shrubs],
      ['rocks', opts.rocks],
      ['fallenLimbs', opts.fallenLimbs],
    ]
    const kindState = (): KindBlockState[] =>
      opts.blocks.map(() => ({ visible: null, objects: null }))
    this.state = {
      grass: kindState(),
      shrubs: kindState(),
      rocks: kindState(),
      fallenLimbs: kindState(),
    }
    const zeroEpochs = (): number[] => opts.blocks.map(() => 0)
    this.epochs = {
      grass: zeroEpochs(),
      shrubs: zeroEpochs(),
      rocks: zeroEpochs(),
      fallenLimbs: zeroEpochs(),
    }
    const visibleBuf = (): Uint8Array => new Uint8Array(opts.blocks.length)
    this.nextVisible = {
      grass: visibleBuf(),
      shrubs: visibleBuf(),
      rocks: visibleBuf(),
      fallenLimbs: visibleBuf(),
    }
  }

  /** 当前显示距离内可见块数（调试；块任一 kind 显示即计 1） */
  get visibleCount(): number {
    let n = 0
    for (let bi = 0; bi < this.blocks.length; bi++) {
      if (
        (this.grass.enabled && this.state.grass[bi]!.visible && this.state.grass[bi]!.objects) ||
        (this.shrubs.enabled && this.state.shrubs[bi]!.visible && this.state.shrubs[bi]!.objects) ||
        (this.rocks.enabled && this.state.rocks[bi]!.visible && this.state.rocks[bi]!.objects) ||
        (this.fallenLimbs.enabled &&
          this.state.fallenLimbs[bi]!.visible &&
          this.state.fallenLimbs[bi]!.objects)
      )
        n++
    }
    return n
  }

  /** 元素显示距离（缺省回退：全密度至 fallbackDisplayRadius，旧语义） */
  private displayRadiusOf(cfg: ElementKindConfig): number {
    const r = cfg.rings?.displayRadius
    return Number.isFinite(r) ? Math.max(0, r!) : Math.max(0, this.fallbackDisplayRadius)
  }

  /**
   * 块高度范围调试计数（方案 §4 规则 5「无有效范围时保守回退并在调试记录中计数」）：
   * withBounds = 已取得高度区间的块数；withoutBounds = 将回退水平判断的块数；
   * rebuilds = 范围重建次数（热路径应保持不随帧数增长）。
   */
  get boundsDebug(): { withBounds: number; withoutBounds: number; rebuilds: number } {
    if (!this.terrain) return { withBounds: 0, withoutBounds: 0, rebuilds: 0 }
    const withoutBounds = this.boundsCache.withoutBoundsCount
    return {
      withBounds: this.blocks.length - withoutBounds,
      withoutBounds,
      rebuilds: this.boundsCache.rebuildCount,
    }
  }

  update(camX: number, camY: number, camZ: number): void {
    // 顶部泵：相机静止节流之前消化构建队列（静止帧也持续推进分帧构建）
    pumpBuildQueue()
    // ① 刷新块高度范围：地形 position 版本 / geometry / 索引 / matrixWorld 变化才重建
    //    （热路径只有版本比较，不遍历地形顶点）；重建后必须重算可见状态。
    const boundsRebuilt = this.terrain
      ? this.boundsCache.refresh(this.terrain, this.blocks, {
          scatterRadius: ELEMENT_SCATTER_RADIUS, deform: this.opts.deform, revision: this.terrainVersion?.(),
        })
      : false
    let terrainChanged = false
    if (this.terrainVersion) {
      const version = this.terrainVersion()
      terrainChanged = this.lastTerrainVersion !== null && version !== this.lastTerrainVersion
      this.lastTerrainVersion = version
    }
    // 地形几何/世界矩阵变化与 position 版本变化同属「元素需按新表面重建」
    const dirty = terrainChanged || boundsRebuilt
    const dx = camX - this.lastEye[0]
    const dy = camY - this.lastEye[1]
    const dz = camZ - this.lastEye[2]
    const moved = Number.isFinite(dx) ? Math.hypot(dx, dy, dz) : NaN
    if (moved < 2 && !dirty) return
    this.lastEye = [camX, camY, camZ]

    // ② 计算新可见状态（空间距离：水平外沿 + 所在高度区间的垂直距离；不改动当前状态）
    const bounds = this.boundsCache.bounds
    const cam = { x: camX, y: camY, z: camZ }
    for (let bi = 0; bi < this.blocks.length; bi++) {
      const band = bounds[bi] ?? null
      const distance = elementSpatialDistance(cam, this.blocks[bi], band)
      for (const [kind, cfg] of this.kindCfgs) {
        const display = this.displayRadiusOf(cfg)
        // 显示距离 0 = 该类全部隐藏（配置语义）
        this.nextVisible[kind][bi] = cfg.enabled && display > 0 && distance < display ? 1 : 0
      }
    }
    // ③④⑤ 应用新状态（严格按方案 §4 的顺序，避免「先按旧状态重建、随后发现超距又立即卸载」）：
    //   ③ 卸载退出块 → ④ 重建「仍可见但地形已变」的块 → ⑤ 加载新进入块。
    //   可见状态已在上一步一次性算完，故三段之间无重复构建。
    for (const [kind, cfg] of this.kindCfgs) {
      if (!cfg.enabled) continue
      const states = this.state[kind]
      const next = this.nextVisible[kind]
      for (let bi = 0; bi < this.blocks.length; bi++) {
        if (states[bi]!.visible === true && next[bi] === 0) {
          states[bi]!.visible = false
          this.unmount(bi, kind) // ③ 卸载退出块
        }
      }
    }
    if (dirty) {
      for (const [kind, cfg] of this.kindCfgs) {
        if (!cfg.enabled) continue
        const states = this.state[kind]
        const next = this.nextVisible[kind]
        for (let bi = 0; bi < this.blocks.length; bi++) {
          // ④ 地形已变：仍可见的块按新表面重新构建（保持 visible；epoch 由 mount 递增）
          if (states[bi]!.visible === true && next[bi] === 1) {
            this.unmount(bi, kind)
            this.mount(bi, kind)
          }
        }
      }
    }
    for (const [kind, cfg] of this.kindCfgs) {
      if (!cfg.enabled) continue
      const states = this.state[kind]
      const next = this.nextVisible[kind]
      for (let bi = 0; bi < this.blocks.length; bi++) {
        if (states[bi]!.visible !== true && next[bi] === 1) {
          states[bi]!.visible = true
          this.mount(bi, kind) // ⑤ 加载新进入块
        }
      }
    }
    // 尾部泵：本帧新入队任务立即争取预算（有预算当帧起建，无预算留到下一帧顶部）
    pumpBuildQueue()
  }

  /** 释放全部块（几何/材质/贴图） */
  ownedGpuBuffers() {
    return Object.values(this.state).flatMap(states =>
      states.flatMap(state =>
        (state.objects ?? []).flatMap(object => collectOwnedGroupBuffers(object)),
      ),
    )
  }
  dispose(): void {
    // 清本实例全部待泵任务（卸载后不再发起构建）
    for (let i = buildQueue.length - 1; i >= 0; i--) {
      if (buildQueue[i]!.owner === this) buildQueue.splice(i, 1)
    }
    for (let bi = 0; bi < this.blocks.length; bi++) {
      this.unmount(bi, 'grass')
      this.unmount(bi, 'shrubs')
      this.unmount(bi, 'rocks')
      this.unmount(bi, 'fallenLimbs')
    }
  }

  /** 卸载某块某类：epoch++ 使 in-flight 构建失效，并释放已挂载对象 */
  private unmount(bi: number, kind: ElementKind): void {
    const st = this.state[kind][bi]!
    // 卸载立即使 in-flight 构建失效（epoch 失配 → 完成后自释放）
    this.epochs[kind][bi]++
    if (!st.objects) {
      st.objects = null
      return
    }
    for (const o of st.objects) {
      this.host.remove(o)
      disposeElementGroup(o)
    }
    st.objects = null
  }

  /**
   * 块矩形 → 亚圆网格（撒布粒度，规则见 `element-distance.elementScatterCircles`——
   * 与块高度范围查询范围共用同一权威，保证范围覆盖实际撒布外扩）。
   */
  private subCircles(b: ElementBlock): Array<{ cx: number; cz: number; r: number }> {
    return elementScatterCircles(b, ELEMENT_SCATTER_RADIUS)
  }

  private mount(bi: number, kind: ElementKind): void {
    const b = this.blocks[bi]
    const cfg = this[kind]
    // 挂载 = 新构建世代（epoch+1）；旧世代 in-flight 完成后因失配放弃挂载并释放
    const epoch = ++this.epochs[kind][bi]
    // 显示距离内全密度（无中环稀疏——用户拍板「不要中环」）
    // 逐亚圆构建（块矩形拆圆网格）——大块全覆盖 + count 按亚圆面积（不截断）
    // 亚圆构建任务入全局队列按时间片权重预算泵出（不再同帧集中发起）
    // 批内切批（卡顿性能批）：vendor 构建器粒度不可拆，单亚圆 count 大时
    // 同步段仍超长帧线（实测 rocks 单亚圆 105-785ms）——按 kind 档的 BUILD_BATCH_INSTANCES
    // 把亚圆再拆为多个连续小批（独立 buildOne/Group，总株数逐位不变、只摊薄同步段；
    // 批 k 以质数错开 seed 使各批撒布独立不重叠；单批场景 seed 逐位不变）。
    const batchInstances = BUILD_BATCH_INSTANCES[kind]
    const weight = BUILD_BATCH_WEIGHT[kind]
    for (const sub of this.subCircles(b)) {
      // 密度 × 亚圆面积 → 自动数量（无棵树输入）；防爆上限
      const total = Math.min(
        this.maxPerBlock,
        Math.max(1, Math.round(cfg.density * blockArea(sub.r))),
      )
      const batches = Math.ceil(total / batchInstances)
      for (let k = 0; k < batches; k++) {
        const count = Math.min(batchInstances, total - k * batchInstances)
        if (buildQueue.length >= BUILD_QUEUE_MAX) {
          buildQueue.shift() // 队列有界：丢最旧（epoch 失配兜底，丢弃只延迟不致错）
        }
        buildQueue.push({
          owner: this,
          weight,
          run: () => {
            // 失配提前跳过：入队后块已卸载/重挂（epoch 进）→ 零成本让路不发起构建
            // （返回 false 不计权重；buildOne 完成侧 校验保留为双保险）
            if (epoch !== this.epochs[kind][bi]) return false
            void this.buildOne(
              bi,
              kind,
              count,
              sub.cx,
              sub.cz,
              sub.r,
              cfg.fallback,
              cfg.scale,
              epoch,
              batches > 1 ? this.seed + bi * 1000 + kind.length * 7 + k * 977 : undefined,
            )
            return true
          },
        })
      }
    }
  }

  private async buildOne(
    bi: number,
    kind: ElementKind,
    count: number,
    cx: number,
    cz: number,
    r: number,
    fallback: boolean,
    scale: { min: number; max: number } | null | undefined,
    epoch: number,
    /** 批内切批：批 k 的错开 seed（缺省 = 历史公式逐位不变，单批场景恒走缺省） */
    seedOverride?: number,
  ): Promise<void> {
    const worldHeightAt: HeightAt | null = this.heightAt
      ? (x, z) => this.heightAt!(x + cx, z + cz) // 局部→世界包装（修正 原点漂移）
      : null
    const obj = await buildVegetationElements({
      kind,
      count,
      seed: seedOverride ?? this.seed + bi * 1000 + kind.length,
      flatRadius: 0,
      maxRadius: Math.max(r, 1),
      heightAt: worldHeightAt,
      assetBase: this.assetBase,
      fallback,
      scale: scale ?? null,
    })
    if (!obj) return // 资产缺失/构建失败 → 该层降级跳过（不白屏）
    // 修复（用户反馈「草/枯枝没有效果」）：元素构建器材质全部为
    // vendor NodeMaterial 家族（MeshSSSNodeMaterial/MeshStandardNodeMaterial）——生产栈
    // 不渲染（实测），只降级了树桶/卡、**元素层从漏 degrade**（草/灌木/岩石/枯枝
    // 全部静默不可见）。挂载前统一降级为标准 PBR（贴图保留）。
    degradeSeedthreeMaterials(obj, { wind: kind === 'shrubs' || (kind === 'grass' && this.opts.grassWind) ? this.opts.wind : undefined })
    // 岩石贴坡（用户「岩石在陡坡/墙壁上分布异常」「90 度都不淘汰」）：
    // rocks 分支做全坡度姿态对齐（vender 巨石姿态不随坡面旋转 + 垂直面提交 heightAt=null
    // → 石头沉底 y≈0 的根因）。仅在提供了 surfaceAt 采样器时启用；query 为「组局部→世界」包装。
    if (kind === 'rocks' && this.surfaceAt) {
      const worldSurfaceAt = (lx: number, lz: number) => this.surfaceAt!(lx + cx, lz + cz)
      alignRocksToSurface(obj, worldSurfaceAt, cx, cz)
      // 修复：非默认尺寸（scale ≠ 1..1）时 align 只按中心点座地，
      // 起伏坡地上放大的巨石会在坡下缘悬空/坡上缘穿地——按最终尺寸做足迹修正
      // （中心 + X/Z 四方向最低表面点基准，保留 align 的贴坡姿态）。
      const { min: scMin, max: scMax } = scale ?? { min: 1, max: 1 }
      const scIsDefault =
        !(Number.isFinite(scMin) && Number.isFinite(scMax)) || (scMin === 1 && scMax === 1)
      if (!scIsDefault) reseatRocksFootprintToSurface(obj, worldSurfaceAt)
    }
    obj.position.set(cx, 0, cz)
    const st = this.state[kind][bi]!
    // 异步返回时块可能已离开显示距离/已卸载 → 直接释放（竞态防御）
    // epoch 失配（卸载后快速重入等）→ 同释放；只有「当前世代 + 显示中」才挂载
    if (!st.visible || epoch !== this.epochs[kind][bi]) {
      disposeElementGroup(obj)
      return
    }
    this.host.add(obj)
    st.objects = st.objects ?? []
    st.objects.push(obj)
  }
}
