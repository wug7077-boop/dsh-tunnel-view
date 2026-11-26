import type { FarCardQuality } from './types'
import type * as THREE from 'three'

/**
 * 远卡画质能力检查与预算回退（方案 §7.1 / §8）。
 *
 * 纯函数，无 THREE 运行时依赖：
 * - 不按 UA / CPU 核数 / 一次 FPS 读数自动判设备等级；
 * - 只用「显式画质选择 + 能力/预算回退」；
 * - 到达预算不淘汰正在被引用的资产；未满足的高档请求退到下一档并记录一次原因；
 * - 回退状态驻留到下一次显式切档或重新加载（由调用方持有，本模块不存状态）。
 */

/** 每 renderer 的新增远卡纹理预算（方案 §8 首轮限制起点：节能 16 MiB / 均衡 64 MiB） */
export const FAR_CARD_BUDGET_BYTES: Record<Exclude<FarCardQuality, 'legacy'>, number> = {
  low: 16 * 1024 * 1024,
  balanced: 64 * 1024 * 1024,
}

/** baker 临时分配上限（方案 §8；与资产预算分开统计） */
export const FAR_CARD_BAKER_TEMP_BYTES = 64 * 1024 * 1024

export interface FarCardCapability {
  webgl2: boolean
  /** gl.getParameter(MAX_TEXTURE_SIZE) */
  maxTextureSize: number
}

export interface FarCardQualityDecision {
  /** 实际档位；null 表示预算连回退也无法容纳，停止新增分配。 */
  quality: FarCardQuality | null
  /** 回退原因（实际 = 请求时 null）；调用方只记录一次，不每帧重算 */
  fallbackReason: string | null
}

/** 纹理字节估算：w×h×bpp×4/3（4/3 近似完整 mip 链，方案 §8） */
export function estimateTextureBytes(width: number, height: number, bytesPerPixel = 4): number {
  return Math.round((width * height * bytesPerPixel * 4) / 3)
}

/** 按实际上传的 mip 级数计 RGBA8 字节；有限图集不按完整链近似多扣。 */
export function estimateTextureMipBytes(
  width: number,
  height: number,
  levels: number,
  bytesPerPixel = 4,
): number {
  let sum = 0,
    w = width,
    h = height
  for (let i = 0; i < levels; i++) {
    sum += w * h * bytesPerPixel
    w = Math.max(1, Math.floor(w / 2))
    h = Math.max(1, Math.floor(h / 2))
  }
  return sum
}

/** 本仓远卡均为 RGBA8；按实际上传尺寸和级数计费，不依赖回读数组是否仍驻留。 */
export function estimateFarCardTextureBytes(textures: readonly THREE.Texture[]): number {
  return [...new Set(textures)].reduce((total, texture) => {
    const image = texture.image as { width: number; height: number }
    const area = (w: number, h: number) => {
      if (!Number.isInteger(w) || !Number.isInteger(h) || w < 1 || h < 1)
        throw new Error('远卡纹理尺寸无效')
      return w * h * 4
    }
    if (texture.mipmaps.length)
      return total + texture.mipmaps.reduce((sum, m) => sum + area(m.width, m.height), 0)
    area(image.width, image.height)
    return (
      total +
      estimateTextureMipBytes(
        image.width,
        image.height,
        texture.generateMipmaps
          ? Math.floor(Math.log2(Math.max(image.width, image.height))) + 1
          : 1,
      )
    )
  }, 0)
}

/** 资产显存估算（单 renderer 一份；跨 renderer 副本按 renderer 数另计，方案 §7.3） */
export function estimateAssetGpuBytes(
  textures: ReadonlyArray<{ width: number; height: number; bytesPerPixel?: number }>,
): number {
  return textures.reduce(
    (sum, t) => sum + estimateTextureBytes(t.width, t.height, t.bytesPerPixel ?? 4),
    0,
  )
}

/**
 * 双/多视口 GPU 显存估算（方案 §7.3 / §11 验收）：
 * 同一份共享 JS 资产（Texture 实例一份）在**每个 renderer 各自有一份 GPU 分配**，
 * 跨视口共享不能只计一份显存。公式 = `assetBytes × renderer 数`（预算判定按每
 * renderer 累计，见 resolveFarCardQuality 的 usedGpuBytes 口径）。
 *
 * @param assetBytes 单 renderer 资产估算（estimateAssetGpuBytes 结果）
 * @param rendererCounts 每个 renderer 上该资产占用的副本数（通常全 1；同 renderer
 *   双视口共用同一 WebGLRenderer 时按 1 计——副本以 renderer 为界，不是以视口为界）
 */
export function estimateGpuBytesAcrossRenderers(
  assetBytes: number,
  rendererCounts: readonly number[],
): { total: number; perRenderer: readonly number[] } {
  const perRenderer = rendererCounts.map(n => Math.max(0, n) * assetBytes)
  return {
    total: perRenderer.reduce((s, v) => s + v, 0),
    perRenderer,
  }
}

/**
 * 解析实际生效档位（方案 §8 / §7.4）。
 *
 * 回退语义（近环同源预算补全：decision = 实际落档 = 文案）：
 * - **能力不可用**（无 WebGL2 / 捕获分辨率超纹理上限）→ `legacy`：新表示的烘焙前提
 *   不成立，退兼容档（旧 512 卡）；其烘焙若也失败由调用方回退几何桶；
 * - 均衡预算不足且 low 可在本次 64 MiB 域内准入 → low；两者都不满足 → null；
 * - 显式 low 请求按 16 MiB 准入；已有共享键不新增计费，也不因重复申请误降档；
 * - 自动能力回退的 legacy 仍需由引擎在本次预算内预留，不能绕过预算继续分配；
 * - 显式 `legacy` 请求恒为 legacy。
 */
export function resolveFarCardQuality(
  requested: FarCardQuality,
  ctx: {
    capability: FarCardCapability
    /** 该 renderer 已占用的新增远卡纹理字节（不淘汰正在被引用的资产） */
    usedGpuBytes: number
    /** 请求档位下的资产估算（estimateAssetGpuBytes 结果） */
    estimatedAssetBytes: number
    /** 节能档资产估算（缺省同请求估算），用于真实回退准入。 */
    estimatedAssetBytesAtLow?: number
    /** 请求的捕获分辨率（可选；用于 MAX_TEXTURE_SIZE 能力检查） */
    captureResolution?: number
    /** 完整图集最长边；独立于单视图捕获尺寸检查设备上限。 */
    atlasMaxDimension?: number
    /** renderer 域已持有该键（含在途）；共享不再新增 GPU 副本。 */
    requestedAssetAlreadyCharged?: boolean
    lowAssetAlreadyCharged?: boolean
  },
): FarCardQualityDecision {
  if (requested === 'legacy') return { quality: 'legacy', fallbackReason: null }
  if (!ctx.capability.webgl2) {
    return { quality: 'legacy', fallbackReason: 'WebGL2 不可用，回退兼容档' }
  }
  const resolution = ctx.captureResolution
  if (ctx.atlasMaxDimension != null && ctx.atlasMaxDimension > ctx.capability.maxTextureSize) {
    return {
      quality: 'legacy',
      fallbackReason: `图集尺寸 ${ctx.atlasMaxDimension} 超过设备纹理上限 ${ctx.capability.maxTextureSize}，回退兼容档`,
    }
  }
  if (resolution != null && resolution > ctx.capability.maxTextureSize) {
    return {
      quality: 'legacy',
      fallbackReason: `捕获分辨率 ${resolution} 超过设备纹理上限 ${ctx.capability.maxTextureSize}，回退兼容档`,
    }
  }

  if (ctx.requestedAssetAlreadyCharged) return { quality: requested, fallbackReason: null }
  // 回退沿用本次请求额度；均衡降档不会再独立获得一份 low 额度。
  const limit = FAR_CARD_BUDGET_BYTES[requested]
  const fits = (est: number): boolean => ctx.usedGpuBytes + est <= limit

  if (fits(ctx.estimatedAssetBytes)) {
    return { quality: requested, fallbackReason: null }
  }
  if (
    requested === 'balanced' &&
    (ctx.lowAssetAlreadyCharged || fits(ctx.estimatedAssetBytesAtLow ?? ctx.estimatedAssetBytes))
  ) {
    return { quality: 'low', fallbackReason: '纹理预算不足：未满足均衡档请求，退到节能档' }
  }
  return { quality: null, fallbackReason: '纹理预算不足：可用回退也无法准入，停止新增远卡分配' }
}
