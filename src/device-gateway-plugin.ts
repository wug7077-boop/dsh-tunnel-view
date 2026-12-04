import { registerInstanceAssets } from './plugin-instance-management.js'
import type { Context } from '@deepseek-ai/cordis'
import {
  deviceDriverService,
  type DeviceDriverFactory,
  type DriverMessage,
  type Point,
} from './device-runtime-contract.js'
import { field, flag, identifier, invalid, openRevisionTables, type RevisionRow } from './revision-table.js'
import { deviceRoutes, diagnostics, storageFor } from './device-plugin-support.js'
import { HttpDomainError } from './domain-error.js'
import { readInput } from './web-resource.js'
import { setTimeout as delay } from 'node:timers/promises'

export const name = 'dsh-tunnel-device-gateway'
export const inject = ['webServer']
interface Config {
  stateFile?: string
  storageConfigFile?: string
  fetch?: typeof fetch
  resolveSecret?: (ref: string) => string | undefined
  baseDelayMs?: number
}
function baseUrl(value: unknown) {
  const raw = identifier(value)
  const u = URL.canParse(raw) && new URL(raw)
  if (
    !u ||
    u.username ||
    u.password ||
    u.search ||
    u.hash ||
    !(u.protocol === 'https:' || (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)))
  )
    invalid('需要 HTTPS 网关地址或本机测试地址。')
  return raw.replace(/\/+$/, '')
}
function secretRef(value: unknown) {
  if (typeof value !== 'string' || !/^\w[\w.-]{0,127}$/.test(value)) invalid('凭据引用无效。')
  return value as string
}
interface GatewaySource extends RevisionRow {
  name: string
  enabled: boolean
  secretRef: string
  baseUrl: string
}
function publicSource(row: GatewaySource) {
  return { ...row, secretRef: '••••' }
}
async function consumeEvents(response: Response, consume: (v: Record<string, unknown>) => void) {
  if (!response.ok || !response.headers.get('content-type')?.startsWith('text/event-stream') || !response.body)
    throw new Error('网关流不可用')
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = '',
    data: string[] = [],
    size = 0
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) return
      buffer += chunk.value
      let end: number
      while ((end = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, end).replace(/\r$/, '')
        buffer = buffer.slice(end + 1)
        if (line === '') {
          if (data.length) consume(JSON.parse(data.join('\n')))
          data = []
          size = 0
        } else if (line.startsWith('data:')) {
          size += line.length
          if (size > 65536) throw new Error('网关事件过大')
          data.push(line.slice(5).trimStart())
        }
      }
      if (buffer.length > 65536) throw new Error('网关事件过大')
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}
export async function apply(ctx: Context, config: Config = {}) {
  const db = await openRevisionTables<{ sources: GatewaySource }>(storageFor('device-gateway', config, ctx.root), {
    sources: {
      table: 'dg_sources',
      fields: {
        name: field('name'),
        enabled: flag,
        baseUrl: field('base_url', baseUrl),
        secretRef: field('secret_ref', secretRef),
      },
    },
  })
  ctx.effect(() => () => db.close())
  const sources = new Map((await db.list('sources')).map((row) => [row.id, row]))
  await registerInstanceAssets(ctx, 'device-gateway', ['config-panel.js'])
  const log = diagnostics(ctx, 'device-gateway', () => ({ sources: [...sources.values()].map(publicSource) }), '/twin/device-gateway/assets/config-panel.js')
  const request = config.fetch ?? fetch
  const factory: DeviceDriverFactory = {
    sourceRevision: id => sources.get(id)?.revision,
    open(address, emit) {
      const row = sources.get(address.sourceInstanceId)
      if (!row?.enabled) throw new HttpDomainError(503, '网关源不可用。')
      const abort = new AbortController()
      const tag = { sessionEpoch: address.sessionEpoch, externalDeviceKey: address.externalDeviceKey }
      const url = new URL(row.baseUrl + '/events')
      for (const [key, value] of Object.entries(tag)) url.searchParams.set(key, value)
      function headers() {
        const token = config.resolveSecret
          ? config.resolveSecret(row!.secretRef)
          : process.env['DSH_GATEWAY_SECRET_' + row!.secretRef]
        if (!token) throw new Error('网关凭据不可用')
        return { Authorization: 'Bearer ' + token }
      }
      function frame(v: Record<string, unknown>) {
        if (v?.sessionEpoch !== tag.sessionEpoch || v.externalDeviceKey !== tag.externalDeviceKey) return
        let event: DriverMessage
        if (v.type === 'deviceExecutionReceipt' && typeof v.commandId === 'string' && typeof v.success === 'boolean')
          event = { ...tag, type: 'receipt', commandId: v.commandId, success: v.success }
        else if (
          v.type === 'points' &&
          typeof v.online === 'boolean' &&
          Number.isSafeInteger(v.seq) &&
          Number.isFinite(v.ts) &&
          v.points &&
          typeof v.points === 'object' &&
          !Array.isArray(v.points)
        ) {
          const entries = Object.entries(v.points) as [string, Point][]
          if (
            entries.length > 256 ||
            entries.some(
              ([, p]) =>
                !p ||
                !Number.isFinite(p.ts) ||
                !['good', 'bad', 'stale'].includes(p.quality) ||
                !['string', 'number', 'boolean'].includes(typeof p.value),
            )
          )
            return
          event = {
            ...tag,
            type: 'points',
            online: v.online,
            points: Object.fromEntries(entries),
            seq: Number(v.seq),
            ts: Number(v.ts),
          }
        } else return
        emit(event)
      }
      let connected = false
      async function connect() {
        let retries = 0
        while (!abort.signal.aborted) {
          try {
            const response = await request(url, {
              headers: { ...headers(), Accept: 'text/event-stream' },
              signal: abort.signal,
              redirect: 'error',
            })
            connected = response.ok && Boolean(response.headers.get('content-type')?.startsWith('text/event-stream'))
            if (connected) emit({ ...tag, type: 'connected' })
            await consumeEvents(response, (value) => {
              retries = 0
              frame(value)
            })
          } catch {
            /* Never expose transport errors containing secrets. */
          }
          connected = false
          if (abort.signal.aborted) return
          emit({ ...tag, type: 'disconnected' })
          log('网关流中断，等待重连', 'warn')
          const wait =
            Math.min(30000, (config.baseDelayMs ?? 250) * 2 ** Math.min(retries++, 10)) * (0.5 + Math.random() / 2)
          await delay(wait, undefined, { signal: abort.signal }).catch(() => {})
        }
      }
      void connect()
      return {
        close: () => abort.abort(),
        async send(command) {
          if (!connected) return { accepted: false }
          const response = await request(row.baseUrl + '/commands', {
            method: 'POST',
            headers: { ...headers(), 'content-type': 'application/json' },
            body: JSON.stringify(command),
            signal: AbortSignal.any([abort.signal, AbortSignal.timeout(10000)]),
            redirect: 'error',
          })
          if (response.status >= 400 && response.status < 500 && response.status !== 408) return { accepted: false }
          if (response.status !== 202) throw new Error('网关受理结果未知')
          const reader = response.body?.getReader()
          if (!reader) throw new Error('网关受理回包为空')
          const chunks: Uint8Array[] = []
          let bytes = 0
          try {
            for (;;) {
              const { done, value } = await reader.read()
              if (done) break
              bytes += value.byteLength
              if (bytes > 65536) {
                void reader.cancel().catch(() => {})
                throw new Error('网关受理回包超限')
              }
              chunks.push(value)
            }
          } finally {
            reader.releaseLock()
          }
          const ack = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>
          if (ack.commandId !== command.commandId || typeof ack.gatewayAcceptance !== 'boolean')
            throw new Error('网关受理关联标识不匹配')
          return { accepted: ack.gatewayAcceptance }
        },
      }
    },
  }
  await ctx
    .inject([deviceDriverService], (scope) => {
      scope.effect(() => scope.get(deviceDriverService)!.register('gateway', factory))
    })
    .await()
  deviceRoutes(ctx, '/twin/api/device-gateway', async (method, path, params, req) => {
    if (path === '/sources' && method === 'GET') return (await db.list('sources')).map(publicSource)
    if (path === '/sources' && (method === 'PUT' || method === 'DELETE')) {
      const input = await readInput(req)
      const id = identifier(input.id)
      async function change() {
        const masked = method === 'PUT' && input.secretRef === '••••'
        const row = await db.mutate('sources', input, method === 'DELETE', masked ? current => {
          if (!current || new URL(current.baseUrl).origin !== new URL(baseUrl(input.baseUrl)).origin)
            invalid('网关来源已改变，请重新填写已授权的凭据引用。')
          return { ...input, secretRef: current.secretRef }
        } : undefined)
        if (method === 'DELETE') sources.delete(row.id)
        else sources.set(row.id, row)
        log('网关源配置变更')
        return publicSource(row)
      }
      const drivers = ctx.get(deviceDriverService, false)
      return drivers ? drivers.changeSource('gateway', id, change, method === 'DELETE') : change()
    }
    throw new HttpDomainError(404, '接口不存在。')
  })
}
