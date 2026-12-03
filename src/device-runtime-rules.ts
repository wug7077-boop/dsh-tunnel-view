// Logical point names are mapped to source addresses at the binding boundary.
export const deviceProfiles = {
  lane_indicator: { points: { mode: ['green_arrow', 'red_cross', 'forward', 'prohibited', 'reverse', 'off'], fault: 'boolean' },
    actions: ['green_arrow', 'red_cross', 'forward', 'prohibited', 'reverse', 'off'], commandParameters: {} },
  jet_fan: { points: { running: 'boolean', direction: ['forward', 'reverse'], rpm: 'nonnegative-number', fault: 'boolean' },
    actions: ['forward', 'reverse', 'stop'], commandParameters: { rpm: { type: 'nonnegative-number', required: false } } },
} as const
export type ProfileKey = keyof typeof deviceProfiles
export type PointValue = string | number | boolean
export interface Point { value: PointValue; quality: 'good' | 'bad' | 'stale'; ts: number }
export interface DeviceSample {
  deviceId: string
  profileKey: ProfileKey
  online: boolean
  points: Record<string, Point>
  seq: number
  ts: number
}

export function validValue(schema: unknown, value: unknown) {
  if (Array.isArray(schema)) return schema.includes(value)
  if (schema === 'boolean') return typeof value === 'boolean'
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

export function reduceDevice(profile: ProfileKey, sample: DeviceSample | undefined, now: number,
  mappings: Record<string, string> = {}, staleMs = 15000) {
  const get = (key: string) => sample?.points[mappings[key] ?? key]
  const fields = Object.entries(deviceProfiles[profile].points)
  const expired = fields.some(([key]) => {
    const point = get(key)
    return !point || point.quality === 'stale' || !Number.isFinite(point.ts) || now - point.ts >= staleMs
  })
  let state: string
  if (!sample?.online || sample.profileKey !== profile || expired) state = 'offline'
  else if (fields.some(([key, schema]) => get(key)!.quality === 'bad' || !validValue(schema, get(key)!.value))
    || get('fault')!.value) state = 'fault'
  else if (profile === 'lane_indicator') state = String(get('mode')!.value)
  else state = get('running')!.value ? 'running_' + get('direction')!.value : 'stopped'
  const colors: Record<string, number> = { green_arrow: 0x00ff55, forward: 0x00ff55, reverse: 0x00ff55, prohibited: 0xff2222, red_cross: 0xff2222, off: 0x151515,
    fault: 0xff9900, offline: 0x666666 }
  const rpm = state.startsWith('running_') ? Number(get('rpm')!.value) * (state === 'running_reverse' ? -1 : 1) : 0
  return { state, visual: { color: colors[state] ?? null, blink: state === 'fault', radPerSec: rpm * (Math.PI / 30) } }
}
