import { registerAdminPages } from './admin-pages.js'
import { createHash, randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import {
  dataSourcesService,
  deviceDriverService,
  type DataSources,
  type DeviceDriverFactory,
  type DriverAddress,
  type DriverMessage,
  type DriverSession,
  type RawState,
  type ReferenceContributor,
  type PhysicalAddress,
  type SourceRecord,
  type SourceCommand,
} from './data-sources-contract.js'
import { sourceStore } from './data-sources/store.js'
import { deviceRoutes, diagnostics, ensurePhysicalDictionaryRoute, rawStream, storageFor, streaming } from './device-plugin-support.js'
import { identifier } from './revision-table.js'
import { HttpDomainError } from './domain-error.js'
import { readInput } from './web-resource.js'

export const name = 'dsh-tunnel-data-sources'
export const inject = ['webServer']
const unavailable = () => new HttpDomainError(503, '数据源驱动不可用。')
const key = (a: PhysicalAddress) => JSON.stringify([a.driverKind, a.sourceId, a.externalDeviceKey])
const dispatchCapacity = 512
const receiptProtectionMs = 5 * 60_000
// All sessions share these slots. An ambiguous dispatch keeps its slot for the full replay window.
function dispatchHistory() {
  const terminal = new Set<() => void>()
  const evictable = new Set<() => void>()
  let active = 0
  function assertCapacity() {
    if (active + terminal.size >= dispatchCapacity && !evictable.size)
      throw new HttpDomainError(503, '派发记录已满，请在回执保护期结束后重试。', 'dispatch-not-sent')
  }
  return {
    assertCapacity,
    counts: () => ({ pendingDispatches: active, terminalDispatches: terminal.size }),
    session(epoch: string) {
      const byCaller = new Map<string, () => void>()
      const lateReceipts = new Map<string, { expire: () => void; callerId?: string }>()
      const prefix = 'dsh-dispatch.' + epoch + '.'
      let historyExpired = false
      return {
        reserve(id: string) {
          if (byCaller.has(id)) throw new HttpDomainError(409, '命令仍在回执保护期，请使用新的 commandId。')
          assertCapacity()
          if (active + terminal.size >= dispatchCapacity) evictable.values().next().value!()
          active++
          // After forgetting any ID we can no longer prove it is fresh. A new wire ID isolates
          // old gateway receipts; observers continue to see the caller's original commandId.
          return historyExpired || id.startsWith(prefix) ? prefix + randomUUID() : id
        },
        finish(id: string, wireId: string, watched: boolean, outcome: 'rejected' | 'executed' | 'unknown') {
          active--
          if (outcome === 'rejected') return
          const expire = () => {
            clearTimeout(timer)
            terminal.delete(expire)
            evictable.delete(expire)
            byCaller.delete(id)
            lateReceipts.delete(wireId)
            historyExpired = true
          }
          const timer = setTimeout(expire, receiptProtectionMs)
          timer.unref()
          terminal.add(expire)
          if (outcome === 'executed') evictable.add(expire)
          if (outcome === 'unknown' || watched) lateReceipts.set(wireId, { expire, callerId: watched ? id : undefined })
          byCaller.set(id, expire)
        },
        confirmLate(wireId: string) {
          const record = lateReceipts.get(wireId)
          if (record) evictable.add(record.expire)
          return record?.callerId
        },
        clear() {
          for (const expire of byCaller.values()) expire()
        },
      }
    },
  }
}

export async function apply(ctx: Context, config: { stateFile?: string; storageConfigFile?: string } = {}) {
  if (ctx.get(dataSourcesService, false)) throw new Error('统一设备源已装配。')
  const store = await sourceStore(storageFor('data-sources', config, ctx.root))
  ctx.effect(() => () => store.close())
  const factories = new Map<string, DeviceDriverFactory>()
  // Scoped to this ledger and registration. Driver revisions alone do not identify a configuration.
  const configured = new Map<string, Map<string, string>>()
  async function configure(factory: DeviceDriverFactory, row: SourceRecord, removed: boolean) {
    const stamps = configured.get(row.driverKind)
    if (!stamps || factories.get(row.driverKind) !== factory || !factory.adapter) throw unavailable()
    const digest = createHash('sha256')
      .update(JSON.stringify([row, removed]))
      .digest('hex')
    if (stamps.get(row.id) === digest) return false
    await factory.adapter.configure(row, removed)
    if (configured.get(row.driverKind) !== stamps) return false
    stamps.set(row.id, digest)
    return true
  }
  function unregister(kind: string, factory: DeviceDriverFactory) {
    if (factories.get(kind) !== factory) return
    factories.delete(kind)
    configured.delete(kind)
    factory.adapter?.detach?.()
    reset(kind)
  }
  const mask = (row: SourceRecord) => ({
    ...row,
    driverConfig: factories.get(row.driverKind)?.adapter?.redact?.(row) ?? {},
    secretRef: row.secretRef ? '••••' : '',
  })
  const contributors = new Set<ReferenceContributor>()
  const listeners = new Set<Parameters<DataSources['subscribe']>[0]>()
  const locks = new Map<string, { done: Promise<void>; importing: boolean }>()
  const clients = new Set<import('node:http').ServerResponse>()
  const history = dispatchHistory()
  const log = diagnostics(ctx, 'data-sources', () => ({
    drivers: [...factories.keys()],
    sessions: sessions.size,
    ...history.counts(),
  }))
  interface PhysicalSession {
    raw: RawState
    session?: DriverSession
    listeners: Set<(event: DriverMessage) => void>
    writing?: boolean
    dispatches: ReturnType<typeof history.session>
    pending?: { id: string; wireId: string; token: symbol; finish(outcome: 'rejected' | 'executed' | 'unknown', error?: Error): void }
  }
  const sessions = new Map<string, PhysicalSession>()
  async function guardSource<T>(kind: string, id: string, run: () => Promise<T>, importing = false) {
    const key = JSON.stringify([kind, id])
    let previous
    while ((previous = locks.get(key))) {
      if (!importing && !previous.importing) throw new HttpDomainError(409, '源配置正在变更。')
      await previous.done
    }
    let release!: () => void
    locks.set(key, { done: new Promise<void>(resolve => { release = resolve }), importing })
    try { return await run() } finally { locks.delete(key); release() }
  }

  const conflict = () => new HttpDomainError(409, '设备已有在途命令或写点。')
  function assertSourceIdle(kind: string, id: string) {
    if (
      [...sessions.values()].some(s => (s.pending || s.writing) && s.raw.driverKind === kind && s.raw.sourceId === id) ||
      [...contributors].some(c => c.busy(kind, id))
    ) throw new HttpDomainError(409, '配置更新或指令执行中。')
  }
  function releaseCommand(state: PhysicalSession, id: string) {
    const pending = state.pending
    if (pending?.id === id) pending.finish('unknown', new HttpDomainError(504, '命令等待结束。'))
  }
  async function sendPhysical(state: PhysicalSession, command: SourceCommand, watched: boolean) {
    const raw = state.raw
    if (state.pending || state.writing || service.changing(raw.driverKind, raw.sourceId)) throw conflict()
    const externallyTracked = [...contributors].some((c) =>
      c.busy(raw.driverKind, raw.sourceId, raw.externalDeviceKey),
    )
    if (!watched && externallyTracked) throw conflict()
    let timer: ReturnType<typeof setTimeout> | undefined
    let accepting = true
    let cancel!: (error: Error) => void
    const interrupted = new Promise<never>((_, reject) => {
      cancel = reject
    })
    const token = Symbol()
    const wireId = state.dispatches.reserve(command.commandId)
    const pending = {
      token,
      id: command.commandId,
      wireId,
      finish(outcome: 'rejected' | 'executed' | 'unknown', error?: Error) {
        if (state.pending?.token === token) {
          state.pending = undefined
          state.dispatches.finish(command.commandId, wireId, watched, outcome)
        }
        if (error) cancel(error)
        // An early execution receipt releases the lock. Admission still has its own deadline.
        if (error || !accepting) clearTimeout(timer)
      },
    }
    state.pending = pending
    if (!watched || !externallyTracked) {
      timer = setTimeout(() => pending.finish('unknown', new HttpDomainError(504, '设备命令等待超时。')), 10000)
      timer.unref()
    }
    try {
      const ack = await Promise.race([interrupted, state.session!.send({ ...command, commandId: wireId })])
      if (!ack.accepted) pending.finish('rejected')
      return ack
    } catch (error) {
      pending.finish('unknown')
      throw error
    } finally {
      accepting = false
      if (state.pending !== pending) clearTimeout(timer)
    }
  }
  function notify(type: 'sample' | 'reset' | 'directory', kind: string, sourceId?: string, message?: DriverMessage) {
    for (const listener of listeners) listener({ type, kind, sourceId, message })
  }
  function reset(kind: string, id?: string) {
    for (const [k, state] of sessions) {
      if (state.raw.driverKind !== kind || (id && state.raw.sourceId !== id)) continue
      sessions.delete(k)
      state.pending?.finish('unknown', unavailable())
      state.dispatches.clear()
      state.session?.close()
    }
    notify('reset', kind, id)
  }
  function connect(kind: string, address: DriverAddress) {
    const target = {
      driverKind: kind,
      sourceId: address.sourceInstanceId,
      externalDeviceKey: address.externalDeviceKey,
    }
    const k = key(target),
      existing = sessions.get(k)
    if (existing) return existing
    const factory = factories.get(kind)
    if (!factory) throw unavailable()
    const sessionEpoch = randomUUID()
    const raw: RawState = { ...target, sessionEpoch, online: false, seq: -1, ts: 0, points: {} }
    const state: PhysicalSession = { raw, listeners: new Set(), dispatches: history.session(sessionEpoch) }
    sessions.set(k, state)
    try {
      state.session = factory.open({ ...address, ...target, sessionEpoch }, (event) => {
        if (
          sessions.get(k) !== state ||
          event.sessionEpoch !== sessionEpoch ||
          event.externalDeviceKey !== target.externalDeviceKey
        )
          return
        if (event.type === 'disconnected') state.pending?.finish('unknown', unavailable())
        if (event.type === 'receipt') {
          const pending = state.pending
          if (pending && pending.wireId === event.commandId) {
            event = { ...event, commandId: pending.id }
            pending.finish('executed')
          } else {
            const id = state.dispatches.confirmLate(event.commandId)
            if (id === undefined) return
            event = { ...event, commandId: id }
          }
        }
        if (event.type === 'points') {
          if (event.seq <= raw.seq) return
          raw.online = event.online
          raw.seq = event.seq
          const now = performance.now()
          let count = Object.keys(raw.points).length
          const patch: RawState['points'] = Object.create(null)
          for (const [pointKey, point] of Object.entries(event.points)) {
            if (!Object.hasOwn(raw.points, pointKey) && count++ >= 1024) continue
            patch[pointKey] = { ...point, receivedAt: now }
          }
          if (Object.keys(patch).length) {
            raw.ts = event.ts
            raw.points = { ...raw.points, ...patch }
          }
          event = { ...event, points: patch }
        } else if (event.type === 'disconnected') {
          raw.online = false
          raw.seq = -1
        } else if (event.type === 'connected') raw.online = true
        for (const fn of state.listeners) fn(event)
        notify('sample', kind, target.sourceId, event)
      })
    } catch (error) {
      sessions.delete(k)
      throw error
    }
    return state
  }
  async function references() {
    return (await Promise.all([...contributors].map((c) => c.list()))).flat()
  }
  async function catalog(kind: string, id: string, device?: string) {
    const source = await store.get(kind, id)
    if (!source || source.removed) return []
    const [rows, refs] = await Promise.all([store.catalog(kind, id, device), references()])
    return rows.map((row) => ({
      ...row,
      online:
        sessions.get(key({ driverKind: kind, sourceId: id, externalDeviceKey: row.externalDeviceKey }))?.raw.online ??
        false,
      driverAvailable: factories.has(kind),
      referencesAvailable: contributors.size > 0,
      references: refs.filter(
        (ref) =>
          ref.driverKind === kind &&
          ref.sourceId === id &&
          ref.externalDeviceKey === row.externalDeviceKey &&
          (device === undefined || ref.pointKeys.includes(row.pointKey)),
      ),
    }))
  }
  const service: DataSources = {
    register(kind, factory) {
      identifier(kind)
      if (factories.has(kind)) throw new Error('重复驱动')
      factories.set(kind, factory)
      configured.set(kind, new Map())
      if (!factory.adapter) notify('reset', kind)
      return () => unregister(kind, factory)
    },
    async importSources(kind, rows) {
      const factory = factories.get(kind)
      if (!factory?.adapter) throw unavailable()
      for (const row of rows) {
        await guardSource(kind, row.id, async () => {
          if (factories.get(kind) === factory) await store.save(kind, { ...row }, factory.adapter!, false, true)
        }, true)
      }
      for (const id of await store.sourceIds(kind)) {
        await guardSource(
          kind,
          id,
          async () => {
            if (factories.get(kind) !== factory) return
            const current = await store.get(kind, id)
            if (!current) return
            if (await configure(factory, current.source, current.removed)) reset(kind, id)
            await service.refreshDirectory(kind, id)
          },
          true,
        )
      }
    },
    listDrivers: () =>
      [...factories].map(([kind, factory]) => ({ kind, capabilities: factory.capabilities ?? ['sample', 'command'] })),
    listSources: async (kind) =>
      (await store.list(kind)).map((row) => ({
        ...mask(row),
        driverAvailable: factories.has(row.driverKind),
        online: [...sessions.values()].some(
          (s) => s.raw.driverKind === row.driverKind && s.raw.sourceId === row.id && s.raw.online,
        ),
      })),
    listDevices: catalog,
    listPoints: (a) => catalog(a.driverKind, a.sourceId, a.externalDeviceKey),
    async mutateSource(kind, input, remove = false) {
      const factory = factories.get(kind)
      const adapter = factory?.adapter
      if (!factory || !adapter) throw unavailable()
      const id = identifier(input.sourceId ?? input.id)
      const result = await service.changeSource(kind, id, async () => {
        const row = (await store.save(kind, input, adapter, remove))!
        try {
          await configure(factory, row, remove)
        } catch (error) {
          // The ledger CAS already committed. Close old sessions even if the driver's cleanup must retry.
          reset(kind, id)
          throw error
        }
        log('源配置变更 ' + kind + ' ' + id)
        return mask(row)
      }, remove)
      await service.refreshDirectory(kind, id)
      return result
    },
    async refreshDirectory(kind, id) {
      const factory = factories.get(kind)
      if (!factory?.directory) return
      const source = (await store.list(kind)).find((s) => s.id === id)
      if (source && !source.enabled) return
      const directory = factory.directory(id)
      await store.project(kind, id, directory)
      for (const device of directory) {
        try {
          connect(kind, {
            sourceInstanceId: id,
            externalDeviceKey: device.externalDeviceKey,
            profileKey: device.profileKey ?? '',
            sessionEpoch: '',
          })
        } catch {
          log('设备采集不可用 ' + kind + ' ' + id, 'warn')
        }
      }
      notify('directory', kind, id)
    },
    async changeDirectory(kind, id, change) {
      return guardSource(kind, id, async () => {
        assertSourceIdle(kind, id)
        const { result, resetSessions } = await change()
        if (resetSessions) reset(kind, id)
        await service.refreshDirectory(kind, id)
        return result
      })
    },
    async referencingEndpoints(kind, id) {
      return (await Promise.all([...contributors].map(c => c.referencingEndpoints?.(kind, id) ?? []))).flat()
    },
    async assertUnreferenced(address) {
      if (!contributors.size) throw new HttpDomainError(409, '引用信息不可用。')
      if (address.driverKind && address.sourceId && !address.externalDeviceKey) {
        const endpoints = await service.referencingEndpoints(address.driverKind, address.sourceId)
        if (endpoints.length) throw new HttpDomainError(409,
          '该数据源仍被端点引用：' + endpoints.map(e => e.id).join('、') + '，请先解绑或更换端点数据源。')
      }
      if (
        (await references()).some(
          (r) =>
            r.driverKind === address.driverKind &&
            r.sourceId === address.sourceId &&
            (!address.externalDeviceKey || r.externalDeviceKey === address.externalDeviceKey) &&
            (!address.pointKey || r.pointKeys.includes(address.pointKey)),
        )
      )
        throw new HttpDomainError(409, '该地址正在被业务绑定引用。')
    },
    guardReferences: guardSource,
    registerReferenceContributor(c) {
      contributors.add(c)
      return () => {
        contributors.delete(c)
      }
    },
    changing: (kind, id) => locks.has(JSON.stringify([kind, id])),
    async changeSource(kind, id, change, remove = false) {
      return guardSource(kind, id, async () => {
        assertSourceIdle(kind, id)
        if (remove) await service.assertUnreferenced({ driverKind: kind, sourceId: id })
        const result = await change()
        reset(kind, id)
        return result
      })
    },
    snapshot: () => structuredClone([...sessions.values()].map((s) => s.raw)),
    subscribe(fn) {
      listeners.add(fn)
      return () => {
        listeners.delete(fn)
      }
    },
    watch(kind, address, fn) {
      const state = connect(kind, address)
      const listener = (event: DriverMessage) => fn({ ...event, sessionEpoch: address.sessionEpoch })
      let closed = false
      state.listeners.add(listener)
      const raw = state.raw
      if (raw.seq >= 0) listener({ ...raw, type: 'points' })
      else if (raw.online) listener({ ...raw, type: 'connected' })
      return {
        close: () => {
          closed = true
          state.listeners.delete(listener)
        },
        assertDispatchCapacity: history.assertCapacity,
        busy: () => Boolean(state.pending || state.writing || service.changing(kind, raw.sourceId)),
        releaseCommand: (id) => releaseCommand(state, id),
        async send(command) {
          if (
            closed ||
            command.sessionEpoch !== address.sessionEpoch ||
            command.externalDeviceKey !== raw.externalDeviceKey ||
            sessions.get(key(raw)) !== state
          )
            throw unavailable()
          return sendPhysical(state, { ...command, sessionEpoch: raw.sessionEpoch }, true)
        },
      }
    },
    async sendCommand(a, command) {
      const state = sessions.get(key(a))
      if (
        !state?.session ||
        command.sessionEpoch !== state.raw.sessionEpoch ||
        command.externalDeviceKey !== a.externalDeviceKey
      )
        throw unavailable()
      return sendPhysical(state, command, false)
    },
    async writePoint(a, value) {
      const state = sessions.get(key(a))
      if (service.changing(a.driverKind, a.sourceId) || state?.pending || state?.writing ||
          [...contributors].some(c => c.busy(a.driverKind, a.sourceId, a.externalDeviceKey))) throw conflict()
      if (!state) throw unavailable()
      state.writing = true
      try {
        const defs = await store.catalog(a.driverKind, a.sourceId, a.externalDeviceKey)
        const def = defs.find((p) => p.pointKey === a.pointKey && !p.retired)
        if (!def || def.access !== 'rw') throw new HttpDomainError(403, '该点位不可写。')
        if (
          def.type === 'enum'
            ? !def.enumValues?.includes(value)
            : typeof value !== def.type || (typeof value === 'number' && !Number.isFinite(value))
        )
          throw new HttpDomainError(400, '点值类型不匹配。')
        if (sessions.get(key(a)) !== state || !state.session?.writePoint || !state.raw.online) throw unavailable()
        await state.session.writePoint(a.pointKey, value)
      } finally { state.writing = false }
    },
  }
  ctx.provide(dataSourcesService, service)
  ctx.provide(deviceDriverService, service)
  ctx.effect(() => () => {
    listeners.clear()
    for (const [kind, factory] of factories) unregister(kind, factory)
    contributors.clear()
    for (const client of clients) client.end()
  })
  await ensurePhysicalDictionaryRoute(ctx)
  await registerAdminPages(ctx, 'dataSources')
  deviceRoutes(ctx, '/twin/api/data-sources', async (method, path, p, req, res) => {
    if (method === 'GET') {
      if (path === '/drivers') return service.listDrivers()
      if (path === '/sources') return service.listSources(p.get('driverKind') ?? undefined)
      const matches = (kind: string, id?: string) =>
        (!p.has('driverKind') || p.get('driverKind') === kind) &&
        (!id || !p.has('sourceId') || p.get('sourceId') === id)
      const snapshot = () => service.snapshot().filter((row) => matches(row.driverKind, row.sourceId))
      if (path === '/snapshot') return snapshot()
      if (path === '/stream') {
        const send = rawStream(res)
        clients.add(res)
        const off = service.subscribe((e) => {
          if (matches(e.kind, e.sourceId)) send(e.type, e)
        })
        res.once('close', () => {
          off()
          clients.delete(res)
        })
        send('snapshot', snapshot())
        return streaming
      }
      const kind = identifier(p.get('driverKind')),
        id = identifier(p.get('sourceId'))
      if (path === '/devices') return service.listDevices(kind, id)
      if (path === '/points')
        return service.listPoints({
          driverKind: kind,
          sourceId: id,
          externalDeviceKey: identifier(p.get('externalDeviceKey')),
        })
    }
    if (path === '/sources' && ['PUT', 'DELETE'].includes(method)) {
      const input = await readInput(req, 65536)
      return service.mutateSource(identifier(input.driverKind), input, method === 'DELETE')
    }
    throw new HttpDomainError(404, '接口不存在。')
  })
}
