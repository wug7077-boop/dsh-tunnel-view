import {
  balancedDirectionFromAngles,
  directionAzimuthElevation,
  type FarCardCaptureView,
  type FarCardLayout,
} from '../far-cards/layout'
import type { OuterRingCardQuality } from './types'
import type { ViewWeight } from '../far-cards/layout'

/**
 * canopy 方向集与视图权重（；独立于均衡档 BALANCED_GRID）。
 *
 * - standard：4 方位 × 4 仰角（15/37.5/60/82.5°）= 16 视图 × 256 px；
 * - fine：6 方位 × 4 仰角 = 24 视图 × 384 px；
 * - 顶层 82.5° + 正俯视两方位插值 ⇒ 高俯视有真实捕获（交接文档 §三.C）；
 * - 权重算法与均衡档同构（网格重心/三角剖分、方位环绕连续），按画质网格参数化。
 */

/** 仰角层（度；与均衡档同层距 22.5°，顶层 82.5° 支撑高俯视） */
export const CANOPY_ELEVATION_LAYERS = [15, 37.5, 60, 82.5] as const
/** 方位层数：standard 4（0/90/180/270）、fine 6（每 60°） */
export const CANOPY_AZIMUTH_COUNT: Record<OuterRingCardQuality, number> = {
  standard: 4,
  fine: 6,
}

export function canopyGrid(quality: OuterRingCardQuality): {
  azimuth: number
  elevation: number
  viewCount: number
} {
  const azimuth = CANOPY_AZIMUTH_COUNT[quality]
  const elevation = CANOPY_ELEVATION_LAYERS.length
  return { azimuth, elevation, viewCount: azimuth * elevation }
}

/** 视图下标 = 仰角行 × 方位列数 + 方位列（图集单元序权威） */
export function canopyViewIndex(
  quality: OuterRingCardQuality,
  elevationLayer: number,
  azimuthLayer: number,
): number {
  return elevationLayer * CANOPY_AZIMUTH_COUNT[quality] + azimuthLayer
}

/** 视图下标 → 方位/仰角（度） */
export function canopyViewAngles(
  quality: OuterRingCardQuality,
  viewIndex: number,
): { azimuthDeg: number; elevationDeg: number } {
  const az = viewIndex % CANOPY_AZIMUTH_COUNT[quality]
  const el = Math.floor(viewIndex / CANOPY_AZIMUTH_COUNT[quality])
  return {
    azimuthDeg: (az * 360) / CANOPY_AZIMUTH_COUNT[quality],
    elevationDeg: CANOPY_ELEVATION_LAYERS[el]!,
  }
}

/** 方向表（树对象空间；viewIndex 顺序 = 图集单元序） */
export function canopyViewDirections(
  quality: OuterRingCardQuality,
): Array<[number, number, number]> {
  const out: Array<[number, number, number]> = []
  const grid = canopyGrid(quality)
  for (let v = 0; v < grid.viewCount; v++) {
    const { azimuthDeg, elevationDeg } = canopyViewAngles(quality, v)
    out.push(balancedDirectionFromAngles(azimuthDeg, elevationDeg))
  }
  return out
}

/**
 * 任意对象空间方向 → 1..3 个视图权重（非负、和为 1）。
 * 与 balancedViewWeights 同算法（正俯视区顶层插值 / 网格单元对角剖分 / 方位环绕），
 * 方位跨距按画质网格（standard 90°、fine 60°）参数化。
 */
export function canopyViewWeights(
  quality: OuterRingCardQuality,
  dir: readonly [number, number, number],
): ViewWeight[] {
  const { azimuthDeg, elevationDeg } = directionAzimuthElevation(dir)
  const azCount = CANOPY_AZIMUTH_COUNT[quality]
  const elLayers = CANOPY_ELEVATION_LAYERS
  const maxEl = elLayers[elLayers.length - 1]!
  const minEl = elLayers[0]!
  const azSpan = 360 / azCount
  const elSpan = elLayers[1]! - elLayers[0]!

  const wrapAz = (a: number) => ((a % 360) + 360) % 360

  // 正俯视区（仰角 > 顶层）：顶层环上方位最近两视图线性插值
  if (elevationDeg > maxEl + 1e-9) {
    const az = wrapAz(azimuthDeg)
    const base = Math.floor(az / azSpan) % azCount
    const frac = (az - base * azSpan) / azSpan
    const a = canopyViewIndex(quality, elLayers.length - 1, base)
    const b = canopyViewIndex(quality, elLayers.length - 1, (base + 1) % azCount)
    if (frac < 1e-9) return [{ view: a, weight: 1 }]
    if (frac > 1 - 1e-9) return [{ view: b, weight: 1 }]
    return [
      { view: a, weight: 1 - frac },
      { view: b, weight: frac },
    ]
  }

  // 常规区：网格单元定位 + 对角剖分（与均衡档同式）
  const elClamped = Math.min(maxEl, Math.max(minEl, elevationDeg))
  const elRow = Math.min(elLayers.length - 2, Math.max(0, Math.floor((elClamped - minEl) / elSpan)))
  const el0 = elLayers[elRow]!
  const el1 = elLayers[elRow + 1]!
  const az = wrapAz(azimuthDeg)
  const azCol = Math.floor(az / azSpan) % azCount
  const az0 = azCol * azSpan
  const u = (az - az0) / azSpan
  const v = (elClamped - el0) / (el1 - el0)
  const v00 = canopyViewIndex(quality, elRow, azCol)
  const v10 = canopyViewIndex(quality, elRow, (azCol + 1) % azCount)
  const v01 = canopyViewIndex(quality, elRow + 1, azCol)
  const v11 = canopyViewIndex(quality, elRow + 1, (azCol + 1) % azCount)
  const raw =
    u + v <= 1 + 1e-12
      ? [
          { view: v00, weight: 1 - u - v },
          { view: v10, weight: u },
          { view: v01, weight: v },
        ]
      : [
          { view: v10, weight: 1 - v },
          { view: v11, weight: u + v - 1 },
          { view: v01, weight: 1 - u },
        ]
  const kept = raw.filter(w => w.weight > 1e-12)
  const sum = kept.reduce((s, w) => s + w.weight, 0)
  if (sum <= 0) return [{ view: v00, weight: 1 }]
  return sum === 1 ? kept : kept.map(w => ({ view: w.view, weight: w.weight / sum }))
}

/** 视图下标 → 图集单元 UV 矩形（归一化；行序与 assembleUnitAtlas row-major 一致） */
export function canopyAtlasUvRect(
  quality: OuterRingCardQuality,
  viewIndex: number,
): [number, number, number, number] {
  const grid = canopyGrid(quality)
  const az = viewIndex % grid.azimuth
  const el = Math.floor(viewIndex / grid.azimuth)
  const x0 = az / grid.azimuth
  const y0 = el / grid.elevation
  return [x0, y0, x0 + 1 / grid.azimuth, y0 + 1 / grid.elevation]
}

/**
 * canopy 捕获视图（方向 → 正交基；与均衡档 balancedCaptureViews 同式：
 * forward = -dir，upRef=(0,1,0)，近平行时切 (0,0,1)；origin = 树冠中心，extent = frameSize）。
 */
export function canopyCaptureViews(
  quality: OuterRingCardQuality,
  layout: FarCardLayout,
  centerXZ: readonly [number, number],
): FarCardCaptureView[] {
  const center: [number, number, number] = [centerXZ[0], layout.originY, centerXZ[1]]
  return canopyViewDirections(quality).map(dir => {
    const forward: [number, number, number] = [-dir[0], -dir[1], -dir[2]]
    let upRef: [number, number, number] = [0, 1, 0]
    const dotFU = forward[0] * upRef[0] + forward[1] * upRef[1] + forward[2] * upRef[2]
    if (Math.abs(dotFU) > 0.999) upRef = [0, 0, 1]
    const cx = forward[1] * upRef[2]! - forward[2]! * upRef[1]!
    const cy = forward[2]! * upRef[0]! - forward[0]! * upRef[2]!
    const cz = forward[0]! * upRef[1]! - forward[1]! * upRef[0]!
    const rl = Math.hypot(cx, cy, cz) || 1
    const right: [number, number, number] = [cx / rl, cy / rl, cz / rl]
    const up: [number, number, number] = [
      right[1]! * forward[2]! - right[2]! * forward[1]!,
      right[2]! * forward[0]! - right[0]! * forward[2]!,
      right[0]! * forward[1]! - right[1]! * forward[0]!,
    ]
    return {
      direction: dir,
      right,
      up,
      origin: center,
      extent: layout.frameSize,
      yaw: 0, // 单卡 billboard：朝向由材质顶点阶段处理，无固定 yaw
    }
  })
}
