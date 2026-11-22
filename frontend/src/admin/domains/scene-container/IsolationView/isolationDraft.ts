/**
 * G6（t82）管理端：隔离草稿 → 隔离请求 / 退出意图（纯函数）。
 *
 * 边界（域 → scene-runtime 禁止）：
 *  - 只依赖 `@shared/*` 的 G6 隔离契约（`IsolationRequest` / 诊断码）；
 *  - 管理端只产出「隔离请求 / 退出意图」，**零显隐写入、零落库**；
 *  - 实际显隐由场景运行时经 G5 唯一显隐入口执行（容器侧接线）。
 */
import type {
  IsolationDiagnosis,
  IsolationDiagnostic,
  IsolationMode,
  IsolationMountRef,
  IsolationRequest,
  IsolationTargetSelection,
} from '@shared/types'

export interface IsolationModeOption {
  value: IsolationMode
  label: string
  description: string
}

/** 两模式（t9 §A 冻结语义的中文口径） */
export const ISOLATION_MODE_OPTIONS: readonly IsolationModeOption[] = [
  {
    value: 'preserve-environment',
    label: '保留环境查看',
    description:
      '只对目标表达临时显示（绕过本会话的祖先空间/对象组/联动隐藏），环境保持当前场景状态。',
  },
  {
    value: 'target-only',
    label: '仅查看目标',
    description:
      '目标显示，当前容器范围内其余可控目标（含未业务化壳体、装饰、环境模型）临时隐藏；范围外不动。',
  },
]

/** 范围补集策略说明（target-only 必需的可读说明） */
export const COMPLEMENT_NOTICE =
  '仅查看目标：当前容器范围内其余可控场景内容按补集策略临时隐藏；范围外目标一律不动（不扩大范围）。'

/** 合批单实例边界（t9 §C：拆实例或显式 unsupported，禁止组级冒充） */
export const INSTANCED_SINGLE_NOTICE =
  '合批（InstancedMesh）单实例隔离：unsupported —— 需拆实例独立渲染；禁止用组级 visible 冒充单实例隔离。'

/** 持久化边界 */
export const ISOLATION_PERSISTENCE_NOTICE =
  '隔离是临时运行时覆盖：不落库、不改容器声明与持久显隐；退出后回到容器声明态。'

/** 运行时接线提示（容器侧未提供回调时显式提示，不假装已生效） */
export const ISOLATION_WIRING_NOTICE =
  '运行时接线（容器侧）未提供：本页只生成隔离请求与退出意图，不写显隐。'

/** 可用槽位（ViewportRegistry 的 overview/detail 槽） */
export const ISOLATION_SLOT_OPTIONS: readonly string[] = ['overview', 'detail']

export interface IsolationSelectionTypeOption {
  value: IsolationTargetSelection['type']
  label: string
  hint: string
}

/** 目标选择类型（稳定选择；解析由运行时按当前容器目录完成） */
export const ISOLATION_SELECTION_TYPE_OPTIONS: readonly IsolationSelectionTypeOption[] = [
  { value: 'targetKeys', label: '目标键', hint: '形如 model:12#mesh:34（每行/逗号分隔）' },
  { value: 'tag', label: '标签', hint: '标签 id（数字）' },
  { value: 'assembly', label: '对象组', hint: '对象组 id（数字）' },
  { value: 'meshNodeIds', label: 'meshNodeId', hint: '持久 mesh 身份，逗号分隔' },
]

/** 管理端诊断文案（诊断码 → 可读说明） */
export const DIAGNOSIS_TEXT: Record<IsolationDiagnosis, string> = {
  'empty-selection': '空结果：未提供目标（不会自动显示全场）',
  'invalid-selection': '输入无法解析为合法选择',
  'no-match': '空结果：选择器在当前容器目录无命中（不自动扩大范围）',
  'out-of-scope': '命中超出当前容器挂载范围（已剔除）',
  'unsupported-instanced-single': '合批单实例隔离不支持（需拆实例独立渲染）',
  'unsupported-complement-policy': '补集策略不支持（不静默降级）',
  'session-disposed': '该挂载的显隐会话已释放，隔离请求被拒绝',
  'target-without-object': '目录命中但无运行期对象（不虚构对象/范围）',
}

/** 退出意图（统一退出入口；按挂载撤销临时覆盖） */
export interface IsolationExitIntent {
  type: 'exit'
  mount: IsolationMountRef
}

export interface IsolationDraft {
  mode: IsolationMode
  containerId: string
  slotId: string
  selectionType: IsolationTargetSelection['type']
  /** 选择值原文（按选择类型解析；空 = 未提供目标） */
  selectionText: string
  /** 单实例隔离请求（可空；合批不支持时显式 unsupported） */
  instanceIdText: string
}

export function createIsolationDraft(init: Partial<IsolationDraft> = {}): IsolationDraft {
  return {
    mode: 'preserve-environment',
    containerId: '',
    slotId: 'overview',
    selectionType: 'targetKeys',
    selectionText: '',
    instanceIdText: '',
    ...init,
  }
}

export function modeLabel(mode: IsolationMode): string {
  return ISOLATION_MODE_OPTIONS.find(option => option.value === mode)?.label ?? mode
}

function splitTokens(text: string): string[] {
  return text
    .split(/[,\s]+/)
    .map(token => token.trim())
    .filter(token => token.length > 0)
}

/** 数字 id 解析：非法项显式丢弃（不猜测、不静默截断） */
function parseNumericTokens(text: string): { ids: number[]; invalid: string[] } {
  const ids: number[] = []
  const invalid: string[] = []
  for (const token of splitTokens(text)) {
    if (/^\d+$/.test(token)) ids.push(Number(token))
    else invalid.push(token)
  }
  return { ids: Array.from(new Set(ids)), invalid }
}

function invalidTokensOf(draft: IsolationDraft): string[] {
  if (draft.selectionType === 'targetKeys') return []
  return parseNumericTokens(draft.selectionText).invalid
}

/** 解析目标选择；无法解析（空/全非法）⇒ undefined（空结果，不伪造选择） */
export function parseIsolationSelection(
  draft: IsolationDraft,
): IsolationTargetSelection | undefined {
  switch (draft.selectionType) {
    case 'targetKeys': {
      const keys = Array.from(new Set(splitTokens(draft.selectionText)))
      return keys.length > 0 ? { type: 'targetKeys', keys } : undefined
    }
    case 'meshNodeIds': {
      const { ids } = parseNumericTokens(draft.selectionText)
      return ids.length > 0 ? { type: 'meshNodeIds', meshNodeIds: ids } : undefined
    }
    case 'tag': {
      const { ids } = parseNumericTokens(draft.selectionText)
      return ids.length > 0 ? { type: 'tag', tagId: ids[0]! } : undefined
    }
    case 'assembly': {
      const { ids } = parseNumericTokens(draft.selectionText)
      return ids.length > 0 ? { type: 'assembly', assemblyId: ids[0]! } : undefined
    }
    default:
      return undefined
  }
}

/** 草稿诊断：逐字段定位（挂载缺失 / 非法项 / 空选择） */
export function isolationDraftDiagnostics(draft: IsolationDraft): IsolationDiagnostic[] {
  const diagnostics: IsolationDiagnostic[] = []
  if (draft.containerId.trim().length === 0) {
    diagnostics.push({
      diagnosis: 'invalid-selection',
      at: 'mount.containerId',
      reason: 'isolation-mount-incomplete',
      detail: '缺少容器 id（隔离范围上限）',
    })
  }
  if (draft.slotId.trim().length === 0) {
    diagnostics.push({
      diagnosis: 'invalid-selection',
      at: 'mount.slotId',
      reason: 'isolation-mount-incomplete',
      detail: '缺少槽位 id',
    })
  }
  const invalid = invalidTokensOf(draft)
  if (invalid.length > 0) {
    diagnostics.push({
      diagnosis: 'invalid-selection',
      at: `selection.${draft.selectionType}`,
      reason: 'isolation-selection-unparsable',
      detail: `非法项（已丢弃）: ${invalid.join(',')}`,
    })
  }
  if (parseIsolationSelection(draft) === undefined) {
    diagnostics.push({
      diagnosis: 'empty-selection',
      at: `selection.${draft.selectionType}`,
      reason: 'isolation-empty-selection',
    })
  }
  return diagnostics
}

/** 草稿 → 隔离请求；挂载或选择不完整 ⇒ undefined（UI 保持不可应用态） */
export function buildIsolationRequest(draft: IsolationDraft): IsolationRequest | undefined {
  const selection = parseIsolationSelection(draft)
  const containerId = draft.containerId.trim()
  const slotId = draft.slotId.trim()
  if (!selection || containerId.length === 0 || slotId.length === 0) return undefined

  const request: IsolationRequest = {
    mode: draft.mode,
    mount: { containerId, slotId },
    selection,
  }
  if (draft.mode === 'target-only') {
    request.complement = { policy: 'hide', notice: COMPLEMENT_NOTICE }
  }
  const instanceIdText = draft.instanceIdText.trim()
  if (/^\d+$/.test(instanceIdText)) request.instanceId = Number(instanceIdText)
  return request
}

/** 退出意图（统一退出入口） */
export function buildExitIntent(mount: IsolationMountRef): IsolationExitIntent {
  return { type: 'exit', mount: { containerId: mount.containerId, slotId: mount.slotId } }
}

/** 可读汇总（页面展示 + 审计文案；范围/补集/退出口径） */
export function describeIsolationDraft(draft: IsolationDraft): string[] {
  return [
    `模式：${modeLabel(draft.mode)}`,
    `范围（挂载）：${draft.containerId.trim() || '（未填）'} / ${draft.slotId.trim() || '（未填）'}`,
    draft.mode === 'target-only'
      ? `补集策略：${COMPLEMENT_NOTICE}`
      : '环境策略：保留环境查看（不产生补集隐藏）',
    draft.instanceIdText.trim().length > 0
      ? `单实例：instanceId=${draft.instanceIdText.trim()}（合批不支持时显式 unsupported）`
      : '单实例：未指定',
    '退出：统一退出入口（按挂载撤销临时覆盖，回到容器声明态）',
  ]
}
