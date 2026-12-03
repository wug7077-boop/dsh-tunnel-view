import type { DeviceSample, Point, PointValue, ProfileKey, reduceDevice } from './device-runtime-rules.js'
export { deviceProfiles, reduceDevice } from './device-runtime-rules.js'
export type { DeviceSample, Point, PointValue, ProfileKey } from './device-runtime-rules.js'

export interface DeviceCommand { action: string; rpm?: number }
export interface DeviceReceipt { deviceId: string; seq: number; ts: number }
export interface DeviceSourceAdapter {
  list(): DeviceSample[]
  subscribe(listener: (sample: DeviceSample) => void): () => void
  command(deviceId: string, command: DeviceCommand): Promise<DeviceReceipt>
}
export type PointInput = PointValue | Pick<Point, 'value' | 'quality'>
export type Vector = [number, number, number]
export interface VisualRule { meshPaths: string[]; pivot?: Vector; axis?: Vector }
export interface DeviceBinding {
  businessInstanceId: string
  physicalDeviceId: string
  profileKey: ProfileKey
  pointMappings: Record<string, string>
  rule: VisualRule
  revision: number
}
export interface ResolvedBinding extends DeviceBinding {
  placementId: number | null
  diagnostic: 'bound' | 'unbound' | 'invalid' | 'missing'
}
export type DeviceState = ResolvedBinding & ReturnType<typeof reduceDevice>
export const deviceRuntimeService = 'tunnelDeviceRuntime'
export interface DeviceRuntime {
  bindings(): ResolvedBinding[]
  snapshot(placements?: ReadonlySet<number>): DeviceState[]
  source: DeviceSourceAdapter
}
declare module '@deepseek-ai/cordis' {
  interface Context { tunnelDeviceRuntime: DeviceRuntime }
}
