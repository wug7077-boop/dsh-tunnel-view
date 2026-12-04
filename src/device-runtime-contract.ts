import type { DeviceSample, ProfileKey, Point } from './device-state-rules.js'
export { deviceProfiles, reduceDevice } from './device-state-rules.js'
export type { DeviceSample, Point, PointValue, ProfileKey } from './device-state-rules.js'
import type { DeviceCommand, DriverKind } from './data-sources-contract.js'
export * from './data-sources-contract.js'
export type Vector = [number, number, number]
export interface VisualRule {
  meshPaths: string[]
  pivot?: Vector
  axis?: Vector
}
export interface SimulatedEngine {
  list(): DeviceSample[]
  subscribe(listener: (sample: DeviceSample) => void): () => void
  command(id: string, command: DeviceCommand): Promise<{ deviceId: string; seq: number; ts: number }>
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
  pairing?: import('./device-binding-rules.js').Pairing | null
  pointBindings?: import('./device-binding-rules.js').BusinessPoint[]
  actionBindings?: import('./device-binding-rules.js').ActionBinding[]
  businessId: string
  expectedPlacementId: number
  expectedTypeKey: string
  deviceId: string
  activeEndpointId: string
  roleOverrides: Record<
    string,
    {
      moduleKey?: string
      confirmation?: { moduleKey: string; sha256: string; moduleRevision: number }
      pivot?: Vector
      axis?: Vector
    }
  >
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
