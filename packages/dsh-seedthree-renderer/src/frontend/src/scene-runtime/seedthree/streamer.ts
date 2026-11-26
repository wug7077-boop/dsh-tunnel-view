import type { WindUniforms } from './webgl-wind'
/**
 * SeedThree 植被流送（以相机为中心」树级分层，对齐森林覆盖语义）。
 *
 * 分层 = **每棵树到相机距离**（对齐 forest/lod.ts `partitionForestLayout`：
 * `Math.hypot(tree.x - cam.x, ...)` → 近 LOD0 高模 / 中 LOD1 / 远树图卡 / 隐藏），
 * ：近/中环用相机到树根的**三维距离**（升高即退层、山地按相对
 * 高度），远环隐藏与前向扇面仍用**水平距离**；环边界平滑绕相机、块内树可混合分层——
 * 块（partitionSlots 自适应）只作为
 * 高模桶懒建单元 + 超距卸载单元（森林 Streamer 的 chunk 加载粒度语义）。
 *
 * 性能结构（解决 per-tree rebin 三卡点，用户「覆盖面积很大」）：
 * - 树图池 **chunk 组多池**（每 8 块一池，固定槽位 slot i × 交叉 3 片 + 顶片；
 *   池外层保守包围体视锥剔除）：构建后 fill 全量（远环全量永显语义），运行期树
 *   换层只**增量重写池行** + 局部上传（updateFarCardRows：BufferAttribute.addUpdateRange，
 *   three r159+）——无全量矩阵重写/上传；
 * - 高模桶（近/中）**按块懒建**：容量内子集变化复用并改写变化行，超容量才重建
 *   （块树数 ≤ 自适应上限，重建亚毫秒级；高模块 = 含近/中树的块，数量小）；
 * - 每帧成本 = O(N) 距离判定（纯算术，无字符串/大分配）+ 变化块重建；
 *   相机静止（<2m）零开销。
 *
 * 树不灭只换层（对齐森林「同一布局、不同表现」）：层间切换无 pop；
 * 缺层降级（exemplar 失败 → 并入后续层）保留。
 */
import * as THREE from 'three'
import { SeedthreeViewportAdmission, type SeedthreeViewportFrame } from './viewport-admission'
import { planTreeBucketRows } from './bucket-rows'
import {
  createStaticTreeBucketSet,
  buildStaticTreeBucketSetSteps,
  updateStaticTreeBucketSet,
  createFarCardBucket,
  updateFarCardRows,
  applyFarCardCulling,
  degradeSeedthreeMaterials,
  updateBalancedFarCardBucketViewport,
  type TreeBucketSet,
  type TreeCardSet,
  type TreeSlotNormals,
} from './engine'
import type { FarCardAsset } from './far-cards/types'
import { medianDistanceFromSquared } from './far-cards/layer-distance'
import type { SeedthreeFarCardFadeConfig } from '../../shared/types/seedthree-config'
import {
  updateNearSourceMaterialFade,
  updateNearSourceMaterialLayerDistance,
} from './far-cards/near-source-material'
import {
  ScreenLodViewTracker,
  assignScreenTreeTiers,
  type ScreenLodCamera,
} from './far-cards/screen-lod'
import {
  updateOuterRingBucketViewport,
  updateOuterRingMaterialAppearance,
  updateOuterRingMaterialFade,
  type CanopySunFrame,
  type OuterRingAppearance,
  type OuterRingCardAsset,
} from './canopy/material'

/** 树级分层：0 = 近（LOD0 高模）/ 1 = 中（LOD1）/ 2 = 远（树图卡或回退几何桶）/ 3 = 隐藏（超远环范围） */
export type SeedthreeChunkTier = 0 | 1 | 2 | 3

/**
 * C2（现有远环受光修复）：近中环实体树桶阴影策略。
 * 由 renderer 按场景**有效阴影策略**推导（与模型同源开关，不建第二配置面）：
 * castShadow = Canvas 阴影总闸 且 灯级投射开（仅近环——阴影视锥/帧时预算内，
 * 不给中环/全场树叶无界投射）；receiveShadow = 总闸 且 「模型接收阴影」
 * （近+中环，与模型表面同开关）。远环树图池卡 / 外环卡（unlit billboard）不参与。
 */
export interface SeedthreeTreeShadowPolicy {
  /** 投射阴影的树级层（建议仅 [0] 近环） */
  castTiers: ReadonlyArray<SeedthreeChunkTier>
  /** 接收阴影的树级层（建议 [0, 1] 近中环） */
  receiveTiers: ReadonlyArray<SeedthreeChunkTier>
}

/**
 * 更远环树卡（交接文档 §二）：外环运行时有效参数（renderer 侧已按
 * `resolveSeedthreeOuterRingBoundary` 预算好唯一交接边界）。
 * `boundary = null` = 新层关闭（旧 farRadius 恢复原义）；`endRadius = 0` = 覆盖不限。
 * `fade` = 新层自身超远淡出的**有效**区间（renderer 按 §3.1 换算：起点取与交接
 * 半径较大者、有限终点截到该边界；null/缺省 = 跳过淡出），只影响新层显示，不改旧卡。
 */
export interface OuterRingRuntimeState {
  boundary: number | null
  endRadius: number
  /** 新层自身超远淡出的**有效**区间（renderer 按 §3.1 换算：起点取与交接半径较大者、
   *  有限终点截到该边界；null/缺省 = 跳过淡出），只影响新层显示，不改旧卡。
   *  grain = 碎化溶解颗粒密度（散列频率，缺省用材质默认）。 */
  fade?: { start: number; end: number; grain?: number } | null
}

/** 分块输入（partitionSlots 产出的结构；块 = 高模桶懒建/超距卸载单元） */
export interface SeedthreeChunk {
  /** 块内槽位的全局下标（引用 streamer 的 slots） */
  idx: number[]
  cx: number
  cz: number
  r: number
}

export interface TreeTierOptions {
  /** 近环范围（m）——树根到相机的三维距离 < 该距离 → LOD0 高模（对齐森林 nearRadius 语义） */
  nearRadius: number
  /** 中环范围（m）——树根到相机的三维距离 < 该距离 → LOD1（对齐森林 middleRadius 语义） */
  middleRadius: number
  /** 远环范围（m，树图卡桶）——0 = 不限（远环永显）；>0 = 树**水平**距离 ≥ 该值 → 隐藏 */
  farRadius: number
  /** 近环高模树预算（按距离最近取；默认 48，对齐旧 per-tree NEAR_CAP） */
  nearCap?: number
  /** 中环树预算（默认 144，对齐旧 per-tree MID_CAP） */
  midCap?: number
  /** 相机水平前向；提供时仅前方预加载扇面内的树可升入近/中环，远环不受影响 */
  nearMidForward?: { x: number; z: number }
  /**
   * 距离档滞回（卡顿性能批）：上一帧分层。带内（阈值 × TREE_HYSTERESIS_RATIO）
   * 的已入环树保持原层不退出——防止相机在 50/70m 边界微动时反复换层拆建桶；
   * 升入判据仍用原始阈值（滞回只防退出，不扩权）。缺省/null = 旧行为零变化。
   */
  previous?: Uint8Array | null
}

/** 滞回带宽度（相对阈值的比例；方案 §3-4：先以阈值约 10% 的候选带测试） */
const TREE_HYSTERESIS_RATIO = 1.1

/**
 * 树桶分帧建桶（卡顿性能批，）：touched 块的高模桶重建改为**跨实例
 * 时间片限泵**队列——H1/H2 实测树桶同步重建 max 116.6ms 且跨界时多桶同帧叠加（update
 * 实测 max 292ms）。update 只入队；每 16ms 时间片全局最多泵 1 个桶（桶构建均摊 30ms、
 * 尾部 116ms，1 个/片已可能超帧预算，多桶只会叠加长帧）。任务泵出时以**当前** treeTiers
 * 重算 sig——入队后树位再变的，sig 早退天然丢弃过期任务（构建最新态）。
 * 可见表示按真实已建桶记账：旧实体桶未撤时不提前亮远卡；近中桶未建成时保留远卡。
 * 新实体桶就绪后，逐树撤其它实体桶的同位行，再同帧隐藏远卡、挂新桶；队列只延迟
 * 构建与资源释放，不再允许同株双绘。静止帧泵出也必须同步可见行，不依赖再次重分层。
 * 预算开关缺省**开启**；既有单测经 __testSetBucketBudgetEnabled(false) 回到同步语义。
 */
interface BucketBuildTask {
  owner: SeedthreeStreamer
  bi: number
  tier: SeedthreeChunkTier
  continuing: boolean
}

const bucketQueue: BucketBuildTask[] = []
let bucketBudgetEnabled = true
let bucketSliceStart = 0
let bucketUsed = 0
const BUCKET_BUDGET_PER_SLICE = 1
const BUCKET_SLICE_MS = 16

function pumpBucketQueue(owner: SeedthreeStreamer): void {
  if (!bucketBudgetEnabled) return
  const now = typeof performance !== 'undefined' ? performance.now() : Date.now()
  if (now - bucketSliceStart >= BUCKET_SLICE_MS) {
    bucketSliceStart = now
    bucketUsed = 0
  }
  // 多 Mesh 同帧都会调用泵；预算用完不再重复排序同一条长队列。
  if (bucketUsed >= BUCKET_BUDGET_PER_SLICE) return
  if (bucketQueue.length > 1) {
    // 泵出优先级：近环桶（t0）先于中环（t1）——跨环时视觉焦点区的树最先回来
    // 同档按当前相机距离排，后就绪的近处 Mesh 可以越过较远积压块；同距离保持入队序。
    bucketQueue.sort(
      (a, b) =>
        a.owner.bucketVisibilityPriority(a.bi) - b.owner.bucketVisibilityPriority(b.bi) ||
        a.tier - b.tier ||
        a.owner.bucketDistanceSquared(a.bi) - b.owner.bucketDistanceSquared(b.bi),
    )
  }
  while (bucketQueue.length > 0 && bucketUsed < BUCKET_BUDGET_PER_SLICE) {
    // A paused canvas may have a partially built candidate at the front. Keep
    // that candidate for its next update and let the active owner use this slice.
    let next = 0
    if (bucketQueue[0]!.continuing && bucketQueue[0]!.owner !== owner) {
      next = bucketQueue.findIndex(task => task.owner === owner)
      if (next < 0) return
    }
    const task = bucketQueue.splice(next, 1)[0]!
    // 只按实际拆建计预算：sig 命中早退 / 空态任务零成本消化，不挤占时间片；
    // 预算判定放循环头——实建达到预算即停，不会超建
    if (task.owner.buildBucketTask(task.bi, task.tier)) {
      bucketUsed++
    }
  }
}

/** 测试钩子：开关分帧预算（false = 同步建桶旧行为；仅 __tests__ 消费） */
export function __testSetBucketBudgetEnabled(on: boolean): void {
  bucketBudgetEnabled = on
}

/** 测试钩子：手动开新时间片（仅 __tests__ 消费） */
export function __testResetBucketBudgetFrame(): void {
  bucketSliceStart = 0
  bucketUsed = 0
}

/** 测试钩子：同步排空构建队列（跳过预算立即全部泵出；仅 __tests__ 消费） */
export function __testDrainBucketQueue(): void {
  const wasEnabled = bucketBudgetEnabled
  bucketBudgetEnabled = true
  while (bucketQueue.length > 0) {
    const task = bucketQueue.shift()!
    task.owner.buildBucketTask(task.bi, task.tier)
  }
  bucketBudgetEnabled = wasEnabled
}

/** 远景树图池 chunk 组粒度（8 块/池——控 draw call 增量、保剔除收益） */
const FAR_POOL_CHUNK_GROUP = 8
/** 近中环视野加载：真实视野之外额外预留约 30°，快速转向时不显著 pop。 */
const NEAR_MID_CONE_COS = Math.cos((75 * Math.PI) / 180)
/** 原地转向超过该角度即刷新近中桶，避免仅按位移节流导致视野加载滞后。 */
const TURN_REBUILD_COS = Math.cos((10 * Math.PI) / 180)
const EMPTY_TIER_COUNTS = Object.freeze({ near: 0, mid: 0, far: 0, hidden: 0 })
export type SeedthreeTierCounts = Readonly<{
  near: number
  mid: number
  far: number
  hidden: number
}>

/** 池中心 → 相机的观察方向（树对象空间近似；池内无槽位/零距离时回退 +Z） */
function poolViewDirTree(
  entry: { center: [number, number, number] },
  camX: number,
  camY: number,
  camZ: number,
): [number, number, number] {
  const [cx, cy, cz] = entry.center
  const dx = camX - cx
  const dy = camY - cy
  const dz = camZ - cz
  const len = Math.hypot(dx, dy, dz)
  return len > 1e-6 ? [dx / len, dy / len, dz / len] : [0, 0, 1]
}

/** 远景树图池（chunk 组独立实例池，几何独立 clone、烘焙材质/贴图共享） */
interface FarPoolEntry {
  set: TreeBucketSet
  /** 池内槽位矩阵（updateFarCardRows 的 slots 参数；行号 = 组内局部序） */
  slots: THREE.Matrix4[]
  /** 行号 → 全局槽位下标（外环池行可见性按全局槽位判定所需） */
  slotIdx: number[]
  mounted: boolean
  /** 池中心（世界/对象空间，同槽位坐标系）——均衡档视图选择的方向基准 */
  center: [number, number, number]
}

/**
 * 树级三环分类（纯函数，可单测；对齐 forest `partitionForestLayout` 的
 * 「每棵树到相机距离」判定）：近/中限量按「树距离最近」截断（候选集 = 树到相机
 * < middleRadius 的小集合排序，远树零成本），超限降级到下一环。
 *
 * （方案 §3 三维距离分层）：近/中环判据改用相机到**树根世界坐标**
 * （slots 平移列 el[12]/el[13]/el[14]）的**三维距离**——镜头升高后近中环随空间距离
 * 后退，山地按相对高度而非海拔分层；远环隐藏与前向扇面继续用**水平距离**（三维距离
 * 不可作方向归一化分母）。`cam.y` 必需，不做可选 Y 静默回退。
 */
export function assignTreeTiers(
  slots: THREE.Matrix4[],
  cam: { x: number; y: number; z: number },
  opts: TreeTierOptions,
): Uint8Array {
  const nearCap = opts.nearCap ?? 48
  const midCap = opts.midCap ?? 144
  const tiers = new Uint8Array(slots.length).fill(2)
  const rawForward = opts.nearMidForward
  const forwardLength = rawForward ? Math.hypot(rawForward.x, rawForward.z) : 0
  const forward =
    rawForward && forwardLength > 1e-6
      ? { x: rawForward.x / forwardLength, z: rawForward.z / forwardLength }
      : null
  // 候选集扩到中环滞回带上界——带内（[70,77) 等）已入环树也要参与分配才能「保持」；
  // 无 previous 时多收集的树在分配处按原始阈值判走（tier 2），行为零变化。
  const candRadius = opts.middleRadius * TREE_HYSTERESIS_RATIO
  // 候选集：树到相机（三维距离）< middleRadius（近/中环争夺空间；其余直接远环，无需入列）
  const cands: Array<{ i: number; d: number }> = []
  for (let i = 0; i < slots.length; i++) {
    const el = slots[i].elements
    const dx = el[12] - cam.x
    const dy = el[13] - cam.y
    const dz = el[14] - cam.z
    const horizontalDistance = Math.hypot(dx, dz)
    const spatialDistance = Math.hypot(dx, dy, dz)
    if (opts.farRadius > 0 && horizontalDistance >= opts.farRadius) {
      tiers[i] = 3
      continue
    }
    // 远环保持原语义；仅近/中环候选受前方扇面约束（扇面按水平方向判定，与相机高度无关）。
    // 树恰在相机脚下时无方向，允许升层。
    const inForwardCone =
      !forward ||
      horizontalDistance < 1e-6 ||
      (dx * forward.x + dz * forward.z) / horizontalDistance >= NEAR_MID_CONE_COS
    if (spatialDistance < candRadius && inForwardCone) cands.push({ i, d: spatialDistance })
  }
  // 候选按三维距离升序（有限小集合）：近环限量内进近环，溢出到中环；中环同理，溢出进远环
  cands.sort((a, b) => a.d - b.d)
  const nearIn = opts.nearRadius
  const nearKeep = opts.nearRadius * TREE_HYSTERESIS_RATIO
  const midIn = opts.middleRadius
  const midKeep = candRadius
  let nearLeft = nearCap
  let midLeft = midCap
  for (const c of cands) {
    const prev = opts.previous ? opts.previous[c.i] : 2
    // 滞回保持：带内已入环树不退出（近环带 [50,55)、中环带 [70,77)）；
    // 近环带保持优先于中环升入（同一棵树 prev=0 且 d<nearKeep 时不得被挤到中环）
    if (prev === 0 && c.d < nearKeep) {
      if (nearLeft > 0) {
        tiers[c.i] = 0
        nearLeft--
        continue
      }
      // 近环 cap 用尽：带内近环树按竞争语义溢出到中环（落到下方中环分支）
    }
    if (c.d < nearIn && nearLeft > 0) {
      tiers[c.i] = 0
      nearLeft--
      continue
    }
    if (prev === 1 && c.d < midKeep) {
      if (midLeft > 0) {
        tiers[c.i] = 1
        midLeft--
        continue
      }
      // 中环 cap 用尽：带内中环树溢出到远环
      continue
    }
    // 升入/常规中环：严格用原始阈值（候选集已扩到滞回带，此处必须判回去）
    if (midLeft > 0 && c.d < midIn) {
      tiers[c.i] = 1
      midLeft--
      continue
    }
  }
  return tiers
}

interface StreamerOptions {
  wind?: WindUniforms
  chunks: SeedthreeChunk[]
  /** 全局槽位矩阵（块内槽位按 idx 引用，只读） */
  slots: THREE.Matrix4[]
  /** 三层 exemplar（近 LOD0 / 中 LOD1 / 远源；null = 该层生成失败） */
  exemplars: Array<THREE.Object3D | null>
  /** 远卡烘焙产物（null = 烘焙失败，远层回退 LOD 几何桶） */
  farCard: TreeCardSet | null
  /** 预算拒绝时禁止新增远层几何兜底；普通烘焙失败仍保持原默认行为。 */
  allowFarGeometryFallback?: boolean
  /**
   * 均衡档：远卡资产引用（含视图 uvRect 元数据）。均衡档视图选择
   * （1–3 视图采样矩形/权重 + billboard 相机 uniform）需要该元数据；legacy/节能为 null。
   * 生命周期由资产缓存持有（本流送器不释放），与 farCard 同源。
   */
  farCardAsset?: FarCardAsset | null
  /** 每份覆盖单独保存淡出值；远卡晚到或切档时重放到新材质。 */
  farCardFade?: SeedthreeFarCardFadeConfig | null
  /** 视口标识（预算记账/材质隔离键；缺省 'default'） */
  farCardViewportId?: string
  /** 远环水平树冠卡的槽位地形法线；近/中环不创建水平顶片 */
  slotNormals?: TreeSlotNormals | null
  /** 是否显示远环水平树冠卡；默认隐藏 */
  showHorizontalCard?: boolean
  /** 三层挂载组（近/中/远） */
  layers: THREE.Group[]
  seed: number
  /** 三环范围（对齐森林 ForestConfig 半径链；见 TreeTierOptions） */
  nearRadius: number
  middleRadius: number
  farRadius: number
  /**
   * 分层度量：缺省 `'distance'` = 旧语义零改动；
   * `'screen'` = 按树卡投影尺寸（CSS 像素）分档，需 `update` 每帧传 `ScreenLodCamera`。
   */
  lodMetric?: 'distance' | 'screen'
  /**
   * 更远环：外环有效参数（null = 关闭）。归属裁决先于旧 LOD——
   * `<B` 走旧链，`>=B 且 <endRadius` 只交给外环卡（半开区间，水平 XZ 距离）。
   */
  outerRing?: OuterRingRuntimeState | null
  /**
   * 外环卡桶模板（外环资产 ready 时提供；null = pending/failed/关闭）。
   * pending 时外环树位由旧卡**临时代位**（绕过旧 farRadius 隐藏裁剪，仅作用该批树位）；
   * 旧卡也不存在时为几何兜底或显式空态。
   */
  outerRingCard?: TreeCardSet | null
  /** C2：近中环实体桶阴影策略（null = 场景阴影关闭，桶全部保持 Three.js 默认 false） */
  treeShadow?: SeedthreeTreeShadowPolicy | null
  nearCap?: number
  midCap?: number
  /**
   * 地形几何版本探测：返回绑定地形 mesh 的 position attribute version。
   * L0 地形弯曲（applyBend 修改几何后 needsUpdate → version++）会改变表面高度，
   * 槽位 y 是放置时刻的采样快照——update 检测到版本变化即重采样全部槽位 y 并强制
   * 重建全部桶/树图池，树按当前 heightAt 重新贴合弯曲表面（x/z 不变只 y 更新，
   * 确定性布局无跳变）。缺省不启用（旧行为不变）。
   */
  terrainVersion?: () => number
  /** 槽位 y 重采样（x/z 不变；heightAt 实时采样 + heightOffset），配合 terrainVersion */
  resampleSlotHeights?: () => void
}

/** 块级桶状态（树级分层：块内树可混合层次，每层子集一个静态桶） */
interface BlockBucketState {
  buckets: Array<TreeBucketSet | null>
  /** 各实体桶实例行对应的全局树位；-1 表示已交接给其它桶的零矩阵行。 */
  slotIndices: Array<number[] | null>
  /** 各层子集指纹（「长度:FNV」；null=空子集；变化才重建） */
  sig: Array<string | null>
  /** 各层 degrade 新建的桶材质（非共享，detach 时 release，修复运行期材质堆积） */
  mats: Array<THREE.Material[] | null>
  /** 旧桶仍代位，但其矩阵来自旧地形；必须换成完整的新高度候选，不能按同索引复用。 */
  terrainDirty: boolean[]
  pending: Array<{
    sig: string
    slotIndices: number[]
    steps: ReturnType<typeof buildStaticTreeBucketSetSteps>
  } | null>
}

/**
 * 树级流送器（每份植被覆盖一个实例）：update(camera position) 每帧驱动——
 * 「相机移动 >2m」时按每棵树到相机的三维距离重分层，树图池增量重写、变化块高模桶重建。
 */
export class SeedthreeStreamer {
  private readonly blocks: SeedthreeChunk[]
  private readonly slots: THREE.Matrix4[]
  private readonly blockOf: Int32Array
  private readonly exemplars: Array<THREE.Object3D | null>
  private readonly layers: THREE.Group[]
  private readonly seed: number
  private readonly nearRadius: number
  private readonly middleRadius: number
  private readonly farRadius: number
  private farCardSize: { w: number; h: number } | null
  private allowFarGeometryFallback: boolean
  private readonly bucketPriorityBounds: THREE.Box3[]
  private readonly viewportBounds: THREE.Box3[]
  private readonly viewportAdmission = new SeedthreeViewportAdmission()
  private readonly viewportPriorities: Uint8Array
  private readonly loadingEye = new THREE.Vector3()
  /** unified 层距离按移动帧更新；静止且池未变时复用，避免 8m 阶跃造成整层闪动。 */
  private readonly lastLayerEye = new THREE.Vector3(Number.NaN, Number.NaN, Number.NaN)
  private layerDistanceDirty = true
  private layerSquaredDistances = new Float64Array(0)
  private lastUnifiedLayerDistance: number | null = null
  /** 均衡档资产（视图 uvRect 元数据；legacy/节能为 null）。FC-02：换层时更新 */
  private farCardAsset: FarCardAsset | null
  private readonly lastFarViewEye = new THREE.Vector3(Number.NaN, Number.NaN, Number.NaN)
  private farCardViewsDirty = true
  /** 均衡远环树卡距离碎化淡出当前值（方案 §4.1；null = 关闭）。GREEN 起
   *  由 applyFarCardFade 热更新、applyFarCard 原子换层前回放（骨架仅保存不作用）。 */
  private farCardFade: SeedthreeFarCardFadeConfig | null
  private readonly farCardViewportId: string
  private readonly slotNormals: TreeSlotNormals | null
  private readonly showHorizontalCard: boolean
  private readonly nearCap: number
  private readonly midCap: number
  /** 有效分层度量（'screen' 时按投影尺寸分档；见 StreamerOptions.lodMetric） */
  private readonly lodMetric: 'distance' | 'screen'
  /** 投影/视口变化触发器（FOV/zoom/投影矩阵/视口尺寸变化 → 相机静止也要重分层） */
  private readonly screenLodTracker = new ScreenLodViewTracker()
  /** 最近一次可用的投影上下文（渲染器未提供时沿用上一帧，从未提供则回退距离模式） */
  private lastScreenLodCamera: ScreenLodCamera | null = null
  private readonly blockState: BlockBucketState[]
  private treeTiers: Uint8Array | null = null
  private tierCounts: SeedthreeTierCounts = EMPTY_TIER_COUNTS
  /** 最近完整分层到边界的安全余量；边界跨越可突破2m/10°节流。 */
  private tierMovementMargin = 2
  private tierTurnMargin = (10 * Math.PI) / 180
  private lastEye: [number, number, number] = [Infinity, Infinity, Infinity]
  /** 远景树图池（chunk 组多池 + 保守包围体剔除） */
  private farPools: FarPoolEntry[] = []
  /** 槽位 → 树图池下标（-1 = 无池）；槽位 → 池内局部行号（增量重写定位） */
  private readonly farPoolOf: Int16Array
  private readonly farPoolRow: Int32Array
  /** 每树真实可见实体桶数；与目标 tier 分开，避免分帧队列中的双绘/空白。 */
  private readonly geometryRefCounts: Uint8Array
  private readonly prevFarVisible: Uint8Array
  private readonly terrainVersion: (() => number) | null
  private readonly resampleSlotHeights: (() => void) | null
  private lastTerrainVersion: number | null = null
  /** 上次参与近中环加载的水平朝向；null = 当前镜头接近俯直，不使用扇面裁剪。 */
  private lastForward: [number, number] | null = null
  /** 外环有效参数（null = 新层关闭）与外环卡模板（null = pending/failed/关闭） */
  private outerRing: OuterRingRuntimeState | null
  private outerRingCard: TreeCardSet | null
  /** 外环资产引用（canopy 图集元数据；仅供每帧视口 uniform 更新透传） */
  private outerRingAsset: OuterRingCardAsset | null = null
  private readonly lastOuterViewEye = new THREE.Vector3(Number.NaN, Number.NaN, Number.NaN)
  private readonly lastOuterViewSunDirection = new THREE.Vector3()
  private readonly lastOuterViewSunColor = new THREE.Color()
  private lastOuterViewSunIntensity: number | null | undefined = undefined
  private outerRingViewsDirty = true
  /** 外环树图池（与 farPools 同构、独立数组；行可见性 = 归属且资产 ready） */
  private outerPools: FarPoolEntry[] = []
  private readonly outerPoolOf: Int16Array
  private readonly outerPoolRow: Int32Array
  /** 当前外环归属（1 = 该树位在 [B, endRadius) 内；全量重算） */
  private outerOwned: Uint8Array
  /** 上次外环池行可见性（增量重写基准；ready 切换/归属变化驱动） */
  private prevOuterVisible: Uint8Array
  /** 外环归属独立于旧 LOD 的 2 m 节流；相机（含原地升降）位置变化即按余量跳过/重算。 */
  private lastOuterCamPos: [number, number, number] | null = null
  /** 到最近树位交接／终点边界的安全移动量；未达到时归属不可能改变。 */
  private outerOwnershipMargin = 0
  /** 最近一帧的有效主光帧（renderer 显式下发；null = 无有效太阳） */
  private lastSunFrame: CanopySunFrame | null = null
  /** C2：近中环实体桶阴影策略（null = 场景阴影关闭；applyTreeShadowPolicy 可热更新） */
  private treeShadow: SeedthreeTreeShadowPolicy | null

  private readonly wind?: WindUniforms

  constructor(opts: StreamerOptions) {
    this.wind = opts.wind
    this.blocks = opts.chunks
    this.slots = opts.slots
    this.geometryRefCounts = new Uint8Array(opts.slots.length)
    this.prevFarVisible = new Uint8Array(opts.slots.length).fill(255)
    this.exemplars = opts.exemplars
    this.layers = opts.layers
    this.seed = opts.seed
    this.nearRadius = opts.nearRadius
    this.middleRadius = opts.middleRadius
    this.farRadius = opts.farRadius
    this.farCardSize = opts.farCard?.size ?? null
    this.allowFarGeometryFallback = opts.allowFarGeometryFallback !== false
    this.farCardAsset = opts.farCardAsset ?? null
    // 方案 §4.1：初始化保存淡出配置（远池尚可能 pending——值先记账，
    // 晚到 applyFarCard 建池时按最新值回放；骨架期不作用于材质）；与 applyFarCardFade
    // 同为防御拷贝——外部对象后续突变不得串改记账值（收口复审 LOW 加固）
    this.farCardFade =
      opts.farCardFade == null
        ? null
        : { ...opts.farCardFade, distance: { ...opts.farCardFade.distance } }
    this.farCardViewportId = opts.farCardViewportId ?? 'default'
    this.slotNormals = opts.slotNormals ?? null
    this.showHorizontalCard = opts.showHorizontalCard === true
    this.nearCap = opts.nearCap ?? 48
    this.midCap = opts.midCap ?? 144
    this.lodMetric = opts.lodMetric === 'screen' ? 'screen' : 'distance'
    this.terrainVersion = opts.terrainVersion ?? null
    this.resampleSlotHeights = opts.resampleSlotHeights ?? null
    this.outerRing = opts.outerRing ?? null
    this.outerRingCard = opts.outerRingCard ?? null
    this.treeShadow = opts.treeShadow ?? null
    this.outerOwned = new Uint8Array(opts.slots.length)
    this.prevOuterVisible = new Uint8Array(opts.slots.length)
    this.outerPoolOf = new Int16Array(opts.slots.length).fill(-1)
    this.outerPoolRow = new Int32Array(opts.slots.length).fill(0)
    if (this.outerRingCard) this.buildOuterPools()
    // slot → 块下标（增量「变化树 → 受影响块」定位）
    this.blockOf = new Int32Array(opts.slots.length).fill(-1)
    opts.chunks.forEach((c, bi) => c.idx.forEach(gi => void (this.blockOf[gi] = bi)))
    this.bucketPriorityBounds = opts.chunks.map(() => new THREE.Box3())
    this.viewportBounds = opts.chunks.map(() => new THREE.Box3())
    this.viewportPriorities = new Uint8Array(opts.chunks.length)
    this.refreshBucketPriorityBounds()
    this.blockState = opts.chunks.map(() => ({
      buckets: [null, null, null],
      slotIndices: [null, null, null],
      sig: [null, null, null],
      mats: [null, null, null],
      terrainDirty: [false, false, false],
      pending: [null, null, null],
    }))
    // （性能评估）：树图池由「全局一份」改为「chunk 组多池」——
    // 每 FAR_POOL_CHUNK_GROUP 个 chunk 合一个池（池间槽位不重叠：chunk.idx 互斥），
    // 池外层按槽位坐标 + 卡片尺寸构造保守包围球并开启视锥剔除：视野外 chunk 组不再
    // 进实例化绘制（保留远环「无超视距卸载/永显」语义，仅剔除不在视野内的池）；
    // 组粒度把 draw call 从 1-2 控为「可见池 ×2」（数十~上百 chunk → 十几池）。
    this.farPoolOf = new Int16Array(opts.slots.length).fill(-1)
    this.farPoolRow = new Int32Array(opts.slots.length).fill(0)
    if (opts.farCard) {
      for (let gi = 0; gi < this.blocks.length; gi += FAR_POOL_CHUNK_GROUP) {
        const poolSlots: THREE.Matrix4[] = []
        for (let c = gi; c < Math.min(gi + FAR_POOL_CHUNK_GROUP, this.blocks.length); c++) {
          for (const sIdx of this.blocks[c]!.idx) {
            this.farPoolOf[sIdx] = this.farPools.length
            this.farPoolRow[sIdx] = poolSlots.length
            poolSlots.push(opts.slots[sIdx])
          }
        }
        if (!poolSlots.length) continue
        const set = createFarCardBucket(opts.farCard, poolSlots, this.slotNormals, {
          showHorizontalCard: this.showHorizontalCard,
        })
        applyFarCardCulling(set, poolSlots, opts.farCard.size)
        // 池中心（槽位平移列均值）：均衡档「桶中心 → 相机」视图方向的基准
        const center: [number, number, number] = [0, 0, 0]
        for (const m of poolSlots) {
          const e = m.elements
          center[0] += e[12]!
          center[1] += e[13]!
          center[2] += e[14]!
        }
        center[0] /= poolSlots.length
        center[1] /= poolSlots.length
        center[2] /= poolSlots.length
        this.farPools.push({
          set,
          slots: poolSlots,
          slotIdx: poolSlots.map((_, i) => i),
          mounted: false,
          center,
        })
      }
    }
    // 方案 §4.1：初始远池材质按构造传入的淡出配置生效（首建即最新值，
    // 不闪默认关闭的一帧；无配置时写 null = 保持缺省关闭态）
    this.applyFarCardFadeToPools(this.farPools, this.farCardFade)
  }

  /**
   * 构建外环树图池（chunk 组分池与 farPools 同构；独立数组、独立映射）。
   * 外环**不建水平顶片**（§7.1：新层不借原水平卡开关临时补俯视轮廓，自有高俯视图集）。
   */
  private buildOuterPools(): void {
    const card = this.outerRingCard
    if (!card) return
    this.outerPools = []
    for (let gi = 0; gi < this.blocks.length; gi += FAR_POOL_CHUNK_GROUP) {
      const poolSlots: THREE.Matrix4[] = []
      const poolIdx: number[] = []
      for (let c = gi; c < Math.min(gi + FAR_POOL_CHUNK_GROUP, this.blocks.length); c++) {
        for (const sIdx of this.blocks[c]!.idx) {
          this.outerPoolOf[sIdx] = this.outerPools.length
          this.outerPoolRow[sIdx] = poolSlots.length
          poolSlots.push(this.slots[sIdx])
          poolIdx.push(sIdx)
        }
      }
      if (!poolSlots.length) continue
      const set = createFarCardBucket(card, poolSlots, this.slotNormals, {
        showHorizontalCard: false,
      })
      applyFarCardCulling(set, poolSlots, card.size)
      const center: [number, number, number] = [0, 0, 0]
      for (const m of poolSlots) {
        const e = m.elements
        center[0] += e[12]!
        center[1] += e[13]!
        center[2] += e[14]!
      }
      center[0] /= poolSlots.length
      center[1] /= poolSlots.length
      center[2] /= poolSlots.length
      this.outerPools.push({ set, slots: poolSlots, slotIdx: poolIdx, mounted: false, center })
    }
    // 池几何按 fill 全量填满（fillTreeBucketSet 语义）——但外环行可见性由归属裁决
    // 驱动：构建后立即全行隐藏，等首次 update 归属判定后增量亮行（防未接管树位双绘）。
    for (const entry of this.outerPools) {
      const hide = entry.slots.map((_, row) => ({ slot: row, visible: false }))
      updateFarCardRows(entry.set, entry.slots, hide, this.slotNormals)
    }
  }

  /** 释放外环池（移除 + 几何/实例 buffer/私有材质 dispose；外环资产归缓存所有不在此释放） */
  private releaseOuterPools(): void {
    for (const entry of this.outerPools) {
      entry.set.cards.forEach(c => this.layers[2].remove(c.im))
      entry.set.cards.forEach(c => {
        c.im.geometry.dispose()
        c.im.dispose()
        if (c.im.userData.ownsMaterial) {
          const materials = Array.isArray(c.im.material) ? c.im.material : [c.im.material]
          materials.forEach(material => material.dispose())
        }
      })
    }
    this.outerPools = []
  }

  /**
   * 动态接入外环（renderer 异步申请完成 / 配置启停或交接半径变化时调用）。
   * `config = null` = 关闭新层（旧 farRadius 恢复原义）；`card = null` = pending/failed
   * （外环树位回落旧卡代位或空态）。变化后强制下一次 update 全量重分层，ready 切换
   * 在**同一次** update 内撤旧显新。
   */
  applyOuterRing(
    config: OuterRingRuntimeState | null,
    card: TreeCardSet | null,
    asset?: OuterRingCardAsset | null,
  ): void {
    const cardChanged = this.outerRingCard !== card
    this.outerRing = config
    this.outerRingCard = card
    this.outerRingAsset = asset ?? null
    this.outerRingViewsDirty = true
    if (cardChanged) {
      this.releaseOuterPools()
      if (card) {
        this.buildOuterPools()
        // 新池构建时已全行隐藏 → 可见性镜像归零（与 GPU 行状态一致）
        this.prevOuterVisible.fill(0)
      }
      // card=null：池已移除，镜像值无对应行（update 的 diff 面自然为空）
    }
    // 未换卡（仅启停/半径变化）：保留镜像，下一次 update 按新归属 diff 重写旧行
    this.treeTiers = null
    this.lastEye = [Infinity, Infinity, Infinity]
    this.lastForward = null
    this.lastOuterCamPos = null
    this.outerOwnershipMargin = 0
  }

  /** 外环外观参数热更新（只改材质 uniform，不重烘、不换池、不重写实例行） */
  applyOuterRingAppearance(ap: OuterRingAppearance): void {
    if (!this.outerPools.length) return
    for (const entry of this.outerPools) {
      for (const { im } of entry.set.cards) {
        const materials = Array.isArray(im.material) ? im.material : [im.material]
        for (const material of materials) updateOuterRingMaterialAppearance(material, ap)
      }
    }
  }

  /** /P2-4：新层超远淡出热更新（有效区间由 renderer 换算；null = 关闭淡出） */
  applyOuterRingFade(fade: { start: number; end: number; grain?: number } | null): void {
    if (!this.outerPools.length) return
    for (const entry of this.outerPools) {
      for (const { im } of entry.set.cards) {
        const materials = Array.isArray(im.material) ? im.material : [im.material]
        for (const material of materials) updateOuterRingMaterialFade(material, fade)
      }
    }
  }

  /**
   * 把给定淡出值写进给定远池集合的近源材质——
   * `updateNearSourceMaterialFade` 只写 `userData.nearSource === true` 材质的私有
   * uniform 值对象，兼容/节能桶材质天然跳过；纯写值，不改池/矩阵/计数。
   * `fade = null` = 关闭淡出（enabled=0、数值保留）；对刚新建的缺省池写 null 恒等价
   * 于零动作（uniform 本就是缺省关闭态）。
   */
  private applyFarCardFadeToPools(
    pools: FarPoolEntry[],
    fade: SeedthreeFarCardFadeConfig | null,
  ): void {
    for (const entry of pools) {
      for (const { im } of entry.set.cards) {
        const materials = Array.isArray(im.material) ? im.material : [im.material]
        for (const material of materials) updateNearSourceMaterialFade(material, fade)
      }
    }
  }

  /**
   * 均衡远环树卡距离碎化淡出热更新：保存本实例的
   * 最新淡出值（浅拷贝防外部对象后续突变串值）并遍历本实例 `farPools` 应用。
   * 实例隔离：各 streamer 各持其值，注销本实例不影响其他实例的值；多物种各
   * streamer 消费同一预设值，材质不共享配置状态（贴图仍共享）。
   */
  applyFarCardFade(fade: SeedthreeFarCardFadeConfig | null): void {
    this.farCardFade = fade === null ? null : { ...fade, distance: { ...fade.distance } }
    this.applyFarCardFadeToPools(this.farPools, this.farCardFade)
    // 多模式：切到 unified 需立即算一次层距离（置脏，下帧 update 生效）
    this.layerDistanceDirty = true
  }

  /** 当前远卡淡出配置（调试/取证面，同 counts/builtCount 口径；GREEN 起作用于远池材质） */
  get currentFarCardFade(): SeedthreeFarCardFadeConfig | null {
    return this.farCardFade
  }

  /**
   * ：远卡**就绪后原子换层**——仅改 `trees.farCard.quality`
   * 的增量替换路径调用。**事务化**：先把新池全部构建到临时结构（任一步失败直接抛出、
   * 本实例零改动 = 旧表示完好），全部成功后才在同一提交点摘旧挂新：旧池从远层摘除
   * （几何/实例 buffer 释放；共享卡材质/贴图归覆盖级缓存，不在此释放）→ 撤除远层
   * 几何兜底桶（若有）→ 登记新池映射 → 强制下一次 update 全量重写池行。
   * 调用方只在候选资产成功取得后调用；`card=null` 为防御语义（不改变现状）。
   * 候选失败/预算拒绝由调用方保留旧表示，不经本方法。
   */
  applyFarCard(card: TreeCardSet | null, asset: FarCardAsset | null): void {
    if (!card) return
    // 1) 新池先全部构建到临时结构（不触碰实例状态；中途异常 = 旧表示完好）
    const newPools: FarPoolEntry[] = []
    const newPoolOf = new Int16Array(this.slots.length).fill(-1)
    const newPoolRow = new Int32Array(this.slots.length)
    for (let gi = 0; gi < this.blocks.length; gi += FAR_POOL_CHUNK_GROUP) {
      const poolSlots: THREE.Matrix4[] = []
      for (let c = gi; c < Math.min(gi + FAR_POOL_CHUNK_GROUP, this.blocks.length); c++) {
        for (const sIdx of this.blocks[c]!.idx) {
          newPoolOf[sIdx] = newPools.length
          newPoolRow[sIdx] = poolSlots.length
          poolSlots.push(this.slots[sIdx])
        }
      }
      if (!poolSlots.length) continue
      const set = createFarCardBucket(card, poolSlots, this.slotNormals, {
        showHorizontalCard: this.showHorizontalCard,
      })
      applyFarCardCulling(set, poolSlots, card.size)
      const center: [number, number, number] = [0, 0, 0]
      for (const m of poolSlots) {
        const e = m.elements
        center[0] += e[12]!
        center[1] += e[13]!
        center[2] += e[14]!
      }
      center[0] /= poolSlots.length
      center[1] /= poolSlots.length
      center[2] /= poolSlots.length
      newPools.push({
        set,
        slots: poolSlots,
        slotIdx: poolSlots.map((_, i) => i),
        mounted: false,
        center,
      })
    }
    // 方案 §4.3：临时新池挂入前回放最新淡出值——pending/晚到/切档重建
    // 都不得闪现默认关闭的一帧（新池材质是 createFarCardBucket 新建的缺省关闭 uniform）；
    // 兼容/节能候选材质由 updateNearSourceMaterialFade 天然跳过。
    this.applyFarCardFadeToPools(newPools, this.farCardFade)
    // 2) 提交：摘旧池（与 dispose() 的远池段同构）→ 撤几何兜底桶 → 登记新池
    if (this.farPools.length) {
      for (const entry of this.farPools) {
        entry.set.cards.forEach(c => this.layers[2].remove(c.im))
        entry.set.cards.forEach(c => {
          c.im.geometry.dispose()
          c.im.dispose()
          if (c.im.userData.ownsMaterial) {
            const materials = Array.isArray(c.im.material) ? c.im.material : [c.im.material]
            materials.forEach(material => material.dispose())
          }
        })
      }
    }
    // 撤除远层几何兜底桶（旧表示为几何兜底时；换层后由新卡承载，update 不再建 tier2）
    for (let bi = 0; bi < this.blockState.length; bi++) {
      const st = this.blockState[bi]
      this.cancelBucketBuild(bi, 2)
      if (st.buckets[2]) {
        this.detachBucket(bi, 2)
        st.buckets[2] = null
        st.sig[2] = null
      }
    }
    this.farPools = newPools
    this.farPoolOf.set(newPoolOf)
    this.farPoolRow.set(newPoolRow)
    this.prevFarVisible.fill(255)
    this.farCardSize = card.size
    this.refreshBucketPriorityBounds()
    this.farCardAsset = asset
    this.farCardViewsDirty = true
    // 多模式方案 §3.1：池归属变更 → unified 层距离置脏（新池树根集变化）
    this.layerDistanceDirty = true
    // 3) 强制全量刷新（同 rebuildForTerrain 语义）：下一帧 update 以 prev=null 全量
    //    重写池行（挂载 + 按当前分层置可见），无旧新双画窗口
    this.treeTiers = null
    this.lastEye = [Infinity, Infinity, Infinity]
  }

  /** 当前相机到真实树位包围盒的三维距离；跨 Mesh 同档任务不再只按入队顺序。 */
  bucketDistanceSquared(bi: number): number {
    const b = this.bucketPriorityBounds[bi]!
    const x = Math.max(b.min.x - this.loadingEye.x, 0, this.loadingEye.x - b.max.x)
    const y = Math.max(b.min.y - this.loadingEye.y, 0, this.loadingEye.y - b.max.y)
    const z = Math.max(b.min.z - this.loadingEye.z, 0, this.loadingEye.z - b.max.z)
    return x * x + y * y + z * z
  }

  bucketVisibilityPriority(bi: number): number {
    return this.viewportPriorities[bi] ?? 0
  }

  updateViewport(frame: Parameters<SeedthreeViewportAdmission['update']>[0]): void {
    if (!this.viewportAdmission.update(frame)) return
    if (frame?.enabled === false) {
      this.viewportPriorities.fill(2)
      return
    }
    for (let bi = 0; bi < this.blocks.length; bi++)
      this.viewportPriorities[bi] = this.viewportAdmission.priority(this.viewportBounds[bi]!)
  }

  private refreshBucketPriorityBounds(): void {
    const point = new THREE.Vector3()
    let radius = this.farCardSize ? 2 * this.farCardSize.h + this.farCardSize.w : 0
    for (const exemplar of this.exemplars) {
      if (!exemplar) continue
      const bounds = new THREE.Box3().setFromObject(exemplar)
      if (bounds.isEmpty()) continue
      const extent = new THREE.Vector3(
        Math.max(Math.abs(bounds.min.x), Math.abs(bounds.max.x)),
        Math.max(Math.abs(bounds.min.y), Math.abs(bounds.max.y)),
        Math.max(Math.abs(bounds.min.z), Math.abs(bounds.max.z)),
      )
      radius = Math.max(radius, extent.length())
    }
    this.blocks.forEach((block, bi) => {
      const bounds = this.bucketPriorityBounds[bi]!.makeEmpty()
      let scale = 0
      for (const gi of block.idx) {
        const slot = this.slots[gi]!
        bounds.expandByPoint(point.setFromMatrixPosition(slot))
        const e = slot.elements
        // Frobenius范数保守覆盖非均匀缩放、旋转及剪切。
        scale = Math.max(
          scale,
          Math.hypot(e[0]!, e[1]!, e[2]!, e[4]!, e[5]!, e[6]!, e[8]!, e[9]!, e[10]!),
        )
      }
      this.viewportBounds[bi]!.copy(bounds).expandByScalar(radius * scale + 2)
    })
    this.viewportAdmission.invalidate()
  }

  /** 冷加载远卡期间不建远层几何；普通烘焙失败可恢复兜底，预算拒绝继续关闭。 */
  applyFarGeometryFallback(enabled: boolean): void {
    if (this.allowFarGeometryFallback === enabled) return
    this.allowFarGeometryFallback = enabled
    this.treeTiers = null
    this.lastEye = [Infinity, Infinity, Infinity]
  }

  /**
   * C2：把当前阴影策略应用到一份已建实体桶（骨架 + 叶/枝卡片）。
   * **显式双向写**（含 false）：策略关闭时必须恢复 Three.js 默认，不留旧桶阴影残留；
   * 远环树图池卡/外环卡不经此函数（billboard unlit，不参与阴影）。
   */
  private applyTreeShadowToBucket(bs: TreeBucketSet, tier: SeedthreeChunkTier): void {
    const cast = this.treeShadow?.castTiers.includes(tier) === true
    const receive = this.treeShadow?.receiveTiers.includes(tier) === true
    if (bs.skeleton) {
      bs.skeleton.castShadow = cast
      bs.skeleton.receiveShadow = receive
    }
    for (const { im } of bs.cards) {
      im.castShadow = cast
      im.receiveShadow = receive
    }
  }

  /**
   * C2：阴影策略热更新（renderer 随场景阴影配置变化调用）——记下策略并对**已建**
   * 块桶即时生效（开关双向同步）；之后新建的块桶在 syncBlockBucket 内按当前策略设置。
   */
  applyTreeShadowPolicy(policy: SeedthreeTreeShadowPolicy | null): void {
    this.treeShadow = policy
    for (const st of this.blockState) {
      for (const tier of [0, 1, 2] as SeedthreeChunkTier[]) {
        const bs = st.buckets[tier]
        if (bs) this.applyTreeShadowToBucket(bs, tier)
      }
    }
  }

  /**
   * / 用户口径对齐：按**三维空间距离**重算外环归属（半开区间
   * d∈[B, end)；boundary=null → 全无）——与近/中环 assignTreeTiers 的 spatialDistance
   * 同语义（含相机高度与树根高度）：相机原地升降、树随地形起伏都改变归属，
   * 不再是水平 XZ 圆柱（「不止是平面」）。
   */
  private computeOuterOwnership(camX: number, camY: number, camZ: number): boolean {
    const boundary = this.outerRing?.boundary ?? null
    if (boundary === null) {
      const changed = this.outerOwned.some(v => v !== 0)
      if (changed) this.outerOwned.fill(0)
      return changed
    }
    if (this.lastOuterCamPos) {
      const [lastX, lastY, lastZ] = this.lastOuterCamPos
      if (lastX === camX && lastY === camY && lastZ === camZ) return false
      // 距离函数满足三角不等式：位移小于所有树位距边界的最小余量时无需逐树扫描。
      if (Math.hypot(camX - lastX, camY - lastY, camZ - lastZ) < this.outerOwnershipMargin)
        return false
    }
    this.lastOuterCamPos = [camX, camY, camZ]
    const end = this.outerRing?.endRadius ?? 0
    let changed = false
    let margin = Infinity
    for (let i = 0; i < this.slots.length; i++) {
      const el = this.slots[i].elements
      const d = Math.hypot(el[12]! - camX, el[13]! - camY, el[14]! - camZ)
      margin = Math.min(margin, Math.abs(d - boundary))
      if (end > 0) margin = Math.min(margin, Math.abs(d - end))
      const owned = d >= boundary && (end === 0 || d < end) ? 1 : 0
      if (this.outerOwned[i] !== owned) changed = true
      this.outerOwned[i] = owned
    }
    this.outerOwnershipMargin = margin
    return changed
  }

  /** 外环是否可显示（有卡模板且池已建） */
  private get outerReady(): boolean {
    return this.outerRingCard !== null && this.outerPools.length > 0
  }

  /**
   * 树级三环统计（near/mid/far/hidden；调试接口用）。
   * 外环启用后与接线前的口径差异（如实标注）：owned 树位 pending 代位时
   * tier 3→2 计入 far（原计 hidden）；ready 时 tier 3 且由外环卡可见 → 不计 hidden。
   * 关闭外环时四态与接线前逐位一致。
   */
  counts(): SeedthreeTierCounts {
    return this.treeTiers ? this.tierCounts : EMPTY_TIER_COUNTS
  }

  private refreshTierCounts(): void {
    const t = this.treeTiers
    const out = { near: 0, mid: 0, far: 0, hidden: 0 }
    if (!t) {
      this.tierCounts = EMPTY_TIER_COUNTS
      return
    }
    const outerReady = this.outerReady
    for (let i = 0; i < t.length; i++) {
      if (t[i] === 0) out.near++
      else if (t[i] === 1) out.mid++
      // ready 外环树位 tier=3（防旧链绘制）但实际由外环卡可见 → 不计入 hidden
      else if (t[i] === 3) {
        if (!(outerReady && this.outerOwned[i])) out.hidden++
      } else out.far++
    }
    this.tierCounts = Object.freeze(out)
  }

  /** 距离变化不超过位移；扇面用到边界射线的距离，远离边界仍沿用原节流。 */
  private refreshTierSafetyMargins(
    camX: number,
    camY: number,
    camZ: number,
    forward: { x: number; z: number } | null,
  ): void {
    let movement = 2
    let turn = (10 * Math.PI) / 180
    const cone = (75 * Math.PI) / 180
    const middleKeep = this.middleRadius * TREE_HYSTERESIS_RATIO
    for (const slot of this.slots) {
      const e = slot.elements
      const dx = e[12]! - camX
      const dz = e[14]! - camZ
      const horizontal = Math.hypot(dx, dz)
      if (this.farRadius > 0) movement = Math.min(movement, Math.abs(horizontal - this.farRadius))
      if (horizontal > middleKeep + 2) continue
      const distance = Math.hypot(dx, e[13]! - camY, dz)
      if (distance > middleKeep + 2) continue
      movement = Math.min(
        movement,
        Math.abs(distance - this.nearRadius),
        Math.abs(distance - this.nearRadius * TREE_HYSTERESIS_RATIO),
        Math.abs(distance - this.middleRadius),
        Math.abs(distance - middleKeep),
      )
      if (forward && horizontal > 1e-6) {
        const angle = Math.acos(
          Math.max(-1, Math.min(1, (dx * forward.x + dz * forward.z) / horizontal)),
        )
        const gap = Math.abs(angle - cone)
        turn = Math.min(turn, gap)
        movement = Math.min(movement, horizontal * Math.sin(Math.min(gap, Math.PI / 2)))
      }
    }
    this.tierMovementMargin = Math.max(movement, 1e-6)
    this.tierTurnMargin = Math.max(turn, 1e-6)
  }

  get slotCount(): number {
    return this.slots.length
  }

  get unifiedLayerDistance(): number | null {
    return this.farCardFade?.enabled && this.farCardFade.mode === 'unified'
      ? this.lastUnifiedLayerDistance
      : null
  }

  /** 外环树位计数（ready 且归属的树位数；pending/关闭恒 0；调试接口用） */
  outerCount(): number {
    if (!this.outerReady) return 0
    let n = 0
    for (let i = 0; i < this.outerOwned.length; i++) if (this.outerOwned[i]) n++
    return n
  }

  /** 已建桶数量（块桶 + 树图池；调试） */
  get builtCount(): number {
    let n = this.farPools.length
    for (const st of this.blockState) for (const b of st.buckets) if (b) n++
    return n
  }

  /** 待建块数量（分帧队列真实积压；取证面板 dbg.frame.pending 消费，积压信号不可掩盖） */
  get pendingCount(): number {
    let n = 0
    for (const t of bucketQueue) if (t.owner === this) n++
    return n
  }

  /**
   * 每帧驱动：节流（首帧/移动 >2m/转向 >10°）→ 树级分层（相机前方扇面）→
   * 树图池增量重写（层变化树）+ 变化块高模桶重建（懒建）。
   */
  /**
   * 均衡档帧循环接线（§6.2「相机朝向只更新视口 uniform」）：
   * 对每个远层树图池调用 `updateBalancedFarCardBucketViewport`——相机位置（billboard）
   * 与「桶中心 → 相机」观察方向（树对象空间近似：池中心到相机在世界/对象空间同向，
   * 与 材质 `modelMatrix × instanceMatrix` 的近似口径一致）驱动 1–3 视图采样矩形
   * 与权重。legacy/节能桶材质无 `balancedViewMix`，函数内自动跳过 → 零行为变化。
   * 每帧检查输入（不受2m节流限制）：任意微动立即更新，静止且池/资产未变时复用。
   */
  private updateFarCardViews(camX: number, camY: number, camZ: number): void {
    const asset = this.farCardAsset
    if (
      asset &&
      this.farPools.length &&
      (this.farCardViewsDirty || !this.lastFarViewEye.equals(this.loadingEye))
    ) {
      const ctx = {
        viewportId: this.farCardViewportId,
        cameraPosition: [camX, camY, camZ] as [number, number, number],
      }
      for (const entry of this.farPools) {
        const dirTree = poolViewDirTree(entry, camX, camY, camZ)
        updateBalancedFarCardBucketViewport(entry.set, asset, ctx, dirTree)
      }
      this.lastFarViewEye.copy(this.loadingEye)
      this.farCardViewsDirty = false
    }
    // 外环还依赖主光；按数值比较，不能按每帧新对象的身份判断或持有可变输入引用。
    const outerAsset = this.outerRingAsset
    const sun = this.lastSunFrame
    const sunChanged = sun
      ? this.lastOuterViewSunIntensity !== sun.intensity ||
        this.lastOuterViewSunDirection.x !== sun.direction[0] ||
        this.lastOuterViewSunDirection.y !== sun.direction[1] ||
        this.lastOuterViewSunDirection.z !== sun.direction[2] ||
        this.lastOuterViewSunColor.r !== sun.color[0] ||
        this.lastOuterViewSunColor.g !== sun.color[1] ||
        this.lastOuterViewSunColor.b !== sun.color[2]
      : this.lastOuterViewSunIntensity !== null
    if (
      outerAsset &&
      this.outerPools.length &&
      (this.outerRingViewsDirty || sunChanged || !this.lastOuterViewEye.equals(this.loadingEye))
    ) {
      const ctx = {
        viewportId: this.farCardViewportId,
        cameraPosition: [camX, camY, camZ] as [number, number, number],
      }
      for (const entry of this.outerPools) {
        const dirTree = poolViewDirTree(entry, camX, camY, camZ)
        updateOuterRingBucketViewport(entry.set, outerAsset, ctx, dirTree, sun)
      }
      this.lastOuterViewEye.copy(this.loadingEye)
      if (sun) {
        this.lastOuterViewSunDirection.set(...sun.direction)
        this.lastOuterViewSunColor.setRGB(...sun.color)
      }
      this.lastOuterViewSunIntensity = sun?.intensity ?? null
      this.outerRingViewsDirty = false
    }
  }

  update(
    camX: number,
    camY: number,
    camZ: number,
    nearMidForward?: { x: number; z: number },
    /**
     * 屏幕尺寸 LOD 投影上下文（§9；`lodMetric='screen'` 时由渲染器每帧提供）：
     * 视/投影矩阵 + 视口 CSS 尺寸 + 有效 FOV/zoom。`distance` 模式传 null/省略 = 零开销。
     */
    screenLodCamera?: ScreenLodCamera | null,
    /**
     * renderer 每帧解析的有效主光帧（显式下发给外环材质；null = 场景无
     * 有效方向光 → 外环太阳强度 0）。旧卡材质路径零改动。
     */
    sunFrame?: CanopySunFrame | null,
    viewportFrame?: SeedthreeViewportFrame | null,
  ): void {
    this.lastSunFrame = sunFrame ?? null
    this.loadingEye.set(camX, camY, camZ)
    // unified 的 keep 直接消费层距离，8m 才更新会把连续阻尼移动变成裁切阶跃。
    // 启用时每个移动帧计算精确中位数；复用平方距离缓冲、原地选择替代全排序。
    // 相机静止且池未变时跳过；perTree 的 shader 逐树距离路径不消费此值。
    if (
      this.farCardFade?.enabled &&
      this.farCardFade.mode === 'unified' &&
      this.farPools.length > 0
    ) {
      const moved = !this.lastLayerEye.equals(this.loadingEye)
      if (moved || this.layerDistanceDirty) {
        let rootCount = 0
        for (const entry of this.farPools) rootCount += entry.slots.length
        if (this.layerSquaredDistances.length < rootCount)
          this.layerSquaredDistances = new Float64Array(rootCount)
        let count = 0
        for (const entry of this.farPools) {
          for (const slot of entry.slots) {
            const x = slot.elements[12]! - camX
            const y = slot.elements[13]! - camY
            const z = slot.elements[14]! - camZ
            this.layerSquaredDistances[count++] = x * x + y * y + z * z
          }
        }
        if (count > 0) {
          const layerDistance = medianDistanceFromSquared(this.layerSquaredDistances, count)
          this.lastUnifiedLayerDistance = layerDistance
          for (const entry of this.farPools) {
            for (const { im } of entry.set.cards) {
              const materials = Array.isArray(im.material) ? im.material : [im.material]
              for (const material of materials)
                updateNearSourceMaterialLayerDistance(material, layerDistance)
            }
          }
          this.lastLayerEye.copy(this.loadingEye)
          this.layerDistanceDirty = false
        }
      }
    }
    // 顶部泵：相机静止节流之前消化桶构建队列（静止帧也持续分帧建桶）
    // 均衡档视图/billboard uniform 每帧更新（在 2m 节流 return 之前，
    //   保证相机小幅移动时单卡仍正对相机、视图随环绕切换）
    this.updateFarCardViews(camX, camY, camZ)
    // FOV / zoom / 投影矩阵 / 视口尺寸变化 → 即使相机没有移动 2 米也要重分层。
    //   签名不含相机位置/朝向：位移与转向仍由下方 2m / 10° 节流负责（避免每帧抖动全量重排）。
    let projectionChanged = false
    if (this.lodMetric === 'screen' && screenLodCamera) {
      this.lastScreenLodCamera = screenLodCamera
      projectionChanged = this.screenLodTracker.changed(screenLodCamera)
    }
    // 地形几何版本变化（L0TerrainEffect 重弯/恢复 → position.needsUpdate → version++）：
    // 槽位 y 是放置时刻采样快照——重采样全部槽位 y 并强制重建（桶/树图池按新高度贴合）。
    // 必须在相机节流之前检测：地形变化与相机移动无关，相机静止时也要重建。
    if (this.terrainVersion) {
      const v = this.terrainVersion()
      // 修复：首帧（lastTerrainVersion===null）也重采样一次槽位 y——
      // 树构建可能晚于地形弯曲（applyBend 先改 version），首帧记录的 version 已是弯后值，
      // 后续不再变化 → 版本检测永不触发 → 树槽位 y 停留在构建时刻采样（悬浮）。
      // 石头（元素层）每次 mount 实时采样贴合，树必须同语义（用户实测「树悬浮、石头贴」）。
      if (this.lastTerrainVersion === null) {
        this.resampleSlotHeights?.()
        this.refreshBucketPriorityBounds()
        // 首帧重采样后立即重写远层池行（池在构造时按构建时刻槽位 y 静态填满，
        // 若树构建晚于弯曲则池 y 过期；与块桶不同——池不随分层重建，必须主动重写）。
        this.rewriteFarPoolRows()
        this.rewriteOuterPoolRows()
      } else if (v !== this.lastTerrainVersion) {
        this.resampleSlotHeights?.()
        this.rebuildForTerrain()
      }
      this.lastTerrainVersion = v
    }
    this.updateViewport(viewportFrame)
    const dx = camX - this.lastEye[0]
    const dy = camY - this.lastEye[1]
    const dz = camZ - this.lastEye[2]
    const moved = Number.isFinite(dx) ? Math.hypot(dx, dy, dz) : NaN
    const rawForwardLength = nearMidForward ? Math.hypot(nearMidForward.x, nearMidForward.z) : 0
    const forward =
      nearMidForward && rawForwardLength > 1e-6
        ? { x: nearMidForward.x / rawForwardLength, z: nearMidForward.z / rawForwardLength }
        : null
    const turned = forward
      ? this.lastForward === null ||
        forward.x * this.lastForward[0] + forward.z * this.lastForward[1] <
          (this.lodMetric === 'distance' ? Math.cos(this.tierTurnMargin) : TURN_REBUILD_COS)
      : this.lastForward !== null
    // 半开交接边界必须逐帧精确；旧 LOD 仍沿用 2 m 节流，只有归属变化才破例。
    const outerOwnershipChanged = this.computeOuterOwnership(camX, camY, camZ)
    if (
      moved < (this.lodMetric === 'distance' ? this.tierMovementMargin : 2) &&
      !turned &&
      !projectionChanged &&
      !outerOwnershipChanged &&
      this.treeTiers !== null
    ) {
      // 当前输入仍满足节流时，旧分层才可用于续泵；移动/地形变化先重算再泵。
      pumpBucketQueue(this)
      return
    }
    this.lastEye = [camX, camY, camZ]
    this.lastForward = forward ? [forward.x, forward.z] : null

    // / 对齐：先裁决外环归属（三维空间距离半开区间，与近/中环
    // spatialDistance 同语义），再走旧链——screen LOD 阈值只在 <B 的旧链内部决定
    // 近/中/旧卡，不可改变外环归属（交接文档 §二）。
    // 屏幕尺寸分层——只在显式选择 screen 且有投影上下文时走；否则距离语义零改动
    const screenCamera = this.lodMetric === 'screen' ? this.lastScreenLodCamera : null
    const tiers = screenCamera
      ? assignScreenTreeTiers(
          this.slots,
          { x: camX, z: camZ },
          // 画幅缺省（烘焙失败回退几何桶）→ 1m 保守单位；此时远卡本就不存在，分档仍是降级路径
          { camera: screenCamera, cardSize: this.farCardSize ?? { w: 1, h: 1 } },
          {
            farRadius: this.farRadius,
            nearCap: this.nearCap,
            midCap: this.midCap,
            nearMidForward: forward ?? undefined,
            nearMidConeCos: NEAR_MID_CONE_COS,
            previous: this.treeTiers,
          },
        )
      : assignTreeTiers(
          this.slots,
          { x: camX, y: camY, z: camZ },
          {
            nearRadius: this.nearRadius,
            middleRadius: this.middleRadius,
            farRadius: this.farRadius,
            nearCap: this.nearCap,
            midCap: this.midCap,
            nearMidForward: forward ?? undefined,
            // 距离档滞回——上一帧分层参与带内保持（首帧 treeTiers=null = 冷启动旧行为）
            previous: this.treeTiers,
          },
        )
    // 缺层降级（对齐旧 per-tree 语义）：近层失败 → 近树并入中环；中层失败 → 中环并入远环
    if (!this.exemplars[0]) {
      for (let i = 0; i < tiers.length; i++) if (tiers[i] === 0) tiers[i] = 1
    }
    if (!this.exemplars[1]) {
      for (let i = 0; i < tiers.length; i++) if (tiers[i] === 1) tiers[i] = 2
    }
    // 外环树位 tier 裁决（归属优先，防旧 tier=3 隐藏逻辑抢走外环树位）：
    // - ready → 强制 3（旧链不给任何可见表示；实例行由外环池承载）；
    // - pending/failed 且旧卡可用 → tier 3 强制 2（旧卡临时代位，绕过旧 farRadius 隐藏，
    //   仅作用于待接管外环树位）；无旧卡时 tier 保持（farRadius=0 的 tier2 走几何兜底桶，
    //   有限 farRadius 的 tier3 = 显式空态）。
    const outerReady = this.outerReady
    if (this.outerRing !== null) {
      for (let i = 0; i < tiers.length; i++) {
        if (!this.outerOwned[i]) continue
        if (outerReady) tiers[i] = 3
        else if (this.farPools.length && tiers[i] === 3) tiers[i] = 2
      }
    }
    const prev = this.treeTiers

    // 显式隐藏/外环接管立即撤实体行；近中目标则保留已有实体表示直至候选就绪。
    if (this.blocks.every(block => block.idx.length < 64)) {
      // 短块保持原循环，不为每株额外分派索引。
      for (let i = 0; i < tiers.length; i++) {
        if (tiers[i] === 3 && this.geometryRefCounts[i]! > 0) this.retireOtherGeometryRows(i, -1)
      }
    } else {
      let hiddenRowLookups:
        Map<number, ReturnType<SeedthreeStreamer['geometryRowLookups']>> | undefined
      for (let i = 0; i < tiers.length; i++) {
        if (tiers[i] !== 3 || this.geometryRefCounts[i]! <= 0) continue
        const bi = this.blockOf[i]!
        if (this.blocks[bi]!.idx.length < 64) {
          this.retireOtherGeometryRows(i, -1)
          continue
        }
        hiddenRowLookups ??= new Map()
        if (!hiddenRowLookups.has(bi)) hiddenRowLookups.set(bi, this.geometryRowLookups(bi))
        this.retireOtherGeometryRows(i, -1, hiddenRowLookups.get(bi))
      }
    }
    this.syncFarCardVisibility(tiers)

    // 外环池行增量重写（可见性 = 归属且资产 ready；与旧池行同帧更新 →
    // ready 切换/相机跨越边界在同一帧内撤旧显新，无双卡窗口）。
    if (this.outerPools.length || this.prevOuterVisible.some(v => v !== 0)) {
      const outerUpdatesByPool = new Map<number, Array<{ slot: number; visible: boolean }>>()
      for (let i = 0; i < this.slots.length; i++) {
        const vis = outerReady && this.outerOwned[i] ? 1 : 0
        if (this.prevOuterVisible[i] === vis) continue
        this.prevOuterVisible[i] = vis
        const pi = this.outerPoolOf[i]
        if (pi < 0) continue
        let arr = outerUpdatesByPool.get(pi)
        if (!arr) {
          arr = []
          outerUpdatesByPool.set(pi, arr)
        }
        arr.push({ slot: this.outerPoolRow[i], visible: vis === 1 })
      }
      for (const [pi, ups] of outerUpdatesByPool) {
        const entry = this.outerPools[pi]
        if (!entry) continue
        if (!entry.mounted) {
          entry.set.cards.forEach(c => this.layers[2].add(c.im))
          entry.mounted = true
        }
        if (ups.length) updateFarCardRows(entry.set, entry.slots, ups, this.slotNormals)
      }
    }

    // 高模桶（近/中）与远层回退桶：变化树 → 受影响块重建（懒建；子集未变的块零动作）
    const touched = new Set<number>()
    for (let i = 0; i < this.slots.length; i++) {
      if (!prev || prev[i] !== tiers[i]) touched.add(this.blockOf[i])
    }
    const layersAdj: SeedthreeChunkTier[] =
      this.farPools.length || !this.allowFarGeometryFallback ? [0, 1] : [0, 1, 2]
    for (const bi of touched) {
      for (const tier of layersAdj) this.enqueueBucketTask(bi, tier, tiers)
    }
    this.treeTiers = tiers
    this.refreshTierCounts()
    if (this.lodMetric === 'distance') this.refreshTierSafetyMargins(camX, camY, camZ, forward)
    // 尾部泵：必须在 treeTiers 赋值之后（泵出回调以 this.treeTiers 重算 sig，
    // 首帧 null 会丢任务）；有预算当帧起建，无预算留到下帧顶部
    pumpBucketQueue(this)
  }

  /**
   * touched (块,tier) 入全局预算队列。**入队侧预检**（复审 单值化的完整
   * 形态）：sig 命中 → 跳过；**纯记账空态**（子集空且无现桶可拆）→ 当场推进 sig、不入队
   * ——队列里只剩会实际工作（建桶 / detach 拆侧）的任务，泵按实建计预算即可，免费任务
   * 不会占片也不会在预算满后滞留。同键去重（泵出时以最新 treeTiers 重算 sig，重复天然
   * 早退）。预算关闭时退化为同步建桶（旧行为，单测语义）。
   */
  private enqueueBucketTask(bi: number, tier: SeedthreeChunkTier, tiers: Uint8Array): void {
    if (!bucketBudgetEnabled) {
      this.syncBlockBucket(bi, tier, tiers)
      return
    }
    const st = this.blockState[bi]
    let n = 0
    let h = 0
    for (const gi of this.blocks[bi].idx) {
      if (tiers[gi] === tier) {
        n++
        h = (h * 31 + gi) | 0
      }
    }
    const sig = n > 0 ? `${n}:${h}` : null
    if (st.pending[tier]?.sig !== sig) this.cancelBucketBuild(bi, tier)
    if (
      st.sig[tier] === sig &&
      !st.terrainDirty[tier] &&
      !(st.slotIndices[tier] ?? []).some(
        gi =>
          gi >= 0 &&
          tiers[gi] !== tier &&
          (tiers[gi]! >= 3 ||
            (tiers[gi]! >= 2 && (this.farPools.length > 0 || !this.allowFarGeometryFallback))),
      )
    )
      return // 地形变化不能只按同索引跳过。
    if (sig === null && st.buckets[tier] == null) {
      st.sig[tier] = null // 纯记账空态（无桶可拆）：当场推进，不入队不占片
      return
    }
    for (const t of bucketQueue) {
      if (t.owner === this && t.bi === bi && t.tier === tier) {
        t.continuing = st.pending[tier] != null
        return
      }
    }
    bucketQueue.push({ owner: this, bi, tier, continuing: st.pending[tier] != null })
  }

  /** 泵出回调——以当前分层重算 sig 构建（过期任务经 sig 早退零成本丢弃）；
   *  返回是否实际拆建（分帧泵据此计预算） */
  buildBucketTask(bi: number, tier: SeedthreeChunkTier): boolean {
    if (!this.treeTiers) return false
    if (tier === 2 && (this.farPools.length || !this.allowFarGeometryFallback)) {
      this.cancelBucketBuild(bi, tier)
      return false
    }
    return this.syncBlockBucket(bi, tier, this.treeTiers)
  }

  /**
   * 地形变化强制重建（terrainVersion检测）：取消旧候选，旧实体保留代位至新高度桶
   * 完成后交接；远池立即重写贴地。重置分层后以prev=null重走全量路径。
   * 修复：原实现只清块桶、不重建 farPools——树图池实例矩阵停留在
   * 构建时刻的槽位 y，地形弯曲/恢复后远层树悬浮（用户实测「SeedThree 树悬浮、石头贴」）。
   * 与 dispose 的区别：不释放共享资源（exemplar/卡烘焙），容器/层组保留。
   */
  private rebuildForTerrain(): void {
    this.refreshBucketPriorityBounds()
    for (let bi = 0; bi < this.blockState.length; bi++) {
      for (let tier = 0; tier < 3; tier++) {
        this.cancelBucketBuild(bi, tier)
        const st = this.blockState[bi]
        st.terrainDirty[tier] = st.buckets[tier] != null
      }
    }
    // 重建树图池（用当前槽位引用重写实例矩阵；updateFarCardRows 换层增量语义只重写
    // 树层变化行，地形重采样后槽位 y 已变但树层未变 → 行不重写。全量重写全部行
    // 使远层卡片按当前槽位 y 贴合（矩阵组合 = slot×card，几何/材质共享不 dispose）。
    this.rewriteFarPoolRows()
    this.rewriteOuterPoolRows()
    this.treeTiers = null
    // 强制下一次 update 走全量（首帧语义）：相机静止也要重重分层
    this.lastEye = [Infinity, Infinity, Infinity]
    // 三维归属：树根 Y 随地形变化会改变三维距离 → 归属必须重算
    // （水平语义下「地形不改变归属」的旧假设不再成立）。
    this.lastOuterCamPos = null
  }

  /**
   * 按当前槽位（重采样后 y）重写全部外环池行；可见性保持 prevOuterVisible
   * （归属由 computeOuterOwnership 按三维距离另行重算，此处保持既有可见性），矩阵按新槽位贴合，包围球同步刷新。
   */
  private rewriteOuterPoolRows(): void {
    this.outerRingViewsDirty = true
    if (!this.outerPools.length) return
    const card = this.outerRingCard
    for (const entry of this.outerPools) {
      const updates = entry.slotIdx.map((gi, row) => ({
        slot: row,
        visible: this.prevOuterVisible[gi] === 1,
      }))
      updateFarCardRows(entry.set, entry.slots, updates, this.slotNormals)
      if (card) applyFarCardCulling(entry.set, entry.slots, card.size)
      if (!entry.mounted) {
        entry.set.cards.forEach(c => this.layers[2].add(c.im))
        entry.mounted = true
      }
    }
  }

  /**
   * 释放全部资源：块桶/树图池（几何 dispose；材质/贴图共享不释放）+ 共享
   * exemplar/卡烘焙资源（覆盖级所有——桶已先移除，teardown 对 cover 的遍历
   * 不会再碰到它们）。
   */
  ownedGpuBuffers(): Array<THREE.BufferGeometry | THREE.InstancedMesh> {
    const output: Array<THREE.BufferGeometry | THREE.InstancedMesh> = []
    const add = (mesh: THREE.InstancedMesh | null | undefined) => {
      if (mesh) output.push(mesh.geometry, mesh)
    }
    for (const state of this.blockState)
      for (const bucket of state.buckets)
        if (bucket) {
          add(bucket.skeleton)
          bucket.cards.forEach(card => add(card.im))
        }
    for (const entry of [...this.farPools, ...this.outerPools])
      entry.set.cards.forEach(card => add(card.im))
    return output
  }
  dispose(): void {
    // 清本实例全部待泵桶任务（卸载后不再建桶）
    for (let i = bucketQueue.length - 1; i >= 0; i--) {
      if (bucketQueue[i]!.owner === this) bucketQueue.splice(i, 1)
    }
    for (let bi = 0; bi < this.blockState.length; bi++) {
      for (let tier = 0; tier < 3; tier++) {
        this.cancelBucketBuild(bi, tier)
        const st = this.blockState[bi]
        if (st.buckets[tier]) {
          this.detachBucket(bi, tier)
          st.buckets[tier] = null
          st.sig[tier] = null
        }
      }
    }
    if (this.farPools.length) {
      for (const entry of this.farPools) {
        entry.set.cards.forEach(c => this.layers[2].remove(c.im))
        entry.set.cards.forEach(c => {
          c.im.geometry.dispose()
          // t32：树图池 InstancedMesh 同样需释放 mesh 级实例 buffer（instanceMatrix）
          c.im.dispose()
          // 水平顶片使用独立的 polygon-offset 材质；共享树卡材质/贴图仍由覆盖级缓存所有。
          if (c.im.userData.ownsMaterial) {
            const materials = Array.isArray(c.im.material) ? c.im.material : [c.im.material]
            materials.forEach(material => material.dispose())
          }
        })
      }
      this.farPools = []
    }
    // 外环池同样释放（几何/实例 buffer/每桶私有材质；外环图集资产归 canopy 缓存所有）
    this.releaseOuterPools()
    this.outerRingAsset = null
    this.treeTiers = null
    // ★ P0-2：exemplar/远卡烘焙几何/材质/贴图不再由流送器释放——归覆盖级资源缓存
    // 引用计数所有（acquireSeedthreeExemplar/releaseSeedthreeExemplar 等），
    // 最后一个引用（本覆盖销毁时）在 SeedThreeRenderer 侧统一 dispose；此处只释放
    // 本流送器自建的池/桶几何（上方已做），共享资源保持存活（多 mesh 绑定时复用）。
  }

  /** 重写全部远层树图池行（用当前槽位引用；地形重采样后 y 已变但树层未变，换层增量不触发） */
  private rewriteFarPoolRows(): void {
    this.farCardViewsDirty = true
    if (!this.farPools.length) return
    for (const entry of this.farPools) {
      const updates = entry.slots.map((_, row) => ({ slot: row, visible: true }))
      updateFarCardRows(entry.set, entry.slots, updates, this.slotNormals)
      // 实例矩阵变化后同步更新池包围球，否则远层卡池仍按旧高度做视锥剔除，
      // 地形弯曲幅度较大时可能把已经贴合的新位置错误剔除。
      if (this.farCardSize) applyFarCardCulling(entry.set, entry.slots, this.farCardSize)
      if (!entry.mounted) {
        entry.set.cards.forEach(c => this.layers[2].add(c.im))
        entry.mounted = true
      }
    }
    this.prevFarVisible.fill(255)
    this.syncFarCardVisibility(this.treeTiers)
  }

  /** 远卡是未建成实体桶的代位表示；仅实际可见状态变化才上传对应池行。 */
  private syncFarCardVisibility(
    tiers: Uint8Array | null,
    indices: Iterable<number> = this.slots.keys(),
  ): void {
    if (!this.farPools.length) return
    const updatesByPool = new Map<number, Array<{ slot: number; visible: boolean }>>()
    for (const gi of indices) {
      const pi = this.farPoolOf[gi]!
      if (pi < 0) continue
      const visible = (tiers?.[gi] ?? 2) < 3 && this.geometryRefCounts[gi] === 0
      if (this.prevFarVisible[gi] === Number(visible)) continue
      this.prevFarVisible[gi] = Number(visible)
      let updates = updatesByPool.get(pi)
      if (!updates) updatesByPool.set(pi, (updates = []))
      updates.push({ slot: this.farPoolRow[gi]!, visible })
    }
    for (const [pi, updates] of updatesByPool) {
      const entry = this.farPools[pi]!
      if (!entry.mounted) {
        entry.set.cards.forEach(c => this.layers[2].add(c.im))
        entry.mounted = true
      }
      updateFarCardRows(entry.set, entry.slots, updates, this.slotNormals)
    }
  }

  /** 交接期间使用局部反查表；重复槽位沿用线性首项查找，不改变兼容行为。 */
  private geometryRowLookups(bi: number): Array<Map<number, number> | null> | undefined {
    const indicesByTier = this.blockState[bi]!.slotIndices
    if (indicesByTier.every(indices => !indices || indices.length < 64)) return undefined
    return indicesByTier.map(indices => {
      if (!indices || indices.length < 64) return null
      const rows = new Map<number, number>()
      for (let row = 0; row < indices.length; row++) {
        const gi = indices[row]!
        if (gi < 0) continue
        if (rows.has(gi)) return null
        rows.set(gi, row)
      }
      return rows
    })
  }

  /** 同株候选就绪后撤其它实体行；保留桶中其它树及保守包围体，释放仍走预算队列。 */
  private retireOtherGeometryRows(
    gi: number,
    keepTier: number,
    rowLookups?: ReadonlyArray<Map<number, number> | null>,
  ): void {
    const st = this.blockState[this.blockOf[gi]!]!
    if (!st) return
    const zero = new THREE.Matrix4().makeScale(0, 0, 0)
    for (let tier = 0; tier < st.buckets.length; tier++) {
      if (tier === keepTier) continue
      const bs = st.buckets[tier]
      const indices = st.slotIndices[tier]
      const lookup = rowLookups?.[tier]
      const row = lookup ? (lookup.get(gi) ?? -1) : (indices?.indexOf(gi) ?? -1)
      if (!bs || !indices || row < 0) continue
      const hide = (im: THREE.InstancedMesh, k: number) => {
        for (let j = 0; j < k; j++) im.setMatrixAt(row * k + j, zero)
        im.instanceMatrix.addUpdateRange(row * k * 16, k * 16)
        im.instanceMatrix.needsUpdate = true
      }
      if (bs.skeleton) hide(bs.skeleton, 1)
      for (const { im, k } of bs.cards) hide(im, k)
      indices[row] = -1
      lookup?.delete(gi)
      this.geometryRefCounts[gi]!--
      st.sig[tier] = 'masked' // 相机反向时不得把已撤行的旧桶误判为完整子集。
    }
  }

  private exemplarFor(tier: SeedthreeChunkTier): THREE.Object3D | null {
    if (tier === 0) return this.exemplars[0] ?? null
    if (tier === 1) return this.exemplars[1] ?? this.exemplars[0] ?? null
    // tier 2（无树图池时的回退几何桶）：LOD2 源
    return this.exemplars[2] ?? this.exemplars[1] ?? this.exemplars[0] ?? null
  }

  /**
   * 同步某块某层的子集桶：容量内保留批次，变化行改写；超容量先建完整候选再交接。
   * 返回是否发生实际工作（建桶，或含真实 detach 的拆侧空态；复审 单值化）：
   * sig 命中早退 = false；sig=null/缺 exemplar 的**纯记账**任务（无桶可拆）= false——
   * 不占分帧预算（跨界时大量远块空态任务不得挤占有效建桶的时间片）；
   * 空态伴随真实 detach（释放几何/实例属性/材质）= true；实体迁移尚未就绪的
   * 行仍由旧桶代位，候选提交后再逐行撤旧并回收空桶。
   */
  private syncBlockBucket(bi: number, tier: SeedthreeChunkTier, tiers: Uint8Array): boolean {
    const st = this.blockState[bi]
    const idx = this.blocks[bi].idx
    // 子集指纹（长度 + FNV 哈希；块树数 ≤ 自适应上限 → 一次遍历无分配）
    let n = 0
    let h = 0
    for (const gi of idx) {
      if (tiers[gi] === tier) {
        n++
        h = (h * 31 + gi) | 0
      }
    }
    const sig = n > 0 ? `${n}:${h}` : null
    if (st.pending[tier]?.sig !== sig) this.cancelBucketBuild(bi, tier)
    if (
      st.sig[tier] === sig &&
      !st.terrainDirty[tier] &&
      !(st.slotIndices[tier] ?? []).some(
        gi =>
          gi >= 0 &&
          tiers[gi] !== tier &&
          (tiers[gi]! >= 3 ||
            (tiers[gi]! >= 2 && (this.farPools.length > 0 || !this.allowFarGeometryFallback))),
      )
    )
      return false
    const hadBucket = st.buckets[tier] != null
    // 旧桶中正迁移到其它实体层的树，必须留到目标桶建成。
    // 将这些行带入本层候选，避免同块两层互换时双方等待造成死锁。
    const retained = (st.slotIndices[tier] ?? []).filter(
      gi =>
        gi >= 0 &&
        tiers[gi] !== tier &&
        tiers[gi]! < 3 &&
        (tiers[gi]! < 2 || (!this.farPools.length && this.allowFarGeometryFallback)),
    )
    const retainedSet = retained.length >= 64 ? new Set(retained) : null
    if (sig === null) {
      if (retained.length) {
        const rowLookups = this.geometryRowLookups(bi)
        for (const gi of st.slotIndices[tier] ?? []) {
          if (gi >= 0 && !(retainedSet?.has(gi) ?? retained.includes(gi)))
            this.retireOtherGeometryRows(gi, -1, rowLookups)
        }
        st.sig[tier] = null
        this.syncFarCardVisibility(tiers, idx)
        return false
      }
      if (hadBucket) this.detachBucket(bi, tier)
      st.buckets[tier] = null
      st.sig[tier] = null
      this.syncFarCardVisibility(tiers, idx)
      return hadBucket
    }
    // 先完整构建候选，之后同帧提交交接，避免未就绪就撤旧表示。
    const ex = this.exemplarFor(tier)
    if (!ex) return false // 缺层降级正常已处理；防御路径保留旧表示。
    let slotIndices = idx.filter(
      gi => tiers[gi] === tier || (retainedSet?.has(gi) ?? retained.includes(gi)),
    )
    const old = st.buckets[tier]
    const plan = old ? planTreeBucketRows(st.slotIndices[tier] ?? [], slotIndices) : null
    const reused =
      old &&
      !st.terrainDirty[tier] &&
      plan &&
      updateStaticTreeBucketSet(
        old,
        plan.rows.map(gi => this.slots[gi]!),
        plan.changedRows,
        plan.sourceRows,
      )
    let bs: TreeBucketSet
    let mats: THREE.Material[]
    if (reused) {
      this.cancelBucketBuild(bi, tier)
      bs = old
      mats = st.mats[tier] ?? []
      slotIndices = plan.rows
      // 旧桶仍在原层；只回收旧行记账，随后共同提交新行，材质/几何/缓冲不释放。
      for (const gi of st.slotIndices[tier] ?? []) if (gi >= 0) this.geometryRefCounts[gi]!--
    } else {
      const pending = st.pending[tier]
      if (
        pending &&
        (pending.slotIndices.length !== slotIndices.length ||
          pending.slotIndices.some((gi, row) => gi !== slotIndices[row]))
      )
        this.cancelBucketBuild(bi, tier)
      if (bucketBudgetEnabled) {
        const continuing = st.pending[tier] != null
        const candidate = st.pending[tier] ?? {
          sig: sig!,
          slotIndices,
          steps: buildStaticTreeBucketSetSteps(
            ex,
            slotIndices.map(gi => this.slots[gi]!),
            this.seed,
            { enableCanopyLighting: tier === 0 || tier === 1 },
          ),
        }
        st.pending[tier] = candidate
        let result: ReturnType<typeof candidate.steps.next>
        try {
          const started = performance.now()
          result = candidate.steps.next()
          // 同一候选在2ms目标内可连续推进，避免把1024行误当成每帧吞吐上限。
          for (
            let part = 1;
            continuing && !result.done && part < 16 && performance.now() - started < 2;
            part++
          )
            result = candidate.steps.next()
        } catch (error) {
          st.pending[tier] = null
          throw error
        }
        if (!result.done) {
          this.enqueueBucketTask(bi, tier, tiers)
          return true
        }
        st.pending[tier] = null
        bs = result.value!
      } else {
        this.cancelBucketBuild(bi, tier)
        bs = createStaticTreeBucketSet(
          ex,
          slotIndices.map(gi => this.slots[gi]!),
          this.seed,
          { enableCanopyLighting: tier === 0 || tier === 1 },
        )
      }
      // 新候选完整就绪后提交；已有降级材质在复用路径保持，不重复克隆。
      const tmp = new THREE.Group()
      if (bs.skeleton) tmp.add(bs.skeleton)
      bs.cards.forEach(c => tmp.add(c.im))
      mats = []
      try {
        degradeSeedthreeMaterials(tmp, {
          onDegraded: m => mats.push(m),
          wind: this.wind,
          enableCanopyLighting: tier === 0 || tier === 1,
        })
      } catch (error) {
        for (const mesh of [bs.skeleton, ...bs.cards.map(card => card.im)]) {
          mesh?.geometry.dispose()
          mesh?.dispose()
        }
        mats.forEach(material => material.dispose())
        throw error
      }
      if (hadBucket) this.detachBucket(bi, tier)
    }
    const rowLookups = this.geometryRowLookups(bi)
    for (const gi of slotIndices) {
      this.retireOtherGeometryRows(gi, tier, rowLookups)
      this.geometryRefCounts[gi]!++
    }
    st.slotIndices[tier] = slotIndices
    st.sig[tier] = sig
    st.mats[tier] = mats
    st.buckets[tier] = bs
    st.terrainDirty[tier] = false
    // C2：按当前场景阴影策略设置投射/接收（显式双向写，开关可逆；leaf 卡材质
    // 带 map+alphaTest → three 阴影深度通道自动做 alpha 裁切轮廓）
    this.applyTreeShadowToBucket(bs, tier)
    const g = this.layers[tier]
    if (!reused) {
      if (bs.skeleton) g.add(bs.skeleton)
      bs.cards.forEach(c => g.add(c.im))
    }
    this.syncFarCardVisibility(tiers, idx)
    // 交接撤过行的源桶需要再核对当前子集；即使相机停止也能完成回收。
    for (let otherTier = 0; otherTier < 3; otherTier++) {
      if (otherTier !== tier && st.sig[otherTier] === 'masked')
        this.enqueueBucketTask(bi, otherTier as SeedthreeChunkTier, tiers)
    }
    return true
  }

  private cancelBucketBuild(bi: number, tier: number): void {
    const st = this.blockState[bi]!
    st.pending[tier]?.steps.return(undefined)
    st.pending[tier] = null
  }

  private detachBucket(bi: number, tier: number): void {
    const st = this.blockState[bi]
    const bs = st.buckets[tier]
    if (!bs) return
    for (const gi of st.slotIndices[tier] ?? []) {
      if (gi >= 0) this.geometryRefCounts[gi]!--
    }
    st.slotIndices[tier] = null
    st.terrainDirty[tier] = false
    const g = this.layers[tier] ?? this.layers[2]
    if (bs.skeleton) g.remove(bs.skeleton)
    bs.cards.forEach(c => g.remove(c.im))
    // 块桶几何为 per-块 clone → 可释放；材质/贴图共享（exemplar / 卡烘焙）→ 不释放。
    // （性能评估）：degrade 为每个桶 mesh 新建的标准材质**非共享**——
    // 此前 detach 只释放几何，桶反复重建会持续积累材质对象（JS heap + renderer
    // program/properties 缓存），是「运行一段时间后越来越卡」的候选根因。修复：
    // 按桶记录 degrade 产物并 release；m.dispose() 只释放 program 引用，不触碰共享
    // 贴图（贴图仍属 exemplar/卡烘焙，随覆盖级生命周期统一释放）。
    bs.skeleton?.geometry.dispose()
    bs.cards.forEach(c => c.im.geometry.dispose())
    // t32（V12 泄漏修复）：必须同时释放 mesh 级实例属性 buffer——three r184 中
    // `instanceMatrix`/`instanceColor` 的 GPU buffer 只由 `instancedMesh.dispose()`
    // → `WebGLObjects.onInstancedMeshDispose` → `attributes.remove(instanceMatrix)`
    // 释放；只 dispose geometry 会遗留实例矩阵 buffer（实测跨层往返净 +2736/20 次、
    // bufferData 472.74 MB/10 次，而 VAO 平衡）。
    bs.skeleton?.dispose()
    bs.cards.forEach(c => c.im.dispose())
    st.mats[tier]?.forEach(m => m.dispose())
    st.mats[tier] = null
  }
}
