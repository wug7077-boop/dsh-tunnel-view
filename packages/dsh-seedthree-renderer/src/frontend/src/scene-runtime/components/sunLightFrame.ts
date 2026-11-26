/**
 * sunLightFrame（排障修复）：接管太阳的「方向锁死 + 距离与阴影视锥自洽」换算纯函数。
 *
 * 回归背景（用户实测现象「地形底下亮、上面黑」）：
 * 环境接管曾把太阳**位置**写成按方位角/仰角算出的**单位向量**（|position| = 1 米、高度 ≈0.63 米），
 * 同时把视锥解算件关掉（follow=false ⇒ 零写入）⇒ `DirectionalLight.target` 停留在**上一次跟随写入的
 * 视线注视点**（模型处，高程百米级）。three 平行光方向 = `position − target`，于是方向 ≈ `−target`
 * 被整体翻成朝下：上表面 N·L<0 全黑、下侧面 N·L>0 发亮；同时方位角/仰角只改那 1 米位置，方向被百米级
 * 残留值主导 ⇒ 用户体感「太阳不起作用」。
 *
 * 修复口径（本文件锁定）：
 * - **方向**只由方位角/仰角决定（不随相机转动、不受注视点影响）；
 * - **距离**与阴影视锥远平面自洽（远平面 × 0.8，下限为解算件的最小光照距离），不再是被压到 1 米的向量；
 * - 非法输入（NaN/非有限/负远平面）显式兜底，绝不产出 NaN。
 *
 * 与 `followLightFrame` 的分工：本函数只决定「太阳方向 + 光源相对注视点的偏移」，视锥中心如何跟随
 * 视线仍由解算件（`FollowCameraLight` / `followLightFrame`）负责——不造第二套灯光权威。
 */
import {
  FALLBACK_SHADOW_CAMERA_FAR,
  MIN_LIGHT_DISTANCE,
  SHADOW_FAR_MARGIN,
} from './followLightFrame'
import {
  SCENE_ENVIRONMENT_SUN_FALLBACK_AZIMUTH,
  SCENE_ENVIRONMENT_SUN_FALLBACK_ELEVATION,
} from '../../shared/types/scene-environment'

/** 太阳方向默认方位角（非法输入兜底；权威 = 新环境默认常量 scene-environment.ts，RET-08） */
export const SUN_DEFAULT_AZIMUTH = SCENE_ENVIRONMENT_SUN_FALLBACK_AZIMUTH
/** 太阳方向默认仰角（非法输入兜底；权威 = 新环境默认常量 scene-environment.ts，RET-08） */
export const SUN_DEFAULT_ELEVATION = SCENE_ENVIRONMENT_SUN_FALLBACK_ELEVATION

/** 数字三元组（纯函数不引入 three 类型依赖，与 followLightFrame 同口径） */
export type SunLightVec3 = readonly [number, number, number]

export interface SunLightFrameInput {
  /** 方位角（度；0° = +Z，90° = +X） */
  azimuth: number
  /** 仰角（度；90° = 天顶） */
  elevation: number
  /** 阴影视锥远平面（`shadow-camera-far`）：光照距离与之自洽 */
  shadowCameraFar: number
}

export interface SunLightFrame {
  /** 单位光照方向（由注视点指向太阳，= three 平行光的 `position − target` 方向） */
  direction: [number, number, number]
  /** 光源相对注视点的偏移 = `direction × distance`（交给解算件的 offset） */
  offset: [number, number, number]
  /** 实际光照距离 = clamp(远平面, 兜底) × 0.8，且不低于解算件的最小光照距离 */
  distance: number
}

const DEG_TO_RAD = Math.PI / 180

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

/** 有限数值或兜底（NaN/Infinity/非数值 → fallback；不静默把脏值当 0 使用） */
const finiteOr = (value: unknown, fallback: number): number =>
  isFiniteNumber(value) ? value : fallback

/**
 * 解算接管太阳的一帧：方向只由方位角/仰角决定，距离与阴影视锥远平面自洽。
 * 纯函数：无副作用、无 three/React 依赖；同一输入必得同一输出。
 */
export function resolveSunLightFrame(input: SunLightFrameInput): SunLightFrame {
  const azimuth = finiteOr(input?.azimuth, SUN_DEFAULT_AZIMUTH)
  const elevation = finiteOr(input?.elevation, SUN_DEFAULT_ELEVATION)

  // ① 方向：与接管实现同式（方位角 → XZ 平面，仰角 → Y 分量）；任意角度都产出单位向量
  const az = azimuth * DEG_TO_RAD
  const el = elevation * DEG_TO_RAD
  const cosEl = Math.cos(el)
  const direction: [number, number, number] = [
    cosEl * Math.sin(az),
    Math.sin(el),
    cosEl * Math.cos(az),
  ]

  // ② 距离：与阴影视锥远平面自洽（远平面非法 → 用解算件同款兜底）
  const far = finiteOr(input?.shadowCameraFar, FALLBACK_SHADOW_CAMERA_FAR)
  const usableFar = far > 0 ? far : FALLBACK_SHADOW_CAMERA_FAR
  const distance = Math.max(usableFar * SHADOW_FAR_MARGIN, MIN_LIGHT_DISTANCE)

  // ③ 偏移 = 方向 × 距离（长度不再是 1：光源被放到视锥远平面内侧，近平面截断与贴地同时消失）
  const offset: [number, number, number] = [
    direction[0] * distance,
    direction[1] * distance,
    direction[2] * distance,
  ]

  return { direction, offset, distance }
}
