import type { DeviceSample, ProfileKey, Point } from './device-state-rules.js'
export { deviceProfiles, reduceDevice } from './device-state-rules.js'
export type { DeviceSample, Point, PointValue, ProfileKey } from './device-state-rules.js'
export type DriverKind = 'simulator' | 'gateway'
export type Vector = [number, number, number]
export interface VisualRule {
  meshPaths: string[]
  pivot?: Vector
  axis?: Vector
}
export interface DeviceCommand {
  action: string
  rpm?: number
}
export interface SourceCommand extends DeviceCommand {
  commandId: string
  externalDeviceKey: string
  sessionEpoch: string
}
export interface DriverAddress {
  sourceInstanceId: string
  externalDeviceKey: string
  profileKey: ProfileKey
  sessionEpoch: string
}
export type DriverMessage = { sessionEpoch: string; externalDeviceKey: string } & (
  | { type: 'points'; points: Record<string, Point>; online: boolean; seq: number; ts: number }
  | { type: 'receipt'; commandId: string; success: boolean }
  | { type: 'connected' }
  | { type: 'disconnected' }
)
export interface DriverSession {
  send(command: SourceCommand): Promise<{ accepted: boolean }>
  close(): void
}
export interface DeviceDriverFactory {
  sourceRevision?(id: string): number | undefined
  open(address: DriverAddress, emit: (event: DriverMessage) => void): DriverSession
}
export const deviceDriverService = 'tunnelDeviceDrivers'
export interface DeviceDrivers {
  register(kind: DriverKind, factory: DeviceDriverFactory): () => void
  /** remove 为 true（删除数据源）时先核对端点引用，仍被引用则以 409 拒绝。 */
  changeSource<T>(
    kind: DriverKind,
    sourceInstanceId: string,
    change: () => Promise<T>,
    remove?: boolean,
  ): Promise<T>
  /** 仍指向该数据源的端点；数据源删除前据此做引用保护。 */
  referencingEndpoints(kind: DriverKind, sourceInstanceId: string): Promise<DeviceEndpoint[]>
}
export interface SimulatedEngine {
  list(): DeviceSample[]
  subscribe(listener: (sample: DeviceSample) => void): () => void
  command(id: string, command: DeviceCommand): Promise<{ deviceId: string; seq: number; ts: number }>
}
declare module '@deepseek-ai/cordis' {
  interface Context {
    tunnelDeviceDrivers: DeviceDrivers
  }
}

// Immutable identities and revisions used by command clients, configuration
// editors and read-only projections. Configuration writes carry expectRevision.
export interface DeviceIdentity {
  id: string
  revision: number
}
export interface LogicalDevice extends DeviceIdentity {
  name: string
  profileKey: ProfileKey
  enabled: boolean
}
export interface DeviceEndpoint extends DeviceIdentity {
  deviceId: string
  driverKind: DriverKind
  sourceInstanceId: string
  externalDeviceKey: string
  pointMap: Record<string, string>
  commandMap: Record<string, string>
}
export interface DeviceBinding extends DeviceIdentity {
  businessId: string
  expectedPlacementId: number
  expectedTypeKey: string
  deviceId: string
  activeEndpointId: string
  roleOverrides: Record<string, {
    moduleKey?: string
    confirmation?: { moduleKey: string; sha256: string; moduleRevision: number }
    pivot?: Vector
    axis?: Vector
  }>
  enabled: boolean
}
export interface DeviceRoleMap extends DeviceIdentity {
  metaModelId: number
  actionPreset: ProfileKey
  roleKey: string
  moduleKey: string
  confirmedModelSha: string
  confirmedModuleRevision: number
}
export type CommandStatus =
  | 'created'
  | 'sending'
  | 'awaiting-execution'
  | 'executed'
  | 'execution-failed'
  | 'rejected-before-execution'
  | 'outcome-unknown'
  | 'late-executed'
  | 'late-failed'
export interface CommandReceipt {
  commandId: string
  deviceId: string
  bindingId: string
  sessionEpoch: string
  externalDeviceKey: string
  status: CommandStatus
  createdAt: number
  gatewayAcceptedAt?: number
  finishedAt?: number
  queryUrl: string
}
