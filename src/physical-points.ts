import type { PointValue } from './device-state-rules.js'
export interface PointDefinition {
  pointKey: string
  name: string
  type: 'boolean' | 'number' | 'enum' | 'string'
  unit: string
  access: 'ro' | 'rw'
  enumValues?: string[]
  quality?: 'good' | 'bad' | 'stale'
  initialValue?: PointValue
  fluctuation?: { min: number; max: number; step: number; enabled?: boolean }
}

export class PointConfigurationError extends Error {
  readonly status = 400
}

export function matchesPoint(def: Pick<PointDefinition, 'type' | 'enumValues'>, value: unknown) {
  return def.type === 'enum'
    ? typeof value === 'string' && Boolean(def.enumValues?.includes(value))
    : typeof value === def.type && (typeof value !== 'number' || Number.isFinite(value))
}
export function pointDefinition(input: Record<string, unknown>): PointDefinition {
  function invalid(): never {
    throw new PointConfigurationError('点位定义无效。')
  }
  const text = (v: unknown) =>
    typeof v === 'string' && v.trim() === v && v.length > 0 && v.length <= 256 ? v : invalid()
  const pointKey = text(input.pointKey),
    name = text(input.name ?? pointKey)
  const { type, access = 'ro', unit = '', enumValues, initialValue, fluctuation } = input
  if (
    !['boolean', 'number', 'enum', 'string'].includes(String(type)) ||
    !['ro', 'rw'].includes(String(access)) ||
    typeof unit !== 'string'
  )
    invalid()
  if (
    type === 'enum' &&
    (!Array.isArray(enumValues) ||
      !enumValues.length ||
      !enumValues.every((v) => typeof v === 'string') ||
      new Set(enumValues).size !== enumValues.length)
  )
    invalid()
  const def: PointDefinition = {
    pointKey,
    name,
    type: type as PointDefinition['type'],
    unit: unit as string,
    access: access as PointDefinition['access'],
  }
  if (input.quality !== undefined) {
    if (input.quality !== 'good' && input.quality !== 'bad' && input.quality !== 'stale') invalid()
    def.quality = input.quality as PointDefinition['quality']
  }
  if (type === 'enum') def.enumValues = enumValues as string[]
  if (initialValue !== undefined) {
    if (!matchesPoint(def, initialValue)) invalid()
    def.initialValue = initialValue as PointDefinition['initialValue']
  }
  if (fluctuation !== undefined && fluctuation !== null) {
    const f = fluctuation as NonNullable<PointDefinition['fluctuation']>
    if (
      type !== 'number' ||
      ![f.min, f.max, f.step].every(Number.isFinite) ||
      f.min >= f.max ||
      f.step <= 0 ||
      (f.enabled !== undefined && typeof f.enabled !== 'boolean')
    )
      invalid()
    def.fluctuation = {
      min: f.min,
      max: f.max,
      step: f.step,
      ...(f.enabled === undefined ? {} : { enabled: f.enabled }),
    }
  }
  return def
}
