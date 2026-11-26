/**
 * 方向光「方向固定 + 视锥跟随视线」的**几何解算纯函数**（T4 批次 D，方案 §4.4 / §5.1）。
 *
 * 为什么抽成纯函数：`FollowCameraLight` 需要每帧取相机位姿与注视点，而 R3F 场景在 jsdom 下无法渲染
 * ⇒ 把「解算」与「取值 / 写回」分开：解算（本文件）可单测，组件只做每帧胶水。
 *
 * 口径（three 方向光：光从 `position` 射向 `target`）：
 *   dir      = normalize(offset)                     // 配置坐标只提供方向：相机转动不改变光照方向
 *   gaze     = 注视点（OrbitControls.target） ?? camera.position + camera.forward × GAZE_FALLBACK_DISTANCE
 *   d        = clamp(|offset|, MIN_LIGHT_DISTANCE, shadowCameraFar × SHADOW_FAR_MARGIN)
 *   position = gaze + dir × d ;  target = gaze        // 阴影视锥中心平移到视线注视点
 *
 * 为什么 d 必须与 `shadowCameraFar` 自洽：默认配置 `offset=[500,500,500]`（|offset|≈866）配
 * `shadow.far=500` 本身不自洽；不夹紧时光源越过阴影相机远平面，目标整体落在 near/far 之外
 * ⇒ 阴影贴图为空（= 用户可见现象「开关全开也看不到阴影」）。
 *
 * 本文件不依赖 three / React：输入输出都是普通数字三元组（脏值一律显式退化，绝不产出 NaN）。
 */

/** 数字三元组（纯函数不引入 three 类型依赖） */
export type LightFrameVec3 = readonly [number, number, number]

export interface FollowLightFrameInput {
  /** 相机世界位置 */
  cameraPosition: LightFrameVec3
  /** 相机世界前向（指向视线方向的向量；内部归一化，零向量/非有限值走兜底） */
  cameraForward: LightFrameVec3
  /** 相机注视点（世界坐标，优先来自 OrbitControls.target）；缺省/非法 ⇒ 退化为前向固定距离采样 */
  gaze?: LightFrameVec3 | null
  /** 配置的方向光「位置」：只提供**方向**与**基准距离**（方向不随相机转动） */
  offset: LightFrameVec3
  /** 阴影相机 far（`shadow-camera-far`）：光照距离上界与之自洽 */
  shadowCameraFar: number
  /** 注视点缺失时的前向采样距离；缺省 = {@link GAZE_FALLBACK_DISTANCE} */
  fallbackDistance?: number
}

export interface FollowLightFrame {
  /** 光源位置（世界坐标） */
  position: [number, number, number]
  /** 阴影相机注视点 = 解算出的视线注视点（世界坐标） */
  target: [number, number, number]
  /** 单位光照方向 = normalize(position - target)，**只由 offset 决定** */
  direction: [number, number, number]
  /** 实际光照距离 = clamp(|offset|, MIN_LIGHT_DISTANCE, shadowCameraFar × SHADOW_FAR_MARGIN) */
  distance: number
  /** 注视点来源（诊断 / 用例可辨）：controls 注视点 or 相机前向采样 */
  gazeSource: 'controls-target' | 'camera-forward'
}

/** 注视点缺失时的前向采样距离（米；量级 = 阴影视锥半径，保证视锥仍覆盖视线附近） */
export const GAZE_FALLBACK_DISTANCE = 200
/** 光照距离相对阴影相机 far 的上界比例（留 20% 余量，避免目标贴到远平面） */
export const SHADOW_FAR_MARGIN = 0.8
/** 光照距离下限（米）：避免零长度 offset 把光源压到注视点上（阴影相机 near=1 会截断目标） */
export const MIN_LIGHT_DISTANCE = 1
/** `shadowCameraFar` 非法（NaN / ≤0）时的兜底值（= 默认 shadow.far） */
export const FALLBACK_SHADOW_CAMERA_FAR = 500
/** offset 退化（零向量 / 非有限）时的默认光照方向：与默认 offset 同象限（右上后方）的单位向量 */
export const DEFAULT_LIGHT_DIRECTION: LightFrameVec3 = [
  1 / Math.sqrt(3),
  1 / Math.sqrt(3),
  1 / Math.sqrt(3),
]
/** 相机前向非法（零向量 / 非有限）时的兜底：three 相机默认朝 -Z */
export const DEFAULT_CAMERA_FORWARD: LightFrameVec3 = [0, 0, -1]

/** 视为「零长度」的模长阈值 */
const EPSILON = 1e-9

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

/** 三元组是否三轴皆有限 */
const isUsableVec = (value: LightFrameVec3 | null | undefined): value is LightFrameVec3 =>
  !!value && isFiniteNumber(value[0]) && isFiniteNumber(value[1]) && isFiniteNumber(value[2])

/** 取值（非法 ⇒ 兜底），并转成可变三元组副本（显式返回元组类型：条件表达式会被推断为 number[]） */
const safeVec = (
  value: LightFrameVec3 | null | undefined,
  fallback: LightFrameVec3,
): [number, number, number] =>
  isUsableVec(value) ? [value[0], value[1], value[2]] : [fallback[0], fallback[1], fallback[2]]

/** 模长 */
const lengthOf = (v: LightFrameVec3) => Math.hypot(v[0], v[1], v[2])

/** 单位化（零长度 / 非有限 ⇒ null，由调用方决定兜底） */
export function normalizeOrNull(v: LightFrameVec3): [number, number, number] | null {
  const len = lengthOf(v)
  if (!Number.isFinite(len) || len < EPSILON) return null
  return [v[0] / len, v[1] / len, v[2] / len]
}

/** 单位化 + 兜底（恒返回单位向量） */
const normalizeTo = (v: LightFrameVec3, fallback: LightFrameVec3): [number, number, number] =>
  normalizeOrNull(v) ?? [fallback[0], fallback[1], fallback[2]]

/**
 * 解算方向光的一帧：方向固定（只由 `offset` 决定）、视锥中心跟随注视点、距离与阴影相机 far 自洽。
 * 纯函数：无副作用、无 three/React 依赖；同一输入必得同一输出。
 */
export function resolveFollowLightFrame(input: FollowLightFrameInput): FollowLightFrame {
  // ① 光照方向：只由配置 offset 决定 —— 相机绕注视点转动不改变它
  const direction = normalizeTo(
    safeVec(input.offset, DEFAULT_LIGHT_DIRECTION),
    DEFAULT_LIGHT_DIRECTION,
  )

  // ② 注视点：优先 OrbitControls.target；取不到（未挂载 / 脏值）⇒ 相机前向固定距离采样
  const cameraPosition = safeVec(input.cameraPosition, [0, 0, 0])
  const forward = normalizeTo(
    safeVec(input.cameraForward, DEFAULT_CAMERA_FORWARD),
    DEFAULT_CAMERA_FORWARD,
  )
  const fallbackDistance =
    isFiniteNumber(input.fallbackDistance) && input.fallbackDistance > 0
      ? input.fallbackDistance
      : GAZE_FALLBACK_DISTANCE
  const controlsTarget = isUsableVec(input.gaze) ? input.gaze : null
  const gaze: [number, number, number] = controlsTarget
    ? [controlsTarget[0], controlsTarget[1], controlsTarget[2]]
    : [
        cameraPosition[0] + forward[0] * fallbackDistance,
        cameraPosition[1] + forward[1] * fallbackDistance,
        cameraPosition[2] + forward[2] * fallbackDistance,
      ]

  // ③ 光照距离与阴影相机 far 自洽：clamp(|offset|, 1, far × 0.8)
  const shadowFar =
    isFiniteNumber(input.shadowCameraFar) && input.shadowCameraFar > 0
      ? input.shadowCameraFar
      : FALLBACK_SHADOW_CAMERA_FAR
  const maxDistance = Math.max(MIN_LIGHT_DISTANCE, shadowFar * SHADOW_FAR_MARGIN)
  const offsetLength = lengthOf(safeVec(input.offset, DEFAULT_LIGHT_DIRECTION))
  const distance = Math.min(
    Math.max(isFiniteNumber(offsetLength) ? offsetLength : MIN_LIGHT_DISTANCE, MIN_LIGHT_DISTANCE),
    maxDistance,
  )

  return {
    position: [
      gaze[0] + direction[0] * distance,
      gaze[1] + direction[1] * distance,
      gaze[2] + direction[2] * distance,
    ],
    target: gaze,
    direction,
    distance,
    gazeSource: controlsTarget ? 'controls-target' : 'camera-forward',
  }
}
