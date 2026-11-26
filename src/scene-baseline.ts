import { readFile, realpath } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'

export class VerificationError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

type Vector3 = [number, number, number]
type Light = { enabled: boolean; intensity: number }

export interface SceneLighting {
  enabled: boolean
  ambient: Light & { color: string }
  hemisphere: Light & { skyColor: string; groundColor: string }
  directional: Light & { color: string; direction: Vector3; distance?: number; followGaze: boolean }
}

export type SceneBackground =
  | { mode: 'transparent' }
  | { mode: 'color'; color: string }
  | { mode: 'gradient'; centerColor: string; midColor?: string; edgeColor: string; centerX: number; centerY: number; midOffset: number; opacity?: number; gradientType?: 'linear'; radius?: number }

export interface SceneVignette {
  color: string
  topOpacity: number
  bottomOpacity: number
  topReach: number
  bottomReach: number
}

export interface SceneEnvironmentView {
  zone: 'overview' | 'detail'
  theme: 'light' | 'dark'
}

export interface SceneShadow {
  canvasEnabled: boolean
  castEnabled: boolean
  modelReceiveShadow: boolean
  modelShadowStrength: number
  mapSize: number
  near: number
  far: number
  left: number
  right: number
  bottom: number
  top: number
  bias: number
  normalBias: number
  radius: number
}

export interface ScenePreset {
  id: string
  name: string
  revision: number
}

export type SceneFog =
  | { mode: 'linear'; color: string; near: number; far: number }
  | {
    mode: 'mountain'; color: string; start: number; density: number; maxOpacity: number
    height: { enabled: boolean; base: number; falloff: number }
    sunTint: { enabled: boolean; strength: number; power: number }
  }

export interface SceneBaseline {
  version: string
  container: { id: string; name: string }
  slot: { id: string; containerId: string }
  model: { id: string; name: string; file: string; sha256: string; position: Vector3; rotation: Vector3; scale: Vector3 }
  camera: { position: Vector3; target: Vector3 }
  lighting?: SceneLighting
  background?: SceneBackground
  shadow?: SceneShadow
  fog?: SceneFog
  sky?: { zenith: string; horizon: string }
  vignette?: SceneVignette
  environmentView?: SceneEnvironmentView
  ambience?: { biome: 'temperate' | 'desert'; volume: number }
  wind?: { strength: number; speed: number }
  cloud?: { count: number; altitude: number }
  environmentPreset?: ScenePreset
  source?: unknown
}

export function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {}
}

function text(value: unknown): value is string {
  return typeof value === 'string' && Boolean(value.trim()) && value.length <= 1024
}

function vector(value: unknown): value is Vector3 {
  return Array.isArray(value) && value.length === 3 && value.every(Number.isFinite)
}

function light(value: Record<string, unknown>): value is Record<string, unknown> & Light {
  return typeof value.enabled === 'boolean' && typeof value.intensity === 'number' &&
    Number.isFinite(value.intensity) && value.intensity >= 0
}

function color(value: unknown): value is string {
  return typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value)
}

export function readLighting(value: unknown): SceneLighting | undefined {
  if (value === undefined) return undefined
  const { enabled, ambient: ambientValue, hemisphere: hemisphereValue, directional: directionalValue } = record(value)
  const ambient = record(ambientValue)
  const hemisphere = record(hemisphereValue)
  const directional = record(directionalValue)
  if (typeof enabled !== 'boolean' || !light(ambient) || !color(ambient.color) ||
      !light(hemisphere) || !color(hemisphere.skyColor) || !color(hemisphere.groundColor) ||
      !light(directional) || !color(directional.color) || typeof directional.followGaze !== 'boolean' ||
      (directional.distance !== undefined && (typeof directional.distance !== 'number' ||
        !Number.isFinite(directional.distance) || directional.distance <= 0)) ||
      !vector(directional.direction) || Math.abs(Math.hypot(...directional.direction) - 1) > 1e-6) {
    throw new VerificationError(503, '验证灯光配置无效，请检查开关、非负强度、十六进制颜色和太阳单位方向。')
  }
  return {
    enabled,
    ambient: { enabled: ambient.enabled, intensity: ambient.intensity, color: ambient.color },
    hemisphere: {
      enabled: hemisphere.enabled, intensity: hemisphere.intensity,
      skyColor: hemisphere.skyColor, groundColor: hemisphere.groundColor,
    },
    directional: {
      enabled: directional.enabled, intensity: directional.intensity, color: directional.color,
      direction: directional.direction, followGaze: directional.followGaze,
      ...(typeof directional.distance === 'number' && { distance: directional.distance }),
    },
  }
}

export function readBackground(value: unknown): SceneBackground {
  const { mode, color: base, centerColor, midColor, edgeColor, centerX, centerY, midOffset, opacity, gradientType, radius } = record(value)
  const percent = (n: unknown): n is number => typeof n === 'number' && n >= 0 && n <= 100
  if (mode === 'transparent') return { mode }
  if (mode === 'color' && color(base)) return { mode, color: base }
  if (mode === 'gradient' && color(centerColor) && (midColor === undefined || color(midColor)) && color(edgeColor) &&
      percent(centerX) && percent(centerY) && percent(midOffset) &&
      (opacity === undefined || (typeof opacity === 'number' && opacity >= 0 && opacity <= 1)) &&
      (gradientType === undefined || gradientType === 'linear') &&
      (radius === undefined || (typeof radius === 'number' && radius >= 1 && radius <= 200))) {
    return { mode, centerColor, midColor, edgeColor, centerX, centerY, midOffset, opacity,
      ...(gradientType ? { gradientType } : {}), ...(radius ? { radius } : {}) }
  }
  throw new VerificationError(503, '验证预设背景无效，请检查背景模式、颜色和渐变位置。')
}

function within(root: string, path: string): boolean {
  const rel = relative(root, path)
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)
}

export function snapshotEnvironmentOverride(override: unknown) {
  if (override === undefined) return undefined
  const allowed = new Set(['enabled', 'appearance', 'background', 'lighting', 'atmosphere'])
  const forbidden = new Set(['__proto__', 'constructor', 'prototype', 'schemaVersion', 'byContainerId', 'migration', 'level', 'containerId', 'slotId'])
  const hasForbidden = (value: unknown): boolean => value !== null && typeof value === 'object' &&
    Object.entries(value).some(([key, child]) => forbidden.has(key) || hasForbidden(child))
  if (override === null || typeof override !== 'object' || Array.isArray(override) ||
      Object.keys(override).some(key => !allowed.has(key)) || hasForbidden(override)) {
    throw new VerificationError(503, '容器环境覆盖只能修改环境、主题、背景、灯光及氛围配置。')
  }
  return structuredClone(record(override))
}

function assetPath(root: string, file: string): string {
  const path = resolve(root, file)
  if (isAbsolute(file) || !within(root, path) || /[:\\\0]/.test(file) || !file.toLowerCase().endsWith('.glb')) {
    throw new VerificationError(503, '验证模型文件必须是基线目录内的 GLB 相对路径。')
  }
  return path
}

export async function readBaseline(file: string): Promise<SceneBaseline> {
  let value: unknown
  try {
    value = JSON.parse(await readFile(file, 'utf8'))
  } catch {
    throw new VerificationError(503, '无法读取验证基线，请检查配置的清单路径和 JSON 格式。')
  }
  const source = record(value)
  const container = record(source.container)
  const slot = record(source.slot)
  const model = record(source.model)
  const camera = record(source.camera)
  if (!text(source.version) || !text(container.id) || !text(container.name) ||
      !text(slot.id) || slot.containerId !== container.id || !text(model.id) || !text(model.name) ||
      !text(model.file) || !text(model.sha256) || !/^[0-9a-f]{64}$/.test(model.sha256) ||
      !vector(model.position) || !vector(model.rotation) || !vector(model.scale) || model.scale.includes(0) ||
      !vector(camera.position) || !vector(camera.target)) {
    throw new VerificationError(503, '验证基线不完整。请检查版本、容器与槽位关系、模型变换、校验值和镜头坐标。')
  }
  const target = camera.target
  if (camera.position.every((v, i) => v === target[i])) {
    throw new VerificationError(503, '验证基线的镜头位置与观察目标重合，请调整镜头配置。')
  }
  assetPath(dirname(resolve(file)), model.file)
  return {
    version: source.version,
    container: { id: container.id, name: container.name },
    slot: { id: slot.id, containerId: container.id },
    model: {
      id: model.id, name: model.name, file: model.file, sha256: model.sha256,
      position: model.position, rotation: model.rotation, scale: model.scale,
    },
    camera: { position: camera.position, target },
    lighting: readLighting(source.lighting),
    source: source.source,
  }
}

export async function readSceneModel(root: string, model: SceneBaseline['model'], missingFile?: string) {
  try {
    const path = await realpath(missingFile ?? assetPath(root, model.file))
    if (missingFile || !within(await realpath(root), path)) {
      throw new VerificationError(409, '模型文件与验证基线不符，请检查模型位置。')
    }
    const bytes = await readFile(path)
    if (createHash('sha256').update(bytes).digest('hex') !== model.sha256) {
      throw new VerificationError(409, '模型文件校验失败，请恢复清单指定版本后重新验证。')
    }
    return bytes
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new VerificationError(404, '找不到验证模型文件，请检查本轮模型和基线清单。')
    }
    throw error
  }
}
