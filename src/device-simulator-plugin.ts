import { setTimeout as wait } from 'node:timers/promises'
import { registerInstanceAssets } from './plugin-instance-management.js'
import type { Context } from '@deepseek-ai/cordis'
import { deviceDriverService, type DeviceDriverFactory, type DeviceSample } from './device-runtime-contract.js'
import { SimulatedDeviceAdapter, requireProfile } from './device-simulator-engine.js'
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
import { deviceRoutes, diagnostics, storageFor } from './device-plugin-support.js'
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
    delayMs = input.delayMs ?? 20, acceptanceDelayMs = Number(input.acceptanceDelayMs ?? 0)
  if (
    !['success', 'failure', 'drop', 'late', 'delayed'].includes(String(receipt)) ||
    !Number.isSafeInteger(acceptanceDelayMs) || acceptanceDelayMs < 0 || acceptanceDelayMs > 300000 ||
    !Number.isSafeInteger(delayMs) ||
    Number(delayMs) < 0 ||
    Number(delayMs) > 300000
  )
    invalid('回执策略无效。')
  if (input.gatewayAcceptance !== undefined && typeof input.gatewayAcceptance !== 'boolean') invalid('受理策略无效。')
  const devices = engine
    .list()
    .map((s) => ({
      id: s.deviceId,
      profileKey: s.profileKey,
      points: Object.fromEntries(Object.entries(s.points).map(([k, { value, quality }]) => [k, { value, quality }])),
    }))
  return { devices, acceptanceDelayMs, receipt: String(receipt), delayMs: Number(delayMs), gatewayAcceptance: input.gatewayAcceptance !== false }
}
interface SimulatorSource extends RevisionRow {
  name: string
  enabled: boolean
  scenario: ReturnType<typeof scenario>
}
export async function apply(ctx: Context, config: Config = {}) {
  const tickMs = config.tickMs ?? 1000
  if (!Number.isSafeInteger(tickMs) || tickMs < 0) invalid('采样周期无效。')
  const db = await openRevisionTables<{ sources: SimulatorSource }>(storageFor('device-simulator', config, ctx.root), {
    sources: {
      table: 'ds_sources',
      fields: {
        name: field('name'),
        enabled: flag,
        scenario: json('scenario_json', scenario),
      },
    },
  })
  ctx.effect(() => () => db.close())
  const sources = new Map<string, { revision: number; engine: SimulatedDeviceAdapter; scenario: ReturnType<typeof scenario> }>()
  await registerInstanceAssets(ctx, 'device-simulator', ['config-panel.js'])
  const log = diagnostics(ctx, 'device-simulator', async () => ({ tickMs,
    sources: (await db.list('sources')).map(({ id, name, enabled, revision, scenario }) => ({ id, name, enabled, revision, scenario })),
  }), '/twin/device-simulator/assets/config-panel.js')
  function load(row: Awaited<ReturnType<typeof db.mutate>>) {
    sources.delete(row.id)
    if (!row.enabled) return
    const engine = new SimulatedDeviceAdapter()
    for (const device of row.scenario.devices) engine.register(device.id, device.profileKey, device.points ?? {})
    sources.set(row.id, { revision: row.revision, engine, scenario: row.scenario })
  }
  for (const row of await db.list('sources')) load(row)
  const factory: DeviceDriverFactory = {
    sourceRevision: id => sources.get(id)?.revision,
    open(address, emit) {
      const source = sources.get(address.sourceInstanceId)
      if (!source) throw new HttpDomainError(503, '模拟源不可用。')
      const { externalDeviceKey: id, sessionEpoch } = address,
        tag = { externalDeviceKey: id, sessionEpoch }
      const session = new AbortController()
      const timers = new Set<ReturnType<typeof setTimeout>>()
      const previous = new Map<string, string>()
      function sample(row: DeviceSample, initial = false) {
        if (row.deviceId !== id || row.profileKey !== address.profileKey) return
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
      const off = source.engine.subscribe(sample)
      for (const row of source.engine.list()) sample(row, true)
      return {
        close() {
          session.abort()
          off()
          for (const timer of timers) clearTimeout(timer)
        },
        async send(command) {
          if (source.scenario.acceptanceDelayMs) await wait(source.scenario.acceptanceDelayMs, undefined, { signal: session.signal })
          if (!source.scenario.gatewayAcceptance) return { accepted: false }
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
    .inject([deviceDriverService], (scope) => {
      scope.effect(() => scope.get(deviceDriverService)!.register('simulator', factory))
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
  deviceRoutes(ctx, '/twin/api/device-simulator', async (method, path, params, req) => {
    if (path === '/sources' && method === 'GET') return db.list('sources')
    if (path === '/sources' && (method === 'PUT' || method === 'DELETE')) {
      const input = await readInput(req, 65536)
      const id = identifier(input.id)
      async function change() {
        const row = await db.mutate('sources', input, method === 'DELETE')
        if (method === 'DELETE') sources.delete(row.id)
        else load(row)
        log('模拟源配置变更')
        return row
      }
      const drivers = ctx.get(deviceDriverService, false)
      return drivers ? drivers.changeSource('simulator', id, change, method === 'DELETE') : change()
    }
    const input = method === 'POST' ? await readInput(req) : {}
    const source = sources.get(identifier(input.sourceInstanceId ?? params.get('sourceInstanceId')))
    if (!source) throw new HttpDomainError(404, '模拟源不存在。')
    if (path === '/devices' && method === 'GET') return source.engine.list()
    if (path === '/devices' && method === 'POST')
      return source.engine.register(input.deviceId, requireProfile(input.profileKey), input.points)
    if (path === '/points' && method === 'POST')
      return source.engine.update(identifier(input.deviceId), input.points ?? {}, input.online)
    throw new HttpDomainError(404, '接口不存在。')
  })
}
