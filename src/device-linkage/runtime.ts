import { isDeepStrictEqual } from 'node:util'
import { createHash, randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { businessTypeKey, engineeringBusinessService } from '../engineering-objects-contract.js'
import { sceneAssetsService } from '../scene-assets-contract.js'
import { formalContainerDirectoryService } from '../formal-scene-contract.js'
import { HttpDomainError } from '../domain-error.js'
import type { LinkageRows } from './store.js'
import type { RevisionTables } from '../revision-table.js'
import {
  type DataSources,
  type DeviceSample,
  type DriverKind,
  type DriverMessage,
  type DriverSession,
  type ProfileKey,
} from '../device-runtime-contract.js'
import { resolvePlan, type Plan } from './scene/plan.js'
import { legacyPairing, matchesPhysicalPoint, pairing, reducePairing, type Pairing } from '../device-binding-rules.js'
import { commandBook } from './commands.js'

interface Binding {
  id: string
  businessInstanceId: string
  deviceId: string
  profileKey: ProfileKey
  placementId: number | null
  diagnostic: string
  sourceMode: DriverKind
  activeEndpointId: string
  externalDeviceKey: string
  sourceInstanceId: string
  pairing: Pairing
  legacy: boolean
  pointMap: Record<string, string>
  commandMap: Record<string, string>
  fingerprint: string
  sessionKey: string
  spaceId: number | null
  plan: Plan
  formalScene: string
}
interface Active {
  sessionEpoch: string
  session?: DriverSession
  sample?: DeviceSample
  seq: number
}
export type LiveState = Binding &
  ReturnType<typeof reducePairing> & { points: DeviceSample['points']; sampleAt: number | null; asOf: number }
export interface RuntimeEvent {
  type: 'patch' | 'reset' | 'removed'
  states: LiveState[]
  seq: number
  ts: number
  bootId: string
}

export function createRuntime(
  ctx: Context,
  db: RevisionTables<LinkageRows>,
  ttl: number,
  timeout: number,
  log: (message: string) => void,
) {
  const bootId = randomUUID()
  let sources: DataSources | undefined
  const bindings = new Map<string, Binding>(),
    sessions = new Map<string, Active>(),
    states = new Map<string, LiveState>()
  const listeners = new Set<(event: RuntimeEvent) => void>()
  let seq = 0,
    generation = 0,
    stopped = false,
    writing = 0,
    queue = Promise.resolve()
  const commands = commandBook(bootId, timeout, (row) => log('命令 ' + row.commandId + ' ' + row.status))
  function publish(type: RuntimeEvent['type'], states: LiveState[]) {
    const event = { type, states, ts: Date.now(), seq: ++seq, bootId }
    for (const fn of listeners) fn(event)
  }
  function controlFingerprint(binding: Binding) {
    return createHash('sha256')
      .update(JSON.stringify([binding.fingerprint, sessions.get(binding.id)?.sessionEpoch]))
      .digest('hex')
  }
  function derive(binding: Binding, broadcast: boolean, force = false) {
    const sample = sessions.get(binding.id)?.sample
    const reduced = reducePairing(binding.pairing, sample, performance.now(), ttl, binding.profileKey, binding.legacy)
    const next = {
      ...binding,
      ...reduced,
      fingerprint: controlFingerprint(binding),
      points: sample?.points ?? {},
      sampleAt: sample && Object.keys(sample.points).length ? sample.ts : null,
      asOf: Date.now(),
    }
    const old = states.get(binding.id)
    if (
      !force &&
      old &&
      old.state === next.state &&
      JSON.stringify(old.fields) === JSON.stringify(next.fields) &&
      old.fingerprint === next.fingerprint &&
      old.diagnostic === next.diagnostic &&
      old.placementId === next.placementId &&
      old.spaceId === next.spaceId &&
      old.formalScene === next.formalScene
    )
      return
    states.set(binding.id, next)
    if (broadcast) publish('patch', [next])
  }
  function revoke(id: string) {
    const active = sessions.get(id)
    if (!active) return
    sessions.delete(id)
    commands.disconnect(active.sessionEpoch)
    active.session?.close()
  }
  function open(binding: Binding) {
    if (binding.diagnostic !== 'bound' || sessions.has(binding.id)) return
    if (!sources) return
    const active: Active = { sessionEpoch: bootId + ':' + ++generation, seq: -1 }
    sessions.set(binding.id, active)
    const knownPoints = new Set(binding.pairing.pointBindings.map((p) => p.physicalKey))
    function receive(event: DriverMessage) {
      if (
        sessions.get(binding.id) !== active ||
        event.sessionEpoch !== active.sessionEpoch ||
        event.externalDeviceKey !== binding.externalDeviceKey
      )
        return
      const current = bindings.get(binding.id)!
      if (event.type === 'receipt')
        return commands.receipt(event.commandId, event.sessionEpoch, event.externalDeviceKey, event.success)
      if (event.type === 'disconnected') {
        commands.disconnect(active.sessionEpoch)
        if (active.sample) active.sample = { ...active.sample, online: false }
        active.seq = -1
      } else if (event.type === 'connected') {
        active.sample ??= {
          deviceId: binding.deviceId,
          profileKey: binding.profileKey,
          online: true,
          points: {},
          seq: -1,
          ts: 0,
        }
      } else {
        if (event.seq <= active.seq) return
        active.seq = event.seq
        const now = performance.now()
        const patch = Object.fromEntries(
          Object.entries(event.points)
            .filter(([key]) => knownPoints.has(key))
            .map(([key, point]) => [key, { ...point, receivedAt: point.receivedAt ?? now }]),
        )
        active.sample = {
          profileKey: binding.profileKey,
          deviceId: binding.deviceId,
          online: event.online,
          seq: event.seq,
          ts: Object.keys(patch).length ? event.ts : (active.sample?.ts ?? 0),
          points: { ...active.sample?.points, ...patch },
        }
      }
      derive(current, true, true)
    }
    try {
      active.session = sources.watch(binding.sourceMode, { ...binding, sessionEpoch: active.sessionEpoch }, receive)
    } catch {
      revoke(binding.id)
      log('活动端点不可用 ' + binding.id)
    }
  }
  function reconnect(kind: DriverKind, sourceId?: string) {
    publish('reset', [])
    for (const binding of bindings.values())
      if (binding.sourceMode === kind && (!sourceId || sourceId === binding.sourceInstanceId)) {
        revoke(binding.id)
        open(binding)
        derive(binding, true, true)
      }
  }
  function attach(service: DataSources) {
    sources = service
    const off = service.subscribe((e) => {
      if (e.type === 'reset') reconnect(e.kind, e.sourceId)
    })
    const unref = service.registerReferenceContributor({
      busy: commands.sourceBusy,
      async referencingEndpoints(kind, id) {
        return (await db.list('endpoints')).filter(e => e.driverKind === kind && e.sourceInstanceId === id)
      },
      async list() {
        const all = await db.snapshot()
        return all.bindings.flatMap((b) => {
          const e = all.endpoints.find((e) => e.id === b.activeEndpointId)
          const device = all.devices.find((d) => d.id === b.deviceId)
          return e
            ? [
                {
                  driverKind: e.driverKind,
                  sourceId: e.sourceInstanceId,
                  externalDeviceKey: e.externalDeviceKey,
                  pointKeys: (
                    b.pairing ??
                    legacyPairing(device?.profileKey ?? '', e.pointMap)
                  ).pointBindings.map((p) => p.physicalKey),
                  businessId: b.businessId,
                  ...(device?.name ? { businessName: device.name } : {}),
                  bindingId: b.id,
                },
              ]
            : []
        })
      },
    })
    for (const b of bindings.values()) {
      open(b)
      derive(b, true, true)
    }
    return () => {
      off()
      unref()
      sources = undefined
      for (const b of bindings.values()) {
        revoke(b.id)
        derive(b, true, true)
      }
    }
  }
  async function reload() {
    const all = await db.snapshot(),
      assets = ctx.get(sceneAssetsService, false),
      business = ctx.get(engineeringBusinessService, false)
    const [instances, placements] = !all.bindings.length
      ? [[], []]
      : await Promise.all([
          business?.listInstances().catch(() => undefined),
          assets?.listPlacements?.().catch(() => undefined),
        ])
    const wantedPlacements = new Set(all.bindings.map((b) => b.expectedPlacementId))
    const ids = [
      ...new Set(
        (placements ?? []).flatMap((p) => (wantedPlacements.has(p.id) && p.metaModelId ? [p.metaModelId] : [])),
      ),
    ]
    const modules = ids.length ? await assets?.readModuleSnapshots?.(ids).catch(() => undefined) : []
    if (stopped) return
    const next = new Map<string, Binding>()
    for (const row of all.bindings) {
      const device = all.devices.find((d) => d.id === row.deviceId)!,
        endpoint = all.endpoints.find((e) => e.id === row.activeEndpointId)!
      const instance = instances?.find((i) => i.id === row.businessId),
        object = instance?.binding?.object
      const placement = placements?.find((p) => p.id === row.expectedPlacementId)
      const diagnostic =
        !device.enabled || !row.enabled
          ? 'disabled'
          : !instances
            ? 'business-unavailable'
            : !instance
              ? 'missing'
              : instance.binding?.status !== 'bound' || object?.kind !== 'placement'
                ? 'unbound'
                : object.id !== row.expectedPlacementId
                  ? 'placement-drift'
                  : businessTypeKey(instance.businessType) !== row.expectedTypeKey
                    ? 'type-drift'
                    : 'bound'
      const metaId =
        placement?.metaModelId ??
        (instance?.businessType.kind === 'meta-model' ? instance.businessType.metaModelId : undefined)
      const maps = all['role-maps'].filter((m) => m.metaModelId === metaId && m.actionPreset === device.profileKey)
      const endpointStamp = JSON.stringify([device.profileKey, endpoint.id, endpoint.revision])
      let pairs = row.pairing
      if (
        !pairs ||
        (pairs.legacyEndpoint &&
          (pairs.legacyEndpoint !== endpointStamp || pairs.pointBindings.some((p) => p.needsReview)))
      ) {
        const directory = await sources?.listPoints({
          driverKind: endpoint.driverKind,
          sourceId: endpoint.sourceInstanceId,
          externalDeviceKey: endpoint.externalDeviceKey,
        })
        pairs = { ...legacyPairing(device.profileKey, endpoint.pointMap, directory), legacyEndpoint: endpointStamp }
        if (JSON.stringify(pairs) !== JSON.stringify(row.pairing))
          await db.migrateField('bindings', row.id, row.revision, 'pairing', row.pairing, pairs)
      }
      const plan = resolvePlan(
        device.profileKey,
        modules?.find((m) => m.metaModelId === metaId),
        maps,
        row.roleOverrides,
        !pairs.legacyEndpoint ? pairs.actionBindings.map((a) => a.role) : undefined,
      )
      const sessionKey = JSON.stringify([
        device.id,
        device.profileKey,
        endpoint.id,
        endpoint.revision,
        pairs.pointBindings,
      ])
      const fingerprint = createHash('sha256')
        .update(JSON.stringify([row.revision, device.revision, sessionKey, maps.map((m) => [m.id, m.revision]), plan]))
        .digest('hex')
      next.set(row.id, {
        id: row.id,
        businessInstanceId: row.businessId,
        deviceId: device.id,
        profileKey: device.profileKey,
        placementId: diagnostic === 'bound' ? row.expectedPlacementId : null,
        spaceId: placement?.spaceId ?? null,
        diagnostic,
        plan,
        sourceMode: endpoint.driverKind,
        activeEndpointId: endpoint.id,
        sourceInstanceId: endpoint.sourceInstanceId,
        externalDeviceKey: endpoint.externalDeviceKey,
        pairing: pairs,
        legacy: Boolean(pairs.legacyEndpoint),
        pointMap: endpoint.pointMap,
        commandMap: endpoint.commandMap,
        sessionKey,
        fingerprint,
        formalScene: ctx.get(formalContainerDirectoryService, false)?.readMembers
          ? 'available'
          : 'formal-scene-unavailable',
      })
    }
    let reset = false
    for (const [id, old] of bindings) {
      const replacement = next.get(id)
      if (!replacement || replacement.placementId !== old.placementId) publish('removed', [states.get(id)!])
      if (!replacement || replacement.sessionKey !== old.sessionKey || replacement.diagnostic !== 'bound') revoke(id)
      if (!replacement) {
        bindings.delete(id)
        states.delete(id)
        reset = true
      }
    }
    if (reset || [...next].some(([id, b]) => JSON.stringify(bindings.get(id)) !== JSON.stringify(b)))
      publish('reset', [])
    for (const [id, binding] of next) {
      bindings.set(id, binding)
      open(binding)
      derive(binding, true)
    }
  }
  function serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = queue.then(fn)
    queue = run.then(
      () => {},
      () => {},
    )
    return run
  }
  async function validateEndpoint(
    config: Pairing,
    endpoint?: { driverKind: string; sourceInstanceId: string; externalDeviceKey: string },
  ) {
    if (!sources || !endpoint) throw new HttpDomainError(409, '物理目录不可用。')
    const defs = await sources.listPoints({
      driverKind: endpoint.driverKind,
      sourceId: endpoint.sourceInstanceId,
      externalDeviceKey: endpoint.externalDeviceKey,
    })
    for (const p of config.pointBindings) {
      const def = defs.find((d) => d.pointKey === p.physicalKey && !d.retired)
      if (!matchesPhysicalPoint(p, def))
        throw new HttpDomainError(400, '物理点位缺失或类型与映射不匹配。')
    }
  }
  function mutate(key: keyof LinkageRows, body: Record<string, unknown>, remove: boolean) {
    writing++
    return serial(async () => {
      try {
        if (
          [...bindings.values()].some(
            (b) =>
              commands.busy(b.deviceId) &&
              ((key === 'bindings' && b.id === body.id) ||
                (key === 'endpoints' && b.activeEndpointId === body.id) ||
                (key === 'devices' && b.deviceId === body.id)),
          )
        )
          throw new HttpDomainError(409, '存在在途指令。')
        const save = async () => {
          if (key === 'endpoints' && !remove) {
            const bound = (await db.list('bindings')).filter(
              (b) => b.activeEndpointId === body.id && b.pairing && !b.pairing.legacyEndpoint,
            )
            for (const b of bound) await validateEndpoint(b.pairing!, target)
          }
          if (key !== 'bindings' || remove) return db.mutate(key, body, remove)
          const old = (await db.list('bindings')).find((b) => b.id === body.id)
          if ((old?.revision ?? 0) !== body.expectRevision) throw new HttpDomainError(409, '绑定修订已变更。')
          // Existing editors PUT the entire GET result when changing only a role or placement.
          // Keep template reduction and the single-mesh fallback until the pairing itself changes.
          const previous = old?.pairing
          const pairsChanged =
            (body.pointBindings !== undefined && !isDeepStrictEqual(body.pointBindings, previous?.pointBindings)) ||
            (body.actionBindings !== undefined && !isDeepStrictEqual(body.actionBindings, previous?.actionBindings))
          const config = pairsChanged
            ? pairing(body.pointBindings ?? previous?.pointBindings ?? [], body.actionBindings ?? previous?.actionBindings ?? [])
            : previous
          if (config && !config.legacyEndpoint) await validateEndpoint(config, target)
          return db.mutate(key, { ...body, pairing: config ?? null })
        }
        const target =
          key === 'bindings' && !remove
            ? (await db.list('endpoints')).find((e) => e.id === body.activeEndpointId)
            : key === 'endpoints' && !remove
              ? {
                  driverKind: String(body.driverKind),
                  sourceInstanceId: String(body.sourceInstanceId),
                  externalDeviceKey: String(body.externalDeviceKey),
                }
              : undefined
        const row =
          target && sources
            ? await sources.guardReferences(target.driverKind, target.sourceInstanceId, save)
            : await save()
        log((remove ? '移除' : '保存') + ' ' + key + ' ' + row.id + ' r' + row.revision)
        await reload()
        return key === 'bindings'
          ? { ...row, ...(row as import('../device-runtime-contract.js').DeviceBinding).pairing }
          : row
      } finally {
        writing--
      }
    })
  }
  return {
    bootId,
    attach,
    refresh: () => serial(reload),
    mutate,
    snapshot: () => [...states.values()],
    get seq() {
      return seq
    },
    submit(input: Record<string, unknown>) {
      return commands.submit(input, (id) => {
        if (writing) throw new HttpDomainError(409, '配置正在更新。')
        const binding = bindings.get(id),
          active = sessions.get(id)
        if (!binding) throw new HttpDomainError(404, '绑定不存在。')
        if (sources?.changing(binding.sourceMode, binding.sourceInstanceId))
          throw new HttpDomainError(409, '配置正在更新。')
        return {
          ...binding,
          fingerprint: controlFingerprint(binding),
          bindingId: id,
          sessionEpoch: active?.sessionEpoch ?? '',
          session: active?.session,
        }
      })
    },
    getCommand: commands.get,
    activeCommand: commands.activeForBinding,
    expire() {
      for (const b of bindings.values()) derive(b, true)
    },
    subscribe(fn: (event: RuntimeEvent) => void) {
      listeners.add(fn)
      return () => {
        listeners.delete(fn)
      }
    },
    dispose() {
      stopped = true
      for (const id of [...sessions.keys()]) revoke(id)
      commands.dispose()
      listeners.clear()
    },
  }
}
export type LinkageRuntime = ReturnType<typeof createRuntime>
