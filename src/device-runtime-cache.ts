import type { EngineeringBusiness } from './engineering-objects-contract.js'
import type { DeviceBinding, DeviceSample, DeviceSourceAdapter, DeviceState, ResolvedBinding } from './device-runtime-contract.js'
import { reduceDevice } from './device-runtime-rules.js'

export interface RuntimeEvent { type: 'patch' | 'config'; seq: number; ts: number; states: DeviceState[] }

export function createRuntimeCache(source: DeviceSourceAdapter, business: EngineeringBusiness, list: () => Promise<DeviceBinding[]>,
  staleMs: number) {
  const samples = new Map<string, DeviceSample>()
  const states = new Map<string, DeviceState>()
  const placements = new Map<number, DeviceState>()
  const byDevice = new Map<string, ResolvedBinding[]>()
  const listeners = new Set<(event: RuntimeEvent) => void>()
  let seq = 0, disposed = false
  function emit(type: RuntimeEvent['type'], states: DeviceState[]) {
    const event = { type, states, seq: ++seq, ts: Date.now() }
    for (const listener of listeners) listener(event)
  }
  function derive(binding: ResolvedBinding) {
    const next = { ...binding, ...reduceDevice(binding.profileKey, samples.get(binding.physicalDeviceId), Date.now(), binding.pointMappings, staleMs) }
    const previous = states.get(binding.businessInstanceId)
    states.set(binding.businessInstanceId, next)
    if (next.placementId !== null && next.diagnostic === 'bound') placements.set(next.placementId, next)
    return previous?.state === next.state && previous.visual.radPerSec === next.visual.radPerSec ? [] : [next]
  }
  function update(bindings: Iterable<ResolvedBinding>) {
    const changed = Array.from(bindings).flatMap(derive)
    if (changed.length) emit('patch', changed)
  }
  const off = source.subscribe(sample => {
    if ((samples.get(sample.deviceId)?.seq ?? -1) >= sample.seq) return
    samples.set(sample.deviceId, sample)
    update(byDevice.get(sample.deviceId) ?? [])
  })
  for (const sample of source.list()) samples.set(sample.deviceId, sample)
  let pending = Promise.resolve()
  function refresh() {
    const run = pending.then(async () => {
      if (disposed) return
      const [rows, instances] = await Promise.all([list(), business.listInstances()])
      if (disposed) return
      const index = new Map(instances.map(instance => [instance.id, instance]))
      states.clear()
      placements.clear()
      byDevice.clear()
      for (const row of rows) {
        const instance = index.get(row.businessInstanceId), binding = instance?.binding
        const placementId = binding?.object.kind === 'placement' ? binding.object.id : null
        const diagnostic = !instance ? 'missing' : !binding ? 'unbound' : placementId === null || binding.status === 'invalid' ? 'invalid' : 'bound'
        const resolved: ResolvedBinding = { ...row, placementId, diagnostic }
        const group = byDevice.get(row.physicalDeviceId) ?? []
        group.push(resolved)
        byDevice.set(row.physicalDeviceId, group)
        derive(resolved)
      }
      emit('config', [])
    })
    pending = run.catch(() => {})
    return run
  }
  const offBusiness = business.subscribe(() => { void refresh().catch(error => console.error('刷新设备绑定失败', error)) })
  function snapshot(ids?: ReadonlySet<number>) {
    return ids ? Array.from(ids).flatMap(id => placements.get(id) ?? []) : [...states.values()]
  }
  return {
    refresh, snapshot, bindings: () => snapshot(), source,
    get seq() { return seq },
    expire: () => update([...states.values()]),
    subscribe(listener: (event: RuntimeEvent) => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    dispose() { disposed = true; off(); offBusiness(); listeners.clear() },
  }
}
