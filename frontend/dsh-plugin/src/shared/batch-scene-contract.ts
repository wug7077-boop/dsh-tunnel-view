/** 通用场景作业往返合同；零框架依赖，同一 WS 通道的业务载荷。 */
export const BATCH_SCENE_ACTIONS = [
  'scene:highlight',
  'scene:hide',
  'scene:show',
  'scene:locate',
] as const
export type BatchSceneAction = (typeof BATCH_SCENE_ACTIONS)[number]
export interface BatchSceneTarget {
  windowSessionId: string
  layoutId: string | null
  containerId: string
  slotId: string
  generation: number
  mountId: string
}
export interface BatchSceneCommand {
  commandId: string
  executionRef: string
  jobId: string
  itemId: string
  assemblyId: number
  action: BatchSceneAction
  operation: 'inspect' | 'apply' | 'cancel'
  ownerId: string
  target: BatchSceneTarget
  expectedTargetKeys?: string[]
}
export interface BatchSceneReceipt {
  commandId: string
  executionRef: string
  jobId: string
  itemId: string
  assemblyId: number
  action: BatchSceneAction
  operation: 'inspect' | 'apply' | 'cancel'
  ownerId: string
  target: BatchSceneTarget
  expectedTargetKeys?: string[]
  outcome: 'ready' | 'applied' | 'landed' | 'released' | 'failed'
  reason: string | null
  appliedTargetKeys: string[]
  unmatchedKeys: string[]
  suppressed: Array<{ targetKey: string; hiddenBy: string[] }>
  /** 只读探测的解析结果，不能冒称已应用。 */
  resolvedTargetKeys?: string[]
}
export interface BatchSceneExecutionView {
  executionRef: string
  jobId: string
  itemId: string
  assemblyId: number
  state: 'pending' | 'confirmed' | 'failed' | 'unknown'
  durableLookup: false
  targets: Array<{ target: BatchSceneTarget; receipt: BatchSceneReceipt | null }>
  /** 显式撤销是独立事实，保留原apply/landed回执。 */
  revocation?: {
    state: 'pending' | 'completed' | 'failed'
    targets: Array<{ target: BatchSceneTarget; receipt: BatchSceneReceipt | null }>
  }
}
const object = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v)
const text = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 512
// 组合目标键可包含任意数量的网格 id，不是限长的协议标识符。
const targetKeyText = (v: unknown): v is string => typeof v === 'string' && v.length > 0
const keys = (
  v: Record<string, unknown>,
  allowed: readonly string[],
  optional: readonly string[] = [],
) =>
  Object.keys(v).every(k => allowed.includes(k) || optional.includes(k)) &&
  allowed.every(k => k in v)
export function parseBatchSceneTarget(v: unknown): BatchSceneTarget | null {
  if (
    !object(v) ||
    !keys(v, ['windowSessionId', 'layoutId', 'containerId', 'slotId', 'generation', 'mountId'])
  )
    return null
  if (
    !text(v.windowSessionId) ||
    !(v.layoutId === null || text(v.layoutId)) ||
    !text(v.containerId) ||
    !text(v.slotId) ||
    !text(v.mountId) ||
    !Number.isSafeInteger(v.generation) ||
    Number(v.generation) < 0
  )
    return null
  return v as unknown as BatchSceneTarget
}
export function batchSceneTargetKey(v: BatchSceneTarget): string {
  return JSON.stringify([
    v.windowSessionId,
    v.layoutId,
    v.containerId,
    v.slotId,
    v.generation,
    v.mountId,
  ])
}
const commandKeys = [
  'commandId',
  'executionRef',
  'jobId',
  'itemId',
  'assemblyId',
  'action',
  'operation',
  'ownerId',
  'target',
] as const
export function parseBatchSceneCommand(v: unknown): BatchSceneCommand | null {
  if (
    !object(v) ||
    !keys(v, commandKeys, ['expectedTargetKeys']) ||
    !parseBatchSceneTarget(v.target)
  )
    return null
  if (
    !['commandId', 'executionRef', 'jobId', 'itemId', 'ownerId'].every(k => text(v[k])) ||
    !Number.isSafeInteger(v.assemblyId) ||
    Number(v.assemblyId) <= 0 ||
    !BATCH_SCENE_ACTIONS.includes(v.action as BatchSceneAction) ||
    !['inspect', 'apply', 'cancel'].includes(String(v.operation))
  )
    return null
  if (
    v.expectedTargetKeys !== undefined &&
    (!Array.isArray(v.expectedTargetKeys) ||
      v.expectedTargetKeys.length === 0 ||
      !v.expectedTargetKeys.every(targetKeyText) ||
      new Set(v.expectedTargetKeys).size !== v.expectedTargetKeys.length)
  )
    return null
  return v as unknown as BatchSceneCommand
}
export function parseBatchSceneReceipt(v: unknown): BatchSceneReceipt | null {
  if (
    !object(v) ||
    !keys(
      v,
      [...commandKeys, 'outcome', 'reason', 'appliedTargetKeys', 'unmatchedKeys', 'suppressed'],
      ['resolvedTargetKeys', 'expectedTargetKeys'],
    )
  )
    return null
  const command = Object.fromEntries(commandKeys.map(k => [k, v[k]]))
  if (v.expectedTargetKeys !== undefined) command.expectedTargetKeys = v.expectedTargetKeys
  if (
    !parseBatchSceneCommand(command) ||
    !['ready', 'applied', 'landed', 'released', 'failed'].includes(String(v.outcome)) ||
    !(v.reason === null || text(v.reason))
  )
    return null
  if (
    ![v.appliedTargetKeys, v.unmatchedKeys].every(
      a => Array.isArray(a) && a.every(targetKeyText),
    ) ||
    !Array.isArray(v.suppressed) ||
    !v.suppressed.every(
      s =>
        object(s) &&
        keys(s, ['targetKey', 'hiddenBy']) &&
        targetKeyText(s.targetKey) &&
        Array.isArray(s.hiddenBy) &&
        s.hiddenBy.every(text),
    )
  )
    return null
  if (
    v.resolvedTargetKeys !== undefined &&
    (!Array.isArray(v.resolvedTargetKeys) || !v.resolvedTargetKeys.every(targetKeyText))
  )
    return null
  if (
    v.operation === 'inspect' &&
    ((v.appliedTargetKeys as string[]).length > 0 ||
      !['ready', 'failed'].includes(String(v.outcome)))
  )
    return null
  if (
    v.outcome === 'ready' &&
    (v.operation !== 'inspect' ||
      !Array.isArray(v.resolvedTargetKeys) ||
      v.resolvedTargetKeys.length === 0 ||
      (v.unmatchedKeys as string[]).length > 0)
  )
    return null
  // 缺实际目标和错误强度均不得制造成功。
  if (v.outcome === 'applied' && (v.appliedTargetKeys as string[]).length === 0) return null
  if (
    v.outcome === 'landed' &&
    (v.action !== 'scene:locate' ||
      (v.appliedTargetKeys as string[]).length === 0 ||
      (v.unmatchedKeys as string[]).length > 0)
  )
    return null
  if (v.outcome === 'released' && v.operation !== 'cancel') return null
  return v as unknown as BatchSceneReceipt
}
