/**
 * SeedThree M4-B 树下接触遮蔽（树地同色 §3.1 / 方案 AC-4.5～4.6、AC-4.9）：
 * 以「世界锚定共享场」近似柔和树下受体遮蔽——**不宣称逐叶真实树影**。
 *
 * - 场 = 一张世界空间 DataTexture（默认 512² RGBA8 ≈1MiB 常驻上限，LinearFilter、无 mip、
 *   ClampToEdge），覆盖「已配置受体 Mesh」世界包围盒并集（XZ）+margin。遮蔽数据按世界区域
 *   一张共享场、不按 Mesh 裁剪 ⇒ 树位贴边 / 加载顺序交换 / 单块重载都不产生矩形截断
 *   （AC-4.5：跨已配置 Mesh 边界连续；未配置邻块本来不会被注入协调材质，resolver 保证）；
 * - 每输出格：R=最近树归一距离比 min_j(distXZ_j / radius_j)（0..1，radius=冠幅×0.5×槽位
 *   缩放）、G/B=主导树（该格归一距离比最小者）的树基/冠顶 Y 归一；无树格 R=1（不遮蔽）；
 * - 烘焙 CPU 纯函数 + 状态机分离（无 WebGL 可测）；树按粗网格分桶 + 3×3 邻域查询，
 *   512² 单次烘焙 ≤50ms 量级（桶尺寸 ≥ 最大冠半径 ⇒ 3×3 邻域恰覆盖全部有效贡献；
 *   visited 戳去重防大桶重复遍历）；
 * - 与 GLSL 严格同式（M4-A 教训）：`smoothRange`/占位公式/高度门/朝向门在 CPU 参考纯函数
 *   `contactShadeFactor` 与 surface-coordination.ts 注入的 GLSL 逐式对应，测试钉死端点；
 * - 参数 strength/radiusScale/softness **不进指纹**（结构性输入只有树位/受体/冠幅），
 *   只经材质 uniform 立即生效——改参不重烘、不重建程序；
 * - 生命周期（AC-4.9）：retain 引用计数（同预设多 Mesh 绑定共享一份场），输入结构变化
 *   → 防抖 200ms 重烘、version 单调递增、微任务发布 + 烘焙代次守卫 ⇒ **晚到旧代结果
 *   不得写回**；最后一个引用释放才删条目并 dispose 纹理（20 次循环资源回基线）。
 */
import * as THREE from 'three'

/** 场纹理默认边长（RGBA8 ⇒ 512² = 1MiB 常驻上限；测试可传小尺寸）。 */
export const SURFACE_CONTACT_FIELD_SIZE_DEFAULT = 512

/** 防抖窗口（ms）：树分布/受体集合结构变化到重烘的最小间隔（AC-4.9）。 */
export const SURFACE_CONTACT_DEBOUNCE_MS = 200

/** 高度门过渡带（米）：band = CONTACT_BAND_BASE + CONTACT_BAND_GAIN × softness。
 *  量纲：米（世界 Y）——树基下方与冠顶上方各留该宽度的平滑过渡，softness(0..1) 拉伸。 */
export const CONTACT_BAND_BASE = 0.5
export const CONTACT_BAND_GAIN = 3.5
/** 占位压暗指数：occ^exp，exp = mix(CONTACT_OCC_EXP_HARD, CONTACT_OCC_EXP_SOFT, softness)
 *  （softness=0 收紧为 exp=2，softness=1 放缓为 exp=0.5）。 */
export const CONTACT_OCC_EXP_HARD = 2
export const CONTACT_OCC_EXP_SOFT = 0.5
/** 朝向门 smoothstep 上界（几何法线 y）：mix(UP_SOFT_FLAT, UP_SOFT_WIDE, softness)
 *  —— softness 越大过渡越宽（更陡的受体面也开始参与）。 */
export const CONTACT_UP_SOFT_FLAT = 0.3
export const CONTACT_UP_SOFT_WIDE = 0.08

/** 单树摘要（世界空间，米）：radius=冠幅半径（已乘槽位缩放）、topY=冠顶世界 Y。 */
export interface ContactTreeSummary {
  x: number
  y: number
  z: number
  radius: number
  topY: number
}

/** 受体世界包围盒（只读 Mesh 取盒；不持有材质/几何所有权）。 */
export interface ContactReceiverBox {
  minX: number
  maxX: number
  minZ: number
  maxZ: number
  minY: number
  maxY: number
}

/** 场区域记录：世界 XZ 原点/尺寸（米）+ 受体 Y 范围（G/B 归一基准）。 */
export interface SurfaceContactRegion {
  originXZ: [number, number]
  size: [number, number]
  minY: number
  maxY: number
}

/** 烘焙结果（纯数据；DataTexture 由状态机包装，便于无 WebGL 测试）。 */
export interface ContactBakeResult {
  data: Uint8Array
  /** 正方形纹理边长（texel 数）。 */
  size: number
  region: SurfaceContactRegion
  /**
   * 欠采样标记：texel 世界尺寸 > 2×最大冠半径（冠小于半格，共享场的空间分辨率
   * 不足以表达单冠衰减）⇒ 诊断条目置 true 并 console.warn 一次（去重）。
   */
  undersampled: boolean
}

/** 单预设接触场条目；reason != null ⇒ 退化为不遮蔽（texture/region 为 null，不占资源）。 */
export interface SurfaceContactField {
  texture: THREE.DataTexture | null
  region: SurfaceContactRegion | null
  /** 单调递增发布版本（烘焙内容变化才递增；参数变化不经过本模块）。 */
  version: number
  /** null=正常；'trees-disabled' | 'no-slots' | 'no-receivers' 供诊断面板/排障读取。 */
  reason: 'trees-disabled' | 'no-slots' | 'no-receivers' | null
}

/** retain 输入（接线方摘要形态）：树位（槽位矩阵或已摘要坐标）+ 冠幅基准 + 受体 Mesh。 */
export interface SurfaceContactFieldInput {
  /** 世界树根：槽位 Matrix4（读世界平移 elements[12..14] + 均匀缩放）或 {x,y,z}（缩放按 1）。 */
  positions: ReadonlyArray<THREE.Matrix4 | { x: number; y: number; z: number }>
  /** 树层是否启用（false ⇒ 本输入无树贡献；同预设全部 false ⇒ reason='trees-disabled'）。 */
  treesEnabled: boolean
  /** 世界冠半径基准（米，未乘槽位缩放；来源：exemplar 画幅 getTreeCardLayout().frameSize×0.5）。 */
  crownRadius: number
  /** 冠顶高基准（米，树根本地系；逐树冠顶 = 根 y + crownHeight × 槽位缩放）。 */
  crownHeight: number
  /** 受体 Mesh（只取世界包围盒；同预设多绑定在模块内合并为区域并集）。 */
  receivers: ReadonlyArray<THREE.Mesh>
}

/** 接触遮蔽参数（与配置契约 contact.strength/radiusScale/softness 一致；只进 uniform）。 */
export interface ContactShadeParams {
  strength: number
  radiusScale: number
  softness: number
}

/** CPU 参考着色因子（与 GLSL 注入体严格同式）：direct/indirect 为乘法因子（1=不变）。 */
export interface ContactShadeFactor {
  occ: number
  gate: number
  directFactor: number
  indirectFactor: number
}

/** GLSL smoothstep 同式（含 1e-5 分母保护，两端与注入体逐式一致）。 */
export function smoothRange(e0: number, e1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - e0) / Math.max(e1 - e0, 1e-5)))
  return t * t * (3 - 2 * t)
}

/**
 * 树位摘要（纯函数）：槽位矩阵读世界平移与均匀缩放（generateSlotsPoisson 以 setScalar
 * 生成；缩放取基向量长度，非有限回退 1）；坐标摘要形态缩放按 1。radius/topY ≤0 的
 * 无效冠幅树被剔除（其归一距离比为无穷，等价不贡献）。
 */
export function summarizeContactTrees(
  positions: ReadonlyArray<THREE.Matrix4 | { x: number; y: number; z: number }>,
  crownRadius: number,
  crownHeight: number,
): ContactTreeSummary[] {
  const out: ContactTreeSummary[] = []
  const radiusBase = Number.isFinite(crownRadius) ? Math.max(crownRadius, 0) : 0
  const heightBase = Number.isFinite(crownHeight) ? Math.max(crownHeight, 0) : 0
  for (const p of positions) {
    if ((p as THREE.Matrix4).isMatrix4 === true) {
      const e = (p as THREE.Matrix4).elements
      let scale = Math.hypot(e[0]!, e[1]!, e[2]!)
      if (!Number.isFinite(scale) || scale <= 0) scale = 1
      const radius = radiusBase * scale
      if (radius <= 0) continue
      out.push({ x: e[12]!, y: e[13]!, z: e[14]!, radius, topY: e[13]! + heightBase * scale })
    } else {
      const c = p as { x: number; y: number; z: number }
      if (radiusBase <= 0) continue
      out.push({ x: c.x, y: c.y, z: c.z, radius: radiusBase, topY: c.y + heightBase })
    }
  }
  return out
}

/** 受体世界包围盒摘要（纯函数侧只读；空盒/退化盒跳过）。 */
export function summarizeReceiverBoxes(meshes: ReadonlyArray<THREE.Mesh>): ContactReceiverBox[] {
  const out: ContactReceiverBox[] = []
  const box = new THREE.Box3()
  for (const mesh of meshes) {
    try {
      mesh.updateWorldMatrix(true, true)
      box.setFromObject(mesh)
    } catch {
      continue
    }
    if (box.isEmpty()) continue
    if (
      !Number.isFinite(box.min.x) ||
      !Number.isFinite(box.min.z) ||
      !Number.isFinite(box.min.y) ||
      !Number.isFinite(box.max.x) ||
      !Number.isFinite(box.max.z) ||
      !Number.isFinite(box.max.y)
    )
      continue
    out.push({
      minX: box.min.x,
      maxX: box.max.x,
      minZ: box.min.z,
      maxZ: box.max.z,
      minY: box.min.y,
      maxY: box.max.y,
    })
  }
  return out
}

/**
 * 烘焙接触场（CPU 纯函数，无 WebGL）：
 * - 区域 = 受体盒并集（XZ）+ margin（缺省 = 最大冠半径，让贴边树冠完整衰减在场内）；
 * - 树按粗网格分桶（桶尺寸 ≥ 最大冠半径 ⇒ 查询点 3×3 邻域恰覆盖全部 ratio≤1 的树；
 *   桶上限 extent/128 防大桶 × 逐格重复遍历，visited 戳去重）；
 * - R=min 归一距离比（clamp 0..1，无树格=1）；G/B=主导树（该格比值最小者，并列取先）
 *   树基/冠顶 Y 相对区域 minY/Y 跨度归一。
 */
export function bakeContactField(opts: {
  trees: ReadonlyArray<ContactTreeSummary>
  receivers: ReadonlyArray<ContactReceiverBox>
  /** 纹理边长（texel）；缺省 SURFACE_CONTACT_FIELD_SIZE_DEFAULT。 */
  size?: number
  /** 区域外扩（米）；缺省 = 最大冠半径。 */
  margin?: number
}): ContactBakeResult | null {
  const receivers = opts.receivers
  if (!receivers.length) return null
  let minX = Infinity
  let maxX = -Infinity
  let minZ = Infinity
  let maxZ = -Infinity
  let minY = Infinity
  let maxY = -Infinity
  for (const b of receivers) {
    if (b.minX < minX) minX = b.minX
    if (b.maxX > maxX) maxX = b.maxX
    if (b.minZ < minZ) minZ = b.minZ
    if (b.maxZ > maxZ) maxZ = b.maxZ
    if (b.minY < minY) minY = b.minY
    if (b.maxY > maxY) maxY = b.maxY
  }
  let maxRadius = 0
  for (const t of opts.trees) if (t.radius > maxRadius) maxRadius = t.radius
  const margin = opts.margin ?? maxRadius
  minX -= margin
  minZ -= margin
  maxX += margin
  maxZ += margin
  const sizeX = Math.max(maxX - minX, 1e-3)
  const sizeZ = Math.max(maxZ - minZ, 1e-3)
  const hRange = Math.max(maxY - minY, 1e-3)
  const region: SurfaceContactRegion = {
    originXZ: [minX, minZ],
    size: [sizeX, sizeZ],
    minY,
    maxY,
  }
  const trees = opts.trees
  const size = Math.max(4, Math.round(opts.size ?? SURFACE_CONTACT_FIELD_SIZE_DEFAULT))
  // 欠采样：texel 世界尺寸 > 2×最大冠半径 ⇒ 冠小于半格，场分辨率不足以表达单冠衰减
  // （无树/冠半径退化时不判欠采样——无空间结构可欠采样）。
  const undersampled =
    trees.length > 0 && maxRadius > 0 && Math.max(sizeX, sizeZ) / size > maxRadius * 2
  const data = new Uint8Array(size * size * 4)
  if (!trees.length) {
    // 无树格 R=1（255）：占位压暗为 0，G/B 无意义置 0。
    for (let o = 0; o < data.length; o += 4) {
      data[o] = 255
      data[o + 3] = 255
    }
    return { data, size, region, undersampled: false }
  }
  // ── 树分桶：桶尺寸 = max(最大冠半径, 区域跨度/128)（≥冠半径 ⇒ 3×3 邻域覆盖全部贡献）──
  let tMinX = Infinity
  let tMaxX = -Infinity
  let tMinZ = Infinity
  let tMaxZ = -Infinity
  for (const t of trees) {
    if (t.x < tMinX) tMinX = t.x
    if (t.x > tMaxX) tMaxX = t.x
    if (t.z < tMinZ) tMinZ = t.z
    if (t.z > tMaxZ) tMaxZ = t.z
  }
  const bucket = Math.max(maxRadius, Math.max(tMaxX - tMinX, tMaxZ - tMinZ, 1e-3) / 128, 1e-3)
  const cols = Math.max(1, Math.ceil((tMaxX - tMinX) / bucket) + 1)
  const rows = Math.max(1, Math.ceil((tMaxZ - tMinZ) / bucket) + 1)
  const bucketOf = (x: number, z: number): [number, number] => [
    Math.min(cols - 1, Math.max(0, Math.floor((x - tMinX) / bucket))),
    Math.min(rows - 1, Math.max(0, Math.floor((z - tMinZ) / bucket))),
  ]
  const bucketLists = new Map<number, number[]>()
  trees.forEach((t, i) => {
    const [gx, gz] = bucketOf(t.x, t.z)
    const key = gz * cols + gx
    const list = bucketLists.get(key)
    if (list) list.push(i)
    else bucketLists.set(key, [i])
  })
  const visited = new Int32Array(cols * rows)
  const cellW = sizeX / size
  const cellH = sizeZ / size
  for (let j = 0; j < size; j++) {
    const pz = minZ + (j + 0.5) * cellH
    for (let i = 0; i < size; i++) {
      const px = minX + (i + 0.5) * cellW
      const [cgx, cgz] = bucketOf(px, pz)
      const qid = j * size + i + 1
      let best = Infinity
      let bestTree = -1
      for (let dz = -1; dz <= 1; dz++) {
        const gz = cgz + dz
        if (gz < 0 || gz >= rows) continue
        for (let dx = -1; dx <= 1; dx++) {
          const gx = cgx + dx
          if (gx < 0 || gx >= cols) continue
          const key = gz * cols + gx
          if (visited[key] === qid) continue
          visited[key] = qid
          const list = bucketLists.get(key)
          if (!list) continue
          for (const ti of list) {
            const t = trees[ti]!
            const ddx = px - t.x
            const ddz = pz - t.z
            const ratio = Math.sqrt(ddx * ddx + ddz * ddz) / t.radius
            if (ratio < best) {
              best = ratio
              bestTree = ti
            }
          }
        }
      }
      const o = (j * size + i) * 4
      data[o + 3] = 255
      if (bestTree < 0) {
        data[o] = 255 // 无树格 R=1（邻域外只有 ratio>1 的树，clamp 后等价）
      } else {
        const t = trees[bestTree]!
        const r = best < 0 ? 0 : best > 1 ? 1 : best
        data[o] = Math.round(r * 255)
        const gN = (t.y - minY) / hRange
        const bN = (t.topY - minY) / hRange
        data[o + 1] = Math.round((gN < 0 ? 0 : gN > 1 ? 1 : gN) * 255)
        data[o + 2] = Math.round((bN < 0 ? 0 : bN > 1 ? 1 : bN) * 255)
      }
    }
  }
  return { data, size, region, undersampled }
}

/**
 * 场采样（CPU 参考，与 GPU 双线性 + ClampToEdge 严格同式）：
 * GPU 上 uv=(x-ox)/sx，texel 坐标 = uv×N − 0.5（texel i 中心在 (i+0.5)/N）；
 * 行序 = 数据第 0 行在 v=0（DataTexture flipY=false）= minZ 侧。
 */
export function sampleContactField(
  res: ContactBakeResult,
  x: number,
  z: number,
): { r: number; g: number; b: number } {
  const n = res.size
  const fx = ((x - res.region.originXZ[0]) / res.region.size[0]) * n - 0.5
  const fz = ((z - res.region.originXZ[1]) / res.region.size[1]) * n - 0.5
  const x0 = Math.floor(fx)
  const z0 = Math.floor(fz)
  const tx = fx - x0
  const tz = fz - z0
  const clampi = (v: number) => Math.min(n - 1, Math.max(0, v))
  const ix0 = clampi(x0)
  const ix1 = clampi(x0 + 1)
  const iz0 = clampi(z0)
  const iz1 = clampi(z0 + 1)
  const read = (ix: number, iz: number, ch: number) => res.data[(iz * n + ix) * 4 + ch]! / 255
  const ch = (c: number) => {
    const a = read(ix0, iz0, c)
    const b = read(ix1, iz0, c)
    const cc = read(ix0, iz1, c)
    const d = read(ix1, iz1, c)
    const top = a + (b - a) * tx
    const bottom = cc + (d - cc) * tx
    return top + (bottom - top) * tz
  }
  return { r: ch(0), g: ch(1), b: ch(2) }
}

/**
 * 接触遮蔽 CPU 参考纯函数（与 surface-coordination.ts 注入的 GLSL **严格同式**，
 * 测试钉死端点——M4-A 教训）：
 * - `t = clamp(R / radiusScale)` → `occ = 1 − smoothstep(0,1,t)` → `pow(occ, mix(2, 0.5, softness))`；
 * - 高度门：树基下方 band 米内淡入、冠顶上方 band 米内淡出（band = 0.5 + 3.5×softness，米）；
 *   同 XZ 上下分层中冠顶上方的受体 gate→0，不受影（AC-4.6）；
 * - 朝向门：世界几何法线 y（dFdx/dFdy 同款）smoothstep(0, mix(0.3, 0.08, softness), ny)；
 * - 直射/间接分开乘：直射系数 0.5×strength×gate（真实阴影处直射本就 ≈0，限制重复压暗）、
 *   间接系数 strength×gate（方案 §3.1「接触项在已被主光遮挡处限制重复压暗」）。
 */
export function contactShadeFactor(
  sample: { r: number; g: number; b: number },
  region: SurfaceContactRegion,
  fragY: number,
  geomNormalY: number,
  params: ContactShadeParams,
): ContactShadeFactor {
  const hRange = Math.max(region.maxY - region.minY, 1e-3)
  const baseY = region.minY + sample.g * hRange
  const topY = region.minY + sample.b * hRange
  const t = Math.min(1, Math.max(0, sample.r / Math.max(params.radiusScale, 1e-4)))
  let occ = 1 - smoothRange(0, 1, t)
  const occExp =
    CONTACT_OCC_EXP_HARD + (CONTACT_OCC_EXP_SOFT - CONTACT_OCC_EXP_HARD) * params.softness
  occ = Math.pow(occ, occExp)
  const band = CONTACT_BAND_BASE + CONTACT_BAND_GAIN * params.softness
  const hGate =
    smoothRange(baseY - band, baseY, fragY) * (1 - smoothRange(topY, topY + band, fragY))
  const upSoft =
    CONTACT_UP_SOFT_FLAT + (CONTACT_UP_SOFT_WIDE - CONTACT_UP_SOFT_FLAT) * params.softness
  const upGate = smoothRange(0, upSoft, geomNormalY)
  const gate = hGate * upGate
  const kDirect = 0.5 * params.strength * gate
  const kIndirect = params.strength * gate
  return {
    occ,
    gate,
    directFactor: 1 + (occ - 1) * kDirect,
    indirectFactor: 1 + (occ - 1) * kIndirect,
  }
}

// ── 每预设状态机（retain 引用计数 + 指纹 diff + 防抖重烘 + 微任务发布代次守卫） ──

interface NormalizedRetainerInput {
  trees: ContactTreeSummary[]
  boxes: ContactReceiverBox[]
  treesEnabled: boolean
}

interface PresetContactState {
  retainers: Map<number, NormalizedRetainerInput>
  entry: SurfaceContactField | null
  /** 最近一次发布内容的结构指纹（相同则跳过重烘；参数不进指纹）。 */
  bakedFp: string | null
  timer: ReturnType<typeof setTimeout> | null
  /** 烘焙代次：每次烘焙递增；微任务发布前比对，晚到旧代丢弃。 */
  bakeSeq: number
  lastBakeMs: number | null
  lastTreeCount: number
  lastUndersampled: boolean
}

const presets = new Map<string, PresetContactState>()
const listeners = new Set<(presetId: string) => void>()
let versionCounter = 0
let retainerSeq = 0
/** 欠采样告警去重（模块级一次；诊断条目仍每次烘焙如实刷新）。 */
let undersampledWarned = false

/**
 * 合并全部 retainer 输入：树按注册顺序拼接、受体盒拼接。
 * 「与加载顺序无关」的成立方式不同——受体由**并集**天然保证；树序列由指纹
 * **排序**保证（fingerprintOf，多重集相等即同指纹）。
 */
function mergeInputs(st: PresetContactState): {
  trees: ContactTreeSummary[]
  boxes: ContactReceiverBox[]
  treesEnabled: boolean
} {
  const trees: ContactTreeSummary[] = []
  const boxes: ContactReceiverBox[] = []
  let treesEnabled = false
  for (const r of st.retainers.values()) {
    trees.push(...r.trees)
    boxes.push(...r.boxes)
    if (r.treesEnabled) treesEnabled = true
  }
  return { trees, boxes, treesEnabled }
}

/** 确定性退化原因（顺序：树关 > 无槽位 > 无受体）。 */
function reasonOf(merged: { trees: unknown[]; boxes: unknown[]; treesEnabled: boolean }) {
  if (!merged.treesEnabled) return 'trees-disabled' as const
  if (!merged.trees.length) return 'no-slots' as const
  if (!merged.boxes.length) return 'no-receivers' as const
  return null
}

/** 结构指纹：树位/冠幅/受体盒 0.01m 量化 + 树层开关；**不含 strength/radiusScale/softness**。 */
function fingerprintOf(merged: {
  trees: ContactTreeSummary[]
  boxes: ContactReceiverBox[]
  treesEnabled: boolean
}): string {
  const q = (v: number) => Math.round(v * 100) / 100
  let minX = Infinity
  let maxX = -Infinity
  let minZ = Infinity
  let maxZ = -Infinity
  for (const b of merged.boxes) {
    if (b.minX < minX) minX = b.minX
    if (b.maxX > maxX) maxX = b.maxX
    if (b.minZ < minZ) minZ = b.minZ
    if (b.maxZ > maxZ) maxZ = b.maxZ
  }
  const box = merged.boxes.length ? `${q(minX)},${q(maxX)},${q(minZ)},${q(maxZ)}` : 'none'
  // 树序列按量化坐标字符串**排序后**拼接：多重集相等 ⇒ 指纹相同（加载顺序交换、
  // 重扫乱序不误判重烘）；受体部分本就是并集盒，天然与顺序无关。
  const treePart = merged.trees
    .map(t => `${q(t.x)},${q(t.z)},${q(t.y)},${q(t.radius)},${q(t.topY)}`)
    .sort()
    .join(';')
  return `e${merged.treesEnabled ? 1 : 0}|n${merged.trees.length}|b${box}|t${treePart}`
}

/** 诊断句柄（浏览器侧即 window.__SEEDTHREE_SURFACE_CONTACT__；globalThis 覆盖测试环境）。 */
interface SurfaceContactDebugEntry {
  version: number
  region: SurfaceContactRegion | null
  treeCount: number
  lastBakeMs: number | null
  reason: string | null
  textureSize: number | null
  /** 欠采样（texel > 2×最大冠半径，场分辨率不足以表达单冠衰减）。 */
  undersampled: boolean
}

function debugHandle(): Record<string, SurfaceContactDebugEntry> {
  const g = globalThis as unknown as Record<string, unknown>
  return (g.__SEEDTHREE_SURFACE_CONTACT__ ??= {}) as Record<string, SurfaceContactDebugEntry>
}

function writeDebug(presetId: string, st: PresetContactState): void {
  debugHandle()[presetId] = {
    version: st.entry?.version ?? 0,
    region: st.entry?.region ?? null,
    treeCount: st.lastTreeCount,
    lastBakeMs: st.lastBakeMs,
    reason: st.entry?.reason ?? null,
    textureSize: st.entry?.texture ? st.entry.texture.image.width : null,
    undersampled: st.lastUndersampled,
  }
}

/** 发布新条目：先换 entry、再通知（材质原地刷 uniform），最后 dispose 被替换的旧纹理。 */
function publishField(presetId: string, st: PresetContactState, field: SurfaceContactField): void {
  const prev = st.entry
  st.entry = field
  writeDebug(presetId, st)
  for (const fn of listeners) fn(presetId)
  if (prev?.texture && prev.texture !== field.texture) prev.texture.dispose()
}

/** 结构变化 → 防抖重烘（可取消：释放全清 / 新调度覆盖旧定时器；发布经代次守卫）。 */
function scheduleUpdate(presetId: string): void {
  const st = presets.get(presetId)
  if (!st) return
  if (st.timer !== null) clearTimeout(st.timer)
  st.timer = setTimeout(() => {
    st.timer = null
    const merged = mergeInputs(st)
    const fp = fingerprintOf(merged)
    if (st.bakedFp === fp) return // 内容未变（如加载顺序交换/重扫）→ 不重烘
    const seq = ++st.bakeSeq
    const t0 = performance.now()
    const reason = reasonOf(merged)
    let texture: THREE.DataTexture | null = null
    let region: SurfaceContactRegion | null = null
    let undersampled = false
    if (!reason) {
      const res = bakeContactField({ trees: merged.trees, receivers: merged.boxes })
      if (res) {
        // 512² RGBA8 ≈1MiB 常驻（上限内）；LinearFilter 平滑 + 无 mip + ClampToEdge。
        texture = new THREE.DataTexture(
          res.data,
          res.size,
          res.size,
          THREE.RGBAFormat,
          THREE.UnsignedByteType,
        )
        texture.magFilter = THREE.LinearFilter
        texture.minFilter = THREE.LinearFilter
        texture.wrapS = THREE.ClampToEdgeWrapping
        texture.wrapT = THREE.ClampToEdgeWrapping
        texture.generateMipmaps = false
        texture.needsUpdate = true
        region = res.region
        undersampled = res.undersampled
      }
    }
    st.lastBakeMs = performance.now() - t0
    st.lastTreeCount = merged.trees.length
    st.lastUndersampled = undersampled
    // 欠采样去重告警：texel 大于冠半径 ⇒ 场分辨率不足以表达单冠衰减（诊断条目仍每次如实刷新）。
    if (undersampled && !undersampledWarned) {
      undersampledWarned = true
      console.warn(
        '[SeedThree 接触场] 受体区域相对冠幅过大（texel > 2×最大冠半径），共享场欠采样——树下遮蔽将偏糊；请缩小受体范围或增大 contact.strength 之外的评估（详见 __SEEDTHREE_SURFACE_CONTACT__.undersampled）',
      )
    }
    void Promise.resolve().then(() => {
      // 代次守卫：晚到旧代结果不得写回（连同其纹理一并丢弃，不留 GPU 资源）
      if (seq !== st.bakeSeq) {
        texture?.dispose()
        return
      }
      if (presets.get(presetId) !== st) {
        texture?.dispose()
        return
      }
      st.bakedFp = fp
      publishField(presetId, st, { texture, region, reason, version: ++versionCounter })
    })
  }, SURFACE_CONTACT_DEBOUNCE_MS)
}

/**
 * 保留语义写入（形态对齐 surface-leaf-color 的 retainSurfaceLeafColors）：
 * 同预设多 Mesh 绑定各持一个 release，输入在模块内**合并**为一张共享场（区域=受体并集，
 * 树=各绑定有效槽位并集 ⇒ 跨界树冠连续，AC-4.5）；最后一个 release 才删条目并 dispose。
 */
export function retainSurfaceContactField(
  presetId: string,
  input: SurfaceContactFieldInput,
): () => void {
  let st = presets.get(presetId)
  if (!st) {
    st = {
      retainers: new Map(),
      entry: null,
      bakedFp: null,
      timer: null,
      bakeSeq: 0,
      lastBakeMs: null,
      lastTreeCount: 0,
      lastUndersampled: false,
    }
    presets.set(presetId, st)
  }
  const id = ++retainerSeq
  st.retainers.set(id, {
    trees: summarizeContactTrees(input.positions ?? [], input.crownRadius, input.crownHeight),
    boxes: summarizeReceiverBoxes(input.receivers ?? []),
    treesEnabled: !!input.treesEnabled,
  })
  scheduleUpdate(presetId)
  return () => {
    const cur = presets.get(presetId)
    if (!cur || !cur.retainers.delete(id)) return
    if (cur.retainers.size === 0) {
      if (cur.timer !== null) {
        clearTimeout(cur.timer)
        cur.timer = null
      }
      cur.bakeSeq++ // 作废在途发布
      presets.delete(presetId)
      cur.entry?.texture?.dispose()
      delete debugHandle()[presetId]
      for (const fn of listeners) fn(presetId) // 材质侧 enabled→0（归位，不报错）
    } else {
      scheduleUpdate(presetId) // 幸存实例重新合并（受体并集/树集收窄）
    }
  }
}

/** 读取一个预设的接触场快照；未注册/已释放返回 null（消费端 enabled=0，不遮蔽不报错）。 */
export function getSurfaceContactField(presetId: string): SurfaceContactField | null {
  return presets.get(presetId)?.entry ?? null
}

/** 订阅接触场变化（回调带 presetId；消费方按预设过滤后原地刷 uniform）。 */
export function subscribeSurfaceContact(fn: (presetId: string) => void): () => void {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}
