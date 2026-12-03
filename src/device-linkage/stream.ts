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
  if (view === 'summary' && (!type || Object.hasOwn(deviceProfiles, type))) allowed.add('type')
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
              Object.keys(deviceProfiles[state.profileKey].points).map((key) => [
                key,
                points[pointMap[key] ?? key] ?? null,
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
              visual: state.plan.frozen ? { ...state.visual, radPerSec: 0, blink: false } : state.visual,
            }
          return state
        }),
  }
}
export function createStreams(ctx: Context, runtime: LinkageRuntime) {
  const clients = new Map<ServerResponse, () => void>()
  function send(res: ServerResponse, type: string, payload: unknown) {
    if (res.destroyed || res.writableEnded) return
    const frame = 'event: ' + type + '\ndata: ' + JSON.stringify(payload) + '\n\n'
    if (res.writableNeedDrain || Buffer.byteLength(frame) > 1024 * 1024 || !res.write(frame)) res.destroy()
  }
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
          send(res, 'reset', stamp())
          res.end()
          return
        }
        const states = scope.filter(event.states)
        if (states.length) send(res, event.type, { ...event, states })
      })
      res.once('close', () => {
        off()
        clients.delete(res)
      })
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
          if (!invalidated) scope = resolved
        } while (!scope && !res.destroyed)
      } catch (error) {
        off()
        if (error instanceof HttpDomainError && error.status === 409 && !res.destroyed) {
          begin()
          send(res, 'reset', { ...stamp(), reason: 'generation-changed' })
          res.end()
          return
        }
        throw error
      }
      if (!scope || res.destroyed) {
        off()
        return
      }
      begin()
      send(res, 'snapshot', { ...stamp(), states: scope.filter(runtime.snapshot()) })
      if (res.destroyed || res.writableEnded) return
      clients.set(res, async () => {
        if (checking) return
        checking = true
        try {
          if (
            params.get('view') === 'scene' &&
            (await streamScope(ctx, params)).memberRevision !== scope!.memberRevision
          ) {
            send(res, 'reset', stamp())
            res.end()
          } else send(res, 'heartbeat', stamp())
        } catch {
          send(res, 'reset', stamp())
          res.end()
        } finally {
          checking = false
        }
      })
    },
    heartbeat() {
      for (const tick of clients.values()) tick()
    },
    close() {
      for (const res of clients.keys()) {
        send(res, 'disabled', stamp())
        res.end()
      }
    },
  }
}
