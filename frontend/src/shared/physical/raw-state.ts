import type { DriverMessage, PhysicalAddress, RawState } from '../../../../src/data-sources-contract'

export function rawSnapshot(rows: RawState[]): Record<string, RawState> {
  return Object.fromEntries(rows.map((row) => [row.externalDeviceKey, { ...row, seq: -1 }]))
}

export function mergeRaw(
  states: Record<string, RawState>,
  source: Pick<PhysicalAddress, 'driverKind' | 'sourceId'>,
  event: DriverMessage,
) {
  if (event.type === 'receipt') return states
  const id = event.externalDeviceKey
  const old = states[id]?.sessionEpoch === event.sessionEpoch ? states[id] : undefined
  const points = event.type === 'points' ? event : undefined
  const online = points?.online ?? event.type === 'connected'
  if (old && points && online && points.seq >= 0 && points.seq <= old.seq) return states
  return {
    ...states,
    [id]: {
      ...source,
      externalDeviceKey: id,
      sessionEpoch: event.sessionEpoch,
      online,
      seq: online ? (points?.seq ?? old?.seq ?? -1) : -1,
      ts: points?.ts ?? old?.ts ?? 0,
      points: { ...old?.points, ...points?.points },
    },
  }
}
