/** 版本化、模板归属的地面外观契约。 */
import { isAppearanceColor } from '../validation/appearance-color'
import type { SceneRuleOwnershipKey } from './scene-container'
import {
  normalizeOwner,
  ownerFromContainerId,
  resolveRuleByOwner,
  ruleOwnershipKey,
} from './scene-container'

import { DEFAULT_SCENE_CONFIG, type GroundPlane, type GroundReflectionConfig } from './scene-config'
export type { GroundPlane } from './scene-config'
export interface GroundLayout {
  groundPlane: GroundPlane
  yOffset: number
  position: [number, number, number]
  size: number
  followCamera: boolean
  enablePicking: boolean
}
export interface GroundPlate {
  enabled: boolean
  color: string
  opacity: number
  roughness: number
  edgeFade: number
  metalness?: number
  layout?: GroundLayout
}
export interface GroundGrid {
  enabled: boolean
  style?: 'static' | 'matrix'
  color: string
  opacity: number
  majorEnabled: boolean
  majorSpacing: number
  minorSpacing: number
  minorLineWidth: number
  majorLineWidth: number
  fadeDistance: number
}
export interface GroundShadow {
  enabled: boolean
  color: string
  opacity: number
  yOffset: number
  position: [number, number, number]
  size: number
  followCamera: boolean
  edgeFade: number
  shadowColor: string
  shadowStrength: number
}
export interface GroundVariant {
  plate?: Partial<Pick<GroundPlate, 'color' | 'opacity' | 'roughness' | 'edgeFade'>>
  grid?: Partial<Pick<GroundGrid, 'color' | 'opacity' | 'minorLineWidth' | 'majorLineWidth'>>
  shadow?: Partial<
    Pick<GroundShadow, 'color' | 'opacity' | 'edgeFade' | 'shadowColor' | 'shadowStrength'>
  >
}
export interface GroundSurfaceConfig {
  /** 表面级总开关：false = 无地面（四类地面元素全部不渲染）；缺省 = 显示。 */
  enabled?: boolean
  layout: GroundLayout
  plate: GroundPlate
  grid: GroundGrid
  shadow: GroundShadow
  variants: { dark?: GroundVariant; light?: GroundVariant }
  reflection?: GroundReflectionConfig
}
export interface GroundRule {
  id: string
  name: string
  enabled: boolean
  owner?: SceneRuleOwnershipKey
  containerId?: string
  surface: GroundSurfaceConfig
}
export interface GroundConfigRecord {
  appearanceVersion: 2
  schemaVersion?: number
  revision?: number
  legacySnapshot?: unknown
  default: GroundSurfaceConfig
  rules: GroundRule[]
}

export const DEFAULT_GROUND_SURFACE: GroundSurfaceConfig = {
  layout: {
    groundPlane: 'xz',
    yOffset: -0.5,
    position: [0, 0, 0],
    size: 2000,
    followCamera: false,
    enablePicking: false,
  },
  plate: { enabled: false, color: '#16222c', opacity: 1, roughness: 1, edgeFade: 0.7 },
  grid: {
    enabled: false,
    color: '#96b2bc',
    opacity: 0.55,
    majorEnabled: true,
    majorSpacing: 10,
    minorSpacing: 1,
    minorLineWidth: 0.7,
    majorLineWidth: 1,
    fadeDistance: 400,
  },
  shadow: {
    enabled: false,
    color: '#ffffff',
    opacity: 0.65,
    yOffset: -0.5,
    position: [0, 0, 0],
    size: 1000,
    followCamera: false,
    edgeFade: 0.7,
    shadowColor: '#000000',
    shadowStrength: 0.6,
  },
  variants: {
    dark: { plate: { color: '#0f1921' }, grid: { color: '#96b2bc', opacity: 0.55 } },
    light: { plate: { color: '#ebf3f5' }, grid: { color: '#2f4a52', opacity: 0.75 } },
  },
}
const record = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x)
const finite = (x: unknown, d: number) => (typeof x === 'number' && Number.isFinite(x) ? x : d)
const bool = (x: unknown, d: boolean) => (typeof x === 'boolean' ? x : d)
const color = (x: unknown, d: string) => (isAppearanceColor(x) ? x : d)
const vec3 = (x: unknown, d: [number, number, number]): [number, number, number] =>
  Array.isArray(x) && x.length === 3 && x.every(v => typeof v === 'number' && Number.isFinite(v))
    ? ([...x] as [number, number, number])
    : [...d]
function normalizePlate(raw: unknown, d: GroundPlate): GroundPlate {
  const x = record(raw) ? raw : {}
  return {
    enabled: bool(x.enabled, d.enabled),
    color: color(x.color, d.color),
    opacity: finite(x.opacity, d.opacity),
    roughness: finite(x.roughness, d.roughness),
    edgeFade: finite(x.edgeFade, d.edgeFade),
    ...(typeof x.metalness === 'number' ? { metalness: x.metalness } : {}),
    ...(record(x.layout)
      ? { layout: normalizeGroundLayout(x.layout, d.layout ?? DEFAULT_GROUND_SURFACE.layout) }
      : {}),
  }
}
function normalizeGrid(raw: unknown, d: GroundGrid): GroundGrid {
  const x = record(raw) ? raw : {}
  return {
    enabled: bool(x.enabled, d.enabled),
    ...(x.style === 'static' || x.style === 'matrix' ? { style: x.style } : {}),
    color: color(x.color, d.color),
    opacity: finite(x.opacity, d.opacity),
    majorEnabled: bool(x.majorEnabled, d.majorEnabled),
    majorSpacing: finite(x.majorSpacing, d.majorSpacing),
    minorSpacing: finite(x.minorSpacing, d.minorSpacing),
    minorLineWidth: finite(x.minorLineWidth, d.minorLineWidth),
    majorLineWidth: finite(x.majorLineWidth, d.majorLineWidth),
    fadeDistance: finite(x.fadeDistance, d.fadeDistance),
  }
}
function normalizeShadow(raw: unknown, d: GroundShadow): GroundShadow {
  const x = record(raw) ? raw : {}
  return {
    enabled: bool(x.enabled, d.enabled),
    color: color(x.color, d.color),
    opacity: finite(x.opacity, d.opacity),
    yOffset: finite(x.yOffset, d.yOffset),
    position: vec3(x.position, d.position),
    size: finite(x.size, d.size),
    followCamera: bool(x.followCamera, d.followCamera),
    edgeFade: finite(x.edgeFade, d.edgeFade),
    shadowColor: color(x.shadowColor, d.shadowColor),
    shadowStrength: finite(x.shadowStrength, d.shadowStrength),
  }
}
function normalizeGroundLayout(raw: unknown, d: GroundLayout): GroundLayout {
  const x = record(raw) ? raw : {}
  return {
    groundPlane: x.groundPlane === 'xy' || x.groundPlane === 'yz' ? x.groundPlane : d.groundPlane,
    yOffset: finite(x.yOffset, d.yOffset),
    position: vec3(x.position, d.position),
    size: finite(x.size, d.size),
    followCamera: bool(x.followCamera, d.followCamera),
    enablePicking: bool(x.enablePicking, d.enablePicking),
  }
}
function normalizeReflection(raw: unknown): GroundReflectionConfig | undefined {
  if (!record(raw)) return undefined
  return {
    enabled: bool(raw.enabled, false),
    mirror: finite(raw.mirror, 0.35),
    blur:
      Array.isArray(raw.blur) && raw.blur.length === 2
        ? [finite(raw.blur[0], 150), finite(raw.blur[1], 50)]
        : [150, 50],
    mixBlur: finite(raw.mixBlur, 0.6),
    resolution: finite(raw.resolution, 1024),
    mixStrength: finite(raw.mixStrength, 0.7),
    depthScale: finite(raw.depthScale, 0.8),
    position: vec3(raw.position, [0, 0, 6700]),
  }
}
function isLegacyGroundSurface(value: unknown): value is Record<string, unknown> {
  return record(value) && (value.style === 'solid' || value.style === 'matrix')
}
function normalizeLegacyGroundSurface(x: Record<string, unknown>): GroundSurfaceConfig {
  if (x.style !== 'solid' && x.style !== 'matrix') throw new Error('ground-config 未知旧地面风格')

  const oldDefaults = DEFAULT_SCENE_CONFIG.l1.grid
  const oldShadow = oldDefaults.shadowPlane
  const enabled = x.enabled !== false
  const shadowPlane = record(x.shadowPlane) ? x.shadowPlane : {}
  const shadowPlaneEnabled = shadowPlane.enabled !== false
  const plane = x.groundPlane === 'xy' || x.groundPlane === 'yz' ? x.groundPlane : 'xz'
  const legacyLayout = normalizeGroundLayout(
    {
      groundPlane: plane,
      yOffset: x.yOffset,
      position: x.position,
      size: x.size,
      followCamera: x.followCamera,
      enablePicking: x.enablePicking,
    },
    { ...DEFAULT_GROUND_SURFACE.layout, followCamera: oldDefaults.followCamera },
  )
  const plateLayout: GroundLayout = {
    groundPlane: plane,
    yOffset: finite(shadowPlane.yOffset, -0.5),
    position: vec3(shadowPlane.position, [0, 0, 0]),
    size: finite(shadowPlane.size, 1000),
    followCamera: bool(shadowPlane.followCamera, true),
    enablePicking: false,
  }
  const reflection = normalizeReflection(x.reflection)
  return {
    enabled: true,
    layout: legacyLayout,
    plate: {
      enabled: enabled && x.style === 'solid' && shadowPlaneEnabled,
      color: color(shadowPlane.color, oldShadow.color),
      opacity: finite(shadowPlane.opacity, oldShadow.opacity),
      roughness: finite(shadowPlane.roughness, oldShadow.roughness),
      edgeFade: finite(shadowPlane.edgeFade, oldShadow.edgeFade),
      metalness: finite(shadowPlane.metalness, oldShadow.metalness),
      layout: plateLayout,
    },
    grid: {
      ...normalizeGrid(
        {
          enabled: enabled && x.style === 'matrix',
          style: x.style === 'matrix' ? 'matrix' : 'static',
          color: x.color,
          opacity: x.opacity,
          majorEnabled: x.majorEnabled,
          majorSpacing: x.majorSpacing,
          minorSpacing: x.minorSpacing,
          minorLineWidth: x.minorLineWidth,
          majorLineWidth: x.majorLineWidth,
          fadeDistance: x.fadeDistance,
        },
        { ...oldDefaults, style: 'matrix' },
      ),
    },
    shadow: normalizeShadow(
      {
        enabled: enabled && shadowPlaneEnabled,
        color: shadowPlane.color,
        opacity: shadowPlane.opacity,
        yOffset: shadowPlane.yOffset,
        position: shadowPlane.position,
        size: shadowPlane.size,
        followCamera: shadowPlane.followCamera,
        edgeFade: shadowPlane.edgeFade,
        shadowColor: shadowPlane.shadowColor,
        shadowStrength: shadowPlane.shadowStrength,
      },
      oldShadow,
    ),
    variants: { dark: {}, light: {} },
    ...(reflection ? { reflection } : {}),
  }
}
export function normalizeGroundSurface(value: unknown): GroundSurfaceConfig {
  // 创建入口显式采用新默认配方；显式对象不会替用户补主题覆盖。
  if (value === undefined) return normalizeGroundSurface(DEFAULT_GROUND_SURFACE)

  const x = record(value) ? value : {}
  if ('style' in x) {
    if (!isLegacyGroundSurface(x)) throw new Error('ground-config 未知旧地面风格')
    return normalizeLegacyGroundSurface(x)
  }
  const l = record(x.layout) ? x.layout : {},
    d = DEFAULT_GROUND_SURFACE.layout
  const variants = record(x.variants) ? x.variants : {}
  const normalizeVariant = (v: unknown): GroundVariant => {
    if (!record(v)) return {}

    const copy = <T extends object>(raw: unknown, allowed: (keyof T)[]): Partial<T> | undefined => {
      if (!record(raw)) return undefined
      const entries = Object.entries(raw).filter(([key]) => allowed.includes(key as keyof T))
      return entries.length ? (Object.fromEntries(entries) as Partial<T>) : undefined
    }

    const plate = copy<NonNullable<GroundVariant['plate']>>(v.plate, [
      'color',
      'opacity',
      'roughness',
      'edgeFade',
    ])
    const grid = copy<NonNullable<GroundVariant['grid']>>(v.grid, [
      'color',
      'opacity',
      'minorLineWidth',
      'majorLineWidth',
    ])
    const shadow = copy<NonNullable<GroundVariant['shadow']>>(v.shadow, [
      'color',
      'opacity',
      'edgeFade',
      'shadowColor',
      'shadowStrength',
    ])

    // 显式主题仅保存用户提供的视觉字段，未设置的主题保持空覆盖。
    return {
      ...(plate ? { plate } : {}),
      ...(grid ? { grid } : {}),
      ...(shadow ? { shadow } : {}),
    }
  }
  return {
    enabled: bool(x.enabled, true),
    layout: normalizeGroundLayout(l, d),
    plate: normalizePlate(x.plate, DEFAULT_GROUND_SURFACE.plate),
    grid: normalizeGrid(x.grid, DEFAULT_GROUND_SURFACE.grid),
    shadow: normalizeShadow(x.shadow, DEFAULT_GROUND_SURFACE.shadow),
    variants: {
      dark: normalizeVariant(variants.dark),
      light: normalizeVariant(variants.light),
    },
    ...(normalizeReflection(x.reflection) ? { reflection: normalizeReflection(x.reflection) } : {}),
  }
}
function normalizeRule(v: unknown): GroundRule | null {
  if (!record(v)) return null
  const id = typeof v.id === 'string' ? v.id.trim() : ''
  const name = typeof v.name === 'string' ? v.name.trim() : ''
  const cid = typeof v.containerId === 'string' ? v.containerId.trim() : ''
  const given = v.owner !== undefined && v.owner !== null
  const owner = normalizeOwner(v.owner) ?? (given ? null : ownerFromContainerId(cid))
  if (!id || !name || !owner) return null
  return {
    id,
    name,
    enabled: v.enabled !== false,
    owner,
    surface: normalizeGroundSurface(v.surface),
  }
}
export function normalizeGroundConfig(value: unknown): GroundConfigRecord {
  const x = record(value) ? value : {}
  if (x.appearanceVersion !== undefined && x.appearanceVersion !== 2)
    throw new Error('ground-config 旧版本必须经显式离线迁移')
  const rules = Array.isArray(x.rules) ? x.rules : []
  const legacySurfaces = [
    x.default,
    ...rules.map(rule => (record(rule) ? rule.surface : undefined)),
  ]
  const isLegacyRead =
    x.appearanceVersion === undefined && legacySurfaces.some(isLegacyGroundSurface)
  if (x.appearanceVersion === undefined && Object.keys(x).length && !isLegacyRead)
    throw new Error('ground-config 旧版本必须经显式离线迁移')
  return {
    appearanceVersion: 2,
    ...(typeof x.schemaVersion === 'number' ? { schemaVersion: x.schemaVersion } : {}),
    ...(typeof x.revision === 'number' ? { revision: x.revision } : {}),
    ...(x.legacySnapshot !== undefined ? { legacySnapshot: x.legacySnapshot } : {}),
    default: normalizeGroundSurface(x.default),
    rules: rules.map(normalizeRule).filter((r): r is GroundRule => r !== null),
  }
}
export function groundRuleKeyOf(rule: GroundRule): string | null {
  return rule.owner ? ruleOwnershipKey(rule.owner) : null
}
export function validateGroundRuleOwnerShapes(value: unknown): string[] {
  const x = record(value) ? value : null
  if (!x || !Array.isArray(x.rules)) return []
  const e: string[] = []
  x.rules.forEach((r, i) => {
    if (record(r) && r.owner !== undefined && r.owner !== null) {
      const owner = normalizeOwner(r.owner)
      if (!owner) e.push(`rules[${i}] owner 形状非法`)
    }
  })
  return e
}
export function validateGroundSurface(value: unknown): string[] {
  if (!record(value)) return ['地面表面必须为对象']
  const errors: string[] = []
  const allowed: Record<string, string[]> = {
    layout: ['groundPlane', 'yOffset', 'position', 'size', 'followCamera', 'enablePicking'],
    plate: ['enabled', 'color', 'opacity', 'roughness', 'edgeFade', 'metalness', 'layout'],
    grid: [
      'enabled',
      'style',
      'color',
      'opacity',
      'majorEnabled',
      'majorSpacing',
      'minorSpacing',
      'minorLineWidth',
      'majorLineWidth',
      'fadeDistance',
    ],
    shadow: [
      'enabled',
      'color',
      'opacity',
      'yOffset',
      'position',
      'size',
      'followCamera',
      'edgeFade',
      'shadowColor',
      'shadowStrength',
    ],
    variants: ['dark', 'light'],
    reflection: [
      'enabled',
      'mirror',
      'blur',
      'mixBlur',
      'resolution',
      'mixStrength',
      'depthScale',
      'position',
    ],
  }
  for (const key of ['style', 'shadowPlane']) if (key in value) errors.push(`${key} 已退役`)
  for (const key of Object.keys(value))
    if (!(key in allowed) && !['style', 'shadowPlane', 'enabled'].includes(key))
      errors.push(`${key} 未知字段`)
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean')
    errors.push('enabled 必须为布尔值')
  for (const group of Object.keys(allowed)) {
    const raw = value[group]
    if (!record(raw)) {
      if (!['variants', 'reflection'].includes(group) || raw !== undefined)
        errors.push(`${group} 必须为对象`)
      continue
    }
    const keys = group === 'variants' ? ['dark', 'light'] : allowed[group]
    for (const key of Object.keys(raw))
      if (!keys.includes(key)) errors.push(`${group}.${key} 未知字段`)
  }
  if (record(value.variants)) {
    for (const [theme, variant] of Object.entries(value.variants)) {
      if (!['dark', 'light'].includes(theme) || !record(variant)) {
        errors.push(`variants.${theme} 结构非法`)
        continue
      }
      for (const [group, fields] of Object.entries(variant)) {
        const visualFields: Record<string, string[]> = {
          plate: ['color', 'opacity', 'roughness', 'edgeFade'],
          grid: ['color', 'opacity', 'minorLineWidth', 'majorLineWidth'],
          shadow: ['color', 'opacity', 'edgeFade', 'shadowColor', 'shadowStrength'],
        }
        if (!visualFields[group] || !record(fields)) {
          errors.push(`variants.${theme}.${group} 只允许视觉参数`)
          continue
        }
        for (const [key, item] of Object.entries(fields)) {
          if (!visualFields[group].includes(key))
            errors.push(`variants.${theme}.${group}.${key} 不在样式白名单`)
          if (
            ['color', 'shadowColor'].includes(key) &&
            (typeof item !== 'string' || color(item, '') === '')
          )
            errors.push(`variants.${theme}.${group}.${key} 颜色格式非法`)
          if (
            ['opacity', 'roughness', 'edgeFade', 'shadowStrength'].includes(key) &&
            (typeof item !== 'number' || !Number.isFinite(item) || item < 0 || item > 1)
          )
            errors.push(`variants.${theme}.${group}.${key} 数值非法`)
          if (
            ['minorLineWidth', 'majorLineWidth'].includes(key) &&
            (typeof item !== 'number' || !Number.isFinite(item) || item <= 0)
          )
            errors.push(`variants.${theme}.${group}.${key} 数值非法`)
        }
      }
    }
  }
  const checkNumber = (path: string, raw: unknown, min?: number, max?: number) => {
    if (
      raw !== undefined &&
      (typeof raw !== 'number' ||
        !Number.isFinite(raw) ||
        (min !== undefined && raw < min) ||
        (max !== undefined && raw > max))
    )
      errors.push(`${path} 数值非法`)
  }
  const validateLayout = (layout: unknown, path: string) => {
    if (!record(layout)) {
      errors.push(`${path} 必须为对象`)
      return
    }
    const layoutKeys = [
      'groundPlane',
      'yOffset',
      'position',
      'size',
      'followCamera',
      'enablePicking',
    ]
    for (const key of Object.keys(layout))
      if (!layoutKeys.includes(key)) errors.push(`${path}.${key} 未知字段`)
    for (const key of ['followCamera', 'enablePicking'])
      if (layout[key] !== undefined && typeof layout[key] !== 'boolean')
        errors.push(`${path}.${key} 必须为布尔值`)
    checkNumber(`${path}.yOffset`, layout.yOffset)
    checkNumber(`${path}.size`, layout.size, Number.MIN_VALUE)
    if (
      layout.position !== undefined &&
      (!Array.isArray(layout.position) ||
        layout.position.length !== 3 ||
        layout.position.some(n => typeof n !== 'number' || !Number.isFinite(n)))
    )
      errors.push(`${path}.position 必须为三个有限数`)
    if (
      layout.groundPlane !== undefined &&
      !['xz', 'xy', 'yz'].includes(String(layout.groundPlane))
    )
      errors.push(`${path}.groundPlane 非法`)
  }
  if (
    record(value.grid) &&
    value.grid.style !== undefined &&
    !['static', 'matrix'].includes(String(value.grid.style))
  )
    errors.push('grid.style 非法')
  if (record(value.plate)) {
    checkNumber('plate.metalness', value.plate.metalness, 0, 1)
    if (value.plate.layout !== undefined) validateLayout(value.plate.layout, 'plate.layout')
  }
  if (value.reflection !== undefined) {
    const reflection = value.reflection
    if (!record(reflection)) errors.push('reflection 必须为对象')
    else {
      for (const key of Object.keys(reflection))
        if (!allowed.reflection.includes(key)) errors.push(`reflection.${key} 未知字段`)
      if (typeof reflection.enabled !== 'boolean') errors.push('reflection.enabled 必须为布尔值')
      for (const key of ['mirror', 'mixBlur', 'resolution', 'mixStrength', 'depthScale'])
        if (typeof reflection[key] !== 'number') errors.push(`reflection.${key} 必须为数值`)
      checkNumber('reflection.mirror', reflection.mirror, 0, 1)
      checkNumber('reflection.mixBlur', reflection.mixBlur, 0, 1)
      checkNumber('reflection.resolution', reflection.resolution, Number.MIN_VALUE)
      checkNumber('reflection.mixStrength', reflection.mixStrength, 0)
      checkNumber('reflection.depthScale', reflection.depthScale, 0)
      if (
        !Array.isArray(reflection.blur) ||
        reflection.blur.length !== 2 ||
        reflection.blur.some(n => typeof n !== 'number' || !Number.isFinite(n) || n < 0)
      )
        errors.push('reflection.blur 必须为两个有限数')
      if (
        !Array.isArray(reflection.position) ||
        reflection.position.length !== 3 ||
        reflection.position.some(n => typeof n !== 'number' || !Number.isFinite(n))
      )
        errors.push('reflection.position 必须为三个有限数')
    }
  }
  for (const group of ['plate', 'grid', 'shadow'] as const) {
    const raw = value[group]
    if (!record(raw)) continue
    for (const [key, item] of Object.entries(raw)) {
      if (
        ['enabled', 'majorEnabled', 'followCamera', 'enablePicking'].includes(key) &&
        typeof item !== 'boolean'
      )
        errors.push(`${group}.${key} 必须为布尔值`)
      if (
        ['color', 'shadowColor'].includes(key) &&
        (typeof item !== 'string' || color(item, '') === '')
      )
        errors.push(`${group}.${key} 颜色格式非法`)
      if (['opacity', 'roughness', 'edgeFade', 'shadowStrength'].includes(key))
        checkNumber(`${group}.${key}`, item, 0, 1)
      if (key === 'yOffset') checkNumber(`${group}.${key}`, item)
      if (
        [
          'majorSpacing',
          'minorSpacing',
          'size',
          'fadeDistance',
          'minorLineWidth',
          'majorLineWidth',
        ].includes(key)
      )
        checkNumber(`${group}.${key}`, item, Number.MIN_VALUE)
      if (
        key === 'position' &&
        (!Array.isArray(item) ||
          item.length !== 3 ||
          item.some(n => typeof n !== 'number' || !Number.isFinite(n)))
      )
        errors.push(`${group}.position 必须为三个有限数`)
    }
  }
  if (record(value.layout)) {
    validateLayout(value.layout, 'layout')
  }
  return errors
}
export function validateGroundRules(rules: GroundRule[]): string[] {
  const e: string[] = []
  const ids = new Set<string>(),
    owners = new Set<string>()
  for (const r of rules) {
    if (!r.id.trim() || ids.has(r.id)) e.push('配置 ID 必须唯一且不能为空')
    ids.add(r.id)
    if (!r.name.trim()) e.push('配置名称不能为空')
    const k = groundRuleKeyOf(r)
    if (!k) e.push('规则必须绑定 owner（templateId 或旧 containerId）')
    else if (owners.has(k)) e.push('一个模板/主体只能绑定一条地面配置')
    if (k) owners.add(k)
    e.push(...validateGroundSurface(r.surface))
  }
  return e
}
export function validateGroundConfig(value: unknown): string[] {
  if (!record(value)) return ['地面配置必须为对象']
  const errors: string[] = []
  const rootKeys = new Set([
    'appearanceVersion',
    'schemaVersion',
    'revision',
    'legacySnapshot',
    'default',
    'rules',
  ])
  for (const key of Object.keys(value)) if (!rootKeys.has(key)) errors.push(`${key} 未知字段`)
  if (value.appearanceVersion !== 2) errors.push('appearanceVersion 必须为 2')
  errors.push(...validateGroundSurface(value.default))
  if (!Array.isArray(value.rules)) return [...errors, 'rules 必须为数组']
  errors.push(...validateGroundRuleOwnerShapes(value))
  if (value.appearanceVersion === 2) {
    const normalized = normalizeGroundConfig(value)
    if (normalized.rules.length !== value.rules.length)
      errors.push('rules 含无效规则，拒绝静默丢弃')
    errors.push(...validateGroundRules(normalized.rules))
  }
  value.rules.forEach((rule, index) => {
    if (record(rule)) {
      if (typeof rule.enabled !== 'boolean') errors.push(`rules[${index}].enabled 必须为布尔值`)
      if (typeof rule.id !== 'string' || !rule.id.trim())
        errors.push(`rules[${index}].id 必须为非空字符串`)
      if (typeof rule.name !== 'string' || !rule.name.trim())
        errors.push(`rules[${index}].name 必须为非空字符串`)
      if (rule.containerId !== undefined)
        errors.push(`rules[${index}].containerId 已退役，请使用 owner`)
      for (const key of Object.keys(rule))
        if (!['id', 'name', 'enabled', 'owner', 'containerId', 'surface'].includes(key))
          errors.push(`rules[${index}].${key} 未知字段`)
      errors.push(
        ...validateGroundSurface(rule.surface).map(message => `rules[${index}].${message}`),
      )
    } else errors.push(`rules[${index}] 必须为对象`)
  })
  return errors
}
export function resolveGroundRule(
  config: GroundConfigRecord | null | undefined,
  target: string | SceneRuleOwnershipKey | null | undefined,
): GroundRule | null {
  const owner =
    target == null || typeof target === 'string'
      ? ownerFromContainerId(typeof target === 'string' ? target : '')
      : target
  if (!owner) return null
  const hit = resolveRuleByOwner(config?.rules, owner, groundRuleKeyOf)
  return hit && validateGroundRules([hit]).length === 0 ? hit : null
}
export function resolveGroundSurface(
  config: GroundConfigRecord | null | undefined,
  target: string | SceneRuleOwnershipKey | null | undefined,
): GroundSurfaceConfig {
  return resolveGroundRule(config, target)?.surface ?? normalizeGroundSurface(config?.default)
}
export function resolveGroundVariant(
  surface: GroundSurfaceConfig,
  theme: 'dark' | 'light' | 'custom',
): GroundSurfaceConfig {
  if (theme === 'custom') return surface
  const variant = surface.variants[theme]
  return variant
    ? {
        ...surface,
        plate: { ...surface.plate, ...variant.plate },
        grid: { ...surface.grid, ...variant.grid },
        shadow: { ...surface.shadow, ...variant.shadow },
      }
    : surface
}
/** 表面级「无地面」总开关的唯一语义点：缺省视为显示；明暗变体不覆盖该开关。 */
export function isGroundSurfaceVisible(surface: GroundSurfaceConfig): boolean {
  return surface.enabled !== false
}
