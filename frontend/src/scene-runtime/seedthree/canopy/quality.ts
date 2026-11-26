import type { OuterRingCardQuality } from './types'

/**
 * 更远环画质预算与回退（交接文档 §三.B；主实施方案 §12「128 MiB 常驻上限」）。
 *
 * 纯函数 + 调用方持有的预算表（与 far-cards/quality.ts 同纪律）：
 * - 不按设备等级自动判档，只用「显式选择 + 能力/预算回退」；
 * - fine 超预算 → standard（记录原因）；standard 也超预算 → null（外环维持
 *   pending/failed 空态，由旧卡代位——不无限超预算，不改用户保存值）；
 * - 能力不可用（无 WebGL2 / standard 图集也超纹理上限）→ null（同上，原因如实上报）。
 */

/** 每视口（renderer）canopy 图集常驻预算（主实施方案 §12 初始上限 128 MiB） */
export const OUTER_RING_BUDGET_BYTES = 128 * 1024 * 1024

/** canopy 画质 → 方向数（4×4 / 6×4；与 canopy/layout.ts 网格同源的唯一数值面） */
export const OUTER_RING_VIEW_COUNT: Record<OuterRingCardQuality, number> = {
  standard: 16,
  fine: 24,
}

/** canopy 画质 → 单方向捕获分辨率（texel） */
export const OUTER_RING_CAPTURE_RESOLUTION: Record<OuterRingCardQuality, number> = {
  standard: 256,
  fine: 384,
}

/** 纹理字节估算（w×h×bpp×4/3 完整 mip；与 far-cards/quality 同式） */
export function estimateTextureBytes(width: number, height: number, bytesPerPixel = 4): number {
  return Math.round((width * height * bytesPerPixel * 4) / 3)
}

/** 单 renderer 一份 canopy 资产估算（双图集：底色 + 法线/AO） */
export function estimateOuterRingAssetBytes(
  quality: OuterRingCardQuality,
  reference = false,
): number {
  const unit = OUTER_RING_CAPTURE_RESOLUTION[quality]
  if (reference) return 8 * 3 * unit * unit * 8 // 示例的双 RGBA8 图集，不生成 mip
  // 网格：standard 4×4、fine 6×4 —— 图集边长 = 方位列数×unit × 仰角行数×unit
  const cols = quality === 'fine' ? 6 : 4
  const rows = 4
  const w = cols * unit
  const h = rows * unit
  return 2 * estimateTextureBytes(w, h)
}

export interface OuterRingQualityDecision {
  /** 实际生效档；null = 不可落档（外环维持旧卡代位/空态并上报原因） */
  quality: OuterRingCardQuality | null
  fallbackReason: string | null
}

/**
 * 解析实际生效档位。图集边长按画质网格推导（standard 1024²、fine 2304×1536），
 * 与 `estimateOuterRingAssetBytes` 同源；不满足预算时按 fine → standard → null 回退。
 */
export function resolveOuterRingQuality(
  requested: OuterRingCardQuality,
  ctx: {
    capability: { webgl2: boolean; maxTextureSize: number }
    /** 该视口已占用的 canopy 图集字节（预算表累计；不淘汰被引用资产） */
    usedGpuBytes: number
    reference?: boolean
  },
): OuterRingQualityDecision {
  if (!ctx.capability.webgl2) {
    return { quality: null, fallbackReason: 'WebGL2 不可用，更远环树卡无法烘焙' }
  }
  // 图集最长边（standard 1024；fine 2304）；能力与预算均允许 fine→standard 回退。
  const atlasSide = (q: OuterRingCardQuality) =>
    (ctx.reference ? 8 : q === 'fine' ? 6 : 4) * OUTER_RING_CAPTURE_RESOLUTION[q]
  const supported = (q: OuterRingCardQuality) => atlasSide(q) <= ctx.capability.maxTextureSize
  const fits = (q: OuterRingCardQuality) =>
    ctx.usedGpuBytes + estimateOuterRingAssetBytes(q, ctx.reference) <= OUTER_RING_BUDGET_BYTES
  if (supported(requested) && fits(requested)) return { quality: requested, fallbackReason: null }
  if (requested === 'fine') {
    const fineReason = supported('fine')
      ? '纹理预算不足'
      : `图集边长 ${atlasSide('fine')} 超过设备纹理上限 ${ctx.capability.maxTextureSize}`
    if (supported('standard') && fits('standard')) {
      return { quality: 'standard', fallbackReason: `${fineReason}：精细档退到标准档` }
    }
    return {
      quality: null,
      fallbackReason: supported('standard')
        ? `${fineReason}；标准档亦超预算，更远环保持旧卡代位`
        : `标准档图集边长 ${atlasSide('standard')} 超过设备纹理上限 ${ctx.capability.maxTextureSize}`,
    }
  }
  return {
    quality: null,
    fallbackReason: supported('standard')
      ? '纹理预算不足：标准档超预算，更远环保持旧卡代位'
      : `图集边长 ${atlasSide('standard')} 超过设备纹理上限 ${ctx.capability.maxTextureSize}`,
  }
}
