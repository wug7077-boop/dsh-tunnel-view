import { registerAdminPages } from './admin-pages.js'
import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { registerInstanceAssets } from './plugin-instance-management.js'
import type { Context } from '@deepseek-ai/cordis'
import { dataSourcesService, type DeviceDriverFactory } from './data-sources-contract.js'
import type { DeviceSample } from './device-state-rules.js'
import { simulatorDefinitions } from './device-simulator-definitions.js'
import { SimulatedDeviceAdapter } from './device-simulator-engine.js'
import {
  field,
  flag,
  identifier,
  invalid,
  json,
  openRevisionTables,
  record,
  type RevisionRow,
} from './revision-table.js'
import { deviceRoutes, diagnostics, rawStream, streaming, storageFor } from './device-plugin-support.js'
import { HttpDomainError } from './domain-error.js'
import { readInput } from './web-resource.js'

export const name = 'dsh-tunnel-device-simulator'
export const inject = ['webServer']
interface Config {
  stateFile?: string
  storageConfigFile?: string
  tickMs?: number
}
function scenario(v: unknown) {
  const input = record(v ?? {}),
    seeds = input.devices ?? []
  if (!Array.isArray(seeds) || seeds.length > 256) invalid('模拟设备种子无效。')
  const engine = new SimulatedDeviceAdapter()
  for (const raw of seeds) {
    const seed = record(raw)
    engine.register(seed.id, seed.profileKey, seed.points ?? {})
  }
  const receipt = input.receipt ?? 'success',
    delayMs = input.delayMs ?? 20,
    acceptanceDelayMs = Number(input.acceptanceDelayMs ?? 0)
  if (
    !['success', 'failure', 'drop', 'late', 'delayed'].includes(String(receipt)) ||
    !Number.isSafeInteger(acceptanceDelayMs) ||
    acceptanceDelayMs < 0 ||
    acceptanceDelayMs > 300000 ||
    !Number.isSafeInteger(delayMs) ||
    Number(delayMs) < 0 ||
    Number(delayMs) > 300000
  )
    invalid('回执策略无效。')
  if (input.gatewayAcceptance !== undefined && typeof input.gatewayAcceptance !== 'boolean')
    invalid('受理策略无效。')
  const devices = engine.list().map((s) => ({
    id: s.deviceId,
    profileKey: s.profileKey,
    points: Object.fromEntries(
      Object.entries(s.points).map(([k, { value, quality }]) => [k, { value, quality }]),
    ),
  }))
  return {
    devices,
    acceptanceDelayMs,
    receipt: String(receipt),
    delayMs: Number(delayMs),
    gatewayAcceptance: input.gatewayAcceptance !== false,
  }
}
interface SimulatorSource extends RevisionRow {
  name: string
  enabled: boolean
  scenario: ReturnType<typeof scenario>
}
export async function apply(ctx: Context, config: Config = {}) {
  const tickMs = config.tickMs ?? 1000
  if (!Number.isSafeInteger(tickMs) || tickMs < 0) invalid('采样周期无效。')
  const db = await openRevisionTables<{ sources: SimulatorSource }>(
    storageFor('device-simulator', config, ctx.root),
    {
      sources: {
        table: 'ds_sources',
        fields: {
          name: field('name'),
          enabled: flag,
          scenario: json('scenario_json', scenario),
        },
      },
    },
  )
  ctx.effect(() => () => db.close())
  const defs = await simulatorDefinitions(storageFor('device-simulator', config, ctx.root))
  ctx.effect(() => () => defs.close())
  const sources = new Map<
    string,
    {
      revision: number
      name: string
      engine: SimulatedDeviceAdapter
      scenario: ReturnType<typeof scenario>
      directory: Awaited<ReturnType<typeof defs.directory>>
    }
  >()
  const history: {
    sourceId: string
    externalDeviceKey: string
    commandId: string
    sessionEpoch: string
    phase: string
    request?: string
    ts: number
  }[] = []
  const active = new Map<string, { sourceId: string; deviceId: string }>()
  const receiptHooks = new Map<string, (commandId: string, success: boolean) => void>()
  function observe(
    sourceId: string,
    tag: { externalDeviceKey: string; sessionEpoch: string },
    commandId: string,
    phase: string,
    request?: string,
  ) {
    const entry = { sourceId, ...tag, commandId, phase, request, ts: Date.now() }
    history.push(entry)
    for (const client of streams.values()) if (client.id === sourceId) client.send('command', entry)
    if (history.length > 200) history.shift()
  }
  await registerInstanceAssets(ctx, 'device-simulator', ['config-panel.js'])
  const log = diagnostics(
    ctx,
    'device-simulator',
    async () => ({
      tickMs,
      sources: ((await ctx.get(dataSourcesService, false)?.listSources('simulator')) ?? []).map((row) => ({
        id: row.id,
        name: row.name,
        revision: row.revision,
        enabled: row.enabled,
        scenario: scenario(row.driverConfig.scenario),
      })),
    }),
    '/twin/device-simulator/assets/config-panel.js',
  )
  async function syncDirectory(id: string) {
    const source = sources.get(id)
    if (!source) return
    source.directory = await defs.directory(id)
    const keys = new Set(source.directory.map((d) => d.externalDeviceKey))
    for (const d of source.engine.list()) if (!keys.has(d.deviceId)) source.engine.remove(d.deviceId)
    for (const d of source.directory) source.engine.configure(d, d.enabled)
  }
  const streams = new Map<
    import('node:http').ServerResponse,
    { id: string; send: ReturnType<typeof rawStream> }
  >()
  const closeStreams = (id?: string) => {
    for (const [res, sourceId] of streams) if (!id || id === sourceId.id) res.end()
  }
  ctx.effect(() => () => closeStreams())
  async function load(row: SimulatorSource) {
    await defs.seed(row.id, row.scenario.devices)
    if (!row.enabled) {
      closeStreams(row.id)
      sources.delete(row.id)
      return
    }
    sources.set(row.id, {
      revision: row.revision,
      name: row.name,
      engine: sources.get(row.id)?.engine ?? new SimulatedDeviceAdapter(),
      scenario: row.scenario,
      directory: [],
    })
    await syncDirectory(row.id)
  }
  // Persisted physical definitions remain usable at the simulator console while the source service is absent.
  for (const id of await defs.sourceIds()) {
    sources.set(id, {
      name: id,
      revision: 0,
      engine: new SimulatedDeviceAdapter(),
      scenario: scenario({}),
      directory: [],
    })
    await syncDirectory(id)
  }
  const factory: DeviceDriverFactory = {
    capabilities: ['directory', 'sample', 'command', 'writePoint'],
    adapter: {
      redact: (row) => row.driverConfig,
      normalize(input) {
        return {
          driverConfig: { scenario: scenario(record(input.driverConfig ?? input).scenario) },
          secretRef: '',
        }
      },
      async configure(row, removed) {
        if (removed) {
          closeStreams(row.id)
          sources.delete(row.id)
        } else await load({ ...row, scenario: scenario(row.driverConfig.scenario) })
        log('模拟源配置变更')
      },
    },
    directory: (id) => sources.get(id)?.directory ?? [],
    sourceRevision: (id) => sources.get(id)?.revision,
    open(address, emit) {
      const source = sources.get(address.sourceInstanceId)
      if (!source) throw new HttpDomainError(503, '模拟源不可用。')
      const { externalDeviceKey: id, sessionEpoch } = address,
        tag = { externalDeviceKey: id, sessionEpoch }
      const session = new AbortController()
      const timers = new Set<ReturnType<typeof setTimeout>>()
      const previous = new Map<string, string>()
      function sample(row: DeviceSample, initial = false) {
        if (row.deviceId !== id) return
        const points = Object.fromEntries(
          Object.entries(row.points).filter(([key, value]) => {
            const stamp = JSON.stringify(value),
              old = previous.get(key)
            previous.set(key, stamp)
            return initial || stamp !== old
          }),
        )
        emit({ ...tag, type: 'points', points, online: row.online, ts: row.ts, seq: row.seq })
      }
      active.set(sessionEpoch, { sourceId: address.sourceInstanceId, deviceId: id })
      receiptHooks.set(sessionEpoch, (commandId, success) =>
        emit({ ...tag, type: 'receipt', commandId, success }),
      )
      const off = source.engine.subscribe(sample)
      for (const row of source.engine.list()) sample(row, true)
      return {
        async writePoint(key, value) {
          const def = source.directory
            .find((d) => d.externalDeviceKey === id)
            ?.points.find((p) => p.pointKey === key)
          if (def?.access !== 'rw') throw new HttpDomainError(403, '该点位只读。')
          const writeId = randomUUID()
          const request = key + ' ← ' + JSON.stringify(value)
          observe(address.sourceInstanceId, tag, writeId, 'received', request)
          source.engine.update(id, { [key]: value })
          observe(address.sourceInstanceId, tag, writeId, 'writePoint', request)
        },
        close() {
          active.delete(sessionEpoch)
          receiptHooks.delete(sessionEpoch)
          session.abort()
          off()
          for (const timer of timers) clearTimeout(timer)
        },
        async send(command) {
          observe(address.sourceInstanceId, tag, command.commandId, 'received', command.action)
          if (source.scenario.acceptanceDelayMs)
            await wait(source.scenario.acceptanceDelayMs, undefined, { signal: session.signal })
          if (!source.scenario.gatewayAcceptance) {
            observe(address.sourceInstanceId, tag, command.commandId, 'rejected', command.action)
            return { accepted: false }
          }
          observe(address.sourceInstanceId, tag, command.commandId, 'accepted', command.action)
          const timer = setTimeout(
            async () => {
              timers.delete(timer)
              let success = source.scenario.receipt !== 'failure'
              if (success)
                try {
                  await source.engine.command(id, command)
                } catch {
                  success = false
                }
              log('模拟设备执行' + (success ? '成功' : '失败') + '，回执模式 ' + source.scenario.receipt)
              observe(
                address.sourceInstanceId,
                tag,
                command.commandId,
                source.scenario.receipt === 'drop' ? 'drop' : success ? 'success' : 'failure',
                command.action,
              )
              if (source.scenario.receipt !== 'drop')
                emit({ ...tag, type: 'receipt', commandId: command.commandId, success })
            },
            source.scenario.receipt === 'late'
              ? Math.max(1000, Number(source.scenario.delayMs))
              : Number(source.scenario.delayMs),
          )
          timers.add(timer)
          return { accepted: true }
        },
      }
    },
  }
  await ctx
    .inject([dataSourcesService], async (scope) => {
      const service = scope.get(dataSourcesService)!
      scope.effect(() => service.register('simulator', factory))
      await service.importSources('simulator', await db.list('sources'))
    })
    .await()
  if (tickMs)
    ctx.effect(() => {
      const timer = setInterval(() => {
        for (const source of sources.values()) source.engine.tick()
      }, tickMs)
      timer.unref()
      return () => clearInterval(timer)
    })
  await registerAdminPages(ctx, 'deviceSimulator')
  deviceRoutes(ctx, '/twin/api/device-simulator', async (method, path, params, req, res) => {
    if (path === '/sources') {
      const service = ctx.get(dataSourcesService, false)
      if (!service && method === 'GET')
        return [...sources].map(([id, local]) => ({
          id,
          name: local.name,
          enabled: true,
          revision: local.revision,
          scenario: local.scenario,
          managed: false,
        }))
      if (!service) throw new HttpDomainError(503, '数据源管理不可用。')
      const legacy = (row: import('./data-sources-contract.js').SourceRecord) => ({
        ...row,
        ...row.driverConfig,
      })
      if (method === 'GET') return (await service.listSources('simulator')).map(legacy)
      if (method === 'PUT' || method === 'DELETE')
        return legacy(
          await service.mutateSource('simulator', await readInput(req, 65536), method === 'DELETE'),
        )
    }
    const input = method === 'GET' ? {} : await readInput(req, 65536)
    const id = identifier(
      input.sourceId ?? input.sourceInstanceId ?? params.get('sourceId') ?? params.get('sourceInstanceId'),
    )
    const service = ctx.get(dataSourcesService, false)
    if (!sources.has(id) && !service && path === '/devices' && (method === 'PUT' || method === 'POST')) {
      sources.set(id, {
        name: id,
        revision: 0,
        engine: new SimulatedDeviceAdapter(),
        scenario: scenario({}),
        directory: [],
      })
    }
    const source = sources.get(id)
    if (!source) throw new HttpDomainError(404, '模拟源不存在。')
    const device = input.externalDeviceKey ?? input.deviceId ?? params.get('externalDeviceKey')
    if (path === '/stream' && method === 'GET') {
      const send = rawStream(res)
      const off = source.engine.subscribe((s) => send('sample', s))
      streams.set(res, { id, send })
      res.once('close', () => {
        off()
        streams.delete(res)
      })
      send('snapshot', source.engine.list())
      return streaming
    }
    if (path === '/command-log') {
      if (method === 'GET') return history.filter((r) => r.sourceId === id)
      if (method === 'POST') {
        const row = history.find(
          (r) => r.sourceId === id && r.commandId === input.commandId && r.externalDeviceKey === device,
        )
        if (!row || !receiptHooks.has(row.sessionEpoch))
          throw new HttpDomainError(409, '执行回执会话不匹配。')
        if (typeof input.success !== 'boolean') invalid('回执状态无效。')
        receiptHooks.get(row.sessionEpoch)!(row.commandId, input.success)
        return row
      }
    }
    if (path === '/scenarios' && method === 'POST') {
      const mode = input.scenario ?? input.mode
      if (!['normal', 'emergency_smoke', 'batch_fault', 'batch_offline'].includes(String(mode)))
        invalid('未知演练场景。')
      for (const d of source.directory) {
        const changes: Record<string, unknown> = {}
        for (const p of d.points) {
          if (mode === 'normal') changes[p.pointKey] = p.initialValue
          if (mode === 'emergency_smoke' && p.type === 'number' && /co|smoke/i.test(p.pointKey))
            changes[p.pointKey] = 150
          if (mode === 'batch_fault')
            changes[p.pointKey] =
              p.pointKey === 'fault' && p.type === 'boolean'
                ? true
                : { value: p.initialValue, quality: 'bad' }
        }
        source.engine.update(d.externalDeviceKey, changes, mode !== 'batch_offline')
      }
      return source.engine.list()
    }
    if (path === '/devices' || path === '/point-definitions') {
      const devices = path === '/devices'
      if (method === 'GET')
        return devices
          ? source.directory.map((d) => ({
              ...d,
              subscriptions: [...active.values()].filter(
                (a) => a.sourceId === id && a.deviceId === d.externalDeviceKey,
              ).length,
              ...source.engine.list().find((s) => s.deviceId === d.externalDeviceKey),
            }))
          : (source.directory.find((d) => d.externalDeviceKey === device)?.points ?? [])
      if (['POST', 'PUT', 'DELETE'].includes(method)) {
        const remove = method === 'DELETE',
          externalDeviceKey = identifier(device ?? input.id)
        const change = async () => {
          if (remove) {
            if (!service) throw new HttpDomainError(409, '引用信息不可用。')
            await service.assertUnreferenced({
              driverKind: 'simulator',
              sourceId: id,
              externalDeviceKey,
              pointKey: devices ? undefined : identifier(input.pointKey),
            })
          }
          const result = devices
            ? await defs.saveDevice(
                id,
                { ...input, externalDeviceKey, expectRevision: method === 'POST' ? 0 : input.expectRevision },
                remove,
              )
            : await defs.savePoint(id, externalDeviceKey, input, remove)
          await syncDirectory(id)
          return result
        }
        const result = service ? await service.changeSource('simulator', id, change) : await change()
        await service?.refreshDirectory('simulator', id)
        return result
      }
    }
    if (path === '/points' && method === 'POST')
      return source.engine.update(
        identifier(device),
        input.pointKey
          ? { [identifier(input.pointKey)]: { value: input.value, quality: input.quality ?? 'good' } }
          : (input.points ?? {}),
        input.online,
      )
    throw new HttpDomainError(404, '接口不存在。')
  })
}
