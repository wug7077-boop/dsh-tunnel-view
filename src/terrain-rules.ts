import { asRecord, HttpDomainError } from './domain-error.js'
import type { TerrainBendConfig } from './terrain-contract.js'

type Vector = [number, number, number]

export interface NormalizedTerrainBinding {
  enabled: boolean
  modelId: number | null
  meshPattern?: string
  position: Vector
  rotation: Vector
  bend: TerrainBendConfig
}

export function validateTerrainBend(value: unknown): TerrainBendConfig {
  const { enabled, bendStart, radius, fadeStart, fadeEnd } = asRecord(value)
  if (typeof enabled !== 'boolean') throw new HttpDomainError(400, '弯曲开关必须为布尔值。')
  if (!finite(bendStart) || bendStart < 0 || !finite(radius) || radius <= 0) {
    throw new HttpDomainError(400, '平直半径须非负，曲率半径须大于零。')
  }
  if (!finite(fadeStart) || fadeStart < 0 || !finite(fadeEnd) || fadeEnd < fadeStart) {
    throw new HttpDomainError(400, '淡出起止距离须非负，结束距离不能小于起始距离。')
  }
  return { enabled, bendStart, radius, fadeStart, fadeEnd }
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function vector(value: unknown, label: string): Vector {
  if (!Array.isArray(value) || value.length !== 3 || ![value[0], value[1], value[2]].every(finite)) {
    throw new HttpDomainError(400, label + '须包含三个有限数值。')
  }
  return [value[0], value[1], value[2]]
}

export function normalizeTerrainBinding(input: unknown): NormalizedTerrainBinding {
  const { enabled, modelId, meshPattern, position, rotation, bend } = asRecord(input)
  if (typeof enabled !== 'boolean' || (modelId !== null && (!finite(modelId) || !Number.isSafeInteger(modelId) || modelId < 1))) {
    throw new HttpDomainError(400, '请提供有效的启用状态与地形模型标识。')
  }
  if (enabled && modelId === null) throw new HttpDomainError(400, '启用地形须选择模型。')
  if (meshPattern !== undefined && typeof meshPattern !== 'string') throw new HttpDomainError(400, '网格前缀须为文本。')
  return {
    enabled, modelId, meshPattern: meshPattern?.trim() || undefined,
    position: vector(position, '位置'), rotation: vector(rotation, '旋转'), bend: validateTerrainBend(bend),
  }
}

export function terrainBendOffset(x: number, z: number, config: TerrainBendConfig): number {
  if (!config.enabled) return 0
  const delta = Math.hypot(x, z) - config.bendStart
  return delta > 0 ? -(delta * delta) / (2 * config.radius) : 0
}
