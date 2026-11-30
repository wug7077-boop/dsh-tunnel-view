import { HttpDomainError } from './domain-error.js'
import {
  dialogueRunResultProtocol,
  type DialogueCaseResult,
  type DialogueEvidence,
  type DialogueExpectation,
  type DialogueRound,
  type DialogueRoundResult,
  type DialogueRunnerResponse,
  type DialogueRunnerRound,
  type DialogueViewportState,
} from './dialogue-workbench-contract.js'

const actions = ['select', 'focus', 'confirm'] as const
const pages = ['overview', 'work'] as const
const text = (value: unknown, max: number) =>
  typeof value === 'string' && value.trim().length > 0 && value.trim().length <= max ? value.trim() : undefined
const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const optionalText = (value: unknown, max: number) => value === undefined || value === null || value === ''
  ? undefined : text(value, max)
const canonicalJson = (value: unknown) => JSON.stringify(value, (_key, row) =>
  row && typeof row === 'object' && !Array.isArray(row)
    ? Object.fromEntries(Object.keys(row).sort().map(key => [key, row[key]]))
    : row)

/** 表单使用文本身份，业务工具与页面回执返回结构化身份。 */
function refKey(value: unknown): string | undefined {
  const match = typeof value === 'string' ? /^(tunnel|line|segment|placement):(\d+)$/.exec(value.trim()) : null
  const ref = record(value)
  const kind = match ? match[1] : ref.kind
  const id = match ? Number(match[2]) : ref.id
  if (typeof kind !== 'string' || !['tunnel', 'line', 'segment', 'placement'].includes(kind) ||
      typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) return
  return `${kind}:${id}`
}

function parseExpectation(input: unknown, label: string): DialogueExpectation {
  const row = record(input)
  if (row.outcome === 'ambiguous') {
    if (!Array.isArray(row.candidates) || row.candidates.length === 0 || row.candidates.length > 20) {
      throw new HttpDomainError(400, `${label}的候选预期须为 1 至 20 个对象身份。`)
    }
    const candidates = row.candidates.map(candidate => {
      const ref = refKey(text(candidate, 256))
      if (!ref) throw new HttpDomainError(400, `${label}的候选预期须填写对象身份，例如 segment:86102。`)
      return ref
    })
    if (new Set(candidates).size !== candidates.length) throw new HttpDomainError(400, `${label}的候选预期不能重复。`)
    return { outcome: 'ambiguous', candidates }
  }
  if (row.outcome === 'applied') {
    const target = refKey(text(row.target, 256))
    if (!target) throw new HttpDomainError(400, `${label}的预期结果须填写对象身份，例如 segment:86102。`)
    return { outcome: 'applied', target }
  }
  throw new HttpDomainError(400, `${label}的预期结果只能是列出候选（ambiguous）或已执行（applied）。`)
}

/** 校验并归一页面录入的用例；确认轮沿用上一轮的视口，不单独选择。 */
export function parseCaseInput(input: unknown): { name: string; capability: string; rounds: DialogueRound[] } {
  const row = record(input)
  const name = text(row.name, 60)
  if (!name) throw new HttpDomainError(400, '用例名称须为 1 至 60 个字符。')
  const capability = text(row.capability, 40)
  if (!capability || !/^[a-z][a-z0-9-]*$/.test(capability)) {
    throw new HttpDomainError(400, '请为用例选择一项已登记的能力。')
  }
  if (!Array.isArray(row.rounds) || row.rounds.length === 0 || row.rounds.length > 12) {
    throw new HttpDomainError(400, '用例须包含 1 至 12 轮对话。')
  }
  const rounds: DialogueRound[] = []
  row.rounds.forEach((item, index) => {
    const label = `第 ${index + 1} 轮`
    const turn = record(item)
    const phrase = turn.phrase
    if (typeof phrase !== 'string' || !phrase.trim() || phrase.length > 500) {
      throw new HttpDomainError(400, `${label}须填写用户原话，最多 500 字。`)
    }
    if (!actions.includes(turn.action as typeof actions[number])) {
      throw new HttpDomainError(400, `${label}请选择选中、聚焦或确认候选。`)
    }
    const action = turn.action as DialogueRound['action']
    const target = text(turn.target, 256)
    if (!target) throw new HttpDomainError(400, `${label}须填写执行目标。`)
    const previous = rounds.at(-1)
    if (action === 'confirm') {
      if (!previous || previous.action === 'confirm') {
        throw new HttpDomainError(400, `${label}是确认轮，须紧接一轮选中或聚焦操作。`)
      }
      const expect = parseExpectation(turn.expect, label)
      if (expect.outcome !== 'applied') throw new HttpDomainError(400, `${label}确认后须以已执行为预期。`)
      // 确认沿用首次操作的视口；请求里填了也不采信。
      rounds.push({ phrase, action, target, page: previous.page, slot: previous.slot, expect })
      return
    }
    if (!pages.includes(turn.page as typeof pages[number])) {
      throw new HttpDomainError(400, `${label}请选择全线大屏或作业三屏。`)
    }
    const page = turn.page as DialogueRound['page']
    const slot = page === 'work' ? text(turn.slot, 64) : undefined
    if (page === 'work' && !['screen-a', 'screen-b', 'screen-c'].includes(slot ?? '')) {
      throw new HttpDomainError(400, `${label}请选择作业三屏中的一格。`)
    }
    if (page === 'overview' && turn.slot !== undefined) {
      throw new HttpDomainError(400, `${label}使用全线大屏时不能指定格。`)
    }
    rounds.push({ phrase, action, target, page, slot, expect: parseExpectation(turn.expect, label) })
  })
  return { name, capability, rounds }
}

const vector = (value: unknown): number[] | undefined =>
  Array.isArray(value) && value.length === 3 && value.every(item => typeof item === 'number' && Number.isFinite(item))
    ? value as number[] : undefined

function cameraOf(value: unknown): { position: number[]; target: number[] } | undefined {
  const row = record(value)
  const position = vector(row.position), target = vector(row.target)
  return position && target ? { position, target } : undefined
}

function stateOf(value: unknown): DialogueViewportState | undefined {
  const row = record(value)
  if (typeof row.path !== 'string' || typeof row.layoutId !== 'string' || typeof row.slotId !== 'string') return
  const side = (input: unknown) => {
    const state = record(input)
    const camera = cameraOf(state.camera)
    const selected = Array.isArray(state.selected) && state.selected.every(item => Number.isSafeInteger(item) && item > 0)
      ? state.selected as number[] : undefined
    return camera && selected && typeof state.instanceId === 'string' && state.instanceId
      ? { camera, selected, instanceId: state.instanceId } : undefined
  }
  const before = side(row.before), after = side(row.after)
  return { path: row.path, layoutId: row.layoutId, slotId: row.slotId,
    ...(before ? { before } : {}), ...(after ? { after } : {}) }
}

function evidenceOf(value: unknown): DialogueEvidence[] {
  if (!Array.isArray(value)) return []
  return value.slice(0, 12).flatMap(item => {
    const row = record(item)
    if (row.kind !== 'screenshot' && row.kind !== 'json') return []
    if (typeof row.label !== 'string' || !row.label) return []
    const screenshot = row.kind === 'screenshot' && typeof row.data === 'string' && row.data.length <= 3_000_000
    const json = row.kind === 'json' && typeof row.text === 'string' && row.text.length <= 200_000
    if (!screenshot && !json) return []
    return [{
      kind: row.kind,
      label: row.label.slice(0, 120),
      ...(typeof row.mime === 'string' ? { mime: row.mime.slice(0, 80) } : {}),
      ...(screenshot ? { data: row.data as string } : { text: row.text as string }),
    }]
  })
}

/** 校验隔离运行器的响应；缺协议或结构不符时按 502 处理，避免把不可信内容带进记录。 */
export function parseRunnerResponse(input: unknown, jobId: string): DialogueRunnerResponse {
  const row = record(input)
  const fail = (message: string): never => { throw new HttpDomainError(502, message) }
  if (row.protocol !== dialogueRunResultProtocol) fail('隔离运行器的响应协议无法识别。')
  if (row.jobId !== jobId) fail('隔离运行器的响应与本次任务不匹配。')
  const raw = row.rounds
  if (!Array.isArray(raw) || raw.length > 12) fail('隔离运行器的逐轮结果格式无效。')
  const seen = new Set<number>()
  const rounds: DialogueRunnerRound[] = (raw as unknown[]).map((item: unknown) => {
    const turn = record(item)
    const index = turn.index as number
    if (!Number.isSafeInteger(index) || index < 1 || index > 12 || seen.has(index)) {
      fail('隔离运行器返回了无效或重复的轮次序号。')
    }
    seen.add(index)
    const viewport = stateOf(turn.viewport)
    return {
      index,
      phrase: typeof turn.phrase === 'string' ? turn.phrase : '',
      ...(typeof turn.tool === 'string' ? { tool: turn.tool } : {}),
      ...(turn.arguments !== undefined ? { arguments: turn.arguments } : {}),
      ...(turn.result !== undefined ? { result: turn.result } : {}),
      ...(turn.receipt !== undefined ? { receipt: turn.receipt } : {}),
      ...(viewport ? { viewport } : {}),
      evidence: evidenceOf(turn.evidence),
      ...(typeof turn.error === 'string' ? { error: turn.error.slice(0, 500) } : {}),
    }
  })
  const meta = (key: string) => optionalText(row[key], 300)
  return { protocol: dialogueRunResultProtocol, jobId, rounds,
    ...(meta('build') ? { build: meta('build') } : {}),
    ...(meta('profile') ? { profile: meta('profile') } : {}),
    ...(meta('seed') ? { seed: meta('seed') } : {}),
    ...(meta('session') ? { session: meta('session') } : {}) }
}

const sameCamera = (a?: { position: number[]; target: number[] }, b?: { position: number[]; target: number[] }) =>
  Boolean(a && b && a.position.every((value, index) => value === b.position[index]) &&
    a.target.every((value, index) => value === b.target[index]))

const sameNumbers = (a: number[], b: number[]) => {
  const left = [...a].sort((x, y) => x - y), right = [...b].sort((x, y) => x - y)
  return left.length === right.length && left.every((value, index) => value === right[index])
}

function viewportAddress(round: DialogueRound) {
  return round.page === 'overview'
    ? { path: '/twin/scene-overview', layoutId: 'layout-overview', slotId: 'screen-a' }
    : { path: '/twin/scene-triple', layoutId: 'layout-work', slotId: round.slot }
}

function matchesViewport(value: Record<string, unknown>, address: ReturnType<typeof viewportAddress>) {
  return value.path === address.path && value.layoutId === address.layoutId && value.slotId === address.slotId
}

const pageLabel = (round: DialogueRound) =>
  round.page === 'overview' ? '全线大屏' : `作业三屏·${round.slot ?? '未指定格'}`

function effectiveAction(round: DialogueRound, rounds: DialogueRound[]): 'select' | 'focus' {
  if (round.action !== 'confirm') return round.action
  const index = rounds.indexOf(round)
  for (let at = index - 1; at >= 0; at--) if (rounds[at].action !== 'confirm') return rounds[at].action as 'select' | 'focus'
  return 'focus'
}

function expectationLabel(round: DialogueRound, rounds: DialogueRound[]) {
  return round.expect.outcome === 'ambiguous'
    ? `候选：${round.expect.candidates.join('、')}`
    : `${effectiveAction(round, rounds) === 'select' ? '选中' : '聚焦'} ${round.expect.target} @ ${pageLabel(round)}`
}

function candidateText(candidates: unknown[]) {
  return candidates.map(candidate => {
    const row = record(candidate)
    const ref = refKey(row.ref)
    const mileage = record(row.mileage)
    const interval = typeof mileage.start === 'number' && typeof mileage.end === 'number'
      ? `（${mileage.start}–${mileage.end} m）` : ''
    const name = typeof row.name === 'string' ? `${row.name} ` : ''
    return `${name}${ref ?? '未知对象'}${interval}`
  }).join('、')
}

function actualLabel(value: Record<string, unknown>, receipt: Record<string, unknown>) {
  const status = typeof value.status === 'string' ? value.status : '未知结果'
  const object = refKey(record(value.object).ref)
  if (status === 'ambiguous') return `候选：${candidateText(Array.isArray(value.candidates) ? value.candidates : []) || '无'}`
  if (status === 'applied') {
    const viewport = record(receipt.viewport)
    const address = typeof viewport.layoutId === 'string'
      ? ` @ ${String(viewport.path ?? '')}·${String(viewport.slotId ?? '')}` : ''
    return `已执行 ${object ?? '未知对象'}${address}`
  }
  const message = typeof value.message === 'string' ? value.message : ''
  return `${status}${object ? ' ' + object : ''}${message ? '：' + message : ''}`
}

/**
 * 按表单预期、工具结果、页面回执与浏览器实际状态逐轮判定。
 * 判定不采信会话回复里的“已完成”措辞，缺少匹配回执或视口状态不一致都不通过。
 */
export function evaluateCase(rounds: DialogueRound[], runner: DialogueRunnerRound[]): {
  rounds: DialogueRoundResult[]
  passed: boolean
} {
  const byIndex = new Map(runner.map(row => [row.index, row]))
  const results: DialogueRoundResult[] = []
  for (const [index, round] of rounds.entries()) {
    const row = byIndex.get(index + 1)
    const failures: DialogueRoundResult['failures'] = []
    const detail: string[] = []
    const result = record(row?.result)
    const args = record(row?.arguments)
    const receipt = record(result.receipt)
    const observed = record(row?.receipt)
    const viewport = row?.viewport
    const action = effectiveAction(round, rounds)
    const address = viewportAddress(round)
    const fail = (reason: DialogueRoundResult['failures'][number], message: string) => {
      if (!failures.includes(reason)) failures.push(reason)
      detail.push(message)
    }
    if (!row) {
      fail('missing-round', '隔离运行器没有返回本轮结果。')
    } else if (row.error) {
      fail('runner-error', row.error)
    }
    if (row && !row.error) {
      if (row.tool !== 'tw_assembly_view' || row.phrase.trim() !== round.phrase.trim()) {
        fail('arguments-mismatch', '本轮实际工具或用户原话与用例不一致。')
      }
      if (args.target !== round.target) {
        fail('arguments-mismatch', `工具目标为 ${String(args.target ?? '空')}，表单配置为 ${round.target}。`)
      }
      if (round.action !== 'confirm') {
        if (args.action !== round.action) fail('arguments-mismatch', `工具动作为 ${String(args.action ?? '空')}，表单配置为 ${round.action}。`)
        if (args.page !== round.page) {
          fail('arguments-mismatch', `工具页面为 ${String(args.page ?? '默认')}，表单配置为 ${round.page}。`)
        }
        if (args.slot !== round.slot || Object.keys(args).some(key => !['target', 'action', 'page', 'slot'].includes(key))) {
          fail('arguments-mismatch', `工具格为 ${String(args.slot ?? '空')}，表单配置为 ${round.slot}。`)
        }
      }
      if (!viewport?.before || !viewport?.after || !matchesViewport(record(viewport), address) ||
          viewport.before.instanceId !== viewport.after.instanceId) {
        fail('browser-state-mismatch', '没有采集到同一指定视口实例的操作前后状态。')
      }

      if (round.expect.outcome === 'ambiguous') {
        if (result.status !== 'ambiguous') {
          fail('tool-result-mismatch', `预期列出候选，实际为 ${String(result.status ?? '无结果')}。`)
        } else {
          const candidates = Array.isArray(result.candidates) ? result.candidates : []
          const actual = candidates.map(candidate => refKey(record(candidate).ref)).filter(Boolean) as string[]
          const expected = round.expect.candidates
          if (actual.length !== expected.length || expected.some(ref => !actual.includes(ref))) {
            fail('tool-result-mismatch', `实际候选 ${actual.join('、') || '空'} 与预期 ${expected.join('、')} 不一致。`)
          }
          const missingMileage = candidates.filter(candidate => {
            const mileage = record(record(candidate).mileage)
            return typeof mileage.start !== 'number' || typeof mileage.end !== 'number' ||
              !Number.isFinite(mileage.start) || !Number.isFinite(mileage.end) || mileage.start > mileage.end
          })
          if (missingMileage.length) fail('tool-result-mismatch', '候选缺少桩号区间。')
          if (typeof result.continuationId !== 'string' || !result.continuationId) {
            fail('tool-result-mismatch', '候选结果缺少本次会话的续办标识。')
          }
        }
        if (Object.keys(receipt).length || Object.keys(observed).length) {
          fail('receipt-mismatch', '列出候选时不应有页面执行回执。')
        }
        if (viewport?.before && viewport.after && (!sameCamera(viewport.before.camera, viewport.after.camera) ||
            !sameNumbers(viewport.before.selected, viewport.after.selected))) {
          fail('viewport-changed', '列出候选时视口应保留相机位姿和选中范围。')
        }
      } else {
        if (result.status !== 'applied') {
          fail('tool-result-mismatch', `预期已执行，实际为 ${String(result.status ?? '无结果')}。`)
        }
        const actualObject = refKey(record(result.object).ref)
        if (actualObject !== round.expect.target) {
          fail('expected-target-mismatch', `预期工程对象为 ${round.expect.target}，实际为 ${actualObject ?? '无'}。`)
        }
        if (!Object.keys(receipt).length || !Object.keys(observed).length) {
          fail('missing-receipt', '工具结果或浏览器没有收到匹配的页面执行回执。')
        }
        if (Object.keys(receipt).length) {
          const viewportReceipt = record(receipt.viewport)
          const receiptResult = record(receipt.result)
          const receiptObject = refKey(receiptResult.object)
          if (Object.keys(observed).length && (observed.id !== receipt.commandId || observed.pageId !== receipt.pageId ||
              observed.path !== address.path || canonicalJson(observed.result) !== canonicalJson(receipt.result))) {
            fail('receipt-mismatch', '工具结果里的回执与浏览器实际提交的回执不一致。')
          }
          if (receiptResult.status !== 'applied') {
            fail('receipt-mismatch', `页面回执状态为 ${String(receiptResult.status ?? '空')}，不是 applied。`)
          }
          if (!receiptObject || receiptObject !== actualObject) {
            fail('receipt-mismatch', `页面回执对象为 ${receiptObject ?? '无'}，工具结果为 ${actualObject ?? '无'}。`)
          }
          if (receiptResult.action !== action) {
            fail('receipt-mismatch', `页面回执动作为 ${String(receiptResult.action ?? '空')}，预期为 ${action}。`)
          }
          if (!matchesViewport(viewportReceipt, address) ||
              record(receiptResult.viewport).layoutId !== address.layoutId ||
              record(receiptResult.viewport).slotId !== address.slotId) {
            fail('receipt-mismatch', `页面回执视口为 ${String(viewportReceipt.layoutId ?? '空')}·${String(viewportReceipt.slotId ?? '空')}，` +
              `预期为 ${address.layoutId}·${address.slotId}。`)
          }
          if (typeof receipt.commandId !== 'string' || !receipt.commandId || typeof receipt.pageId !== 'string' || !receipt.pageId) {
            fail('receipt-mismatch', '页面回执缺少命令或页面标识。')
          }
          const placementIds = Array.isArray(receiptResult.placementIds) && receiptResult.placementIds.every(id => Number.isSafeInteger(id))
            ? receiptResult.placementIds as number[] : undefined
          const drawnIds = Array.isArray(receiptResult.drawnPlacementIds) && receiptResult.drawnPlacementIds.every(id => Number.isSafeInteger(id))
            ? receiptResult.drawnPlacementIds as number[] : undefined
          const receiptCamera = cameraOf(receiptResult.camera)
          if (!placementIds?.length) fail('receipt-mismatch', '页面回执没有可描边的成员摆放。')
          if (!drawnIds || (placementIds && drawnIds.some(id => !placementIds.includes(id))) ||
              (action === 'focus' && (!placementIds || !sameNumbers(drawnIds, placementIds)))) {
            fail('receipt-mismatch', '页面回执里实际提交的描边范围与本轮动作不一致。')
          }
          if (!receiptCamera) fail('receipt-mismatch', '页面回执缺少相机位姿。')
          if (viewport?.before && viewport.after) {
            if (receiptResult.instanceId !== viewport.after.instanceId) {
              fail('browser-state-mismatch', '页面回执与浏览器视口实例不一致。')
            }
            if (placementIds && !sameNumbers(viewport.after.selected, placementIds)) {
              fail('browser-state-mismatch', '浏览器实际选中成员与页面回执不一致。')
            }
            if (receiptCamera && !sameCamera(viewport.after.camera, receiptCamera)) {
              fail('browser-state-mismatch', '浏览器实际相机位姿与页面回执不一致。')
            }
            if (action === 'select' && !sameCamera(viewport.before.camera, viewport.after.camera)) {
              fail('viewport-changed', '选中应保留镜头，实际相机已移动。')
            }
            if (action === 'focus' && sameCamera(viewport.before.camera, viewport.after.camera)) {
              fail('viewport-not-changed', '聚焦应移动镜头，实际相机位姿未变。')
            }
          }
        }
        if (round.action === 'confirm') {
          const previousResult = record(byIndex.get(index)?.result)
          if (typeof args.continuationId !== 'string' || !args.continuationId ||
              previousResult.status !== 'ambiguous' || previousResult.continuationId !== args.continuationId ||
              Object.keys(args).some(key => !['target', 'continuationId'].includes(key))) {
            fail('continuation-mismatch', '确认轮须使用上一轮返回的续办标识并沿用其操作与视口。')
          }
        }
      }
    }
    results.push({
      index: index + 1,
      phrase: round.phrase,
      action: round.action,
      target: round.target,
      page: round.page,
      ...(round.slot ? { slot: round.slot } : {}),
      expect: round.expect,
      ...(row?.tool ? { tool: row.tool } : {}),
      ...(row?.arguments !== undefined ? { arguments: row.arguments } : {}),
      ...(row?.result !== undefined ? { result: row.result } : {}),
      ...(Object.keys(receipt).length ? { receipt } : {}),
      ...(Object.keys(observed).length ? { browserReceipt: observed } : {}),
      ...(viewport ? { viewport } : {}),
      evidence: row?.evidence ?? [],
      expected: expectationLabel(round, rounds),
      actual: row?.error ? `运行器错误：${row.error}` : actualLabel(result, receipt),
      pass: failures.length === 0,
      failures,
      ...(detail.length ? { detail: detail.join(' ') } : {}),
    })
  }
  return { rounds: results, passed: results.every(result => result.pass) }
}

export function caseResult(caseId: number, caseName: string, capability: string, version: number,
  rounds: DialogueRound[], runner: DialogueRunnerRound[]): DialogueCaseResult {
  const evaluated = evaluateCase(rounds, runner)
  return { caseId, caseName, capability, version, rounds: evaluated.rounds, passed: evaluated.passed }
}
