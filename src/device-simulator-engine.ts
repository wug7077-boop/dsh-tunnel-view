import {
  deviceTemplate,
  deviceProfiles,
  validValue,
  type DeviceSample,
  type Point,
  type ProfileKey,
} from './device-state-rules.js'
import type { DeviceCommand } from './data-sources-contract.js'
import { matchesPoint } from './physical-points.js'
import { asRecord, HttpDomainError } from './domain-error.js'

const legacyLaneModes = new Map([['green_arrow', 'forward'], ['red_cross', 'prohibited']])

export function requireProfile(value: unknown): ProfileKey {
  if (typeof value !== 'string' || !Object.hasOwn(deviceProfiles, value))
    throw new HttpDomainError(400, '未知设备档案。')
  return value as ProfileKey
}
export function identifier(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 180 || value.trim() !== value)
    throw new HttpDomainError(400, '标识符无效。')
  return value
}
function normalizePoints(profile: string, input: unknown, ts: number) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpDomainError(400, 'points 须为对象。')
  const points: Record<string, Point> = Object.create(null)
  const schema = Object.hasOwn(deviceProfiles, profile) ? deviceTemplate(profile)!.points : {}
  for (const [key, raw] of Object.entries(input)) {
    identifier(key)
    const { value, quality = 'good' } = typeof raw === 'object' ? asRecord(raw) : { value: raw, quality: 'good' }
    if (
      !['string', 'boolean', 'number'].includes(typeof value) ||
      (typeof value === 'number' && !Number.isFinite(value)) ||
      (Object.hasOwn(schema, key) && !validValue(schema[key as keyof typeof schema], value)) ||
      !['good', 'bad', 'stale'].includes(String(quality))
    )
      throw new HttpDomainError(400, '无效点值或质量：' + key)
    points[key] = { value, quality, ts } as Point
  }
  return points
}

export class SimulatedDeviceAdapter {
  private devices = new Map<string, DeviceSample>()
  private targets = new Map<string, number>()
  private listeners = new Set<(sample: DeviceSample) => void>()
  private definitions = new Map<string, Map<string, import('./data-sources-contract.js').PointDefinition>>()
  private seq = 0
  configure(device: import('./data-sources-contract.js').PhysicalDevice, online: boolean) {
    const id = device.externalDeviceKey,
      previous = this.devices.get(id),
      ts = this.clock()
    const defs = new Map(device.points.map((p) => [p.pointKey, p]))
    this.definitions.set(id, defs)
    const points = Object.fromEntries(
      device.points.map((def) => {
        const old = previous?.points[def.pointKey]
        return [
          def.pointKey,
          old && matchesPoint(def, old.value) ? old : { value: def.initialValue!, quality: def.quality ?? 'good', ts },
        ]
      }),
    )
    // Definition-only changes keep the existing sample sequence and timestamps.
    if (
      previous &&
      previous.profileKey === device.profileKey &&
      Object.keys(previous.points).length === defs.size &&
      Object.entries(points).every(([key, point]) => previous.points[key] === point)
    ) return
    this.publish({
      deviceId: id,
      profileKey: device.profileKey!,
      online: previous?.online ?? online,
      points,
      ts,
      seq: 0,
    })
  }
  remove(id: string) {
    this.devices.delete(id)
    this.targets.delete(id)
    this.definitions.delete(id)
  }

  constructor(private clock = Date.now) {}
  list() {
    return structuredClone([...this.devices.values()])
  }
  subscribe(listener: (sample: DeviceSample) => void) {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  private publish(sample: DeviceSample) {
    sample.seq = ++this.seq
    this.devices.set(sample.deviceId, sample)
    for (const listener of this.listeners) listener(structuredClone(sample))
    return { deviceId: sample.deviceId, seq: sample.seq, ts: sample.ts }
  }
  register(id: unknown, key: unknown, initial: unknown = {}) {
    const deviceId = identifier(id),
      profileKey = requireProfile(key),
      ts = this.clock()
    if (this.devices.has(deviceId)) throw new HttpDomainError(409, '设备已存在。')
    const defaults =
      profileKey === 'jet_fan'
        ? { running: false, direction: 'forward', rpm: 0, fault: false }
        : { mode: 'off', fault: false }
    const points = { ...normalizePoints(profileKey, defaults, ts), ...normalizePoints(profileKey, initial, ts) }
    return this.publish({ deviceId, profileKey, online: true, points, seq: 0, ts })
  }
  private device(id: string) {
    const device = this.devices.get(id)
    if (!device) throw new HttpDomainError(404, '设备不存在。')
    return device
  }
  pointValue(id: string, pointKey: string) {
    return this.devices.get(id)?.points[pointKey]?.value
  }
  update(id: string, points: unknown, online?: unknown) {
    const device = this.device(id),
      ts = this.clock()
    if (online !== undefined && typeof online !== 'boolean') throw new HttpDomainError(400, 'online 须为布尔值。')
    const changes = normalizePoints(this.definitions.has(id) ? '' : device.profileKey, points, ts)
    const defs = this.definitions.get(id)
    if (defs)
      for (const [key, p] of Object.entries(changes)) {
        const def = defs.get(key)
        if (device.profileKey === 'lane_indicator' && key === 'mode' && def?.type === 'enum' && typeof p.value === 'string') {
          const canonical = legacyLaneModes.get(p.value)
          if (canonical && !matchesPoint(def, p.value) && matchesPoint(def, canonical)) p.value = canonical
        }
        if (!def || !matchesPoint(def, p.value)) throw new HttpDomainError(400, '点位不存在或类型不符。')
      }
    if (Object.hasOwn(changes, 'rpm')) this.targets.delete(id)
    return this.publish({ ...device, ts, online: online ?? device.online, points: { ...device.points, ...changes } })
  }
  async command(id: string, command: DeviceCommand) {
    const device = this.device(id)
    if (!device.online) throw new HttpDomainError(409, '离线设备不能执行控制。')
    if (!deviceTemplate(device.profileKey)) return { deviceId: id, seq: device.seq, ts: this.clock() }
    if (!(deviceTemplate(device.profileKey)!.actions as readonly string[]).includes(command.action))
      throw new HttpDomainError(400, '设备不支持此动作。')
    if (device.profileKey === 'lane_indicator') return this.update(id, { mode: command.action })
    const rpm = command.rpm ?? 900
    if (!validValue('nonnegative-number', rpm)) throw new HttpDomainError(400, '转速无效。')
    const running = command.action !== 'stop'
    const receipt = this.update(id, {
      running,
      direction: running ? command.action : device.points.direction.value,
      rpm: running ? Math.min(rpm, Number(device.points.rpm.value) || 60) : 0,
    })
    this.targets.set(id, running ? rpm : 0)
    return receipt
  }
  tick() {
    const ts = this.clock()
    for (const sample of this.devices.values()) {
      if (!sample.online) continue
      const points = structuredClone(sample.points)
      for (const [key, point] of Object.entries(points)) {
        point.ts = ts
        const f = this.definitions.get(sample.deviceId)?.get(key)?.fluctuation
        if (f && f.enabled !== false && typeof point.value === 'number')
          point.value = point.value + f.step > f.max ? f.min : Math.max(f.min, point.value + f.step)
      }
      const target = this.targets.get(sample.deviceId)
      if (target !== undefined && typeof points.rpm?.value === 'number') {
        const delta = target - Number(points.rpm.value)
        points.rpm.value = Number(points.rpm.value) + Math.sign(delta) * Math.min(120, Math.abs(delta))
      }
      this.publish({ ...sample, points, ts })
    }
  }
}
