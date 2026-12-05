import type { Point, PointValue, ProfileKey } from './device-state-rules.js'
export type DriverKind = string
export interface PhysicalAddress {
  driverKind: string
  sourceId: string
  externalDeviceKey: string
}
export interface PointAddress extends PhysicalAddress {
  pointKey: string
}
import type { PointDefinition } from './physical-points.js'
export type { PointDefinition } from './physical-points.js'
export interface PhysicalDevice {
  externalDeviceKey: string
  name: string
  profileKey?: ProfileKey
  points: PointDefinition[]
}
export interface DirectoryEntry extends PhysicalAddress {
  revision: number
  generation: number
  retired: boolean
  online: boolean
  driverAvailable: boolean
  referencesAvailable: boolean
  references: Reference[]
}
export type CatalogDevice = DirectoryEntry & Omit<PhysicalDevice, 'points'>
export type CatalogPoint = DirectoryEntry & PointDefinition
export interface SourceRecord {
  id: string
  driverKind: string
  sourceId: string
  name: string
  enabled: boolean
  driverConfig: Record<string, unknown>
  secretRef: string
  revision: number
}
export interface SourceAdapter {
  /** Release transient configuration when this ledger registration ends. Persisted physical definitions stay local. */
  detach?(): void
  /** Stage durable local removal after the ledger CAS check. Return compensation if that CAS cannot commit. */
  prepareRemoval?(source: SourceRecord): Promise<() => Promise<void>>
  normalize(input: Record<string, unknown>, previous?: SourceRecord): Pick<SourceRecord, 'driverConfig' | 'secretRef'>
  redact?(source: SourceRecord): Record<string, unknown>
  configure(source: SourceRecord, removed: boolean): void | Promise<void>
}
export interface Reference extends PhysicalAddress {
  pointKeys: string[]
  businessId: string
  businessName?: string
  bindingId: string
}
export interface DeviceEndpoint {
  id: string
  revision: number
  deviceId: string
  driverKind: DriverKind
  sourceInstanceId: string
  externalDeviceKey: string
  pointMap: Record<string, string>
  commandMap: Record<string, string>
}
export interface ReferenceContributor {
  referencingEndpoints?(kind: DriverKind, sourceId: string): Promise<DeviceEndpoint[]>
  list(): Promise<Reference[]>
  busy(kind: string, sourceId: string, externalDeviceKey?: string): boolean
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
  driverKind?: DriverKind
  sourceId?: string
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
  /** Synchronous local admission check. A capacity error here precedes any physical dispatch. */
  assertDispatchCapacity?(): void
  busy?(): boolean
  releaseCommand?(commandId: string): void
  send(command: SourceCommand): Promise<{ accepted: boolean }>
  writePoint?(key: string, value: PointValue): Promise<void>
  close(): void
}
export interface DeviceDriverFactory {
  capabilities?: string[]
  adapter?: SourceAdapter
  directory?(sourceId: string): PhysicalDevice[]
  sourceRevision?(id: string): number | undefined
  open(address: DriverAddress, emit: (event: DriverMessage) => void): DriverSession
}

export const dataSourcesService = 'tunnelDataSources'
export const deviceDriverService = 'tunnelDeviceDrivers'
export interface DeviceDrivers {
  register(kind: DriverKind, factory: DeviceDriverFactory): () => void
  changeSource<T>(kind: DriverKind, sourceId: string, change: () => Promise<T>, remove?: boolean): Promise<T>
  referencingEndpoints(kind: DriverKind, sourceId: string): Promise<DeviceEndpoint[]>
}
export interface RawState extends PhysicalAddress {
  online: boolean
  sessionEpoch: string
  seq: number
  ts: number
  points: Record<string, Point>
}
export interface DataSources extends DeviceDrivers {
  listDrivers(): { kind: string; capabilities: string[] }[]
  listSources(kind?: string): Promise<Array<SourceRecord & { driverAvailable: boolean; online: boolean }>>
  listDevices(kind: string, id: string): Promise<CatalogDevice[]>
  listPoints(address: PhysicalAddress): Promise<CatalogPoint[]>
  mutateSource(kind: string, input: Record<string, unknown>, remove?: boolean): Promise<SourceRecord>
  importSources(kind: string, rows: Array<{ id: string; revision: number } & object>): Promise<void>
  refreshDirectory(kind: string, id: string): Promise<void>
  changeDirectory<T>(
    kind: string,
    id: string,
    change: () => Promise<{ result: T; resetSessions: boolean }>,
  ): Promise<T>
  assertUnreferenced(address: Partial<PointAddress>): Promise<void>
  guardReferences<T>(kind: string, id: string, operation: () => Promise<T>): Promise<T>
  registerReferenceContributor(contributor: ReferenceContributor): () => void
  snapshot(): RawState[]
  subscribe(
    listener: (event: { type: 'sample' | 'reset' | 'directory'; kind: string; sourceId?: string; message?: DriverMessage }) => void,
  ): () => void
  watch(kind: string, address: DriverAddress, listener: (event: DriverMessage) => void): DriverSession
  changing(kind: string, id: string): boolean
  writePoint(address: PointAddress, value: PointValue): Promise<void>
  sendCommand(address: PhysicalAddress, command: SourceCommand): Promise<{ accepted: boolean }>
}
declare module '@deepseek-ai/cordis' {
  interface Context {
    tunnelDataSources: DataSources
    tunnelDeviceDrivers: DeviceDrivers
  }
}
