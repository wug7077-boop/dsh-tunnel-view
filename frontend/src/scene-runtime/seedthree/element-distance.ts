/**
 * 元素块空间范围（方案 §4，SeedThree 三维距离分层）——
 * 两个纯计算 + 一份缓存，供元素层流送器判断「相机到元素块所在地表的距离」：
 *
 * 1. `buildElementBlockYBounds`：源 mesh 世界空间三角形 → 每块 `{ minY, maxY } | null`。
 *    山坡 / 窄山脊 / 垂直面不能靠中心或四角采样推断整块高度（会误卸载），因此按
 *    **完整三角形**（indexed / non-indexed 均读取）把整三角形 Y 极值并入与之 XZ 相交的块；
 *    块查询走二维空间桶，避免「三角形数 × 块数」全量配对。
 * 2. `elementSpatialDistance`：水平外沿近似与高度区间距离的勾股组合；无有效范围时
 *    退回水平距离（保守，既不伪造 0 高度也不解释成隐藏）。
 * 3. `ElementTerrainBoundsCache`：初始化构建并缓存；`position` 版本 / geometry / 索引 /
 *    matrixWorld 变化才失效重建——热路径只做版本比较，不遍历地形顶点。
 *
 * 另导出 `elementScatterCircles`：块矩形 → 亚圆撒布网格（元素构建与块空间范围共用同一
 * 规则，保证「范围」覆盖实际撒布的外扩边缘，不出现两份口径）。
 */
import * as THREE from 'three'
import { terrainWorldMatrices } from '../forest/terrain'

/**
 * 亚圆撒布半径上限（m）——vendor 撒布硬上限内的块拆分粒度（原 elements.ts 局部常量，
 * 移入本模块作为「撒布范围」与「高度范围查询范围」的单一权威）。
 */
export const ELEMENT_SCATTER_RADIUS = 64

/** 元素块（XZ 空间范围；w/d 缺省回退 r×√2 方形） */
export interface ElementBlockShape {
  cx: number
  cz: number
  r: number
  w?: number
  d?: number
}

/** 块所在地表的高度区间（世界坐标 Y） */
export interface ElementYBands {
  minY: number
  maxY: number
}

/** null = 该块无有效地形范围（调用方保守回退水平判断，不解释成隐藏） */
export type ElementBlockYBounds = ElementYBands | null

/** 地形三角形来源（THREE.Mesh 结构满足；也可手工构造对象做纯计算） */
export interface TerrainTriangleSource {
  geometry: THREE.BufferGeometry
  matrixWorld: THREE.Matrix4
}

export interface ElementScatterCircle {
  cx: number
  cz: number
  r: number
}

/**
 * 块矩形 → 亚圆撒布网格（与元素构建同规则：边长 ≤ scatterRadius×2 的亚圆，
 * 每亚圆半径 = 半对角线）。元素实际撒布在各亚圆内，故「块空间范围」必须取其并集
 * 包围盒（含圆形外扩）——只用名义矩形会漏算块边缘。
 */
export function elementScatterCircles(
  block: ElementBlockShape,
  scatterRadius = ELEMENT_SCATTER_RADIUS,
): ElementScatterCircle[] {
  const safeRadius = Math.max(scatterRadius, 1)
  // 块矩形缺省回退：r = 对角线一半 → 方形边长 r×√2（partitionSlots 提供精确 w/d）
  const w = block.w && block.w > 0 ? block.w : Math.max(block.r, 0) * Math.SQRT2
  const d = block.d && block.d > 0 ? block.d : Math.max(block.r, 0) * Math.SQRT2
  if (!Number.isFinite(w) || !Number.isFinite(d)) return []
  const n = Math.max(1, Math.ceil(Math.max(w, d) / (safeRadius * 2)))
  const cw = w / n
  const cd = d / n
  const r = Math.hypot(cw, cd) / 2
  const circles: ElementScatterCircle[] = []
  for (let gz = 0; gz < n; gz++) {
    for (let gx = 0; gx < n; gx++) {
      circles.push({
        cx: block.cx - w / 2 + (gx + 0.5) * cw,
        cz: block.cz - d / 2 + (gz + 0.5) * cd,
        r,
      })
    }
  }
  return circles
}

/** 块撒布范围（亚圆并集 XZ 包围盒；无效块返回 null） */
function scatterExtent(
  block: ElementBlockShape,
  scatterRadius: number,
): { minX: number; maxX: number; minZ: number; maxZ: number } | null {
  const circles = elementScatterCircles(block, scatterRadius)
  let minX = Infinity
  let maxX = -Infinity
  let minZ = Infinity
  let maxZ = -Infinity
  for (const c of circles) {
    if (!Number.isFinite(c.cx) || !Number.isFinite(c.cz) || !Number.isFinite(c.r)) continue
    if (c.cx - c.r < minX) minX = c.cx - c.r
    if (c.cx + c.r > maxX) maxX = c.cx + c.r
    if (c.cz - c.r < minZ) minZ = c.cz - c.r
    if (c.cz + c.r > maxZ) maxZ = c.cz + c.r
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minZ) || maxX < minX || maxZ < minZ) return null
  return { minX, maxX, minZ, maxZ }
}

/** 二维格键（与地形网格同惯例；仅在地形变化时构建/查询，不在每帧热路径） */
function cellKey(cellX: number, cellZ: number): string {
  return `${cellX},${cellZ}`
}

/**
 * 构建每块的所在地表高度范围：
 * - indexed / non-indexed 几何均读取**完整三角形**并转换到世界坐标（与相机、放置槽位同系）；
 * - 以三角形 XZ 包围矩形查询重叠块，把**整三角形** Y 极值并入（允许保守扩大，
 *   不得漏掉跨块三角形——块内没有顶点也必须命中）；
 * - 块查询走二维空间桶（格长 = 最大块范围），不做三角形数 × 块数全量配对；
 * - 无重叠三角形 / 空几何 / 顶点非有限 → 该块返回 null（调用方回退水平判断）。
 */
export function buildElementBlockYBounds(
  source: TerrainTriangleSource,
  blocks: readonly ElementBlockShape[],
  opts: { scatterRadius?: number; deform?: (p: THREE.Vector3) => void; revision?: number } = {},
): ElementBlockYBounds[] {
  const out: ElementBlockYBounds[] = blocks.map(() => null)
  if (blocks.length === 0) return out
  const position = source.geometry.getAttribute('position')
  if (!position || position.count === 0) return out
  const index = source.geometry.index
  const triangleCount = index ? Math.floor(index.count / 3) : Math.floor(position.count / 3)
  if (triangleCount <= 0) return out

  const scatterRadius = opts.scatterRadius ?? ELEMENT_SCATTER_RADIUS
  // ① 块撒布范围（含 subCircles 圆形外扩）+ 二维空间桶
  const extents: Array<{ minX: number; maxX: number; minZ: number; maxZ: number } | null> =
    blocks.map(b => scatterExtent(b, scatterRadius))
  let cellSize = 1
  for (const e of extents) {
    if (!e) continue
    cellSize = Math.max(cellSize, e.maxX - e.minX, e.maxZ - e.minZ)
  }
  const bucket = new Map<string, number[]>()
  const cellOf = (v: number): number => Math.floor(v / cellSize)
  for (let bi = 0; bi < extents.length; bi++) {
    const e = extents[bi]
    if (!e) continue
    for (let ix = cellOf(e.minX); ix <= cellOf(e.maxX); ix++) {
      for (let iz = cellOf(e.minZ); iz <= cellOf(e.maxZ); iz++) {
        const key = cellKey(ix, iz)
        const arr = bucket.get(key)
        if (arr) arr.push(bi)
        else bucket.set(key, [bi])
      }
    }
  }
  if (bucket.size === 0) return out

  // ② 逐三角形：世界坐标 → XZ 包围矩形 → 重叠块并入 Y 极值
  const visited = new Int32Array(blocks.length).fill(-1) // 同一三角形重复命中块只算一次
  const a = new THREE.Vector3()
  const b = new THREE.Vector3()
  const c = new THREE.Vector3()
  for (const matrix of terrainWorldMatrices(source)) {
    visited.fill(-1)
    for (let t = 0; t < triangleCount; t++) {
      const offset = t * 3
      const ia = index ? index.getX(offset) : offset
      const ib = index ? index.getX(offset + 1) : offset + 1
      const ic = index ? index.getX(offset + 2) : offset + 2
      a.fromBufferAttribute(position, ia).applyMatrix4(matrix)
      b.fromBufferAttribute(position, ib).applyMatrix4(matrix)
      c.fromBufferAttribute(position, ic).applyMatrix4(matrix)
      opts.deform?.(a)
      opts.deform?.(b)
      opts.deform?.(c)
      // 几何损坏（NaN/Inf）→ 跳过该三角形，不产出伪造高度
      if (
        !Number.isFinite(a.x) ||
        !Number.isFinite(a.y) ||
        !Number.isFinite(a.z) ||
        !Number.isFinite(b.x) ||
        !Number.isFinite(b.y) ||
        !Number.isFinite(b.z) ||
        !Number.isFinite(c.x) ||
        !Number.isFinite(c.y) ||
        !Number.isFinite(c.z)
      ) {
        continue
      }
      const triMinX = Math.min(a.x, b.x, c.x)
      const triMaxX = Math.max(a.x, b.x, c.x)
      const triMinZ = Math.min(a.z, b.z, c.z)
      const triMaxZ = Math.max(a.z, b.z, c.z)
      const triMinY = Math.min(a.y, b.y, c.y)
      const triMaxY = Math.max(a.y, b.y, c.y)
      for (let ix = cellOf(triMinX); ix <= cellOf(triMaxX); ix++) {
        for (let iz = cellOf(triMinZ); iz <= cellOf(triMaxZ); iz++) {
          const candidates = bucket.get(cellKey(ix, iz))
          if (!candidates) continue
          for (const bi of candidates) {
            if (visited[bi] === t) continue
            visited[bi] = t
            const e = extents[bi]
            if (!e) continue
            // 精确 AABB 相交（同格内仍需过滤；包围矩形相交即保守并入）
            if (triMaxX < e.minX || triMinX > e.maxX || triMaxZ < e.minZ || triMinZ > e.maxZ) {
              continue
            }
            const cur = out[bi]
            if (!cur) out[bi] = { minY: triMinY, maxY: triMaxY }
            else {
              if (triMinY < cur.minY) cur.minY = triMinY
              if (triMaxY > cur.maxY) cur.maxY = triMaxY
            }
          }
        }
      }
    }
  }
  return out
}

/**
 * 相机到元素块保守空间范围的距离：
 * 水平分量沿用既有外沿近似（中心距 − 块半径，钳位 ≥ 0）；有高度区间时叠加
 * 「相机到区间最近边界的垂直距离」，勾股组合。无区间（null）时退回水平值。
 */
export function elementSpatialDistance(
  cam: { x: number; y: number; z: number },
  block: { cx: number; cz: number; r: number },
  bounds: ElementYBands | null,
): number {
  const horizontal = Math.max(
    0,
    Math.hypot(block.cx - cam.x, block.cz - cam.z) - Math.max(block.r, 0),
  )
  if (!bounds) return horizontal
  const vertical = Math.max(bounds.minY - cam.y, 0, cam.y - bounds.maxY)
  return Math.hypot(horizontal, vertical)
}

/**
 * 块高度范围缓存（每份植被覆盖一份）：
 * 构造后首次 `refresh` 构建；此后仅当 `position` 属性版本 / position 属性对象 /
 * 索引对象 / geometry 对象 / matrixWorld / 块数组 / 撒布粒度变化时才重建。
 * 热路径只有若干引用比较与 16 次数值比较，不读几何、不分配。
 */
export class ElementTerrainBoundsCache {
  private sourceGeometry: THREE.BufferGeometry | null = null
  private positionRef: THREE.BufferAttribute | THREE.InterleavedBufferAttribute | null = null
  private positionVersion = -1
  private indexRef: THREE.BufferAttribute | null = null
  private matrixWorld: number[] = []
  private blocksRef: readonly ElementBlockShape[] | null = null
  private revision?: number
  private scatterRadius = -1
  private value: readonly ElementBlockYBounds[] = []
  private rebuildCountValue = 0
  private withoutBoundsValue = 0

  /**
   * 版本比较 + 按需重建。
   * @returns true = 本次发生了重建（调用方需按新范围重算可见状态）
   */
  refresh(
    source: TerrainTriangleSource | null,
    blocks: readonly ElementBlockShape[],
    opts: { scatterRadius?: number; deform?: (p: THREE.Vector3) => void; revision?: number } = {},
  ): boolean {
    const radius = opts.scatterRadius ?? ELEMENT_SCATTER_RADIUS
    if (!source) {
      // 无地形源（旧路径）：不构建、不计数为「采样失败」；清签名以便后续接入时重建
      this.sourceGeometry = null
      this.positionRef = null
      this.blocksRef = null
      this.matrixWorld = []
      this.value = []
      this.withoutBoundsValue = 0
      return false
    }
    const geometry = source.geometry
    const position = geometry.getAttribute('position') ?? null
    const version =
      position && (position as THREE.BufferAttribute).version !== undefined
        ? (position as THREE.BufferAttribute).version
        : -1
    if (
      this.sourceGeometry === geometry &&
      this.positionRef === position &&
      this.positionVersion === version &&
      this.indexRef === geometry.index &&
      this.blocksRef === blocks &&
      this.scatterRadius === radius &&
      this.revision === opts.revision &&
      this.matrixWorldMatches(source.matrixWorld)
    ) {
      return false
    }
    this.sourceGeometry = geometry
    this.positionRef = position
    this.positionVersion = version
    this.indexRef = geometry.index
    this.blocksRef = blocks
    this.revision = opts.revision
    this.scatterRadius = radius
    const m = source.matrixWorld.elements
    this.matrixWorld = [
      m[0]!,
      m[1]!,
      m[2]!,
      m[3]!,
      m[4]!,
      m[5]!,
      m[6]!,
      m[7]!,
      m[8]!,
      m[9]!,
      m[10]!,
      m[11]!,
      m[12]!,
      m[13]!,
      m[14]!,
      m[15]!,
    ]
    this.value = buildElementBlockYBounds(source, blocks, opts)
    let missing = 0
    for (const b of this.value) if (!b) missing++
    this.withoutBoundsValue = missing
    this.rebuildCountValue++
    return true
  }

  /** 最近一次构建的块高度范围（与 blocks 同序；未构建时为空数组） */
  get bounds(): readonly ElementBlockYBounds[] {
    return this.value
  }

  /** 累计重建次数（调试：热路径重复遍历顶点应保持 1） */
  get rebuildCount(): number {
    return this.rebuildCountValue
  }

  /** 当前无有效范围（将回退水平判断）的块数（调试计数） */
  get withoutBoundsCount(): number {
    return this.withoutBoundsValue
  }

  private matrixWorldMatches(m: THREE.Matrix4): boolean {
    const w = this.matrixWorld
    if (w.length !== 16) return false
    const e = m.elements
    for (let i = 0; i < 16; i++) if (w[i] !== e[i]) return false
    return true
  }
}
