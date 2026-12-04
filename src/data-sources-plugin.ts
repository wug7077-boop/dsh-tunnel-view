import { registerAdminPages } from './admin-pages.js'
import { randomUUID } from 'node:crypto'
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
} from './data-sources-contract.js'
import { sourceStore } from './data-sources/store.js'
import { deviceRoutes, diagnostics, rawStream, storageFor, streaming } from './device-plugin-support.js'
import { identifier } from './revision-table.js'
import { HttpDomainError } from './domain-error.js'
import { readInput } from './web-resource.js'

export const name = 'dsh-tunnel-data-sources'
export const inject = ['webServer']
const unavailable = () => new HttpDomainError(503, '数据源驱动不可用。')
const key = (a: PhysicalAddress) => JSON.stringify([a.driverKind, a.sourceId, a.externalDeviceKey])
export async function apply(ctx: Context, config: { stateFile?: string; storageConfigFile?: string } = {}) {
  if (ctx.get(dataSourcesService, false)) throw new Error('统一设备源已装配。')
  const store = await sourceStore(storageFor('data-sources', config, ctx.root))
  ctx.effect(() => () => store.close())
  const factories = new Map<string, DeviceDriverFactory>()
  const mask = (row: SourceRecord) => ({
    ...row,
    driverConfig: factories.get(row.driverKind)?.adapter?.redact?.(row) ?? {},
    secretRef: row.secretRef ? '••••' : '',
  })
  const contributors = new Set<ReferenceContributor>()
  const listeners = new Set<Parameters<DataSources['subscribe']>[0]>()
  const locks = new Set<string>()
  const clients = new Set<import('node:http').ServerResponse>()
  const log = diagnostics(ctx, 'data-sources', () => ({ drivers: [...factories.keys()], sessions: sessions.size }))
  interface PhysicalSession {
    raw: RawState
    session?: DriverSession
    listeners: Set<(event: DriverMessage) => void>
    pending?: { id: string; timeout: ReturnType<typeof setTimeout> }
  }
  const sessions = new Map<string, PhysicalSession>()
  function notify(type: 'sample' | 'reset', kind: string, sourceId?: string, message?: DriverMessage) {
    for (const listener of listeners) listener({ type, kind, sourceId, message })
  }
  function reset(kind: string, id?: string) {
    for (const [k, state] of sessions) {
      if (state.raw.driverKind !== kind || (id && state.raw.sourceId !== id)) continue
      sessions.delete(k)
      clearTimeout(state.pending?.timeout)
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
    const state: PhysicalSession = { raw, listeners: new Set() }
    sessions.set(k, state)
    try {
      state.session = factory.open({ ...address, ...target, sessionEpoch }, (event) => {
        if (
          sessions.get(k) !== state ||
          event.sessionEpoch !== sessionEpoch ||
          event.externalDeviceKey !== target.externalDeviceKey
        )
          return
        if (event.type === 'disconnected' || (event.type === 'receipt' && event.commandId === state.pending?.id)) {
          clearTimeout(state.pending?.timeout)
          state.pending = undefined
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
      if (!factory.adapter) notify('reset', kind)
      return () => {
        if (factories.get(kind) === factory) {
          factories.delete(kind)
          reset(kind)
        }
      }
    },
    async importSources(kind, rows) {
      const factory = factories.get(kind)
      if (!factory?.adapter) throw unavailable()
      for (const row of rows) await store.save(kind, { ...row }, factory.adapter, false, true)
      for (const row of await store.list(kind)) {
        await factory.adapter.configure(row, false)
        reset(kind, row.id)
        await service.refreshDirectory(kind, row.id)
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
      const adapter = factories.get(kind)?.adapter
      if (!adapter) throw unavailable()
      const id = identifier(input.sourceId ?? input.id)
      const result = await service.changeSource(kind, id, async () => {
        if (remove) await service.assertUnreferenced({ driverKind: kind, sourceId: id })
        const row = (await store.save(kind, input, adapter, remove))!
        await adapter.configure(row, remove)
        log('源配置变更 ' + kind + ' ' + id)
        return mask(row)
      })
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
    },
    async assertUnreferenced(address) {
      if (!contributors.size) throw new HttpDomainError(409, '引用信息不可用。')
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
    async guardReferences(kind, id, operation) {
      const lock = JSON.stringify([kind, id])
      if (locks.has(lock)) throw new HttpDomainError(409, '源配置正在变更。')
      locks.add(lock)
      try {
        return await operation()
      } finally {
        locks.delete(lock)
      }
    },
    registerReferenceContributor(c) {
      contributors.add(c)
      return () => {
        contributors.delete(c)
      }
    },
    changing: (kind, id) => locks.has(JSON.stringify([kind, id])),
    async changeSource(kind, id, change) {
      const lock = JSON.stringify([kind, id])
      if (
        locks.has(lock) ||
        [...sessions.values()].some((s) => s.pending && s.raw.driverKind === kind && s.raw.sourceId === id) ||
        [...contributors].some((c) => c.busy(kind, id))
      )
        throw new HttpDomainError(409, '配置更新或指令执行中。')
      locks.add(lock)
      try {
        const result = await change()
        reset(kind, id)
        return result
      } finally {
        locks.delete(lock)
      }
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
        async send(command) {
          if (
            closed ||
            command.sessionEpoch !== address.sessionEpoch ||
            command.externalDeviceKey !== raw.externalDeviceKey ||
            sessions.get(key(raw)) !== state ||
            service.changing(kind, raw.sourceId) ||
            state.pending
          )
            throw unavailable()
          return state.session!.send({ ...command, sessionEpoch: raw.sessionEpoch })
        },
      }
    },
    async sendCommand(a, command) {
      const state = sessions.get(key(a))
      if (
        !state?.session ||
        command.sessionEpoch !== state.raw.sessionEpoch ||
        command.externalDeviceKey !== a.externalDeviceKey ||
        service.changing(a.driverKind, a.sourceId)
      )
        throw unavailable()
      if (state.pending || [...contributors].some((c) => c.busy(a.driverKind, a.sourceId)))
        throw new HttpDomainError(409, '设备已有在途命令。')
      const pending = {
        id: command.commandId,
        timeout: setTimeout(() => {
          if (state.pending === pending) state.pending = undefined
        }, 10000),
      }
      pending.timeout.unref()
      state.pending = pending
      const result = await state.session.send(command)
      if (!result.accepted && state.pending === pending) {
        clearTimeout(pending.timeout)
        state.pending = undefined
      }
      return result
    },
    async writePoint(a, value) {
      return service.guardReferences(a.driverKind, a.sourceId, async () => {
        const defs = await store.catalog(a.driverKind, a.sourceId, a.externalDeviceKey)
        const def = defs.find((p) => p.pointKey === a.pointKey && !p.retired)
        if (!def || def.access !== 'rw') throw new HttpDomainError(403, '该点位不可写。')
        if (
          def.type === 'enum'
            ? !def.enumValues?.includes(value)
            : typeof value !== def.type || (typeof value === 'number' && !Number.isFinite(value))
        )
          throw new HttpDomainError(400, '点值类型不匹配。')
        const state = sessions.get(key(a))
        if (!state?.session?.writePoint || !state.raw.online) throw unavailable()
        await state.session.writePoint(a.pointKey, value)
      })
    },
  }
  ctx.provide(dataSourcesService, service)
  ctx.provide(deviceDriverService, service)
  ctx.effect(() => () => {
    listeners.clear()
    for (const kind of factories.keys()) reset(kind)
    factories.clear()
    contributors.clear()
    for (const client of clients) client.end()
  })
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
