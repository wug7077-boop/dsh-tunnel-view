/**
 * 本格环境光照帧（§2.3/§4.1，环境预设方案）。
 *
 * 新 `EnvironmentLightFrame` 合同：**只返回本格有效光照与 `sun: null | frame`**——
 *  - 无 `mode:'native'` 分支：环境总开关关 / 太阳关 / 强度非正非有限 ⇒ `sun: null`
 *    = **明确无太阳**（消费面清贡献），**禁止**场景寻灯、外来灯或陈旧 context 补位；
 *  - 无「遍历场景灯补太阳」路径：太阳数据只来自本格解析结果（`SceneEnvironmentConfig`
 *    的 `lighting.zones[zone].directional`），灯对象不再是太阳数据来源；
 *  - 输入 = 本格 `SceneEnvironmentResolved.config` + 视口档（zones 由实际视口解析器给出，
 *    不按 level/容器/slot 名推断）；`enabled=false` ⇒ 无任何光照贡献。
 *
 * 太阳方向（补充合同）：`angles` 复用 `resolveSunLightFrame`（方位/仰角，任意角度出单位
 * 向量）；`offset` 按配置向量整体取用（方向 = 归一化偏移，光源偏移 = 配置向量原样）。
 * 颜色单次 sRGB→linear（`@shared/utils/srgb`）；`directional.color=null` = 跟随生境太阳色。
 * 强度原始值直传（封顶/定标归各消费材质）。
 *
 * 纯函数纪律：不 import React/store/three；非有限输入安全兜底、绝不输出 NaN；结果按
 * `config` 引用 + zone 缓存（冻结值，多消费面只读共享）。旧三态（mode:'native'）解析已
 * 拆至过渡模块 `legacy-env-light-frame.ts`（步 3 迁移后删，RET-05 收口）。
 */
import { srgbHexToLinear } from '../../shared/utils/srgb'
import { resolveSunLightFrame } from '../components/sunLightFrame'
import { FALLBACK_SHADOW_CAMERA_FAR } from '../components/followLightFrame'
import { SEEDTHREE_BIOME_COLORS } from './biome-colors'
import type { SeedthreeLightingZone } from '../../shared/types/seedthree-config'
import type {
  EnvironmentLightDirection,
  SceneEnvironmentConfig,
  SceneEnvironmentLightingZoneConfig,
} from '../../shared/types/scene-environment'

/** 环境太阳帧（只读数值；direction/colorLinear 冻结元组，intensity 原始强度） */
export interface EnvironmentSunFrame {
  /** 单位方向（目标→太阳；0°=+Z、90°=+X、仰角 90°=天顶，与 sunLightFrame 同口径） */
  readonly direction: readonly [number, number, number]
  /** 太阳色（linear 工作空间；单次 sRGB→linear） */
  readonly colorLinear: readonly [number, number, number]
  /** 原始强度（>0 且有限；封顶/定标归各消费材质） */
  readonly intensity: number
}

/**
 * 本格有效光照帧（§2.3 固定形态）：`enabled` + 本档位灯组 + `sun: null | frame`。
 * 无 `mode` 判别——「无太阳」就是 `sun: null`，不伪装成另一种配置来源。
 */
export interface EnvironmentLightFrame {
  /** 本格环境总开关（false = 本环境无任何光照贡献，消费面清贡献/关闭） */
  readonly enabled: boolean
  /** 本格档位有效灯组（`lighting.zones[zone]` 原值；ambient/hemisphere 允许同时开启） */
  readonly lighting: SceneEnvironmentLightingZoneConfig
  /** 环境太阳：null = 明确无太阳（禁止场景寻灯/外来灯回退） */
  readonly sun: EnvironmentSunFrame | null
}

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value)

/** 有限正数（NaN/Infinity/≤0 一律不算「有效强度」——不得被默认值重新点亮） */
function isPositiveFinite(value: unknown): value is number {
  return isFiniteNumber(value) && value > 0
}

/** 规范 #rrggbb（小写）；畸形回生境色（不抛错、不输出 NaN） */
function isNormalHex(value: unknown): value is string {
  return typeof value === 'string' && /^#[0-9a-f]{6}$/.test(value)
}

/** 生境色表 hex number → #rrggbb 小写 */
function hexNumberToHex(n: number): string {
  return `#${(n & 0xffffff).toString(16).padStart(6, '0')}`
}

function frozenTriple(v: [number, number, number]): readonly [number, number, number] {
  return Object.freeze(v)
}

/**
 * 光源偏移（交给 FollowCameraLight 的 `offset`）：
 *  - `angles`：复用 `resolveSunLightFrame`（方向 × 距离，距离与阴影视锥远平面自洽）；
 *  - `offset`：配置向量**原样**（旧 position 语义，不改写为角度）。
 * 非法/退化（零向量、非有限）⇒ null（调用方按「无有效太阳」处理，不输出 NaN）。
 */
export function resolveEnvironmentLightOffset(
  direction: EnvironmentLightDirection,
  shadowCameraFar: number,
): [number, number, number] | null {
  if (direction?.mode === 'angles') {
    const far =
      isFiniteNumber(shadowCameraFar) && shadowCameraFar > 0
        ? shadowCameraFar
        : FALLBACK_SHADOW_CAMERA_FAR
    const frame = resolveSunLightFrame({
      azimuth: direction.azimuth,
      elevation: direction.elevation,
      shadowCameraFar: far,
    })
    return [frame.offset[0], frame.offset[1], frame.offset[2]]
  }
  if (direction?.mode === 'offset') {
    const [x, y, z] = direction.offset ?? [NaN, NaN, NaN]
    if (!isFiniteNumber(x) || !isFiniteNumber(y) || !isFiniteNumber(z)) return null
    if (x === 0 && y === 0 && z === 0) return null
    return [x, y, z]
  }
  return null
}

/** 单位方向（帧消费用）：angles 复用 resolveSunLightFrame；offset 归一化；退化 ⇒ null */
function resolveLightDirection(
  direction: EnvironmentLightDirection,
): [number, number, number] | null {
  if (direction?.mode === 'angles') {
    const frame = resolveSunLightFrame({
      azimuth: direction.azimuth,
      elevation: direction.elevation,
      shadowCameraFar: FALLBACK_SHADOW_CAMERA_FAR,
    })
    return [frame.direction[0], frame.direction[1], frame.direction[2]]
  }
  if (direction?.mode === 'offset') {
    const [x, y, z] = direction.offset ?? [NaN, NaN, NaN]
    if (!isFiniteNumber(x) || !isFiniteNumber(y) || !isFiniteNumber(z)) return null
    const lenSq = x * x + y * y + z * z
    if (!(lenSq > 0)) return null
    const len = Math.sqrt(lenSq)
    return [x / len, y / len, z / len]
  }
  return null
}

/** 太阳色 hex（自定义优先；null/畸形 = 跟随生境太阳色，未知生境回 temperate） */
function sunHexOf(config: SceneEnvironmentConfig, color: string | null): string {
  if (isNormalHex(color)) return color
  const biomeColors =
    SEEDTHREE_BIOME_COLORS[config.atmosphere?.ambience?.biome ?? ''] ??
    SEEDTHREE_BIOME_COLORS.temperate
  return hexNumberToHex(biomeColors.sun)
}

function buildEnvironmentLightFrame(
  config: SceneEnvironmentConfig,
  zone: SeedthreeLightingZone,
): EnvironmentLightFrame {
  const lighting = config.lighting.zones[zone]
  const enabled = config.enabled === true
  const d = lighting.directional
  // 明确无太阳：总开关关 / 太阳关 / 强度非正非有限 / 方向非法 ⇒ sun:null（禁止任何回退）
  if (!enabled || !d?.enabled || !isPositiveFinite(d.intensity)) {
    return Object.freeze({ enabled, lighting, sun: null })
  }
  const direction = resolveLightDirection(d.direction)
  if (!direction) return Object.freeze({ enabled, lighting, sun: null })
  const colorLinear = srgbHexToLinear(sunHexOf(config, d.color))
  return Object.freeze({
    enabled,
    lighting,
    sun: Object.freeze({
      direction: frozenTriple([direction[0], direction[1], direction[2]]),
      colorLinear: frozenTriple([colorLinear[0], colorLinear[1], colorLinear[2]]),
      intensity: d.intensity,
    }),
  })
}

/** 按 config 引用 + zone 缓存（解析结果只读冻结，可跨消费面共享）。
 * let：仅测试隔离整表重建（__resetEnvironmentLightFrameCacheForTest） */
let frameCache = new WeakMap<
  SceneEnvironmentConfig,
  Map<SeedthreeLightingZone, EnvironmentLightFrame>
>()

/**
 * 解析本格有效光照帧（§2.3 固定形态）。纯函数 + 引用级缓存：同 config 引用同 zone
 * 必得同一冻结结果；消费面每帧调用安全。**禁止**把结果持久到本模块之外改写。
 */
export function resolveEnvironmentLightFrame(
  config: SceneEnvironmentConfig,
  zone: SeedthreeLightingZone,
): EnvironmentLightFrame {
  let byZone = frameCache.get(config)
  if (!byZone) {
    byZone = new Map()
    frameCache.set(config, byZone)
  }
  const hit = byZone.get(zone)
  if (hit) return hit
  const frame = buildEnvironmentLightFrame(config, zone)
  byZone.set(zone, frame)
  return frame
}

/** 测试隔离：清空引用缓存（WeakMap 不可迭代 ⇒ 直接换实例） */
export function __resetEnvironmentLightFrameCacheForTest(): void {
  frameCache = new WeakMap()
}
