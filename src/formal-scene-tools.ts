import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { matchesCandidate, objectKinds, refText, resolveAssembly, type AssemblyCandidate, type AssemblyQuery } from './assembly-target.js'
import { asRecord } from './domain-error.js'
import type { DialogueAgent } from './dsh-dialogue-contract.js'
import { engineeringObjectsService } from './engineering-objects-contract.js'
import { lineSnapshotsService } from './line-snapshots-contract.js'
import type { BoardName, ViewportClients } from './formal-viewport-clients.js'

type Operation = { action: 'select' | 'focus'; query: AssemblyQuery; page: BoardName; slot?: string }
type Continuation = {
  id: string
  operation: Operation
  candidates: AssemblyCandidate[]
  expiresAt: number
  turn: number
  confirming?: boolean
}

const string = (value: unknown) => typeof value === 'string' && value.trim().length > 0 && value.length <= 256
const invalid = (message: string) => ({ status: 'invalid-request', message })
const lifetime = 10 * 60_000
const limit = 128
const retryable = new Set(['page-not-open', 'ambiguous-window', 'unavailable'])

function parseOperation(input: Record<string, unknown>, target: string): Operation | undefined {
  if (Object.keys(input).some(key => !['action', 'target', 'kind', 'line', 'page', 'slot'].includes(key))) return
  const { action, kind, line, slot, page = 'overview' } = input
  if ((action !== 'select' && action !== 'focus') || (page !== 'overview' && page !== 'work') ||
      (kind !== undefined && !objectKinds.some(value => value === kind)) ||
      (line !== undefined && !string(line)) || (slot !== undefined && (page !== 'work' || !string(slot)))) return
  return { action, query: { target, kind: kind as AssemblyQuery['kind'], line: line as string | undefined },
    page, slot: slot as string | undefined }
}

export function registerAssemblyTool(ctx: Context, clients: ViewportClients) {
  // DSH owns and injects the tool registry. Use the raw JSON Schema tool contract without bringing in another registry.
  const tools = ctx.tools
  const pending = new Map<string, Continuation>()
  const turnOf = (agent: DialogueAgent | undefined) => {
    const turn = agent?.session && ctx.get('agents')?.turnBoundaryOf?.(agent.session).openTurnStartSeq
    return typeof turn === 'number' ? turn : undefined
  }
  const resolve = (query: AssemblyQuery) => {
    const objects = ctx.get(engineeringObjectsService)
    if (!objects) return { status: 'unavailable' as const, message: '当前 DSH 未装配工程对象服务。' }
    return resolveAssembly(objects, ctx.get(lineSnapshotsService), query)
  }
  const operate = async (operation: Operation, candidate: AssemblyCandidate, signal: AbortSignal) => {
    signal.throwIfAborted()
    const result = await clients.operate(operation, { action: operation.action, object: candidate.ref }, signal)
    return { ...result, object: candidate }
  }
  tools.register({
    name: 'tw_assembly_view',
    description: '在正式大屏选中或聚焦一个工程装配对象。目标可用单体、左/右线、段、普通/元模型摆放的实际名称，' +
      '或 tunnel:ID、line:ID、segment:ID、placement:ID，以及 ZK（左线）/ YK（右线）桩号。' +
      '用户未指定大屏时省略 page，默认操作全线大屏。明确提到作业三屏时传 page=work，按用户指定格传 slot，' +
      '例如单体、分段、构件·设备（或 screen-a、screen-b、screen-c）。三屏没有指定格时保持 slot 为空。' +
      '如果返回 ambiguous，请逐一告诉用户候选名称、身份和返回的区间，桩号有多段时说明位于重叠处。' +
      '等待用户回复一段，再传 continuationId 和选中的候选身份或唯一名称作为 target，省略其它参数，延续原操作和格。' +
      '如选定后收到页面未打开、窗口不唯一或视口未就绪，且返回了续办 ID，等用户处理后可重试同一候选。' +
      '如果返回 outside-viewport，请告知 availableViewports 中的可用视口，等待用户指定新操作。' +
      '只有 applied 且有执行回执时才向用户报告已完成，不要猜测对象或把命令已发出当作已执行。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['target'],
      properties: {
        target: { type: 'string', description: '原对象名称、对象身份或桩号，如 ZK8+005。续办时填上一条回执中的候选名称或对象身份。' },
        action: { type: 'string', enum: ['select', 'focus'], description: '选中或聚焦。仅新操作需要。' },
        kind: { type: 'string', enum: objectKinds, description: '存在同名对象时可按种类限定，普通和元模型摆放都用 placement。' },
        line: { type: 'string', description: '需要限定线路时可填线路名称或 line:ID。没有 ZK/YK 前缀的 K 桩号须明确指定线路。' },
        page: { type: 'string', enum: ['overview', 'work'], description: '全线大屏（默认）或作业三屏。' },
        slot: { type: 'string', description: '作业三屏的明确格名或槽位 ID。' },
        continuationId: { type: 'string', description: '用户回复确认上一条候选对象时，使用该响应给出的续办 ID。' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }],
    },
    async execute(args, { agent, signal }) {
      const input = asRecord(args)
      const { target, continuationId } = input
      if (typeof target !== 'string' || !string(target)) return invalid('请指定一个有效的工程对象名称、身份或桩号。')
      const now = Date.now()
      for (const [session, row] of pending) if (row.expiresAt <= now) pending.delete(session)
      try {
        signal.throwIfAborted()
        const turn = turnOf(agent)
        if (continuationId !== undefined) {
          if (Object.keys(input).some(key => key !== 'target' && key !== 'continuationId')) {
            return invalid('确认候选时只需提供续办 ID 和对象，操作和视口沿用上一次请求。')
          }
          const previous = agent && pending.get(agent.id)
          if (!previous || previous.id !== continuationId) return invalid('本对话的待确认请求已失效，请重述原操作。')
          if (turn === undefined || turn <= previous.turn) {
            return invalid('请等待用户回复，再执行待确认请求。')
          }
          const chosen = previous.candidates.filter(candidate => matchesCandidate(target, candidate))
          if (chosen.length !== 1) return invalid('请从上次候选里指定一个唯一的对象身份。')
          if (previous.confirming) return invalid('上一次确认仍在执行。')
          previous.confirming = true
          try {
            const current = await resolve(previous.operation.query)
            const candidates = current.status === 'resolved' ? [current.candidate]
              : current.status === 'ambiguous' ? current.candidates : []
            const confirmed = candidates.find(candidate => refText(candidate.ref) === refText(chosen[0].ref))
            if (pending.get(agent.id) !== previous) return invalid('待确认请求已变更，请重述原操作。')
            if (!confirmed) {
              pending.delete(agent.id)
              return invalid('工程对象或桩号候选已变更，请重新定位目标。')
            }
            const execution = await operate(previous.operation, confirmed, signal)
            if (retryable.has(execution.status)) return { ...execution, continuationId: previous.id }
            if (pending.get(agent.id) === previous) pending.delete(agent.id)
            return execution
          } finally { previous.confirming = false }
        }

        const operation = parseOperation(input, target)
        if (!operation) return invalid('请指定选中或聚焦。作业三屏可按格名或槽位 ID 指定目标格。')
        if (agent) pending.delete(agent.id)
        const result = await resolve(operation.query)
        signal.throwIfAborted()
        if (result.status === 'resolved') return await operate(operation, result.candidate, signal)
        if (result.status !== 'ambiguous' || !agent || turn === undefined) return result
        const id = randomUUID()
        if (pending.size >= limit) pending.delete(pending.keys().next().value!)
        pending.set(agent.id, { id, operation, candidates: result.candidates, expiresAt: now + lifetime, turn })
        return { ...result, continuationId: id }
      } catch (error) {
        if (signal.aborted) throw error
        return { status: 'failed', message: '读取工程对象或请求正式视口失败。' }
      }
    },
  })
}
