import type { Context } from '@deepseek-ai/cordis'
import type { ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { deviceRuntimeService, type DeviceSourceAdapter } from './device-runtime-contract.js'
import { deviceProfiles } from './device-runtime-rules.js'
import { SimulatedDeviceAdapter, identifier } from './device-runtime-simulator.js'
import { createRuntimeCache } from './device-runtime-cache.js'
import { openDeviceStore, bindingInput } from './device-runtime-store.js'
import { HttpDomainError } from './domain-error.js'
import { engineeringBusinessService } from './engineering-objects-contract.js'
import { formalContainerDirectoryService } from './formal-scene-contract.js'
import { ensurePluginDetailRegistry } from './plugin-detail-registry.js'
import { registerInstanceAssets } from './plugin-instance-management.js'
import { ensureSceneSlotContributorRegistry } from './slot-contributor-registry.js'
import { allowOrigin, readInput, registerProtectedHandler } from './web-resource.js'

export { SimulatedDeviceAdapter }
export const name = 'dsh-tunnel-device-runtime'
export const inject = ['webServer', engineeringBusinessService]
const base = '/twin/api/device-runtime'
export interface Config {
  stateFile?: string
  storageConfigFile?: string
  tickMs?: number
  staleMs?: number
  adapter?: DeviceSourceAdapter
}

export async function apply(ctx: Context, config: Config = {}) {
  function checkDuplicate() {
    if (ctx.get(deviceRuntimeService, false)) throw new Error('设备运行插件已经装配。')
  }
  checkDuplicate()
  const business = ctx.get(engineeringBusinessService)!
  const simulator = config.adapter ? undefined : new SimulatedDeviceAdapter()
  const source = config.adapter ?? simulator!
  const tickMs = config.tickMs ?? 1000, staleMs = config.staleMs ?? 15000
  if (!Number.isSafeInteger(tickMs) || tickMs < 0 || !Number.isSafeInteger(staleMs) || staleMs <= 0) throw new Error('采样与超时参数无效。')
  const stateFile = config.stateFile ?? join(process.env.DSH_HOME ?? join(homedir(), '.local/state/dsh-tunnel-view'), 'data/device-runtime.sqlite')
  const store = await openDeviceStore({ stateFile, storageConfigFile: config.storageConfigFile })
  ctx.effect(() => () => store.close())
  checkDuplicate()
  const runtime = createRuntimeCache(source, business, store.list, staleMs)
  ctx.effect(() => () => runtime.dispose())
  await runtime.refresh()
  checkDuplicate()
  ctx.provide(deviceRuntimeService, runtime)
  function interval(fn: () => void, ms: number) {
    ctx.effect(() => { const timer = setInterval(fn, ms); timer.unref(); return () => clearInterval(timer) })
  }
  if (simulator && tickMs) interval(() => simulator.tick(), tickMs)
  interval(runtime.expire, Math.min(staleMs, 1000))

  const streams = new Set<ServerResponse>()
  ctx.effect(() => ensurePluginDetailRegistry(ctx).register({
    pluginId: 'device-runtime',
    profileConfigSpecs: () => ({ description: '配置独立绑定仓储、模拟采样周期和点位过期时间。' }),
    runtimeConfig: () => ({ values: { tickMs, staleMs, simulator: Boolean(simulator), streamCount: streams.size } }),
    diagnostics: () => ({ summary: '已注册设备 ' + source.list().length + '，绑定 ' + runtime.bindings().length + '。' }),
  }))

  async function scope(params: URLSearchParams) {
    let ids: number[] | undefined
    if (params.has('containerId')) {
      const directory = ctx.get(formalContainerDirectoryService)
      if (!directory?.resolvePlacementIds) throw new HttpDomainError(503, '正式容器目录不可用。')
      const members = await directory.resolvePlacementIds(identifier(params.get('containerId')))
      if (!members) throw new HttpDomainError(404, '容器不存在。')
      ids = members
    }
    if (params.has('placementIds')) {
      const selected = params.get('placementIds')!.split(',').map(Number)
      if (selected.some(id => !Number.isSafeInteger(id) || id <= 0)) throw new HttpDomainError(400, '摆放编号无效。')
      const filter = new Set(selected)
      ids = ids ? ids.filter(id => filter.has(id)) : selected
    }
    return ids && new Set(ids)
  }
  ctx.effect(() => ensureSceneSlotContributorRegistry(ctx).register({
    key: 'device-runtime', reloadMode: 'hot-update', broadcastChannel: 'tunnel-device-runtime',
    async resolveForLayout(ids, context) {
      const byContainer = await Promise.all(ids.map(async containerId => {
        const params = new URLSearchParams({ containerId })
        const states = runtime.snapshot(await (context?.placementIds?.(containerId) ?? scope(params)))
        const bindings = states.map(({ businessInstanceId, profileKey, placementId, rule }) => ({ businessInstanceId, profileKey, placementId, rule }))
        return [containerId, { modelExtension: true, data: { bindings, streamUrl: base + '/stream?' + params },
          extensionModuleUrl: '/twin/device-runtime/assets/viewport-extension.js' }]
      }))
      return { byContainer: Object.fromEntries(byContainer) }
    },
  }))
  await registerInstanceAssets(ctx, 'device-runtime', ['viewport-extension.js'])
  function send(res: ServerResponse, type: string, data: unknown) {
    if (res.writableEnded || res.destroyed) return
    if (res.writableNeedDrain) { res.destroy(); return }
    res.write('event: ' + type + '\ndata: ' + JSON.stringify(data) + '\n\n')
  }
  ctx.effect(() => () => {
    for (const res of streams) { send(res, 'disabled', {}); res.end() }
  })
  interval(() => { for (const res of streams) send(res, 'heartbeat', { ts: Date.now(), seq: runtime.seq }) }, 15000)

  ctx.effect(() => registerProtectedHandler(ctx, base, async (req, res) => {
    function json(status: number, data: unknown, message: string) {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ code: status === 200 ? 0 : status, data, message }))
    }
    try {
      allowOrigin(req)
      const url = new URL(req.url ?? '/', 'http://localhost')
      const route = url.pathname.slice(base.length)
      const params = url.searchParams
      const method = req.method
      let data: unknown
      if (method === 'GET' && route === '/profiles') data = deviceProfiles
      else if (method === 'GET' && route === '/devices') data = source.list()
      else if (method === 'GET' && route === '/bindings') data = runtime.bindings().filter(row =>
        (!params.has('businessInstanceId') || row.businessInstanceId === params.get('businessInstanceId'))
        && (!params.has('placementId') || row.placementId === Number(params.get('placementId'))))
      else if (method === 'GET' && (route === '/snapshot' || route === '/stream')) {
        const placements = await scope(params)
        const snapshot = { seq: runtime.seq, ts: Date.now(), states: runtime.snapshot(placements) }
        if (route === '/snapshot') data = snapshot
        else {
          if (res.destroyed) return
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' })
          streams.add(res)
          const off = runtime.subscribe(event => {
            if (event.type === 'config') {
              send(res, 'config', { seq: event.seq, ts: event.ts })
              res.end() // EventSource reconnects with fresh membership and a full snapshot.
            } else {
              const states = placements ? event.states.filter(row => row.diagnostic === 'bound' && placements.has(row.placementId!)) : event.states
              if (states.length) send(res, 'patch', { seq: event.seq, ts: event.ts, states })
            }
          })
          res.once('close', () => { streams.delete(res); off() })
          send(res, 'snapshot', snapshot)
          return
        }
      } else if (method === 'PUT' && route === '/bindings') {
        const input = await readInput(req), binding = bindingInput(input)
        const device = source.list().find(row => row.deviceId === binding.physicalDeviceId)
        if (!device || device.profileKey !== binding.profileKey) throw new HttpDomainError(400, '设备不存在或档案不匹配。')
        const instance = await business.getInstance(binding.businessInstanceId)
        if (instance.binding?.object.kind !== 'placement' || instance.binding.status !== 'bound') throw new HttpDomainError(409, '业务实例未绑定有效摆放。')
        data = await store.save(binding, input.expectRevision)
        await runtime.refresh()
      } else if (method === 'DELETE' && route === '/bindings') {
        const input = await readInput(req)
        data = await store.remove(identifier(input.businessInstanceId), input.expectRevision)
        await runtime.refresh()
      } else if (method === 'POST' && ['/devices', '/points', '/commands'].includes(route)) {
        const input = await readInput(req), id = identifier(input.deviceId)
        if (route === '/commands') data = await source.command(id, { action: identifier(input.action), rpm: input.rpm as number | undefined })
        else if (!simulator) throw new HttpDomainError(405, '当前采集源不支持模拟操作。')
        else if (route === '/devices') data = simulator.register(id, input.profileKey, input.points)
        else data = simulator.update(id, input.points ?? {}, input.online)
      } else throw new HttpDomainError(404, '找不到设备接口。')
      json(200, data, 'ok')
    } catch (error) {
      if (res.headersSent) return void res.end()
      json(error instanceof HttpDomainError ? error.status : 500, null, error instanceof HttpDomainError ? error.message : '设备接口执行失败。')
    }
  }, 'prefix'))
}
