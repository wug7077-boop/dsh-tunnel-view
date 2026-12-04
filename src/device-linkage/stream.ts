import type { Context } from '@deepseek-ai/cordis'
import type { ServerResponse } from 'node:http'
import { HttpDomainError } from '../domain-error.js'
import { formalContainerDirectoryService } from '../formal-scene-contract.js'
import { deviceProfiles } from '../device-runtime-contract.js'
import type { LinkageRuntime, LiveState, RuntimeEvent } from './runtime.js'
export async function streamScope(ctx: Context, params: URLSearchParams) {
  const view = params.get('view'),
    allowed = new Set<string>(['view'])
  const type = params.get('type'),
    id = params.get('bindingId')
  const layoutId = params.get('layoutId'),
    containerId = params.get('containerId'),
    generation = params.get('generation')
  let ids: Set<number> | undefined,
    memberRevision = ''
  if (view === 'summary') allowed.add('type')
  else if (view === 'detail' && id) allowed.add('bindingId')
  else if (
    view === 'scene' &&
    ((layoutId && !containerId && generation === null) || (containerId && !layoutId && generation !== null))
  ) {
    for (const key of ['layoutId', 'containerId', 'generation']) allowed.add(key)
    const directory = ctx.get(formalContainerDirectoryService, false)
    if (!directory?.readMembers) throw new HttpDomainError(503, '正式场景成员不可验证。')
    const result = await directory.readMembers({
      layoutId: layoutId ?? undefined,
      containerId: containerId ?? undefined,
    })
    if (!result) throw new HttpDomainError(404, '布局或容器不存在。')
    if (containerId && result.generation !== generation) throw new HttpDomainError(409, '容器代次已改变。')
    ids = new Set(result.members.map((m) => m.placementId))
    memberRevision = result.memberRevision
  } else throw new HttpDomainError(400, '订阅范围无效。')
  for (const key of params.keys())
    if (!allowed.has(key) || params.getAll(key).length !== 1) throw new HttpDomainError(400, '订阅参数无效。')
  return {
    memberRevision,
    filter: (rows: LiveState[]) =>
      rows
        .filter(
          (row) =>
            (!type || row.profileKey === type) &&
            (!id || row.id === id) &&
            (!ids || (row.placementId !== null && ids.has(row.placementId))),
        )
        .map(({ sessionKey, points, pointMap, commandMap, ...state }) => {
          if (view === 'detail') {
            const logicalPoints = Object.fromEntries(
              state.fields.map((p) => [
                p.key,
                p.value === null ? null : { ...points[p.physicalKey], value: p.value, quality: p.quality },
              ]),
            )
            return { ...state, points, logicalPoints, pointMap, commandMap }
          }
          if (view === 'scene')
            return {
              id: state.id,
              placementId: state.placementId,
              businessInstanceId: state.businessInstanceId,
              profileKey: state.profileKey,
              state: state.state,
              actions: state.actions.map((a) => ({
                ...a,
                frozen: a.frozen || Boolean(state.plan.diagnostics.model || state.plan.diagnostics[a.role]),
              })),
              visual: state.plan.frozen ? { ...state.visual, radPerSec: 0, blink: false } : state.visual,
            }
          return state
        }),
  }
}
export function createStreams(ctx: Context, runtime: LinkageRuntime) {
  let closed = false
  const clients = new Map<ServerResponse, { tick?: () => void; close: () => void }>()
  function stamp() {
    return { bootId: runtime.bootId, seq: runtime.seq, ts: Date.now() }
  }
  return {
    get count() {
      return clients.size
    },
    async snapshot(params: URLSearchParams) {
      const scope = await streamScope(ctx, params)
      return { ...stamp(), states: scope.filter(runtime.snapshot()) }
    },
    async open(res: ServerResponse, params: URLSearchParams) {
      if (closed) {
        res.end()
        return
      }
      const maxBytes = 1024 * 1024
      const frames: { text: string; bytes: number; end: boolean }[] = []
      let buffered = 0,
        ending = false
      let timer: ReturnType<typeof setTimeout> | undefined
      function write(frame: (typeof frames)[number]) {
        if (frame.end) res.end(frame.text)
        else if (!res.write(frame.text)) {
          timer = setTimeout(() => res.destroy(), 10000)
          timer.unref()
          res.once('drain', drain)
        }
      }
      function drain() {
        clearTimeout(timer)
        timer = undefined
        while (!timer && frames.length && !res.destroyed && !res.writableEnded) {
          const frame = frames.shift()!
          buffered -= frame.bytes
          write(frame)
        }
      }
      function send(type: string, payload: unknown, end = false) {
        if (ending || res.destroyed || res.writableEnded) return
        ending = end
        const text = 'event: ' + type + '\ndata: ' + JSON.stringify(payload) + '\n\n'
        const bytes = Buffer.byteLength(text)
        if (buffered + bytes > maxBytes || frames.length >= 512) {
          res.destroy()
          return
        }
        const frame = { text, bytes, end }
        if (timer) {
          frames.push(frame)
          buffered += bytes
        } else write(frame)
      }
      let scope: Awaited<ReturnType<typeof streamScope>> | undefined,
        invalidated = false,
        queued = 0,
        checking = false
      const off = runtime.subscribe((event: RuntimeEvent) => {
        if (!scope) {
          invalidated ||= event.type === 'reset'
          if (++queued > 512) res.destroy()
          return
        }
        if (event.type === 'reset') {
          send('reset', stamp(), true)
          return
        }
        const states = scope.filter(event.states)
        if (states.length) send(event.type, { ...event, states })
      })
      function cleanup() {
        if (!clients.delete(res)) return
        off()
        clearTimeout(timer)
        res.off('drain', drain)
        res.off('close', cleanup)
        frames.length = 0
      }
      const client = {
        close() {
          if (timer) res.destroy()
          else if (scope && res.headersSent) send('disabled', stamp(), true)
          else res.end()
          cleanup()
        },
        tick: undefined as (() => void) | undefined,
      }
      clients.set(res, client)
      res.once('close', cleanup)
      function begin() {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-store',
          'x-accel-buffering': 'no',
        })
      }
      try {
        do {
          invalidated = false
          const resolved = await streamScope(ctx, params)
          if (closed || res.destroyed || res.writableEnded) return
          if (!invalidated) scope = resolved
        } while (!scope && !res.destroyed)
      } catch (error) {
        cleanup()
        if (closed || res.destroyed || res.writableEnded) return
        if (error instanceof HttpDomainError && error.status === 409 && !res.destroyed) {
          begin()
          send('reset', { ...stamp(), reason: 'generation-changed' }, true)
          return
        }
        throw error
      }
      if (!scope || res.destroyed) {
        cleanup()
        return
      }
      begin()
      send('snapshot', { ...stamp(), states: scope.filter(runtime.snapshot()) })
      if (res.destroyed || res.writableEnded) return
      client.tick = async () => {
        if (checking) return
        checking = true
        try {
          if (
            params.get('view') === 'scene' &&
            (await streamScope(ctx, params)).memberRevision !== scope!.memberRevision
          ) {
            send('reset', stamp(), true)
          } else send('heartbeat', stamp())
        } catch {
          send('reset', stamp(), true)
        } finally {
          checking = false
        }
      }
    },
    heartbeat() {
      for (const client of clients.values()) client.tick?.()
    },
    close() {
      closed = true
      for (const client of clients.values()) client.close()
    },
  }
}
