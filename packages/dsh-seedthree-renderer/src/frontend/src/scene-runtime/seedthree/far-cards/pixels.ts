/**
 * 远卡烘焙像素管线（方案 §4 / §11 ）。
 *
 * 像素契约（M0 实测结论，证据 `.tmp/seedthree-far-card/analysis/premultiply-domain-check.log`）：
 * - `bakeTreeCard` 的 `gl.readPixels` 输出是 **sRGB 编码域预乘**（3×262,144 px 中
 *   `max(R,G,B) > A` 计数为 0；线性域预乘必违反该不变量）。成因是烘焙渲染器默认
 *   `outputColorSpace = SRGBColorSpace`，4×MSAA resolve 在编码域做覆盖平均。
 * - 因此 straight 恢复必须在**编码域**除 A（先解码再除会系统性偏暗：A=64 时低估约 60 byte）。
 * - 真实 Alpha 量化集合 {0, 64, 127, 191, 255}，最坏放大点 A=64（×3.98，round-trip ≤2 byte）。
 *
 * 处理顺序（域只转换一次，之后全程 straight sRGB 字节 + 线性 Alpha 字节）：
 *   ① unpremultiplyEncodedRgba ② dilateRgb ③ downsampleStraightRgba ④ buildManualMipChain
 *
 * 本模块不依赖 Three.js，便于在 node/jsdom 下单测。
 */

import {
  PIXEL_BATCH_SIZE,
  runSyncWork,
  runCooperativeWork,
  type BakeCheckpoint,
  type CooperativeWork,
} from './cooperative-work'

/** sRGB 编码字节 → 线性 [0,1]（256 项 LUT：512² 下每级下采样有约 3M 次解码，Math.pow 是热点） */
const SRGB_TO_LINEAR_LUT = (() => {
  const lut = new Float32Array(256)
  for (let b = 0; b < 256; b++) {
    const v = b / 255
    lut[b] = v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)
  }
  return lut
})()

function srgbByteToLinear(byte: number): number {
  return SRGB_TO_LINEAR_LUT[byte]
}

/** 线性 [0,1] → sRGB 编码字节：预计算 255 个四舍五入边界后二分，避免逐像素 Math.pow */
const ENCODE_THRESHOLDS = (() => {
  const t = new Float64Array(255)
  for (let b = 1; b < 256; b++) {
    const c = (b - 0.5) / 255
    t[b - 1] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
  }
  return t
})()

function linearToSrgbByte(v: number): number {
  if (v <= 0) return 0
  if (v >= 1) return 255
  let lo = 0
  let hi = 255
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (ENCODE_THRESHOLDS[mid] <= v) lo = mid + 1
    else hi = mid
  }
  return lo
}

export interface MipLevel {
  width: number
  height: number
  data: Uint8Array
  /** 该级 Alpha（缩放后）在 cutoff 下的覆盖率 */
  coverage: number
  /** 该级实际使用的 Alpha 缩放系数（level 0 恒为 1） */
  alphaScale: number
  /** 有界搜索后仍超出覆盖率容差 */
  clamped: boolean
}

export interface FarCardMipPayload {
  width: number
  height: number
  /** level 0 的 straight 数据（与 mipmaps[0].data 同一引用） */
  base: Uint8Array
  /** 完整手工 mip 链，含 level 0；可直接赋给 THREE.DataTexture.mipmaps */
  mipmaps: MipLevel[]
  baseCoverage: number
}

export interface PixelOptions {
  /** 低于该 Alpha（字节）不做除法，交由扩张兜底；真实烘焙最小非零 Alpha=64，故默认值对真实数据不触发 */
  minAlpha?: number
  /** RGB 扩张半径（texel） */
  radius?: number
  /** alphaTest 裁剪阈值（0–1） */
  cutoff?: number
  /** 覆盖率容差 */
  coverageTolerance?: number
  /** Alpha 缩放下界（允许向下补偿；t9 评审后由 1 放宽到 0.5，见方案 §11 实测结论） */
  minAlphaScale?: number
  /** Alpha 缩放上界 */
  maxAlphaScale?: number
  /** 二分次数上界 */
  maxBisect?: number
}

const DEFAULTS = {
  minAlpha: 16,
  radius: 8,
  cutoff: 0.25,
  coverageTolerance: 0.02,
  minAlphaScale: 0.5,
  maxAlphaScale: 2,
  maxBisect: 12,
} as const

/**
 * ① 编码域预乘 → straight（一次性入口）。Alpha 字节不变；A=0 或低于 minAlpha 的像素
 * 不做除法（避免量化噪声被 1/A 放大），其 RGB 由 {@link dilateRgb} 兜底。
 */
export function unpremultiplyEncodedRgba(
  rgba: Uint8Array,
  width: number,
  height: number,
  opts: PixelOptions = {},
): Uint8Array {
  return runSyncWork(unpremultiplyWork(rgba, width, height, opts))
}

function* unpremultiplyWork(
  rgba: Uint8Array,
  width: number,
  height: number,
  opts: PixelOptions,
): CooperativeWork<Uint8Array> {
  const minAlpha = opts.minAlpha ?? DEFAULTS.minAlpha
  const out = new Uint8Array(rgba)
  const count = width * height
  for (let p = 0; p < count; p++) {
    if (p % PIXEL_BATCH_SIZE === 0) yield
    const i = p * 4
    const a = out[i + 3]
    if (a < minAlpha || a === 0) continue
    const inv = 255 / a
    out[i] = Math.min(255, Math.round(out[i] * inv))
    out[i + 1] = Math.min(255, Math.round(out[i + 1] * inv))
    out[i + 2] = Math.min(255, Math.round(out[i + 2] * inv))
  }
  return out
}

/**
 * ② 从 Alpha 足够有效的边缘向透明区传播 RGB，**不修改 Alpha**。
 *
 * 目的：硬件双线性采样（magFilter=LinearFilter）与自动 mipmap 不按 Alpha 加权，
 * 透明区黑色 texel 会渗入叶缘形成深色晕；填充透明区 RGB 可消除该渗色。
 * 这不是白边修复（M0 已排除源像素为白边根因）。
 *
 * 全透明空图原样返回，不制造可见树卡。
 *
 * 语义约束（t9 评审修复，）：`visited` 固化「原始有效集合 ∪ 已填充像素」，
 * 写入前判 `visited`，且 `frontier` 只表示**本轮传播源**（不得覆盖原始有效集合）——
 * 否则第二轮起原始有效像素会被邻居均值改写（真实 dump 实测 bake-1 有 30,163/40,158
 * 个有效像素被改写，mean|Δ|≈23）。有效像素 RGB 必须逐字节零改写。
 */
export function dilateRgb(
  rgba: Uint8Array,
  width: number,
  height: number,
  opts: PixelOptions = {},
): Uint8Array {
  return runSyncWork(dilateRgbWork(rgba, width, height, opts))
}

function* dilateRgbWork(
  rgba: Uint8Array,
  width: number,
  height: number,
  opts: PixelOptions,
): CooperativeWork<Uint8Array> {
  const radius = opts.radius ?? DEFAULTS.radius
  const validAlpha = opts.minAlpha ?? DEFAULTS.minAlpha
  const out = new Uint8Array(rgba)
  const count = width * height
  if (radius <= 0 || count === 0) return out

  const visited = new Uint8Array(count)
  let validCount = 0
  for (let p = 0; p < count; p++) {
    if (p % PIXEL_BATCH_SIZE === 0) yield
    if (out[p * 4 + 3] >= validAlpha) {
      visited[p] = 1
      validCount++
    }
  }
  if (validCount === 0) return out

  let frontier = new Uint8Array(visited)
  let next = new Uint8Array(count)
  for (let step = 0; step < radius; step++) {
    next.fill(0)
    let changed = false
    for (let y = 0; y < height; y++) {
      const rowBase = y * width
      for (let x = 0; x < width; x++) {
        const p = rowBase + x
        if (p % PIXEL_BATCH_SIZE === 0) yield
        if (visited[p]) continue
        let sumR = 0
        let sumG = 0
        let sumB = 0
        let n = 0
        // 4 邻域展开（避免逐像素迭代器分配：512² × 8 步下是主要热点）
        if (x + 1 < width && frontier[p + 1]) {
          const qi = (p + 1) * 4
          sumR += out[qi]
          sumG += out[qi + 1]
          sumB += out[qi + 2]
          n++
        }
        if (x > 0 && frontier[p - 1]) {
          const qi = (p - 1) * 4
          sumR += out[qi]
          sumG += out[qi + 1]
          sumB += out[qi + 2]
          n++
        }
        if (y + 1 < height && frontier[p + width]) {
          const qi = (p + width) * 4
          sumR += out[qi]
          sumG += out[qi + 1]
          sumB += out[qi + 2]
          n++
        }
        if (y > 0 && frontier[p - width]) {
          const qi = (p - width) * 4
          sumR += out[qi]
          sumG += out[qi + 1]
          sumB += out[qi + 2]
          n++
        }
        if (n === 0) continue
        const i = p * 4
        out[i] = Math.round(sumR / n)
        out[i + 1] = Math.round(sumG / n)
        out[i + 2] = Math.round(sumB / n)
        visited[p] = 1
        next[p] = 1
        changed = true
      }
    }
    const swap = frontier
    frontier = next
    next = swap
    if (!changed) break
  }
  return out
}

/** 覆盖率 = Alpha 字节 ≥ cutoff*255 的像素占比 */
export function coverageRatio(rgba: Uint8Array, cutoff: number): number {
  return runSyncWork(coverageRatioWork(rgba, cutoff))
}

function* coverageRatioWork(rgba: Uint8Array, cutoff: number): CooperativeWork<number> {
  const count = rgba.length / 4
  if (count === 0) return 0
  const threshold = cutoff * 255
  let hit = 0
  for (let p = 0; p < count; p++) {
    if (p % PIXEL_BATCH_SIZE === 0) yield
    if (rgba[p * 4 + 3] >= threshold) hit++
  }
  return hit / count
}

/**
 * ③ 2×2 box 下采样：线性颜色域 Alpha 加权。
 * `A = mean(Ai)`；`C = Σ(Ci_lin·Ai) / max(Σ Ai, ε)`；Σ Ai = 0 时输出全透明。
 * 输入输出均为 straight sRGB 字节 + 线性 Alpha 字节。
 */
export function downsampleStraightRgba(
  rgba: Uint8Array,
  width: number,
  height: number,
): Uint8Array {
  return runSyncWork(downsampleStraightWork(rgba, width, height))
}

function* downsampleStraightWork(
  rgba: Uint8Array,
  width: number,
  height: number,
): CooperativeWork<Uint8Array> {
  const outW = Math.max(1, Math.ceil(width / 2))
  const outH = Math.max(1, Math.ceil(height / 2))
  const out = new Uint8Array(outW * outH * 4)
  for (let oy = 0; oy < outH; oy++) {
    for (let ox = 0; ox < outW; ox++) {
      if ((oy * outW + ox) % PIXEL_BATCH_SIZE === 0) yield
      let sumA = 0
      let sumR = 0
      let sumG = 0
      let sumB = 0
      let n = 0
      for (let dy = 0; dy < 2; dy++) {
        for (let dx = 0; dx < 2; dx++) {
          const x = ox * 2 + dx
          const y = oy * 2 + dy
          if (x >= width || y >= height) continue
          const i = (y * width + x) * 4
          const a = rgba[i + 3] / 255
          sumA += a
          sumR += srgbByteToLinear(rgba[i]) * a
          sumG += srgbByteToLinear(rgba[i + 1]) * a
          sumB += srgbByteToLinear(rgba[i + 2]) * a
          n++
        }
      }
      const o = (oy * outW + ox) * 4
      if (n === 0 || sumA <= 0) continue
      out[o] = linearToSrgbByte(sumR / sumA)
      out[o + 1] = linearToSrgbByte(sumG / sumA)
      out[o + 2] = linearToSrgbByte(sumB / sumA)
      out[o + 3] = Math.round((sumA / n) * 255)
    }
  }
  return out
}

/** 只缩放 Alpha 通道，RGB 原样复制（域不混） */
function* scaleAlphaWork(rgba: Uint8Array, scale: number): CooperativeWork<Uint8Array> {
  if (scale === 1) return rgba
  const out = new Uint8Array(rgba)
  for (let i = 3; i < out.length; i += 4) {
    if (((i - 3) / 4) % PIXEL_BATCH_SIZE === 0) yield
    out[i] = Math.min(255, Math.round(out[i] * scale))
  }
  return out
}

/** 二分搜索用：直接按缩放系数算覆盖率，不物化整张缩放副本（512² 下避免 12×9 次整图分配） */
function* coverageRatioScaledWork(
  rgba: Uint8Array,
  cutoff: number,
  scale: number,
): CooperativeWork<number> {
  const count = rgba.length / 4
  if (count === 0) return 0
  const threshold = cutoff * 255
  let hit = 0
  for (let p = 0; p < count; p++) {
    if (p % PIXEL_BATCH_SIZE === 0) yield
    if (Math.min(255, Math.round(rgba[p * 4 + 3] * scale)) >= threshold) hit++
  }
  return hit / count
}

/**
 * ④ 逐级手工 mip + 有界覆盖率搜索。
 *
 * 每级只缩放 **Alpha**（线性字节），使覆盖率尽量贴近基准；搜索区间
 * [minAlphaScale, maxAlphaScale]（默认 [0.5, 2]，允许向下补偿——真实烘焙数据在
 * 256×256 及更粗普遍覆盖率上偏），最多 maxBisect 次二分。选择「与基准偏差最小」的
 * 系数，同偏差取更接近 1 者。补偿后仍超出容差时标记 `clamped`。
 */
export function buildManualMipChain(
  rgba: Uint8Array,
  width: number,
  height: number,
  opts: PixelOptions = {},
): FarCardMipPayload {
  return runSyncWork(buildManualMipWork(rgba, width, height, opts))
}

function* buildManualMipWork(
  rgba: Uint8Array,
  width: number,
  height: number,
  opts: PixelOptions,
): CooperativeWork<FarCardMipPayload> {
  const cutoff = opts.cutoff ?? DEFAULTS.cutoff
  const tolerance = opts.coverageTolerance ?? DEFAULTS.coverageTolerance
  const minScale = opts.minAlphaScale ?? DEFAULTS.minAlphaScale
  const maxScale = opts.maxAlphaScale ?? DEFAULTS.maxAlphaScale
  const maxBisect = opts.maxBisect ?? DEFAULTS.maxBisect

  const base = new Uint8Array(rgba)
  const baseCoverage = yield* coverageRatioWork(base, cutoff)
  const mipmaps: MipLevel[] = [
    { width, height, data: base, coverage: baseCoverage, alphaScale: 1, clamped: false },
  ]

  let curW = width
  let curH = height
  let cur: Uint8Array = base
  while (curW > 1 || curH > 1) {
    const nextW = Math.max(1, Math.ceil(curW / 2))
    const nextH = Math.max(1, Math.ceil(curH / 2))
    const down = yield* downsampleStraightWork(cur, curW, curH)
    const scale =
      baseCoverage > 0
        ? yield* searchAlphaScaleWork(down, baseCoverage, cutoff, minScale, maxScale, maxBisect)
        : 1
    const scaled = yield* scaleAlphaWork(down, scale)
    const coverage = yield* coverageRatioWork(scaled, cutoff)
    mipmaps.push({
      width: nextW,
      height: nextH,
      data: scaled,
      coverage,
      alphaScale: scale,
      clamped: Math.abs(coverage - baseCoverage) > tolerance,
    })
    curW = nextW
    curH = nextH
    cur = scaled
  }

  return { width, height, base, mipmaps, baseCoverage }
}

/**
 * 在 [minScale, maxScale] 上二分寻找使覆盖率最接近目标的 Alpha 系数。
 * 覆盖率关于系数单调不减，故二分有效；候选取二分收敛区间的两端，取偏差最小者，
 * 同偏差取**更接近 1** 的系数（既不放大小枝叶成实心团，也不过度向下削薄）。
 */
function* searchAlphaScaleWork(
  rgba: Uint8Array,
  target: number,
  cutoff: number,
  minScale: number,
  maxScale: number,
  maxBisect: number,
): CooperativeWork<number> {
  if (minScale === maxScale) return minScale
  let lo = minScale
  let hi = maxScale
  for (let i = 0; i < maxBisect; i++) {
    const mid = (lo + hi) / 2
    if ((yield* coverageRatioScaledWork(rgba, cutoff, mid)) <= target) lo = mid
    else hi = mid
    if (hi - lo < 1e-3) break
  }
  let best = lo
  let bestDiff = Math.abs((yield* coverageRatioScaledWork(rgba, cutoff, lo)) - target)
  let bestDist = Math.abs(lo - 1)
  for (const s of [hi]) {
    const diff = Math.abs((yield* coverageRatioScaledWork(rgba, cutoff, s)) - target)
    const dist = Math.abs(s - 1)
    if (diff < bestDiff || (diff === bestDiff && dist < bestDist)) {
      best = s
      bestDiff = diff
      bestDist = dist
    }
  }
  return best
}

/**
 * 烘焙通道色彩空间契约（M4 多视角/图集复用前显式化，避免复制 sRGB 硬编码）。
 * - albedo（底色）：sRGB 编码存储，由纹理色彩管理解码一次；过滤在**线性域**进行。
 * - normalAo（法线/AO）：线性数据，`NoColorSpace`；法线过滤后必须重新归一化（M3/M4 接入）。
 */
export type BakeChannelKind = 'albedo' | 'normalAo'

export const BAKE_CHANNEL_CONTRACT: Record<
  BakeChannelKind,
  { colorSpace: 'srgb' | 'none'; normalizeAfterFilter: boolean }
> = {
  albedo: { colorSpace: 'srgb', normalizeAfterFilter: false },
  normalAo: { colorSpace: 'none', normalizeAfterFilter: true },
}

/**
 * 烘焙接缝入口（纯函数，可单测）：编码域预乘读回 → straight → 透明区 RGB 扩张 →
 * 完整手工 mip 链（含**逐级**扩张）。由 `bakeTreeCard` 在 `gl.readPixels` 后直接调用。
 *
 * 为何逐级扩张：Alpha 加权下采样会**丢弃**扩张值（透明 texel 的权重 = Alpha = 0），
 * 因此 level 0 的扩张不会进入更粗层级；若不逐级扩张，硬件在粗级采样时仍会与黑色透明
 * texel 混合出暗边（M0 实测边缘亮度低于内部 Δ −0.025/−0.036）。扩张不改变 Alpha，
 * 故不影响覆盖率与 `alphaScale`。半径按级递减（level L 用 radius / 2^L，下限 1）。
 */
export function bakePostProcess(
  readback: Uint8Array,
  size: number,
  opts: PixelOptions = {},
): FarCardMipPayload {
  return runSyncWork(bakePostProcessWork(readback, size, opts))
}

/** 同源分支专用：复用同步入口的计算，每批检查取消并按时间预算让出。 */
export function bakePostProcessCooperative(
  readback: Uint8Array,
  size: number,
  opts: PixelOptions,
  checkpoint: BakeCheckpoint,
): Promise<FarCardMipPayload | null> {
  return runCooperativeWork(bakePostProcessWork(readback, size, opts), checkpoint)
}

function* bakePostProcessWork(
  readback: Uint8Array,
  size: number,
  opts: PixelOptions,
): CooperativeWork<FarCardMipPayload> {
  const radius = opts.radius ?? DEFAULTS.radius
  const straight = yield* unpremultiplyWork(readback, size, size, opts)
  const filled = yield* dilateRgbWork(straight, size, size, { ...opts, radius })
  const chain = yield* buildManualMipWork(filled, size, size, opts)
  for (let i = 1; i < chain.mipmaps.length; i++) {
    const level = chain.mipmaps[i]
    level.data = yield* dilateRgbWork(level.data, level.width, level.height, {
      ...opts,
      // 下限 2：4 邻域传播下，对角 texel（Chebyshev 1 / 曼哈顿 2）需 2 步才能填到，
      // 否则双线性采样在覆盖 texel 角点仍会混入黑色（实测 radius=1 时 level 0 有 2007 个风险 texel）。
      radius: Math.max(2, Math.ceil(radius / 2 ** i)),
    })
  }
  return chain
}

/**
 * @deprecated t18 起本函数改名为 {@link bakePostProcess}（同名同义）。保留别名仅为不破坏
 * 既有验证/评审脚本（`.tmp/seedthree-far-card/**`）；新代码请直接用 `bakePostProcess`。
 */
export const buildFarCardMipPayload = bakePostProcess

// ── 均衡档：单元独立 mip → 逐级图集组装（方案 §4.4 / §11 ） ─────────────

/** 图集单级数据（可直接赋 THREE.DataTexture.mipmaps[i]） */
export interface AtlasMipLevel {
  width: number
  height: number
  data: Uint8Array
}

export interface UnitAtlasAssembleOptions {
  /** 单元列数（图集水平单元数；方案 §4.4 用 4） */
  cols?: number
  /** 单元行数（默认 = cols） */
  rows?: number
  /** 单元最小分辨率（texel；§4.4「最小有效单元保留 4×4」，更粗整体 mip 不参与） */
  minUnitSize?: number
}

export interface UnitAtlasPayload {
  levels: AtlasMipLevel[]
  /** 图集 level 0 尺寸 */
  width: number
  height: number
  /** 单元分辨率（payloads[0] 的 level0 尺寸） */
  unitSize: number
  cols: number
  rows: number
  /** 允许的 mip 级数（单元 ≥ minUnitSize；超出部分由采样器截断，不参与） */
  levelCount: number
}

/**
 * 均衡档图集组装（§4.4「每级图集由单元独立处理结果组装」）：
 *
 * - 输入 = 16 个单元的**独立** mip 链（各单元已经过 bakePostProcess 的
 *   预乘纠正 / 逐级扩张 / 覆盖率保持），每个 payload 的 mipmaps[i] 是单元 i 的
 *   第 L 级结果（尺寸 unitSize / 2^L）；
 * - 输出 levels[L] = 把 16 个单元的**同级**结果按 4×4 单元网格拷贝到一张图集
 *   （尺寸 (cols·unit) / 2^L）。相邻级之间**不重新过滤**：粗级是各单元粗级结果的
 *   拼接，绝不出现「先拼图再自动 mipmap」导致的小 mip 混入其他方向颜色；
 * - 只组装到单元 `minUnitSize`（默认 4×4）对应的级；更粗的整体 mip 不参与该路径。
 *
 * 校验：各 payload 的 level0 尺寸必须一致且等于 `unitSize`；链长不足的级跳过
 * （调用方应保证一致，缺级抛错避免静默错位）。
 */
export function assembleUnitAtlas(
  payloads: readonly FarCardMipPayload[],
  opts: UnitAtlasAssembleOptions = {},
): UnitAtlasPayload {
  return runSyncWork(assembleUnitAtlasWork(payloads, opts))
}

export function assembleUnitAtlasCooperative(
  payloads: readonly FarCardMipPayload[],
  opts: UnitAtlasAssembleOptions,
  checkpoint: BakeCheckpoint,
): Promise<UnitAtlasPayload | null> {
  return runCooperativeWork(assembleUnitAtlasWork(payloads, opts), checkpoint)
}

function* assembleUnitAtlasWork(
  payloads: readonly FarCardMipPayload[],
  opts: UnitAtlasAssembleOptions,
): CooperativeWork<UnitAtlasPayload> {
  const cols = opts.cols ?? 4
  const rows = opts.rows ?? cols
  const minUnitSize = opts.minUnitSize ?? 4
  if (payloads.length !== cols * rows) {
    throw new Error(`assembleUnitAtlas: 单元数 ${payloads.length} ≠ ${cols}×${rows}`)
  }
  const unitSize = payloads[0]!.width
  for (let i = 1; i < payloads.length; i++) {
    if (payloads[i]!.width !== unitSize || payloads[i]!.height !== unitSize) {
      throw new Error(`assembleUnitAtlas: 单元 ${i} 尺寸不一致`)
    }
  }
  // 单元 2^level ≤ minUnitSize 之后的级不再参与（§4.4 最小有效单元 4×4）
  const maxLevel = Math.floor(Math.log2(unitSize / Math.max(1, minUnitSize)))
  const levelCount = Math.min(maxLevel + 1, ...payloads.map(p => p.mipmaps.length))
  const levels: AtlasMipLevel[] = []
  for (let L = 0; L < levelCount; L++) {
    const unitW = Math.max(1, unitSize >> L)
    const atlasW = unitW * cols
    const atlasH = unitW * rows
    const data = new Uint8Array(atlasW * atlasH * 4)
    // 每单元校验同级尺寸一致（拷贝前防越界）
    for (let i = 0; i < payloads.length; i++) {
      const mip = payloads[i]!.mipmaps[L]
      if (!mip || mip.width !== unitW || mip.height !== unitW) {
        throw new Error(`assembleUnitAtlas: 单元 ${i} 缺 level ${L}（${unitW}²）`)
      }
      const row = Math.floor(i / cols)
      const col = i % cols
      const src = mip.data
      for (let y = 0; y < unitW; y++) {
        if (y % Math.max(1, Math.floor(PIXEL_BATCH_SIZE / unitW)) === 0) yield
        const sOff = y * unitW * 4
        const dOff = ((row * unitW + y) * atlasW + col * unitW) * 4
        data.set(src.subarray(sOff, sOff + unitW * 4), dOff)
      }
    }
    levels.push({ width: atlasW, height: atlasH, data })
  }
  return {
    levels,
    width: levels[0]?.width ?? 0,
    height: levels[0]?.height ?? 0,
    unitSize,
    cols,
    rows,
    levelCount: levels.length,
  }
}

/**
 * 法线/AO 单元下采样（§4.4 / §4.3 / BAKE_CHANNEL_CONTRACT.normalAo）：
 *
 * 输入为 RGBA8 线性字节：RGB = 对象空间法线编码（`(n*0.5+0.5)*255`，**非 sRGB**），
 * A = AO（线性字节）。coverage 参数提供同尺寸的 albedo coverage alpha（线性字节），
 * 作为法线/AO 的**可见区域权重**（§4.3「AO 使用相同可见区域权重」）。
 *
 * 下采样：权重 w = coverage/255；法线做 **Alpha 加权向量平均后重新归一化**
 * （BAKE_CHANNEL_CONTRACT.normalAo.normalizeAfterFilter = true），AO 用同权重平均。
 * 全部覆盖权重为 0 的 2×2 块输出透明（RGB=0, A=0），上层继续扩张/回退。
 */
export function downsampleNormalAoUnit(
  normalAo: Uint8Array,
  coverage: Uint8Array,
  width: number,
  height: number,
): { out: Uint8Array; coverageOut: Uint8Array; outWidth: number; outHeight: number } {
  const outW = Math.max(1, Math.ceil(width / 2))
  const outH = Math.max(1, Math.ceil(height / 2))
  const out = new Uint8Array(outW * outH * 4)
  const coverageOut = new Uint8Array(outW * outH)
  for (let oy = 0; oy < outH; oy++) {
    for (let ox = 0; ox < outW; ox++) {
      let sumA = 0
      let nx = 0
      let ny = 0
      let nz = 0
      let ao = 0
      for (let dy = 0; dy < 2; dy++) {
        for (let dx = 0; dx < 2; dx++) {
          const x = ox * 2 + dx
          const y = oy * 2 + dy
          if (x >= width || y >= height) continue
          const i = y * width + x
          const w = coverage[i]! / 255
          if (w <= 0) continue
          const o = i * 4
          sumA += w
          // 法线编码 (n+1)/2 → 解码回向量，**按可见权重 w 加权**
          const dl = 255
          nx += ((normalAo[o]! / dl) * 2 - 1) * w
          ny += ((normalAo[o + 1]! / dl) * 2 - 1) * w
          nz += ((normalAo[o + 2]! / dl) * 2 - 1) * w
          ao += normalAo[o + 3]! * w
        }
      }
      const oo = (oy * outW + ox) * 4
      if (sumA <= 0) continue
      const len = Math.hypot(nx, ny, nz)
      if (len > 1e-6) {
        out[oo] = Math.round(((nx / len) * 0.5 + 0.5) * 255)
        out[oo + 1] = Math.round(((ny / len) * 0.5 + 0.5) * 255)
        out[oo + 2] = Math.round(((nz / len) * 0.5 + 0.5) * 255)
      }
      out[oo + 3] = Math.round(ao / sumA) // AO 线性字节：Σ(A·w)/Σw
      // coverage 链均值语义与 albedo alpha 一致（分母 4，透明 texel 权重 0）
      coverageOut[oy * outW + ox] = Math.round((sumA / 4) * 255)
    }
  }
  return { out, coverageOut, outWidth: outW, outHeight: outH }
}

/**
 * 法线/AO 单元独立 mip 链（每级与 albedo 单元链同尺寸；coverage 链随级下采样，
 * 供下一级继续加权）。level 0 = 输入原样（由调用方保证已是直化后的线性字节）。
 */
export function buildNormalAoUnitChain(
  normalAo: Uint8Array,
  coverage: Uint8Array,
  width: number,
  height: number,
  maxLevels: number,
): Array<{ data: Uint8Array; coverage: Uint8Array; width: number; height: number }> {
  const chain = [{ data: normalAo, coverage, width, height }]
  let cur = normalAo
  let curCov = coverage
  let w = width
  let h = height
  while (chain.length < maxLevels && (w > 1 || h > 1)) {
    const step = downsampleNormalAoUnit(cur, curCov, w, h)
    chain.push({
      data: step.out,
      coverage: step.coverageOut,
      width: step.outWidth,
      height: step.outHeight,
    })
    cur = step.out
    curCov = step.coverageOut
    w = step.outWidth
    h = step.outHeight
  }
  return chain
}
