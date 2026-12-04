// Logical point names are mapped to source addresses at the binding boundary.
export const deviceProfiles = {
  lane_indicator: {
    points: { mode: ['green_arrow', 'red_cross', 'forward', 'prohibited', 'reverse', 'off'], fault: 'boolean' },
    actions: ['green_arrow', 'red_cross', 'forward', 'prohibited', 'reverse', 'off'],
    commandParameters: {},
  },
  jet_fan: {
    points: { running: 'boolean', direction: ['forward', 'reverse'], rpm: 'nonnegative-number', fault: 'boolean' },
    actions: ['forward', 'reverse', 'stop'],
    commandParameters: { rpm: { type: 'nonnegative-number', required: false } },
  },
} as const
export const stateLabels: Record<string, string> = {
  running_forward: '正转运行',
  running_reverse: '反转运行',
  stopped: '已停机',
  fault: '故障告警',
  offline: '离线',
  stale: '数据过期',
  'invalid-input': '输入无效',
  green_arrow: '正向通行',
  forward: '正向通行',
  reverse: '反向通行',
  red_cross: '双面禁行',
  prohibited: '双面禁行',
  off: '已关闭',
}
export type ProfileKey = string
export function deviceTemplate(profile: string) {
  return Object.hasOwn(deviceProfiles, profile) ? deviceProfiles[profile as keyof typeof deviceProfiles] : undefined
}
export type PointValue = string | number | boolean
export interface Point {
  value: PointValue
  quality: 'good' | 'bad' | 'stale'
  ts: number
  receivedAt?: number
}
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

export function reduceDevice(
  profile: ProfileKey,
  sample: DeviceSample | undefined,
  now: number,
  mappings: Record<string, string> = {},
  staleMs = 15000,
) {
  const get = (key: string) => sample?.points[mappings[key] ?? key]
  const fields = Object.entries(deviceTemplate(profile)?.points ?? {})
  const invalid = fields.some(([key, schema]) => {
    const point = get(key)
    return !point || !['good', 'stale'].includes(point.quality) || !validValue(schema, point.value)
  })
  const expired = fields.some(([key]) => {
    const point = get(key)
    return (
      point &&
      (point.quality === 'stale' ||
        !Number.isFinite(point.receivedAt ?? point.ts) ||
        now - (point.receivedAt ?? point.ts) >= staleMs)
    )
  })
  let state: string
  if (!sample?.online) state = 'offline'
  else if (!deviceTemplate(profile) || sample.profileKey !== profile || invalid) state = 'invalid-input'
  else if (expired) state = 'stale'
  else if (get('fault')!.value) state = 'fault'
  else if (profile === 'lane_indicator') state = String(get('mode')!.value)
  else state = get('running')!.value ? 'running_' + get('direction')!.value : 'stopped'
  const colors: Record<string, number> = {
    green_arrow: 0x00ff55,
    forward: 0x00ff55,
    reverse: 0x00ff55,
    prohibited: 0xff2222,
    red_cross: 0xff2222,
    off: 0x151515,
    'invalid-input': 0x666666,
    stale: 0x666666,
    fault: 0xff9900,
    offline: 0x666666,
  }
  const rpm = state.startsWith('running_') ? Number(get('rpm')!.value) * (state === 'running_reverse' ? -1 : 1) : 0
  const quality = state === 'invalid-input' ? 'bad' : state === 'stale' || state === 'offline' ? 'stale' : 'good'
  return {
    state,
    quality,
    visual: { color: colors[state] ?? null, blink: state === 'fault', radPerSec: rpm * (Math.PI / 30) },
  }
}
