import { registerAdminPages } from './admin-pages.js'
import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { registerInstanceAssets } from './plugin-instance-management.js'
import type { Context } from '@deepseek-ai/cordis'
import { dataSourcesService, type DeviceDriverFactory, type PointDefinition } from './data-sources-contract.js'
import type { DeviceSample } from './device-state-rules.js'
import { readSimulatorSources, simulatorDefinitions } from './device-simulator-definitions.js'
import { SimulatedDeviceAdapter } from './device-simulator-engine.js'
import { identifier, invalid, record, type RevisionRow } from './revision-table.js'
import { deviceRoutes, diagnostics, ensurePhysicalDictionaryRoute, rawStream, streaming, storageFor } from './device-plugin-support.js'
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
  const storage = storageFor('device-simulator', config, ctx.root)
  const { legacy, ledger } = await readSimulatorSources(storage)
  const defs = await simulatorDefinitions(storage)
  ctx.effect(() => () => defs.close())
  const localSources = new Map<string, SimulatorSource>()
  const sources = new Map<
    string,
    {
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
  const editingDefinitions = new Map<string, Promise<void>>()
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
    const { id, name, enabled, revision, scenario } = row
    localSources.set(id, { id, name, enabled, revision, scenario })
    if (!row.enabled) {
      closeStreams(row.id)
      sources.delete(row.id)
      return
    }
    sources.set(row.id, {
      engine: sources.get(row.id)?.engine ?? new SimulatedDeviceAdapter(),
      scenario: row.scenario,
      directory: [],
    })
    await syncDirectory(row.id)
  }
  async function persistSource(row: SimulatorSource) {
    const { devices, ...policy } = row.scenario
    await defs.seed(row.id, devices, {
      name: row.name,
      enabled: row.enabled,
      revision: row.revision,
      scenario: policy,
    })
  }
  const legacySources: SimulatorSource[] = []
  const legacyIds = new Set<string>()
  const ledgerIds = new Set(ledger.map((row) => String(row.source_id)))
  const recovery = await defs.localSources()
  for (const row of legacy) {
    const id = String(row.id)
    if (!row.removed) legacyIds.add(id)
    if (ledgerIds.has(id) || recovery.get(id) != null) continue
    if (row.removed) {
      recovery.set(id, { removed: true })
      continue
    }
    const config = {
      id,
      name: String(row.name),
      enabled: Boolean(row.enabled),
      revision: Number(row.revision),
      scenario: scenario(JSON.parse(String(row.scenario_json))),
    }
    recovery.set(id, config)
  }
  for (const row of ledger) {
    recovery.set(
      String(row.source_id),
      row.removed
        ? { removed: true }
        : {
            name: String(row.name),
            enabled: Boolean(row.enabled),
            revision: Number(row.revision),
            scenario: JSON.parse(String(row.driver_config)).scenario,
          },
    )
  }
  for (const [id, config] of recovery) {
    if (config && 'removed' in config) {
      if (config.prepared && !ledgerIds.has(id)) continue
      // Hide it even if local storage still rejects the purge. The durable tombstone survives a retry.
      try {
        await defs.removeSource(id, legacyIds.has(id))
      } catch {
        log('模拟源残留定义清理未完成 ' + id, 'warn')
      }
    } else {
      const row = {
        id,
        name: config?.name ?? id,
        enabled: config?.enabled ?? true,
        revision: config?.revision ?? 0,
        scenario: scenario(config?.scenario),
      }
      if (config && legacyIds.has(id) && !ledgerIds.has(id)) legacySources.push(row)
      await persistSource(row)
      await load(row)
    }
  }
  let managed = new Set<string>()
  const factory: DeviceDriverFactory = {
    capabilities: ['directory', 'sample', 'command', 'writePoint'],
    adapter: {
      async prepareRemoval(row) {
        const undo = await defs.prepareRemoval(row.id, row.revision, legacyIds.has(row.id))
        const local = localSources.get(row.id)
        const running = sources.get(row.id)
        localSources.delete(row.id)
        sources.delete(row.id)
        closeStreams(row.id)
        return async () => {
          await undo()
          if (local) localSources.set(row.id, local)
          if (running) sources.set(row.id, running)
        }
      },
      detach() {
        managed = new Set()
      },
      redact: (row) => row.driverConfig,
      normalize(input) {
        return {
          driverConfig: { scenario: scenario(record(input.driverConfig ?? input).scenario) },
          secretRef: '',
        }
      },
      async configure(row, removed) {
        const registration = managed
        if (removed) {
          managed.delete(row.id)
          localSources.delete(row.id)
          closeStreams(row.id)
          sources.delete(row.id)
          for (let i = history.length - 1; i >= 0; i--) if (history[i].sourceId === row.id) history.splice(i, 1)
          // Source and physical definitions are already removed on a coordinated delete.
          // An interrupted journal reclamation is retried when the ledger is next attached.
          try { await defs.removeSource(row.id, legacyIds.has(row.id)) }
          catch { log('模拟源删除记录待清理 ' + row.id, 'warn') }
        } else {
          const local = { ...row, scenario: scenario(row.driverConfig.scenario) }
          await persistSource(local)
          if (registration !== managed) return
          await load(local)
          registration.add(row.id)
        }
        log('模拟源配置变更')
      },
    },
    directory: (id) => managed.has(id) ? sources.get(id)?.directory ?? [] : [],
    sourceRevision: (id) => localSources.get(id)?.revision,
    open(address, emit) {
      const source = sources.get(address.sourceInstanceId)
      if (!managed.has(address.sourceInstanceId) || !source) throw new HttpDomainError(503, '模拟源不可用。')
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
                  // Late commands may still be scheduled after the source releases their dispatch lock.
                  let editing
                  while ((editing = editingDefinitions.get(address.sourceInstanceId))) await editing
                  if (session.signal.aborted) return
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
      await service.importSources('simulator', legacySources)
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
  await ensurePhysicalDictionaryRoute(ctx)
  await registerAdminPages(ctx, 'deviceSimulator')
  deviceRoutes(ctx, '/twin/api/device-simulator', async (method, path, params, req, res) => {
    if (path === '/sources') {
      const service = ctx.get(dataSourcesService, false)
      if (!service && method === 'GET')
        return [...localSources.values()].map(row => ({ ...row, managed: false }))
      if (!service) {
        if (method === 'PUT' || method === 'DELETE') {
          const input = await readInput(req, 65536)
          if ((method === 'DELETE' || Number(input.expectRevision) > 0) &&
              !localSources.has(identifier(input.sourceId ?? input.id)))
            throw new HttpDomainError(404, '模拟源不存在。')
        }
        throw new HttpDomainError(503, '数据源管理不可用。')
      }
      const legacy = (row: import('./data-sources-contract.js').SourceRecord) => ({
        ...row,
        ...row.driverConfig,
      })
      if (method === 'GET') return (await service.listSources('simulator')).map(legacy)
      if (method === 'PUT' || method === 'DELETE') {
        const input = await readInput(req, 65536)
        if (method === 'DELETE' || Number(input.expectRevision) > 0) {
          const id = identifier(input.sourceId ?? input.id)
          if (!(await service.listSources('simulator')).some(row => row.sourceId === id))
            throw new HttpDomainError(404, '模拟源不存在。')
        }
        return legacy(await service.mutateSource('simulator', input, method === 'DELETE'))
      }
    }
    const input = method === 'GET' ? {} : await readInput(req, 65536)
    const id = identifier(
      input.sourceId ?? input.sourceInstanceId ?? params.get('sourceId') ?? params.get('sourceInstanceId'),
    )
    const service = ctx.get(dataSourcesService, false)
    const source = sources.get(id)
    if (!source || (service && !managed.has(id))) throw new HttpDomainError(404, '模拟源不存在。')
    const device = input.externalDeviceKey ?? input.deviceId ?? params.get('externalDeviceKey')
    if (method === 'POST' && (path === '/points' || path === '/scenarios') && editingDefinitions.has(id))
      throw new HttpDomainError(409, '设备或点位定义正在更新，请重试。')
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
          const activeSource = sources.get(id)
          if (!activeSource || (service && !managed.has(id))) throw new HttpDomainError(404, '模拟源不存在。')
          const current = activeSource.directory.find((d) => d.externalDeviceKey === externalDeviceKey)
          const pointKey = devices ? undefined : identifier(input.pointKey)
          const point = current?.points.find((p) => p.pointKey === pointKey)
          const metadataOnly = method === 'PUT' && (
            devices
              ? !!current &&
                (input.template ?? input.profileKey ?? current.template) === current.template &&
                (input.initialOnline ?? current.enabled) === current.enabled
              : !!point && input.type === point.type
          )
          if (remove) {
            if (!service) throw new HttpDomainError(409, '引用信息不可用。')
            await service.assertUnreferenced({ driverKind: 'simulator', sourceId: id, externalDeviceKey, pointKey })
          }
          const validateEdit = metadataOnly && point?.type === 'enum' ? (definition: PointDefinition) => {
            const value = activeSource.engine.pointValue(externalDeviceKey, point.pointKey)
            if (typeof value === 'string' && !definition.enumValues?.includes(value))
              throw new HttpDomainError(400, `当前实时值「${value}」不在新枚举集中，请先切换当前输出值后再移除该枚举项。`)
          } : undefined
          const result = devices
            ? await defs.saveDevice(
                id,
                { ...input, externalDeviceKey, expectRevision: method === 'POST' ? 0 : input.expectRevision },
                remove,
              )
            : await defs.savePoint(id, externalDeviceKey, input, remove, validateEdit)
          await syncDirectory(id)
          return { result, resetSessions: !metadataOnly }
        }
        if (editingDefinitions.has(id)) throw new HttpDomainError(409, '设备或点位定义正在更新，请重试。')
        let finishEdit!: () => void
        editingDefinitions.set(id, new Promise<void>((resolve) => { finishEdit = resolve }))
        try {
          return service ? await service.changeDirectory('simulator', id, change) : (await change()).result
        } finally {
          editingDefinitions.delete(id)
          finishEdit()
        }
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
