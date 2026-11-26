/** 山体远环与地表协调的纯 JSON 契约；不依赖 Three、React 或页面状态。 */

export interface SeedthreeOuterRingConfig {
  enabled: boolean
  /** 旧卡与新卡的意向交接距离（米，三维空间距离；2026-10-01 起运行时按三维判定）；旧 farRadius 更小时以旧值为界。 */
  startRadius: number
  /** 新卡覆盖终点（米，同三维度量）；0 表示不限。 */
  endRadius: number
  quality: 'standard' | 'fine'
  appearance: {
    /** 参考阔叶林自然色差（0..0.6）。 */
    variation: number
    /** 树位稳定抽样比例；不重新规划近环和中环树位。 */
    density: number
    /** 参考页树冠大小 80 为原始比例，50..120 对应 0.625..1.5。 */
    crownScale: number
    /** 更远环树下投影和冠间遮蔽。 */
    shadows: boolean
    volume: number
    occlusion: number
    transmission: number
  }
  farFade: {
    enabled: boolean
    distance: { start: number; end: number }
    /**
     * 碎化颗粒密度（散列频率；2026-10-01 碎化溶解新增）：值越大颗粒越细（近雾化），
     * 越小颗粒越粗（碎片感越强）。渐变的整体平滑度由「终点−起点」带宽控制。
     */
    grain: number
  }
}

export interface SeedthreeSurfaceCoordinationConfig {
  enabled: boolean
  mode: 'original' | 'blend' | 'replace'
  blend: number
  color: {
    source: 'trees' | 'custom'
    fallback: string
    custom: string
    strength: number
    brightness: number
    saturation: number
    warmth: number
  }
  texture: {
    source: 'procedural' | 'asset'
    /** 仅保存项目资源标识，不保存鉴权下载 URL。 */
    assetId: string | null
    worldSize: number
    rotation: number
    detail: number
  }
  space: { origin: [number, number, number]; seed: number }
  patch: { size: number; variation: number }
  detail: { scale: number; normalStrength: number }
  roughness: number
  contact: { enabled: boolean; strength: number; radiusScale: number; softness: number }
  mask: {
    source: 'all' | 'vegetation' | 'asset'
    assetId: string | null
    excludeAssetId: string | null
    slope: { min: number; max: number }
    height: { min: number | null; max: number | null }
    feather: number
  }
  far: { mode: 'keep' | 'original'; start: number; end: number }
}

export interface SeedthreeFillLightConfig {
  enabled: boolean
  intensity: number
  skyColor: string
  groundColor: string
}

export interface SeedthreeMountainFogConfig {
  color: string | null
  start: number
  density: number
  maxOpacity: number
  height: { enabled: boolean; base: number; falloff: number }
  sunTint: { enabled: boolean; strength: number; power: number }
}

export interface SeedthreeFogConfig {
  enabled: boolean
  /** 原 linear 雾终点；即使选择 mountain 也保留，切回即可恢复。 */
  distance: number
  mode: 'linear' | 'mountain'
  mountain: SeedthreeMountainFogConfig
}

export const DEFAULT_SEEDTHREE_OUTER_RING_CONFIG: SeedthreeOuterRingConfig = {
  enabled: false,
  startRadius: 300,
  endRadius: 0,
  quality: 'standard',
  appearance: {
    variation: 0.38,
    density: 1,
    crownScale: 1,
    shadows: true,
    volume: 1,
    occlusion: 0.4,
    transmission: 0.15,
  },
  farFade: { enabled: false, distance: { start: 800, end: 1400 }, grain: 148 },
}

export const DEFAULT_SEEDTHREE_SURFACE_COORDINATION_CONFIG: SeedthreeSurfaceCoordinationConfig = {
  enabled: false,
  mode: 'original',
  blend: 0.5,
  color: {
    source: 'trees',
    fallback: '#34452b',
    custom: '#34452b',
    strength: 0.6,
    brightness: 1,
    saturation: 1,
    warmth: 0,
  },
  texture: { source: 'procedural', assetId: null, worldSize: 8, rotation: 0, detail: 0.5 },
  space: { origin: [0, 0, 0], seed: 31 },
  patch: { size: 35, variation: 0.12 },
  detail: { scale: 1, normalStrength: 0.3 },
  roughness: 0.95,
  contact: { enabled: false, strength: 0.35, radiusScale: 1, softness: 0.65 },
  mask: {
    source: 'all',
    assetId: null,
    excludeAssetId: null,
    slope: { min: 0, max: 90 },
    height: { min: null, max: null },
    feather: 2,
  },
  far: { mode: 'keep', start: 800, end: 1400 },
}

export const DEFAULT_SEEDTHREE_FILL_LIGHT_CONFIG: SeedthreeFillLightConfig = {
  enabled: false,
  intensity: 0.6,
  skyColor: '#b8cbd4',
  groundColor: '#47533a',
}

export const DEFAULT_SEEDTHREE_MOUNTAIN_FOG_CONFIG: SeedthreeMountainFogConfig = {
  color: null,
  start: 65,
  density: 0.000576,
  maxOpacity: 0.9,
  height: { enabled: false, base: 0, falloff: 150 },
  sunTint: { enabled: false, strength: 0.15, power: 8 },
}

export const SEEDTHREE_MOUNTAIN_RANGES = {
  outerRadius: { min: 0, max: 100000 },
  worldSize: { min: 0.1, max: 10000 },
  colorStrength: { min: 0, max: 1 },
  brightness: { min: 0, max: 2 },
  saturation: { min: 0, max: 2 },
  warmth: { min: -1, max: 1 },
  normalStrength: { min: 0, max: 2 },
  fogDensity: { min: 0, max: 0.02 },
} as const

type RingRange = { middleRadius: number; farRadius: number }
type DeepPatch<T> = {
  [K in keyof T]?: T[K] extends readonly unknown[]
    ? T[K]
    : T[K] extends object
      ? DeepPatch<T[K]>
      : T[K]
}

function record(raw: unknown): Record<string, unknown> {
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {}
}

function finite(raw: unknown, fallback: number): number {
  const n =
    typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : NaN
  return Number.isFinite(n) ? n : fallback
}

function bound(raw: unknown, fallback: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, finite(raw, fallback)))
}

function flag(raw: unknown, fallback: boolean): boolean {
  return typeof raw === 'boolean' ? raw : fallback
}

function color(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback
  const matched = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(raw.trim())
  if (!matched) return fallback
  const hex = matched[1]!.toLowerCase()
  return `#${hex.length === 3 ? [...hex].map(c => c + c).join('') : hex}`
}

function assetId(raw: unknown): string | null {
  return typeof raw === 'string' && /^[\w.-]{1,128}$/.test(raw) ? raw : null
}

function interval(
  raw: unknown,
  fallback: { start: number; end: number },
): {
  start: number
  end: number
} {
  const r = record(raw)
  const start = bound(r.start, fallback.start, 0, 100000)
  const end = bound(r.end, fallback.end, 0, 100000)
  return end > start ? { start, end } : { ...fallback }
}

function mergePatch<T>(current: T, patch: DeepPatch<T>): T {
  const out: Record<string, unknown> = { ...record(current) }
  for (const [key, value] of Object.entries(record(patch))) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue
    if (value === undefined) continue
    const previous = out[key]
    out[key] =
      value !== null &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      previous !== null &&
      typeof previous === 'object' &&
      !Array.isArray(previous)
        ? mergePatch(previous, value as DeepPatch<typeof previous>)
        : value
  }
  return out as T
}

/**
 * 单一交接分界（米）；返回 null 表示新层关闭。
 * ★ 2026-10-01 用户口径：运行时归属按**三维空间距离**（含相机高度与树根高度，
 * streamer `computeOuterOwnership`）判定，与近/中环 spatialDistance 同语义。
 */
export function resolveSeedthreeOuterRingBoundary(
  rings: RingRange,
  outer: SeedthreeOuterRingConfig,
): number | null {
  if (!outer.enabled) return null
  return Math.min(outer.startRadius, rings.farRadius > 0 ? rings.farRadius : Infinity)
}

/** 在旧 LOD 选择之前裁决（distance 为三维空间距离）：legacy 再走原近／中／旧卡链，新层直接走外环。 */
export function resolveSeedthreeOuterRingPartition(
  distance: number,
  rings: RingRange,
  outer: SeedthreeOuterRingConfig,
): 'legacy' | 'outer' | 'none' {
  if (!Number.isFinite(distance) || distance < 0) return 'none'
  const boundary = resolveSeedthreeOuterRingBoundary(rings, outer)
  if (boundary === null)
    return rings.farRadius === 0 || distance < rings.farRadius ? 'legacy' : 'none'
  if (distance < boundary) return 'legacy'
  return outer.endRadius === 0 || distance < outer.endRadius ? 'outer' : 'none'
}

export function normalizeSeedthreeOuterRingConfig(
  raw: unknown,
  rings: RingRange,
): SeedthreeOuterRingConfig {
  const r = record(raw),
    d = DEFAULT_SEEDTHREE_OUTER_RING_CONFIG
  const appearance = record(r.appearance),
    fade = record(r.farFade)
  const boundaryMin = Math.max(0, rings.middleRadius) + 1
  const startRadius = bound(r.startRadius, d.startRadius, boundaryMin, 100000)
  const endInput = bound(r.endRadius, d.endRadius, 0, 100000)
  const effectiveBoundary = Math.min(startRadius, rings.farRadius > 0 ? rings.farRadius : Infinity)
  return {
    enabled: flag(r.enabled, d.enabled),
    startRadius,
    endRadius: endInput > effectiveBoundary ? endInput : 0,
    quality: r.quality === 'fine' ? 'fine' : 'standard',
    appearance: {
      variation: bound(appearance.variation, d.appearance.variation, 0, 0.6),
      density: bound(appearance.density, d.appearance.density, 0.1, 1),
      crownScale: bound(appearance.crownScale, d.appearance.crownScale, 0.625, 1.5),
      shadows: flag(appearance.shadows, d.appearance.shadows),
      volume: bound(appearance.volume, d.appearance.volume, 0, 1.5),
      occlusion: bound(appearance.occlusion, d.appearance.occlusion, 0, 1),
      transmission: bound(appearance.transmission, d.appearance.transmission, 0, 1),
    },
    farFade: {
      enabled: flag(fade.enabled, d.farFade.enabled),
      distance: interval(fade.distance, d.farFade.distance),
      grain: bound(fade.grain, d.farFade.grain, 8, 500),
    },
  }
}

export function patchSeedthreeOuterRingConfig(
  current: SeedthreeOuterRingConfig,
  patch: DeepPatch<SeedthreeOuterRingConfig>,
  rings: RingRange = { middleRadius: 70, farRadius: 0 },
): SeedthreeOuterRingConfig {
  return normalizeSeedthreeOuterRingConfig(mergePatch(current, patch), rings)
}

export function normalizeSeedthreeSurfaceCoordinationConfig(
  raw: unknown,
): SeedthreeSurfaceCoordinationConfig {
  const r = record(raw),
    d = DEFAULT_SEEDTHREE_SURFACE_COORDINATION_CONFIG
  const c = record(r.color),
    t = record(r.texture),
    s = record(r.space)
  const p = record(r.patch),
    detail = record(r.detail),
    contact = record(r.contact)
  const m = record(r.mask),
    slope = record(m.slope),
    height = record(m.height),
    far = record(r.far)
  const origin = Array.isArray(s.origin) ? s.origin : []
  const slopeMin = bound(slope.min, d.mask.slope.min, 0, 90)
  const slopeMax = bound(slope.max, d.mask.slope.max, 0, 90)
  const heightMin = height.min == null ? null : finite(height.min, NaN)
  const heightMax = height.max == null ? null : finite(height.max, NaN)
  const validHeight =
    (heightMin === null || Number.isFinite(heightMin)) &&
    (heightMax === null || Number.isFinite(heightMax)) &&
    (heightMin === null || heightMax === null || heightMin <= heightMax)
  return {
    enabled: flag(r.enabled, d.enabled),
    mode: r.mode === 'blend' || r.mode === 'replace' ? r.mode : 'original',
    blend: bound(r.blend, d.blend, 0, 1),
    color: {
      source: c.source === 'custom' ? 'custom' : 'trees',
      fallback: color(c.fallback, d.color.fallback),
      custom: color(c.custom, d.color.custom),
      strength: bound(c.strength, d.color.strength, 0, 1),
      brightness: bound(c.brightness, d.color.brightness, 0, 2),
      saturation: bound(c.saturation, d.color.saturation, 0, 2),
      warmth: bound(c.warmth, d.color.warmth, -1, 1),
    },
    texture: {
      source: t.source === 'asset' ? 'asset' : 'procedural',
      assetId: assetId(t.assetId),
      worldSize: bound(t.worldSize, d.texture.worldSize, 0.1, 10000),
      rotation: bound(t.rotation, d.texture.rotation, -360, 360),
      detail: bound(t.detail, d.texture.detail, 0, 1),
    },
    space: {
      origin: [
        bound(origin[0], d.space.origin[0], -10000000, 10000000),
        bound(origin[1], d.space.origin[1], -10000000, 10000000),
        bound(origin[2], d.space.origin[2], -10000000, 10000000),
      ],
      seed: Math.round(bound(s.seed, d.space.seed, 0, 2147483647)),
    },
    patch: {
      size: bound(p.size, d.patch.size, 0.1, 10000),
      variation: bound(p.variation, d.patch.variation, 0, 1),
    },
    detail: {
      scale: bound(detail.scale, d.detail.scale, 0.01, 1000),
      normalStrength: bound(detail.normalStrength, d.detail.normalStrength, 0, 2),
    },
    roughness: bound(r.roughness, d.roughness, 0, 1),
    contact: {
      enabled: flag(contact.enabled, d.contact.enabled),
      strength: bound(contact.strength, d.contact.strength, 0, 1),
      radiusScale: bound(contact.radiusScale, d.contact.radiusScale, 0.1, 5),
      softness: bound(contact.softness, d.contact.softness, 0, 1),
    },
    mask: {
      source: m.source === 'vegetation' || m.source === 'asset' ? m.source : 'all',
      assetId: assetId(m.assetId),
      excludeAssetId: assetId(m.excludeAssetId),
      slope: slopeMin <= slopeMax ? { min: slopeMin, max: slopeMax } : { ...d.mask.slope },
      height: validHeight ? { min: heightMin, max: heightMax } : { ...d.mask.height },
      feather: bound(m.feather, d.mask.feather, 0, 10000),
    },
    far: {
      mode: far.mode === 'original' ? 'original' : 'keep',
      ...interval(far, { start: d.far.start, end: d.far.end }),
    },
  }
}

export function patchSeedthreeSurfaceCoordinationConfig(
  current: SeedthreeSurfaceCoordinationConfig,
  patch: DeepPatch<SeedthreeSurfaceCoordinationConfig>,
): SeedthreeSurfaceCoordinationConfig {
  return normalizeSeedthreeSurfaceCoordinationConfig(mergePatch(current, patch))
}

export function normalizeSeedthreeFillLightConfig(raw: unknown): SeedthreeFillLightConfig {
  const r = record(raw),
    d = DEFAULT_SEEDTHREE_FILL_LIGHT_CONFIG
  return {
    enabled: flag(r.enabled, d.enabled),
    intensity: bound(r.intensity, d.intensity, 0, 5),
    skyColor: color(r.skyColor, d.skyColor),
    groundColor: color(r.groundColor, d.groundColor),
  }
}

export function normalizeSeedthreeMountainFogConfig(raw: unknown): SeedthreeMountainFogConfig {
  const r = record(raw),
    d = DEFAULT_SEEDTHREE_MOUNTAIN_FOG_CONFIG
  const height = record(r.height),
    tint = record(r.sunTint)
  const normalizedColor = r.color == null ? '' : color(r.color, '')
  return {
    color: normalizedColor || null,
    start: bound(r.start, d.start, 0, 100000),
    density: bound(r.density, d.density, 0, 0.02),
    maxOpacity: bound(r.maxOpacity, d.maxOpacity, 0, 1),
    height: {
      enabled: flag(height.enabled, d.height.enabled),
      base: bound(height.base, d.height.base, -100000, 100000),
      falloff:
        finite(height.falloff, d.height.falloff) > 0
          ? bound(height.falloff, d.height.falloff, 0.001, 100000)
          : d.height.falloff,
    },
    sunTint: {
      enabled: flag(tint.enabled, d.sunTint.enabled),
      strength: bound(tint.strength, d.sunTint.strength, 0, 1),
      power: bound(tint.power, d.sunTint.power, 1, 64),
    },
  }
}
