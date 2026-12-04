import {
  deviceTemplate,
  deviceProfiles,
  reduceDevice,
  type DeviceSample,
  type Point,
  type PointValue,
  type ProfileKey,
} from './device-state-rules.js'
import { PointConfigurationError } from './physical-points.js'
import type { PointDefinition } from './physical-points.js'

export type FieldType = PointDefinition['type']
export interface BusinessPoint {
  key: string
  label: string
  type: FieldType
  unit: string
  physicalKey: string
  requiredForState: boolean
  needsReview?: boolean
  map?:
    { kind: 'scale'; factor: number; offset: number } | { kind: 'enum'; values: Record<string, PointValue> }
}
export interface ActionBinding {
  action: 'rotate' | 'visibility' | 'fault_highlight'
  role: string
  inputs: Record<string, string>
  template?: 'jet_fan' | 'lane_indicator'
}
export interface Pairing {
  version: 1
  legacyEndpoint?: string
  pointBindings: BusinessPoint[]
  actionBindings: ActionBinding[]
}
const slots = {
  rotate: ['radPerSec', 'number'],
  visibility: ['visible', 'boolean'],
  fault_highlight: ['active', 'boolean'],
} as const
const bad = (s: string): never => {
  throw new PointConfigurationError(s)
}
const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : bad('配对配置必须为对象。')
const key = (v: unknown) =>
  typeof v === 'string' && v.trim() === v && v.length && v.length <= 256 ? v : bad('配对键无效。')
const valid = (type: FieldType, v: unknown) =>
  type === 'enum' ? typeof v === 'string' : typeof v === type && (type !== 'number' || Number.isFinite(v))
export function pairing(points: unknown, actions: unknown): Pairing {
  if (!Array.isArray(points) || points.length > 256 || !Array.isArray(actions) || actions.length > 64)
    return bad('配对清单无效。')
  const seen = new Map<string, FieldType>()
  const pointBindings = points.map((raw) => {
    const p = obj(raw),
      k = key(p.key),
      type = p.type as FieldType
    if (seen.has(k) || !['number', 'boolean', 'string', 'enum'].includes(type))
      bad('业务点位重复或类型无效。')
    seen.set(k, type)
    if (
      (p.requiredForState !== undefined && typeof p.requiredForState !== 'boolean') ||
      (p.unit !== undefined && typeof p.unit !== 'string')
    )
      bad('点位元数据无效。')
    const out: BusinessPoint = {
      key: k,
      type,
      label: key(p.label ?? k),
      unit: String(p.unit ?? ''),
      physicalKey: key(p.physicalKey),
      requiredForState: p.requiredForState === true,
    }
    if (p.map !== undefined) {
      const mapping = obj(p.map)
      const m = mapping.kind
        ? mapping
        : mapping.scale
          ? { ...obj(mapping.scale), kind: 'scale' }
          : mapping.enum
            ? { ...obj(mapping.enum), kind: 'enum' }
            : mapping
      if (m.kind === 'scale' && type === 'number' && Number.isFinite(m.factor) && Number.isFinite(m.offset))
        out.map = { kind: 'scale', factor: Number(m.factor), offset: Number(m.offset) }
      else if (m.kind === 'enum' && Object.values(obj(m.values)).every((v) => valid(type, v)))
        out.map = { kind: 'enum', values: { ...obj(m.values) } as Record<string, PointValue> }
      else bad('点位转换无效。')
    }
    return out
  })
  const actionBindings = actions.map((raw) => {
    const a = obj(raw),
      action = a.action as ActionBinding['action']
    if (!Object.hasOwn(slots, action)) bad('未知动画动作。')
    const [slot, type] = slots[action],
      inputs = obj(a.inputs),
      bound = key(inputs[slot])
    const template = a.template
    if (template !== undefined) {
      const templateInput =
        (template === 'jet_fan' &&
          action === 'rotate' &&
          bound === 'rpm' &&
          seen.get(bound) === 'number' &&
          seen.get('running') === 'boolean' &&
          seen.get('direction') === 'enum') ||
        (template === 'lane_indicator' &&
          action === 'visibility' &&
          bound === 'mode' &&
          seen.get(bound) === 'enum')
      if (!templateInput || Object.keys(inputs).length !== 1) bad('模板动作输入不匹配。')
      return {
        action,
        role: key(a.role),
        inputs: { [slot]: bound },
        template: template as 'jet_fan' | 'lane_indicator',
      }
    }
    if (Object.keys(inputs).length !== 1 || seen.get(bound) !== type) bad('动作槽缺少对应类型的业务点位。')
    return { action, role: key(a.role), inputs: { [slot]: bound } }
  })
  return { version: 1, pointBindings, actionBindings }
}
export function matchesPhysicalPoint(p: BusinessPoint, def?: PointDefinition) {
  if (!def) return false
  if (p.map?.kind === 'scale') return def.type === 'number'
  if (p.map?.kind === 'enum') {
    const values = p.map.values
    return def.type === 'enum' && Boolean(def.enumValues?.every((v) => Object.hasOwn(values, v)))
  }
  return def.type === p.type
}
export function legacyPairing(
  profile: string,
  pointMap: Record<string, string>,
  directory: Partial<PointDefinition>[] = [],
): Pairing {
  const schema = Object.hasOwn(deviceProfiles, profile) ? deviceTemplate(profile)!.points : {}
  const pointBindings = [...new Set([...Object.keys(schema), ...Object.keys(pointMap)])].map((k) => {
    const def = (schema as Record<string, unknown>)[k],
      physicalKey = pointMap[k] ?? k,
      physical = directory.find((p) => p.pointKey === physicalKey)
    const type: FieldType = Array.isArray(def)
      ? 'enum'
      : def === 'boolean'
        ? 'boolean'
        : def === 'nonnegative-number'
          ? 'number'
          : (physical?.type ?? 'string')
    return {
      key: k,
      label: k,
      type,
      unit: physical?.unit ?? '',
      physicalKey,
      requiredForState: Object.hasOwn(schema, k),
      ...(!def && !physical ? { needsReview: true } : {}),
    }
  })
  const actionBindings: ActionBinding[] =
    profile === 'jet_fan'
      ? [{ action: 'rotate', role: 'rotor', inputs: { radPerSec: 'rpm' }, template: profile }]
      : profile === 'lane_indicator'
        ? ['Front_Arrow', 'Front_Cross', 'Back_Arrow', 'Back_Cross'].map((role) => ({
            action: 'visibility',
            role,
            inputs: { visible: 'mode' },
            template: profile,
          }))
        : []
  if (Object.hasOwn(schema, 'fault'))
    actionBindings.push({ action: 'fault_highlight', role: 'housing', inputs: { active: 'fault' } })
  return { version: 1, pointBindings, actionBindings }
}
export function reducePairing(
  config: Pairing,
  sample: DeviceSample | undefined,
  now: number,
  ttl: number,
  profile: ProfileKey,
  legacy: boolean,
) {
  const fields = config.pointBindings.map((p) => {
    const raw = sample?.points[p.physicalKey]
    let value = raw?.value
    if (p.map?.kind === 'scale')
      value = typeof value === 'number' ? value * p.map.factor + p.map.offset : undefined
    if (p.map?.kind === 'enum')
      value =
        value !== undefined && Object.hasOwn(p.map.values, String(value))
          ? p.map.values[String(value)]
          : undefined
    const quality: Point['quality'] = !sample?.online
      ? 'stale'
      : !raw || !valid(p.type, value) || raw.quality === 'bad'
        ? 'bad'
        : raw.quality === 'stale' || now - (raw.receivedAt ?? raw.ts) >= ttl
          ? 'stale'
          : 'good'
    return { ...p, value: value ?? null, quality }
  })
  const required = fields.filter((p) => p.requiredForState),
    good = fields.some((p) => p.quality === 'good')
  const mapped = Object.fromEntries(config.pointBindings.map((p) => [p.key, p.physicalKey]))
  const reduced =
    legacy && Object.hasOwn(deviceProfiles, profile)
      ? reduceDevice(profile, sample, now, mapped, ttl)
      : undefined
  const state =
    reduced?.state ??
    (!sample?.online
      ? 'offline'
      : required.some((p) => p.quality === 'bad')
        ? 'invalid-input'
        : required.some((p) => p.quality === 'stale')
          ? 'stale'
          : good
            ? 'online'
            : fields.some((p) => p.quality === 'stale')
              ? 'stale'
              : 'invalid-input')
  const actions = config.actionBindings.map((a) => {
    const [slot] = slots[a.action],
      p = fields.find((p) => p.key === a.inputs[slot])
    let value = p?.quality === 'good' ? p.value : null
    if (a.template === 'jet_fan') {
      const running = fields.find((p) => p.key === 'running'),
        direction = fields.find((p) => p.key === 'direction')
      value =
        typeof value === 'number' && running?.quality === 'good' && direction?.quality === 'good'
          ? running.value
            ? ((value * Math.PI) / 30) * (direction.value === 'reverse' ? -1 : 1)
            : 0
          : null
    }
    if (a.template === 'lane_indicator' && value !== null) {
      const front = a.role.startsWith('Front'),
        arrow = a.role.endsWith('Arrow')
      const forward = value === 'forward' || value === 'green_arrow',
        reverse = value === 'reverse'
      value = value !== 'off' && (arrow ? (front ? forward : reverse) : !(front ? forward : reverse))
    }
    return { action: a.action, role: a.role, slot, value, frozen: value === null }
  })
  const quality =
    reduced?.quality ?? (state === 'online' ? 'good' : state === 'invalid-input' ? 'bad' : 'stale')
  const visual = reduced?.visual ?? {
    color: null,
    blink: actions.some((a) => a.action === 'fault_highlight' && a.value === true),
    radPerSec: Number(actions.find((a) => a.action === 'rotate')?.value ?? 0),
  }
  return {
    state:
      state === 'online' && actions.some((a) => a.action === 'fault_highlight' && a.value === true)
        ? 'fault'
        : state,
    quality,
    visual,
    fields,
    actions,
  }
}
