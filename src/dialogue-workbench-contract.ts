export const dialogueCapabilitiesService = 'tunnelDialogueCapabilities'
export const dialogueWorkbenchService = 'tunnelDialogueWorkbench'
/** 会话工作台的受保护管理接口根路径。 */
export const dialogueWorkbenchPath = '/twin/api/dialogue-workbench'
/** 会话工作台页面。 */
export const dialogueWorkbenchPage = '/twin/dialogue-workbench'
export const dialogueRunJobProtocol = 'dsh-dialogue-workbench-job-v1'
export const dialogueRunResultProtocol = 'dsh-dialogue-workbench-result-v1'

/** 正式大屏的两种布局：全线大屏与作业三屏。 */
export type DialoguePage = 'overview' | 'work'
export type DialogueAction = 'select' | 'focus' | 'confirm'

/** 一项会话能力的适用视口；作业三屏另列可指定的格。 */
export interface DialogueViewport {
  page: DialoguePage
  title: string
  slots?: { id: string; title: string }[]
}

/**
 * 业务插件登记的会话能力。工具、示例和适用视口由业务插件自己持有，
 * 工作台只负责展示，不重复声明业务知识。
 */
export interface DialogueCapability {
  /** 能力标识，例如 select、focus。 */
  id: string
  title: string
  summary: string
  /** 承载该能力的 DSH 工具名。 */
  tool: string
  /** 示例说法，按原话给出。 */
  examples: string[]
  viewports: DialogueViewport[]
  /** 能力所需的 Cordis 服务名；状态据此给出缺项。 */
  dependencies: string[]
}

export interface DialogueCapabilityStatus {
  available: boolean
  missing: string[]
}

export interface DialogueCapabilityProvider {
  /** 登记方标识，例如 formal-scene。 */
  scope: string
  capabilities: DialogueCapability[]
  status(): DialogueCapabilityStatus
}

export interface RegisteredDialogueCapability extends DialogueCapability {
  scope: string
  available: boolean
  missing: string[]
}

/** 由先装配的插件在根作用域建立，正文与登记项共享同一份。 */
export interface DialogueCapabilityRegistry {
  register(provider: DialogueCapabilityProvider): () => void
  list(): RegisteredDialogueCapability[]
}

/** 预期结果独立于执行配置保存：候选集或最终工程对象。 */
export type DialogueExpectation =
  | { outcome: 'ambiguous'; candidates: string[] }
  | { outcome: 'applied'; target: string }

/** 一轮用例：原话、表单生成的动作/目标/视口，以及独立保存的预期。 */
export interface DialogueRound {
  phrase: string
  action: DialogueAction
  target: string
  page: DialoguePage
  slot?: string
  expect: DialogueExpectation
}

export interface DialogueCaseVersion {
  revision: number
  /** 标题也随版本固定；早期记录可沿用用例标题。 */
  name?: string
  rounds: DialogueRound[]
  createdAt: string
}

export interface DialogueCase {
  id: number
  name: string
  capability: string
  createdAt: string
  updatedAt: string
  versions: DialogueCaseVersion[]
  /** 已加入回归集的版本号；null 表示未入组。编辑生成新版本后仍指向原版本。 */
  suiteRevision: number | null
  /** 归档用例不参与回归集运行，列表默认隐藏，历史运行证据保留。 */
  archived?: boolean
}

/** 工作台交给隔离运行器的固定调用参数；确认轮的 continuationId 由运行器按本次会话回填。 */
export interface DialogueCall {
  target: string
  action?: 'select' | 'focus'
  page?: DialoguePage
  slot?: string
  continuationId?: string
}

export interface DialogueJobRound {
  index: number
  phrase: string
  action: DialogueAction
  target: string
  page: DialoguePage
  slot?: string
  expect: DialogueExpectation
  call: DialogueCall
}

export interface DialogueRunJob {
  protocol: typeof dialogueRunJobProtocol
  jobId: string
  caseId: number
  caseName: string
  version: number
  capability: string
  profile?: string
  seed?: string
  rounds: DialogueJobRound[]
}

export interface DialogueCamera {
  position: number[]
  target: number[]
}

export interface DialogueViewportState {
  path: string
  layoutId: string
  slotId: string
  before?: { instanceId: string; camera: DialogueCamera; selected: number[] }
  after?: { instanceId: string; camera: DialogueCamera; selected: number[] }
}

export interface DialogueEvidence {
  kind: 'screenshot' | 'json'
  label: string
  mime?: string
  /** 截图或文本证据的 data URL / 原文。 */
  data?: string
  text?: string
}

/** 运行器逐轮回传实际结果；工作台结合用例版本的预期独立判定。 */
export interface DialogueRunnerRound {
  index: number
  phrase: string
  tool?: string
  arguments?: unknown
  result?: unknown
  /** 从浏览器实际接受的上报请求中采集，独立于工具结果。 */
  receipt?: unknown
  viewport?: DialogueViewportState
  evidence?: DialogueEvidence[]
  error?: string
}

export interface DialogueRunnerResponse {
  protocol: typeof dialogueRunResultProtocol
  jobId: string
  /** 本次实际使用的插件构建、隔离 profile 与种子版本。 */
  build?: string
  profile?: string
  seed?: string
  session?: string
  rounds: DialogueRunnerRound[]
}

export type DialogueFailureReason =
  | 'runner-error'
  | 'missing-round'
  | 'arguments-mismatch'
  | 'tool-result-mismatch'
  | 'expected-target-mismatch'
  | 'missing-receipt'
  | 'receipt-mismatch'
  | 'browser-state-mismatch'
  | 'viewport-changed'
  | 'viewport-not-changed'
  | 'continuation-mismatch'

export interface DialogueRoundResult {
  index: number
  phrase: string
  action: DialogueAction
  target: string
  page: DialoguePage
  slot?: string
  expect: DialogueExpectation
  /** 运行器实际发出的工具调用与收到的结果。 */
  tool?: string
  arguments?: unknown
  result?: unknown
  receipt?: unknown
  browserReceipt?: unknown
  viewport?: DialogueViewportState
  evidence: DialogueEvidence[]
  expected: string
  actual: string
  pass: boolean
  failures: DialogueFailureReason[]
  detail?: string
}

export interface DialogueCaseResult {
  caseId: number
  caseName: string
  capability: string
  version: number
  environment?: DialogueRunEnvironment
  rounds: DialogueRoundResult[]
  passed: boolean
}

export type DialogueRunKind = 'trial' | 'suite' | 'failures'

export interface DialogueRunEnvironment {
  build?: string
  profile?: string
  seed?: string
  session?: string
}

export interface DialogueRun {
  id: number
  kind: DialogueRunKind
  /** cancelled 只来自被中途取消的回归集任务：已执行用例的结果照常保留，未执行的部分记在 error 里。 */
  status: 'passed' | 'failed' | 'cancelled'
  createdAt: string
  finishedAt: string
  environment: DialogueRunEnvironment
  cases: DialogueCaseResult[]
  /** 失败项复跑时指向来源批次。 */
  sourceRunId?: number
  /** 运行没有完整执行时的说明。 */
  error?: string
}

/** 回归集异步任务的进度快照。任务只保存在内存里，插件停用时即中止并丢弃。 */
export interface DialogueSuiteJob {
  jobId: string
  status: 'running' | 'completed' | 'cancelled' | 'failed'
  total: number
  /** 已执行完的用例数，等于 passed 与 failed 之和。 */
  completed: number
  passed: number
  failed: number
  /** 正在执行的用例；两条用例之间为 null。 */
  currentCaseId: number | null
  currentCaseName: string | null
  startedAt: string
  finishedAt: string | null
  /** 落盘的运行记录编号；没有生成运行记录时为 null。 */
  runId: number | null
  /** 终态附带的运行记录；运行中为 null。 */
  run: DialogueRun | null
  /** 任务失败的原因；其余情况为 null。 */
  error: string | null
}

/** 工作台对外发布的只读服务；路由与页面由插件自己登记。 */
export interface DialogueWorkbenchService {
  readonly path: string
  readonly page: string
  readonly runnerConfigured: boolean
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    tunnelDialogueCapabilities: DialogueCapabilityRegistry
    tunnelDialogueWorkbench: DialogueWorkbenchService
  }
}
