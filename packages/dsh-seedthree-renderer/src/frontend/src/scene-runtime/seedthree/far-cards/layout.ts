import type * as THREE from 'three'
import type { FarCardView } from './types'
import { DEFAULT_SEEDTHREE_FAR_CARD_LIGHTING } from '../../../shared/types/seedthree-config'

/**
 * 节能档远卡布局（方案 §6.1「保留少量交叉卡」/ §5.2「坐标与双面约束」/ §10 layout.ts）。
 *
 * 目标：三张交叉卡**各自捕获对应方向**（不再三面复用同一正面图），且三张卡共享同一
 * 树根 pivot 与画幅，使局部 y=0 始终落在槽位地面、交叉处树空间坐标一致
 * （§5.2.3，避免黑色 X 接缝）。
 *
 * 坐标契约（与 `engine.ts` 的卡片几何/实例矩阵一致，逐项可测）：
 * - 卡片局部坐标 = 捕获画幅坐标：`p_tree = centerXZ + R_y(yaw) * p_local`，
 *   其中 `R_y` 与 `THREE.Matrix4.makeRotationY(yaw)` 同约定（局部 +X → (cos,0,-sin)）。
 * - 画幅以包围盒中心为注视点、边长为 `frameSize`；几何 `translate(0, originY, 0)`
 *   后局部 y 与树空间 y **恒等**（故局部 y=0 = 树根 = 槽位地面）。
 * - 相机位于 `origin + direction * 距离`，`direction` 指树中心→相机；相机 right 轴
 *   = `(cos yaw, 0, -sin yaw)`，与卡片局部 +X 轴同向 ⇒ 捕获图横向 1:1 映射到卡片。
 *
 * 本模块**纯数学**（不 import THREE 运行时，只用 `import type`），便于在 node 下单测。
 */

/** 画幅安全边距（与 legacy `getTreeCardLayout` 的 1.15 保持同一口径） */
export const FRAME_MARGIN = 1.15

/**
 * 节能档方向集版本（写入 descriptor.directionSetVersion）。
 * 与 `FAR_CARD_CONTRACT_VERSIONS.directionSet` 区分：后者是契约默认值，本值表示
 * 「3 个水平方向、按卡片 yaw 对齐」这一具体排布。
 */
export const LOW_DIRECTION_SET_VERSION = 'dir-3h-1'

/**
 * 节能档通道布局版本（写入 descriptor.channelLayoutVersion）。
 * `ao-composited` = 遮蔽已按温和强度预合成进底色，**运行时不得再次乘 AO**。
 */
export const LOW_CHANNEL_LAYOUT_VERSION = 'rgba-ao-composited'

/** 体积明暗常量（方案 §5.1 初始试验值；标定后成为实现常量） */
export const FAR_CARD_VOLUME_CONSTANTS = {
  /** 细节法线权重（节能档不读取细节法线，M4 均衡档使用） */
  detailStrength: 0.35,
  /** AO 强度（节能档在烘焙期预合成进底色） */
  aoStrength: 0.35,
  /**
   * 体积法线的向上偏置系数（无因次，随 1/r 缩放使两项量纲一致）：
   * `N = normalize((P-C)/r² + (0, upBias/r, 0))`。0.5 使树冠顶部朝上、侧面约 45°、
   * 底部朝下（背光），与中环受光观感接近；起可配置
   * （预设 `trees.farCard.lighting.upBias`，默认值 = 共享契约单一来源）。
   */
  upBias: DEFAULT_SEEDTHREE_FAR_CARD_LIGHTING.upBias,
} as const

/** 最小包围盒接口（THREE.Box3 结构兼容；单测可直接传字面量） */
export interface Box3Like {
  min: { x: number; y: number; z: number }
  max: { x: number; y: number; z: number }
}

/** 单个捕获视角的相机基（树对象空间；全部单位向量，除 origin） */
export interface FarCardCaptureView {
  /** 树中心 → 相机（单位向量） */
  direction: [number, number, number]
  /** 相机右轴（= 卡片局部 +X 轴方向） */
  right: [number, number, number]
  /** 相机上轴 */
  up: [number, number, number]
  /** 注视点（树对象空间）= 画幅中心 */
  origin: [number, number, number]
  /** 画幅边长（世界米，正方形） */
  extent: number
  /** 卡片绕 Y 旋转（弧度；与 `userData.cards` 的 makeRotationY 同值） */
  yaw: number
}

/** 节能档布局（三视角共享画幅与 pivot） */
export interface FarCardLayout {
  /** 画幅边长（世界米） */
  frameSize: number
  /** 画幅中心 y（= 几何 translate 量；保证局部 y=0 ↔ 树根） */
  originY: number
  /** 画幅中心 xz（树对象空间） */
  centerXZ: [number, number]
  /** 树冠包围球中心（树对象空间；体积法线用） */
  canopyCenter: [number, number, number]
  /** 树冠包围球半径（世界米） */
  canopyRadius: number
  views: FarCardCaptureView[]
}

/** 三张交叉卡绕 Y 的旋转（与 `engine.ts` `userData.cards` 完全一致：0°/60°/120°） */
export function cardYaws(): number[] {
  return [0, Math.PI / 3, (Math.PI * 2) / 3]
}

/**
 * 节能档捕获方向：水平三方向，与卡片 yaw 一一对应。
 * `direction = (sin yaw, 0, cos yaw)`；卡片 yaw=0 时相机在 +Z 方向看树（正面）。
 */
export function lowQualityDirections(): [number, number, number][] {
  return cardYaws().map(yaw => [Math.sin(yaw), 0, Math.cos(yaw)])
}

/** 由 `FarCardView.right` 反解卡片 yaw（right = (cos yaw, 0, -sin yaw)） */
export function yawFromRight(right: readonly [number, number, number]): number {
  return Math.atan2(-right[2], right[0])
}

/** 包围盒沿任意轴（单位向量）的半投影长度（三方向画幅需求的唯一来源） */
export function projectBoxHalfExtent(
  box: Box3Like,
  axis: readonly [number, number, number],
): number {
  const sx = Math.abs(box.max.x - box.min.x)
  const sy = Math.abs(box.max.y - box.min.y)
  const sz = Math.abs(box.max.z - box.min.z)
  return 0.5 * (sx * Math.abs(axis[0]) + sy * Math.abs(axis[1]) + sz * Math.abs(axis[2]))
}

/** 卡片局部坐标 → 树对象坐标（yaw 与 `Matrix4.makeRotationY` 同约定） */
export function cardLocalToTree(
  local: readonly [number, number, number],
  yaw: number,
  centerXZ: readonly [number, number],
): [number, number, number] {
  const c = Math.cos(yaw)
  const s = Math.sin(yaw)
  return [
    centerXZ[0] + c * local[0] + s * local[2],
    local[1],
    centerXZ[1] - s * local[0] + c * local[2],
  ]
}

/** 树对象坐标 → 卡片局部坐标（`cardLocalToTree` 的逆） */
export function treeToCardLocal(
  tree: readonly [number, number, number],
  yaw: number,
  centerXZ: readonly [number, number],
): [number, number, number] {
  const dx = tree[0] - centerXZ[0]
  const dz = tree[2] - centerXZ[1]
  const c = Math.cos(yaw)
  const s = Math.sin(yaw)
  return [c * dx - s * dz, tree[1], s * dx + c * dz]
}

/** 方向（无平移）在卡片局部 ↔ 树对象空间之间变换：`R_y(yaw)`，与卡片局部 +X = right 一致 */
export function cardLocalDirectionToTree(
  dir: readonly [number, number, number],
  yaw: number,
): [number, number, number] {
  const c = Math.cos(yaw)
  const s = Math.sin(yaw)
  return [c * dir[0] + s * dir[2], dir[1], -s * dir[0] + c * dir[2]]
}

/** 树冠中心在卡片局部坐标中的位置（体积法线 uniform；交叉卡各自一份） */
export function canopyCenterLocal(
  layout: Pick<FarCardLayout, 'canopyCenter' | 'centerXZ'>,
  yaw: number,
): [number, number, number] {
  return treeToCardLocal(layout.canopyCenter, yaw, layout.centerXZ)
}

/**
 * 计算节能档布局：三方向共享画幅，画幅边长取「三方向投影需求」的最大值。
 *
 * 为何不能沿用 legacy 的 `max(spanX, spanZ)`：45°~60° 视角下包围盒投影宽度可达
 * `0.5·spanX + 0.866·spanZ`（方形树冠比单轴宽 36.6%），沿用单轴宽度会**裁掉树冠**
 * （方案验收 V5「树形不被画幅挤压」）。共享画幅的代价是透明边距变大，树本身的世界
 * 尺寸不变（贴图与几何 1:1）。
 *
 * @param box 源 exemplar 包围盒（树对象空间）
 * @param opts.maxSize 兼容 legacy 的「卡最大世界尺寸」下限（可选）
 */
export function computeFarCardLayout(
  box: Box3Like,
  opts: { maxSize?: number } = {},
): FarCardLayout {
  const spanX = Math.abs(box.max.x - box.min.x)
  const spanY = Math.abs(box.max.y - box.min.y)
  const spanZ = Math.abs(box.max.z - box.min.z)
  const centerXZ: [number, number] = [(box.min.x + box.max.x) / 2, (box.min.z + box.max.z) / 2]
  const centerY = (box.min.y + box.max.y) / 2

  let required = 0
  const views: FarCardCaptureView[] = []
  const yaws = cardYaws()
  const dirs = lowQualityDirections()
  for (let i = 0; i < yaws.length; i++) {
    const yaw = yaws[i]!
    const direction = dirs[i]!
    // 相机 forward = -direction；right = normalize(cross(forward, up)) = (cos yaw, 0, -sin yaw)
    const right: [number, number, number] = [Math.cos(yaw), 0, -Math.sin(yaw)]
    const up: [number, number, number] = [0, 1, 0]
    const halfW = projectBoxHalfExtent(box, right)
    const halfH = projectBoxHalfExtent(box, up)
    required = Math.max(required, 2 * halfW, 2 * halfH)
    views.push({
      direction,
      right,
      up,
      origin: [centerXZ[0], centerY, centerXZ[1]],
      extent: 0, // 共享画幅确定后回填
      yaw,
    })
  }
  const frameSize = Math.max(opts.maxSize ?? 0, required, 1) * FRAME_MARGIN
  for (const v of views) v.extent = frameSize

  return {
    frameSize,
    originY: centerY,
    centerXZ,
    canopyCenter: [centerXZ[0], centerY, centerXZ[1]],
    // 包围球半径取最大半轴：体积法线只需量纲一致的包络，不追求紧致
    canopyRadius: Math.max(0.5 * Math.max(spanX, spanY, spanZ), 1e-3),
    views,
  }
}

/** 捕获视角 → 资产视图元数据（节能档每视图独立纹理，uvRect 恒 [0,0,1,1]） */
export function captureViewToFarCardView(view: FarCardCaptureView): FarCardView {
  return {
    direction: [...view.direction],
    right: [...view.right],
    up: [...view.up],
    origin: [...view.origin],
    extent: [view.extent, view.extent],
    uvRect: [0, 0, 1, 1],
  }
}

/** 画幅中心（THREE.Vector3 友好形态；baker/适配器共用，避免各自重复算） */
export function layoutCenter(layout: FarCardLayout): [number, number, number] {
  return [layout.centerXZ[0], layout.originY, layout.centerXZ[1]]
}

/**
 * 卡片局部 y=0 在树对象空间的 y（恒 0，pivot 契约的可测断言入口）。
 * 推导：画幅中心 = 包围盒中心（originY），几何沿 y 平移 originY，故局部 y 与树空间 y 恒等。
 */
export function groundTreeY(): number {
  return 0
}

/** 便捷：从 THREE.Box3 取 `Box3Like`（避免调用方手写 min/max） */
export function box3Like(box: THREE.Box3): Box3Like {
  return {
    min: { x: box.min.x, y: box.min.y, z: box.min.z },
    max: { x: box.max.x, y: box.max.y, z: box.max.z },
  }
}

// ── 均衡档：4×4 上半球方向集 + 视图权重（方案 §4.4 / §6.2 / §11 ） ───────

/**
 * 均衡档方向集版本（descriptor.directionSetVersion）与通道布局版本。
 * 方向集 = 4 方位 × 4 仰角 = 16 唯一方向（含最高 82.5° 层，正俯视用 90° 固定基底退化，
 * 见 {@link balancedViewWeights}）。运行时把相机→树方向变换到树对象空间后选视图。
 */
export const BALANCED_DIRECTION_SET_VERSION = 'dir-hemi-4x4-1'
export const BALANCED_CHANNEL_LAYOUT_VERSION = 'atlas-alb-srgb+nao-linear-1'

/** 4×4 网格：仰角层（度；顶层 82.5 ≈ 可表达高俯视树冠的下限） */
export const BALANCED_ELEVATION_LAYERS = [15, 37.5, 60, 82.5] as const
/** 4×4 网格：方位层（度；0/90/180/270，环绕） */
export const BALANCED_AZIMUTH_LAYERS = [0, 90, 180, 270] as const

/** 网格参数（方位层数 × 仰角层数 = 16 视图；导出便于测试与 baker 复用） */
export const BALANCED_GRID = {
  azimuth: BALANCED_AZIMUTH_LAYERS.length,
  elevation: BALANCED_ELEVATION_LAYERS.length,
  viewCount: BALANCED_AZIMUTH_LAYERS.length * BALANCED_ELEVATION_LAYERS.length,
} as const

/** 方向 → 方位/仰角（对象空间，+Y 向上；方位 0 = +Z，顺时针为正） */
export function directionAzimuthElevation(dir: readonly [number, number, number]): {
  azimuthDeg: number
  elevationDeg: number
} {
  const len = Math.hypot(dir[0], dir[1], dir[2]) || 1
  const x = dir[0] / len
  const y = dir[1] / len
  const z = dir[2] / len
  const elevationDeg = (Math.asin(Math.min(1, Math.max(-1, y))) * 180) / Math.PI
  let azimuthDeg = (Math.atan2(x, z) * 180) / Math.PI
  if (azimuthDeg < 0) azimuthDeg += 360
  return { azimuthDeg, elevationDeg }
}

/** 视图下标 = 仰角层行 × 方位列 + 方位列（4×4 单元布局的权威序） */
export function balancedViewIndex(elevationLayer: number, azimuthLayer: number): number {
  return elevationLayer * BALANCED_GRID.azimuth + azimuthLayer
}

/** 视图下标 → 该视图的方位/仰角（度） */
export function balancedViewAngles(viewIndex: number): {
  azimuthDeg: number
  elevationDeg: number
} {
  const az = viewIndex % BALANCED_GRID.azimuth
  const el = Math.floor(viewIndex / BALANCED_GRID.azimuth)
  return {
    azimuthDeg: BALANCED_AZIMUTH_LAYERS[az]!,
    elevationDeg: BALANCED_ELEVATION_LAYERS[el]!,
  }
}

/** 方位/仰角（度）→ 对象空间单位方向（+Y 向上；方位 0 = +Z，与 directionAzimuthElevation 互逆） */
export function balancedDirectionFromAngles(
  azimuthDeg: number,
  elevationDeg: number,
): [number, number, number] {
  const az = (azimuthDeg * Math.PI) / 180
  const el = (elevationDeg * Math.PI) / 180
  const ce = Math.cos(el)
  return [Math.sin(az) * ce, Math.sin(el), Math.cos(az) * ce]
}

/** 16 视图的方向表（树对象空间；viewIndex 顺序 = 图集单元序） */
export function balancedViewDirections(): Array<[number, number, number]> {
  const out: Array<[number, number, number]> = []
  for (let v = 0; v < BALANCED_GRID.viewCount; v++) {
    const { azimuthDeg, elevationDeg } = balancedViewAngles(v)
    out.push(balancedDirectionFromAngles(azimuthDeg, elevationDeg))
  }
  return out
}

export interface ViewWeight {
  view: number
  weight: number
}

/**
 * 任意对象空间方向 → 1..3 个视图权重（方案 §6.2：三非负权重、和为 1）。
 *
 * 算法（确定性、无歧义符号约定）：
 * 1. 若仰角 > 最高层（82.5°），即「正俯视区」：取顶层环上方位最近的两个视图
 *    线性插值——固定基底（不依赖某方向 lookAt），两权重非负和 1（可退化为 1 个）。
 * 2. 否则：落在 (仰角层, 方位层) 网格的四边形单元内。把方向投影到网格坐标
 *    u = (az - az0)/90、v = (el - el0)/Δel，按 u+v≤1 拆成两三角之一，重心权重
 *    非负、和为 1（方位环绕：az=359° 与 az=1° 同列邻接，不产生接缝）。
 * 3. 网格单元边界两两共享顶点 → 环绕一圈权重连续。
 */
export function balancedViewWeights(dir: readonly [number, number, number]): ViewWeight[] {
  const { azimuthDeg, elevationDeg } = directionAzimuthElevation(dir)
  const maxEl = BALANCED_ELEVATION_LAYERS[BALANCED_ELEVATION_LAYERS.length - 1]!
  const minEl = BALANCED_ELEVATION_LAYERS[0]!
  const azSpan = 360 / BALANCED_GRID.azimuth // 90°
  const elSpan = BALANCED_ELEVATION_LAYERS[1]! - BALANCED_ELEVATION_LAYERS[0]! // 22.5

  const wrapAz = (a: number) => ((a % 360) + 360) % 360

  // 正俯视区（elevation > 最高层）：固定基底退化，顶层两最近方位插值
  if (elevationDeg > maxEl + 1e-9) {
    // 方位层边界对齐 0/90/180/270；最近方位 = 向下取整 + 环绕
    const az = wrapAz(azimuthDeg)
    const base = Math.floor(az / azSpan) % BALANCED_GRID.azimuth
    const frac = (az - base * azSpan) / azSpan
    const a = balancedViewIndex(BALANCED_GRID.elevation - 1, base)
    const b = balancedViewIndex(BALANCED_GRID.elevation - 1, (base + 1) % BALANCED_GRID.azimuth)
    const wB = frac
    if (wB < 1e-9) return [{ view: a, weight: 1 }]
    if (wB > 1 - 1e-9) return [{ view: b, weight: 1 }]
    return [
      { view: a, weight: 1 - wB },
      { view: b, weight: wB },
    ]
  }

  // 常规区：定位网格单元
  const elClamped = Math.min(maxEl, Math.max(minEl, elevationDeg))
  const elRow = Math.min(
    BALANCED_GRID.elevation - 2,
    Math.max(0, Math.floor((elClamped - minEl) / elSpan)),
  )
  const el0 = BALANCED_ELEVATION_LAYERS[elRow]!
  const el1 = BALANCED_ELEVATION_LAYERS[elRow + 1]!
  const az = wrapAz(azimuthDeg)
  const azCol = Math.floor(az / azSpan) % BALANCED_GRID.azimuth
  const az0 = azCol * azSpan
  const u = (az - az0) / azSpan
  const v = (elClamped - el0) / (el1 - el0)
  // 四角视图：v00 = (row, col), v10 = (row, col+1), v01 = (row+1, col), v11 = (row+1, col+1)
  const v00 = balancedViewIndex(elRow, azCol)
  const v10 = balancedViewIndex(elRow, (azCol + 1) % BALANCED_GRID.azimuth)
  const v01 = balancedViewIndex(elRow + 1, azCol)
  const v11 = balancedViewIndex(elRow + 1, (azCol + 1) % BALANCED_GRID.azimuth)
  // 双线性单元 → 对角剖分：u+v ≤ 1 取三角 (v00,v10,v01)，否则 (v10,v11,v01)；
  // 过滤浮点零后归一化，保证「和为 1」契约在任何数值边界下成立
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

/** 视图下标 → 图集 UV 矩形（4×4 单元布局；单位：图集归一化坐标） */
export function balancedAtlasUvRect(viewIndex: number): [number, number, number, number] {
  const az = viewIndex % BALANCED_GRID.azimuth
  const el = Math.floor(viewIndex / BALANCED_GRID.azimuth)
  const x0 = az / BALANCED_GRID.azimuth
  const y0 = el / BALANCED_GRID.elevation
  return [x0, y0, x0 + 1 / BALANCED_GRID.azimuth, y0 + 1 / BALANCED_GRID.elevation]
}

/**
 * 视图方向表 → GLSL 常量（均衡档材质/单一来源，layout 生成，避免双份漂移）。
 * GLSL ES 1.00 限制：const 数组不能带构造器初始化列表，故逐项生成具名常量
 * `FAR_CARD_DIR_<i>`，并生成最近视图选择函数 `farCardNearestView(vec3 dir)`。
 */
export function balancedViewDirectionsGlsl(indent = '  '): string {
  const dirs = balancedViewDirections()
  const consts = dirs
    .map(
      (d, i) =>
        `${indent}const vec3 FAR_CARD_DIR_${i} = vec3( ${d[0].toFixed(9)}, ${d[1].toFixed(9)}, ${d[2].toFixed(9)} );`,
    )
    .join('\n')
  const best = dirs
    .map((_d, i) => {
      const dot = `( dot( dir, FAR_CARD_DIR_${i} ) )`
      return i === 0
        ? `  float best = ${dot}; int bestI = ${i};`
        : `  if ( ${dot} > best ) { best = ${dot}; bestI = ${i}; }`
    })
    .join('\n')
  return [
    consts,
    `${indent}int farCardNearestView( in vec3 dir ) {`,
    best,
    `${indent}  return bestI;`,
    `${indent}}`,
  ].join('\n')
}
