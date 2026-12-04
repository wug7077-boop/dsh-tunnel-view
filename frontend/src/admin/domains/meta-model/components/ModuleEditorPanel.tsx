import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Alert,
  Button,
  Card,
  Checkbox,
  Divider,
  Empty,
  Form,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Select,
  Space,
  Spin,
  Table,
  Tag,
  Tooltip,
  message,
} from 'antd'
import type { ColumnsType } from 'antd/es/table'
import { useNavigate } from 'react-router-dom'
import {
  ArrowLeftOutlined,
  PlusOutlined,
  SaveOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons'
import { meshesApi } from '@shared/api/meshes'
import { metaModelsApi } from '@shared/api/meta-models'
import type {
  ModuleSelectionKeywordCondition,
  ModuleSelectionPreview,
  ModuleSelectionRuleV1,
} from '@shared/types/meta-model'
import {
  MODULE_CAPABILITY_COLOR,
  MODULE_CAPABILITY_LABEL,
  MODULE_SCOPE_LABEL,
  buildPivotPreview,
  moduleCapability,
  readModuleSelectionRule,
  toTripleOrNull,
  validateModuleInput,
  type MetaModelModule,
  type MetaModelModuleInput,
} from '../modules/moduleContract'
import {
  resolveMetaModelModuleProvider,
  type MetaModelModuleProvider,
} from '../modules/metaModelModuleProvider'
import { PivotPreviewSvg } from './PivotPreviewSvg'

interface Props {
  metaModelId: number
  /**
   * 内部**模型 id**（`GET /models/:modelId/meshes` 的入参；t113 起由详情 `currentVersion.modelId` 提供）。
   * ⚠️ **不是** ModelVersion id（该入参历史命名为 `modelVersionId`，语义一直是模型 id）。
   * 缺省/null ⇒ 候选为空并给出显式空态，仍允许手工录入 mesh id（`mode="tags"` 兜底）。
   */
  modelId?: number | null
  /** 当前发布版本 ID：换版发布后 modelId 不变，依赖 versionKey 刷新 mesh 候选与重解析状态 */
  versionKey?: number | null
  /** provider 选择（与 Assembly 页一致：默认 http，可由查询串切 mock） */
  providerKind?: 'mock' | 'http'
  /**
   * R3（AC-07，2026-10-03 冻结契约 §2.8）：编辑表单**有未保存内容**时上报 ——
   * 消费方（聚合模板工作台）据此禁用批量提交（旧预览基于旧模块声明，编辑中途提交会漂移）。
   */
  onDirtyChange?: (dirty: boolean) => void
  /**
   * R3（AC-07）：模块**保存成功**后通知 —— 消费方刷新模块计数、使缺件报告与旧预览一并失效
   * （模板面已变，旧预览快照不可再提交）。删除成功同样通知（模块集合变了）。
   */
  onModulesChanged?: () => void
  /**
   * 切片 C（assembly-object-workbench-ui-01，方案 §2/§3-17~18，2026-10-04）：独立承载为
   * 「部件定义」工作面（聚合侧「查看部件定义」入口经 `returnTo` 进入；宿主示例 =
   * `MetaModelDetail` 模块 Tab）。true ⇒ 渲染页面级编排：模块卡片化（每模块：名称关键词输入 +
   * 按关键词选中 + 模板 Mesh 勾选清单 + 已选计数 + 重叠/空模块阻止提示）、模板修订徽标、
   * 「保存模块修订」与离开未保存三选一。嵌入消费方（模板批量建装配工作台）保持默认 false
   * 的既有表单/表格形态（零回归）。
   */
  standalone?: boolean
  /**
   * 「返回聚合」回跳目标（与切片 A 的契约：URL 参数 `returnTo=<encodeURIComponent(应用内URL)>`，
   * 例 `?returnTo=%2Fassembly-aggregation%3Fstage%3Dpreview`；宿主经 react-router 读取查询参数
   * 后透传——已是解码形态，编码形态亦容忍解码一次）。**仅读取参数与路由跳转，不解析聚合内部
   * 状态**；非法/跨源值 ⇒ 净化为 null（不渲染返回按钮、不跳转）。
   */
  returnTo?: string | null
}

/**
 * 元模型模块编辑（t38 / F3）。
 *
 *  - **作用范围显式**：本页编辑的是**元模型模板默认配置**；实例覆盖属实例面，二者不混写
 *    （设计 §4.2「版本快照用于追溯，不建立第二份可写配置真相源」）；
 *  - **局部轴心预览**：pivot/axis 均以元模型局部坐标表达，预览为正视图投影（不依赖 WebGL）；
 *  - **动画配置入口**：调用动画域，不在本域另存（动画域未落地时入口显式说明，不伪造能力）；
 *  - **R3（AC-07）联动契约**：未保存内容经 `onDirtyChange` 上报、保存/删除成功经
 *    `onModulesChanged` 通知；切换元模型 ⇒ 清理编辑表单/错误/旧模块列表，迟到响应不落入新模板。
 *  - **切片 C（2026-10-04）独立承载**：`standalone` ⇒ 「部件定义」工作面（模块卡片化 +
 *    模板修订徽标 + 保存修订 + 离开三选一 + returnTo 回跳；保真 17~18 见方案 §3）。
 */
export default function ModuleEditorPanel({
  metaModelId,
  modelId,
  versionKey = null,
  providerKind = 'http',
  onDirtyChange,
  onModulesChanged,
  standalone = false,
  returnTo = null,
}: Props) {
  const provider = useMemo<MetaModelModuleProvider>(
    () => resolveMetaModelModuleProvider(providerKind),
    [providerKind],
  )

  const [modules, setModules] = useState<MetaModelModule[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [meshOptions, setMeshOptions] = useState<Array<{ value: number; label: string }>>([])
  const [meshError, setMeshError] = useState<string | null>(null)
  const [meshLoading, setMeshLoading] = useState(false)

  const [editing, setEditing] = useState<MetaModelModule | null>(null)
  const [tick, setTick] = useState(0)
  const [form] = Form.useForm<MetaModelModuleInput>()

  /**
   * R3（AC-07）：表单是否持有**未保存内容**（编辑态或已录入）。经 effect 上报给消费方
   * （见下方 `effectiveDirty`，切片 C 起并入卡片草稿脏位），保存成功 / 清空 / 切换元模型时复位 `false`。
   */
  const [dirty, setDirty] = useState(false)

  /**
   * 模块读取的**请求序号守卫**（R3 AC-07）：切换元模型使在途读取立即过期 ——
   * 旧模板的迟到列表不得落入新模板面板（与读面 hook 同口径）。
   */
  const modulesSeq = useRef(0)

  const reload = useCallback(async () => {
    modulesSeq.current += 1
    const seq = modulesSeq.current
    setLoading(true)
    setError(null)
    try {
      const list = await provider.list(metaModelId)
      if (seq !== modulesSeq.current) return
      setModules(list)
    } catch (err) {
      if (seq !== modulesSeq.current) return
      setError((err as Error).message)
    } finally {
      if (seq === modulesSeq.current) setLoading(false)
    }
  }, [metaModelId, provider])

  // 首挂 + 元模型切换：清编辑表单/错误/旧模块列表，再取新模板模块（旧响应经 seq 守卫零落点）
  useEffect(() => {
    modulesSeq.current += 1
    setEditing(null)
    setDirty(false)
    form.resetFields()
    setError(null)
    setModules([])
    setLoading(true)
    // U6：切换元模型同时清理提议与重解析面（旧模板的提议/差异不得落入新模板）
    setPendingSelection(null)
    setSelPreview(null)
    setSelPicked(new Set())
    setSelError(null)
    setReparseTarget(null)
    void reload()
    // form 实例恒定（antd useForm），不构成重取条件
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [metaModelId, provider, reload])

  useEffect(() => {
    if (!modelId) {
      // t113：拿不到内部模型 id ⇒ 候选为空但**不静默**（下方 meshHint 明确文案 + 保留手工录入）
      setMeshOptions([])
      setMeshError(null)
      setMeshLoading(false)
      return
    }
    let cancelled = false
    setMeshLoading(true)
    setMeshError(null)
    meshesApi
      .list(modelId)
      .then(res => {
        if (cancelled) return
        setMeshOptions((res.data ?? []).map(m => ({ value: m.id, label: `${m.name}（${m.id}）` })))
      })
      .catch(err => {
        if (cancelled) return
        setMeshOptions([])
        setMeshError((err as Error).message)
      })
      .finally(() => {
        if (!cancelled) setMeshLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [modelId, versionKey])

  // t113：空态不得静默——拿不到模型 id / 加载失败 / 无候选 三种都给明确文案（均保留手工录入兜底）
  const meshHint = !modelId
    ? '该元模型当前版本未解析到内部模型，无法列出 mesh 候选；可在下方手工输入 mesh id'
    : meshError
      ? `mesh 候选加载失败：${meshError}（可手工输入 mesh id）`
      : !meshLoading && meshOptions.length === 0
        ? '该模型未同步 mesh 数据，暂无可选候选（可手工输入 mesh id）'
        : undefined

  /* ───────────── U6（2026-10-03 升级批）：按名称选择 Mesh（只读提议 + 确认保存） ─────────────
   * 契约：冻结契约 §2.6 路由 #8 / §2.10-4 / U-AC-11；方案 §5.1（输入关键词 → 展示命中 →
   * 勾选调整 → 重叠检查 → 确认保存；最终保存仍走既有模块公开写面 pivot/axis/moduleKey 语义不变）。 */

  const [selOperator, setSelOperator] =
    useState<ModuleSelectionKeywordCondition['operator']>('contains')
  const [selIncludeAny, setSelIncludeAny] = useState<string[]>([])
  const [selIncludeAll, setSelIncludeAll] = useState<string[]>([])
  const [selExcludeAny, setSelExcludeAny] = useState<string[]>([])
  const [selCaseSensitive, setSelCaseSensitive] = useState(false)
  const [selLoading, setSelLoading] = useState(false)
  const [selError, setSelError] = useState<string | null>(null)
  const [selPreview, setSelPreview] = useState<ModuleSelectionPreview | null>(null)
  /** 勾选集（默认 = 命中集；用户可增删——「勾选调整」） */
  const [selPicked, setSelPicked] = useState<Set<number>>(new Set())
  /**
   * 提议来源元数据：确认应用后随模块保存**显式**携带（selectionRule + 提议时模板指纹）——
   * 写侧不携带时 provider 保存层继承模块既有值（人工编辑不清除规则）。
   */
  const [pendingSelection, setPendingSelection] = useState<{
    rule: ModuleSelectionRuleV1
    fingerprint: string
  } | null>(null)

  /** 关键词提议的请求序号守卫（切换元模型/重复点击使在途响应过期） */
  const selSeq = useRef(0)

  const currentSelectionRule = (): ModuleSelectionRuleV1 => ({
    schemaVersion: 1,
    keyword: {
      operator: selOperator,
      includeAny: selIncludeAny,
      includeAll: selIncludeAll,
      excludeAny: selExcludeAny,
      ...(selCaseSensitive ? { caseSensitive: true } : {}),
    },
  })

  const runSelectionPreview = async () => {
    // 方案 §2.2「不把空条件偷偷解释为任选一部分」：正向词全空 ⇒ 显式拒绝（不是默认全选）
    if (selIncludeAny.length === 0 && selIncludeAll.length === 0) {
      setSelError(
        '请至少填写一个包含词（任一词或全部词）；空条件会被解释为全部 mesh，本面板不提供该默认',
      )
      return
    }
    selSeq.current += 1
    const seq = selSeq.current
    setSelLoading(true)
    setSelError(null)
    try {
      const res = await metaModelsApi.selectionPreview(metaModelId, {
        rule: currentSelectionRule(),
      })
      if (seq !== selSeq.current) return
      const preview = res.data
      if (!preview) {
        setSelError('提议响应为空（服务端未返回数据）')
        return
      }
      setSelPreview(preview)
      // 默认勾选命中集（命中理由可见后用户再调整）
      setSelPicked(new Set(preview.matchedMeshNodeIds))
    } catch (err) {
      if (seq !== selSeq.current) return
      setSelPreview(null)
      setSelPicked(new Set())
      setSelError((err as Error).message)
    } finally {
      if (seq === selSeq.current) setSelLoading(false)
    }
  }

  /** 勾选集写入表单 meshNodeIds（提议不直接落库——保存统一走既有「保存模块」按钮） */
  const applySelectionToForm = () => {
    if (!selPreview) return
    const picked = [...selPicked]
    if (picked.length === 0) {
      message.warning('勾选集为空：至少勾选一个 mesh，或先调整关键词')
      return
    }
    form.setFieldsValue({ meshNodeIds: picked })
    setPendingSelection({
      rule: currentSelectionRule(),
      fingerprint: selPreview.currentFingerprint,
    })
    setTick(t => t + 1)
    setDirty(true)
    const overlapped = picked.filter(
      id => selPreview.candidates.find(c => c.meshNodeId === id)?.overlapWith,
    )
    if (overlapped.length > 0) {
      message.warning(
        `勾选含 ${overlapped.length} 个已被其他模块占用的 mesh（保存时会以 module-mesh-overlap 拒绝，请先调整）`,
      )
    }
  }

  /* ───────────── U6：模板换版重解析（建议重新解析 + 差异确认，人工项默认保留） ───────────── */

  /** moduleKey → 最近一次重解析预览（模块带 selectionRule 时自动探测） */
  const [reparseMap, setReparseMap] = useState<Record<string, ModuleSelectionPreview>>({})
  const [reparseChecking, setReparseChecking] = useState(false)
  const [reparseError, setReparseError] = useState<string | null>(null)
  const reparseSeq = useRef(0)

  // 渲染期重置（React「adjusting state during render」模式）：modules/metaModelId 变化即清空旧探测结果，
  // 与 effect 内直接 setState 行为等价且不触发 react-hooks/set-state-in-effect
  const [reparseBaseline, setReparseBaseline] = useState({ modules, metaModelId })
  if (modules !== reparseBaseline.modules || metaModelId !== reparseBaseline.metaModelId) {
    setReparseBaseline({ modules, metaModelId })
    setReparseMap({})
    setReparseError(null)
  }

  // 模块列表加载后：对带 selectionRule 的模块自动做换版探测（服务端比对保存指纹 vs 当前模板）
  useEffect(() => {
    // 切片 C：独立承载面禁用自动重解析——重解析确认会**直存已保存面**（applyReparse 绕过卡片草稿），
    // 与「部件定义」卡片草稿互相覆盖会造成静默丢改；该能力保留在嵌入形态（模板批量建装配工作台）。
    if (standalone) return
    reparseSeq.current += 1
    const seq = reparseSeq.current
    const withRule = modules.filter(m => readModuleSelectionRule(m) !== null)
    if (withRule.length === 0) return
    setReparseChecking(true)
    void (async () => {
      const settled = await Promise.allSettled(
        withRule.map(async m => {
          const res = await metaModelsApi.selectionPreview(metaModelId, { moduleKey: m.moduleKey })
          if (!res.data) throw new Error(`模块 ${m.moduleKey} 的重解析响应为空`)
          return [m.moduleKey, res.data] as const
        }),
      )
      if (seq !== reparseSeq.current) return
      const map: Record<string, ModuleSelectionPreview> = {}
      const failures: string[] = []
      settled.forEach(s => {
        if (s.status === 'fulfilled') map[s.value[0]] = s.value[1]
        else failures.push((s.reason as Error)?.message ?? String(s.reason))
      })
      setReparseMap(map)
      if (failures.length > 0) {
        setReparseError(`模板换版探测部分失败（建议稍后重试）：${failures.join('；')}`)
      }
      setReparseChecking(false)
    })()
  }, [modules, metaModelId, standalone, versionKey])

  /* ───────────── 切片 C（2026-10-04）：独立承载「部件定义」工作面（模块卡片化） ─────────────
   * 依据：docs/归档/plans/实施方案/2026-10-04-assembly-object-workbench-implementation.md §3-17~18
   * 与设计稿 modulesPage（:1754-1755）/ 离开确认动作（:1832-1835）。
   * 纪律：关键词只提议勾选（提议展示 → 用户调整 → 显式「采纳」才写入草稿），不自动覆盖人工选择；
   * 空模块与跨模块重复选择双阻止（前端预拦截 + 既有服务端 module-mesh-overlap 终审）；保存成功 ⇒
   * 「部件定义已更新；返回聚合后请重新预览」+ onModulesChanged（旧预览失效联动）。 */

  /** 卡片关键词提议（每模块一条包含词；设计稿卡片形态） */
  type CardProposal =
    | { kind: 'error'; text: string }
    | { kind: 'ready'; preview: ModuleSelectionPreview; picked: Set<number> }

  /** 卡片草稿：moduleKey → 勾选的 mesh id 集（初始 = 已保存映射；仅经显式动作/勾选变更） */
  const [cardDraft, setCardDraft] = useState<Record<string, number[]> | null>(null)
  const [cardKeyword, setCardKeyword] = useState<Record<string, string>>({})
  const [cardProposal, setCardProposal] = useState<Record<string, CardProposal | undefined>>({})
  /** 已采纳提议的来源元数据（U6 纪律：随保存显式携带 selectionRule + 提议时模板指纹） */
  const [cardMeta, setCardMeta] = useState<
    Record<string, { rule: ModuleSelectionRuleV1; fingerprint: string } | undefined>
  >({})
  const [cardProposing, setCardProposing] = useState<string | null>(null)
  const [cardsSaving, setCardsSaving] = useState(false)
  /** 卡片关键词提议的请求序号守卫（切卡/重复点击使在途响应过期） */
  const cardSelSeq = useRef(0)

  /**
   * 卡片草稿基线（渲染期重置，与 reparseBaseline 同款模式）：modules 列表身份变化
   * （首载 / 保存成功后 reload / 切换元模型）⇒ 草稿重置为已保存映射。
   * 独立承载面已禁用自动重解析（见上方 effect），故 modules 只会因保存/切换而变，
   * 不存在「后台直存覆盖未保存草稿」的静默丢改路径。
   */
  const [cardBaseline, setCardBaseline] = useState({ modules, metaModelId })
  if (modules !== cardBaseline.modules || metaModelId !== cardBaseline.metaModelId) {
    setCardBaseline({ modules, metaModelId })
    setCardDraft(Object.fromEntries(modules.map(m => [m.moduleKey, [...m.meshNodeIds]])))
    setCardKeyword({})
    setCardProposal({})
    setCardMeta({})
  }

  /** 卡片草稿脏位：任一模块勾选集 ≠ 已保存映射 */
  const cardsDirty = useMemo(() => {
    if (!standalone || !cardDraft) return false
    return modules.some(m => !sameMeshIds(cardDraft[m.moduleKey] ?? [], m.meshNodeIds))
  }, [standalone, cardDraft, modules])

  /** R3（AC-07）上报口径（切片 C 起并入卡片脏位；嵌入形态行为不变） */
  const effectiveDirty = standalone ? dirty || cardsDirty : dirty
  useEffect(() => {
    onDirtyChange?.(effectiveDirty)
  }, [effectiveDirty, onDirtyChange])

  /** mesh id → 持有它的 moduleKey 列表（按卡片草稿口径；跨模块重复 = 同一 mesh ≥2 个归属） */
  const meshOwners = useMemo(() => {
    const map = new Map<number, string[]>()
    if (!standalone || !cardDraft) return map
    for (const m of modules) {
      for (const id of cardDraft[m.moduleKey] ?? []) {
        const owners = map.get(id) ?? []
        owners.push(m.moduleKey)
        map.set(id, owners)
      }
    }
    return map
  }, [standalone, cardDraft, modules])

  /** 模板修订号（设计稿 :1755 徽标）：模块查询面各模块 revision 的最大值（无模块 ⇒ v0） */
  const templateRevision = useMemo(
    () => modules.reduce((max, m) => Math.max(max, m.revision), 0),
    [modules],
  )

  const cardKeywordRule = (keyword: string): ModuleSelectionRuleV1 => ({
    schemaVersion: 1,
    keyword: { operator: 'contains', includeAny: [keyword], includeAll: [], excludeAny: [] },
  })

  /** 卡片「按关键词选中」：只读提议（不写草稿）；空关键词显式拒绝且不发请求（方案 §2.2 口径） */
  const runCardProposal = async (moduleKey: string) => {
    const keyword = (cardKeyword[moduleKey] ?? '').trim()
    if (keyword === '') {
      setCardProposal(prev => ({
        ...prev,
        [moduleKey]: {
          kind: 'error',
          text: '请先填写名称关键词（空条件会被解释为全部 mesh，本面板不提供该默认）',
        },
      }))
      return
    }
    cardSelSeq.current += 1
    const seq = cardSelSeq.current
    setCardProposing(moduleKey)
    try {
      const res = await metaModelsApi.selectionPreview(metaModelId, {
        rule: cardKeywordRule(keyword),
      })
      if (seq !== cardSelSeq.current) return
      const preview = res.data
      if (!preview) {
        setCardProposal(prev => ({
          ...prev,
          [moduleKey]: { kind: 'error', text: '提议响应为空（服务端未返回数据）' },
        }))
        return
      }
      if (preview.diagnostics.length > 0) {
        setCardProposal(prev => ({
          ...prev,
          [moduleKey]: {
            kind: 'error',
            text: preview.diagnostics.map(d => d.detail).join('；'),
          },
        }))
        return
      }
      // 默认勾选 = 命中集（用户可在提议区调整；不写入草稿——见 adoptCardProposal）
      setCardProposal(prev => ({
        ...prev,
        [moduleKey]: { kind: 'ready', preview, picked: new Set(preview.matchedMeshNodeIds) },
      }))
    } catch (err) {
      if (seq !== cardSelSeq.current) return
      setCardProposal(prev => ({
        ...prev,
        [moduleKey]: { kind: 'error', text: (err as Error).message },
      }))
    } finally {
      if (seq === cardSelSeq.current) setCardProposing(null)
    }
  }

  /**
   * 「采纳提议并勾选」：**用户显式确认后**才把（调整过的）提议勾选集写入卡片草稿
   * （保真 17：关键词只提议，不自动覆盖人工选择——未采纳前草稿勾选恒不变）。
   * 随采纳登记提议元数据，随保存显式携带（U6 §5.1 纪律，卡片面同款）。
   */
  const adoptCardProposal = (moduleKey: string) => {
    const proposal = cardProposal[moduleKey]
    if (!proposal || proposal.kind !== 'ready') return
    if (proposal.picked.size === 0) {
      message.warning('提议勾选为空：至少勾选一个 mesh，或先调整关键词')
      return
    }
    const keyword = (cardKeyword[moduleKey] ?? '').trim()
    const picked = [...proposal.picked]
    setCardDraft(prev => ({ ...(prev ?? {}), [moduleKey]: picked }))
    setCardMeta(prev => ({
      ...prev,
      [moduleKey]: {
        rule: cardKeywordRule(keyword),
        fingerprint: proposal.preview.currentFingerprint,
      },
    }))
    setCardProposal(prev => ({ ...prev, [moduleKey]: undefined }))
    message.info(`已按提议勾选 ${picked.length} 个模板 Mesh（尚未保存——请点「保存模块修订」）`)
  }

  /** 手工勾选/取消（与提议互不干扰；草稿口径） */
  const toggleCardMesh = (moduleKey: string, id: number, on: boolean) => {
    setCardDraft(prev => {
      const next = new Set(prev?.[moduleKey] ?? [])
      if (on) next.add(id)
      else next.delete(id)
      return { ...(prev ?? {}), [moduleKey]: [...next] }
    })
  }

  /** 「放弃并返回」：草稿/关键词/提议/元数据全部还原为已保存状态 */
  const discardCards = () => {
    setCardDraft(Object.fromEntries(modules.map(m => [m.moduleKey, [...m.meshNodeIds]])))
    setCardKeyword({})
    setCardProposal({})
    setCardMeta({})
  }

  /**
   * 「保存模块修订」（设计稿 :1833 save-modules）：空模块 / 跨模块重复**双阻止**（前端预拦截，
   * 服务端 module-mesh-overlap 仍为终审）；仅保存有差异的模块，保存成功 ⇒ 提示 + reload +
   * onModulesChanged（消费方使旧聚合预览失效）。返回是否成功（供离开确认门决定是否回跳）。
   */
  const saveCards = async (): Promise<boolean> => {
    if (cardsSaving || !cardDraft) return false
    const emptyModules = modules.filter(m => (cardDraft[m.moduleKey] ?? []).length === 0)
    if (emptyModules.length > 0) {
      message.warning(
        `空模块将阻止保存：${emptyModules.map(m => `${m.name}（${m.moduleKey}）`).join('、')} 至少需勾选一个模板 Mesh`,
      )
      return false
    }
    const duplicateDesc: string[] = []
    meshOwners.forEach((owners, id) => {
      if (owners.length >= 2) duplicateDesc.push(`mesh ${id}（${owners.join('、')}）`)
    })
    if (duplicateDesc.length > 0) {
      message.warning(
        `跨模块重复选择将阻止保存：${duplicateDesc.join('；')}——同一模板 Mesh 只能归属一个模块`,
      )
      return false
    }
    setCardsSaving(true)
    try {
      const hasChanges = modules.some(m => !sameMeshIds(cardDraft[m.moduleKey] ?? [], m.meshNodeIds))
      if (hasChanges) {
        if (provider.saveBatch) {
          await provider.saveBatch(
            metaModelId,
            modules.map(m => {
              const next = cardDraft[m.moduleKey] ?? []
              const meta = cardMeta[m.moduleKey]
              return {
                moduleKey: m.moduleKey,
                name: m.name,
                meshNodeIds: next,
                pivot: m.pivot,
                axis: m.axis,
                ...(meta
                  ? { selectionRule: meta.rule, selectionSourceFingerprint: meta.fingerprint }
                  : {}),
              }
            }),
            modules,
          )
        } else {
          for (const m of modules) {
            const next = cardDraft[m.moduleKey] ?? []
            if (sameMeshIds(next, m.meshNodeIds)) continue
            const meta = cardMeta[m.moduleKey]
            await provider.save(
              metaModelId,
              {
                moduleKey: m.moduleKey,
                name: m.name,
                meshNodeIds: next,
                pivot: m.pivot,
                axis: m.axis,
                ...(meta
                  ? { selectionRule: meta.rule, selectionSourceFingerprint: meta.fingerprint }
                  : {}),
              },
              m.moduleKey,
              modules,
            )
          }
        }
        setCardMeta({})
        message.success('部件定义已更新；返回聚合后请重新预览')
      } else {
        setCardMeta({})
        message.info('部件定义无变化，未产生新修订')
      }
      await reload()
      onModulesChanged?.()
      return true
    } catch (err) {
      message.error(`部件定义保存未成功：${(err as Error).message}`)
      return false
    } finally {
      setCardsSaving(false)
    }
  }

  /** 差异确认弹层状态：目标模块 + 采纳（added）/保留（removed、missing）勾选集 */
  const [reparseTarget, setReparseTarget] = useState<string | null>(null)
  const [reparseAdopt, setReparseAdopt] = useState<Set<number>>(new Set())
  const [reparseKeep, setReparseKeep] = useState<Set<number>>(new Set())
  const [reparseApplying, setReparseApplying] = useState(false)

  const openReparseModal = (moduleKey: string) => {
    const preview = reparseMap[moduleKey]
    const diff = preview?.reparse
    if (!preview || !diff) return
    setReparseTarget(moduleKey)
    // 默认：新增全采纳；removed（人工项/改名混杂）**全部默认保留**（不被后台规则覆盖，方案 §5.1）；
    // missing（失效映射）默认不保留（引用已失效，保留无意义——决定权仍在用户）
    setReparseAdopt(new Set(diff.added))
    setReparseKeep(new Set(diff.removed))
  }

  const applyReparse = async () => {
    const moduleKey = reparseTarget
    const preview = moduleKey ? reparseMap[moduleKey] : null
    const row = modules.find(m => m.moduleKey === moduleKey)
    const diff = preview?.reparse
    if (!preview || !row || !diff || !moduleKey) return
    // 正在编辑同一模块 ⇒ 拒绝应用（表单在途值会被整表替换语义覆盖——先保存或清空）
    if (editing && editing.moduleKey === moduleKey) {
      message.warning('该模块正在编辑：请先保存或清空编辑表单，再应用重新解析')
      return
    }
    const rule = readModuleSelectionRule(row)
    if (!rule) return
    const nextIds = [
      ...diff.kept, // 规则仍命中且已保存（恒保留）
      ...diff.removed.filter(id => reparseKeep.has(id)), // 人工项/改名项：勾选保留
      ...diff.missing.filter(id => reparseKeep.has(id)), // 失效映射：显式勾选才保留
      ...diff.added.filter(id => reparseAdopt.has(id)), // 新命中：勾选采纳
    ]
    if (nextIds.length === 0) {
      message.warning('确认结果为空映射：模块 mesh 映射不得为空，请至少保留或采纳一项')
      return
    }
    setReparseApplying(true)
    try {
      await provider.save(
        metaModelId,
        {
          moduleKey: row.moduleKey,
          name: row.name,
          meshNodeIds: nextIds,
          pivot: row.pivot,
          axis: row.axis,
          // 既有解析意图原样保留；仅刷新解析依据指纹 = 本次确认所依据的当前模板
          selectionRule: row.selectionRule,
          selectionSourceFingerprint: preview.currentFingerprint,
        },
        row.moduleKey,
      )
      message.success(`模块 ${moduleKey} 已按重新解析结果更新（revision +1）`)
      setReparseTarget(null)
      await reload()
      onModulesChanged?.()
    } catch (err) {
      message.error((err as Error).message)
    } finally {
      setReparseApplying(false)
    }
  }

  const preview = useMemo(
    () =>
      buildPivotPreview({
        pivot: (form.getFieldValue('pivot') as [number, number, number] | undefined) ?? null,
        axis: (form.getFieldValue('axis') as [number, number, number] | undefined) ?? null,
        meshNodeIds: (form.getFieldValue('meshNodeIds') as number[]) ?? [],
      }),
    // tick：表单受控值变更后重算预览（表单值不参与 React 渲染依赖，需显式 tick）
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [tick, editing, modules],
  )

  /* ───────────── 切片 C：独立承载「部件定义」工作面渲染（嵌入形态走下方既有分支） ───────────── */
  if (standalone) {
    const labelOfMesh = (id: number, proposal: CardProposal | undefined): string => {
      const option = meshOptions.find(o => o.value === id)
      if (option) return option.label
      if (proposal?.kind === 'ready') {
        const name = proposal.preview.candidates.find(c => c.meshNodeId === id)?.name
        if (name) return `${name}（${id}）`
      }
      return `mesh ${id}`
    }
    return (
      <Card
        size="small"
        title="部件定义（模板面）"
        extra={
          <Space size={8} wrap>
            <Tag color="geekblue">{`当前模板修订 v${templateRevision}`}</Tag>
            <Tooltip title={MODULE_SCOPE_LABEL.template}>
              <Tag color="blue">作用范围：元模型模板默认配置</Tag>
            </Tooltip>
            <Button
              size="small"
              type="primary"
              icon={<SaveOutlined />}
              loading={cardsSaving}
              onClick={() => void saveCards()}
            >
              保存模块修订
            </Button>
            <StandaloneLeaveGate
              dirty={effectiveDirty}
              saving={cardsSaving}
              returnTo={returnTo}
              onDiscard={discardCards}
              onSave={saveCards}
            />
          </Space>
        }
      >
        <div style={{ fontSize: 12, color: 'var(--muted)', marginBottom: 8 }}>
          模块组成：关键词辅助选择后，保存明确的 Mesh 映射；{MODULE_SCOPE_LABEL.instance}
          不在本页写入。
        </div>
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 8 }}
          message={`当前模板修订 v${templateRevision}${cardsDirty ? '。有未保存修改。' : ''}保存后，已有聚合预览需要重新生成。`}
          description="关键词只提议勾选，不自动覆盖人工选择；空模块和跨模块重复选择会阻止保存。"
        />
        {cardsDirty && (
          <Alert
            type="warning"
            showIcon
            style={{ marginBottom: 8 }}
            message="有未保存修改：离开前请保存模块修订，或放弃本次修改。"
          />
        )}
        {error && (
          <Alert
            type="warning"
            showIcon
            closable
            style={{ marginBottom: 8 }}
            message="模块操作未成功"
            description={error}
            onClose={() => setError(null)}
          />
        )}
        {meshError && (
          <Alert
            type="info"
            showIcon
            style={{ marginBottom: 8 }}
            message="mesh 候选列表不可用，可经关键词提议或已有映射继续编辑"
            description={meshError}
          />
        )}
        <Spin spinning={loading}>
          {modules.length === 0 && !loading ? (
            <Empty description="该元模型暂无模块定义（静态构件无需模块即可保存；新建模块请到「模板批量建装配」工作台的模块面板）" />
          ) : (
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fill, minmax(340px, 1fr))',
                gap: 12,
              }}
            >
              {modules.map(m => {
                const draft = cardDraft?.[m.moduleKey] ?? []
                const draftSet = new Set(draft)
                const proposal = cardProposal[m.moduleKey]
                const matchedSet =
                  proposal?.kind === 'ready' ? new Set(proposal.preview.matchedMeshNodeIds) : null
                // 行集 = mesh 候选 ∪ 草稿已有 id（无候选/手工历史项不丢失可见性）
                const rowIds = [...new Set([...meshOptions.map(o => o.value), ...draftSet])]
                const dupIds = draft.filter(id => (meshOwners.get(id)?.length ?? 0) >= 2)
                return (
                  <div key={m.moduleKey} data-module-card={m.moduleKey}>
                    <Card
                      size="small"
                      title={`${m.name}（${m.moduleKey}）`}
                      extra={
                        <Space size={4}>
                          <Tag color="blue">必需部件</Tag>
                          <Tag>{`修订 v${m.revision}`}</Tag>
                        </Space>
                      }
                    >
                      <Space size={8} wrap style={{ marginBottom: 8 }}>
                        <Input
                          size="small"
                          style={{ width: 200 }}
                          aria-label={`${m.name}关键词`}
                          placeholder="名称关键词（包含匹配）"
                          value={cardKeyword[m.moduleKey] ?? ''}
                          onChange={e =>
                            setCardKeyword(prev => ({ ...prev, [m.moduleKey]: e.target.value }))
                          }
                        />
                        <Button
                          size="small"
                          icon={<ThunderboltOutlined />}
                          loading={cardProposing === m.moduleKey}
                          onClick={() => void runCardProposal(m.moduleKey)}
                        >
                          按关键词选中
                        </Button>
                      </Space>
                      {proposal?.kind === 'error' && (
                        <Alert
                          type="warning"
                          showIcon
                          closable
                          style={{ marginBottom: 8 }}
                          message="提议未成功"
                          description={proposal.text}
                          onClose={() =>
                            setCardProposal(prev => ({ ...prev, [m.moduleKey]: undefined }))
                          }
                        />
                      )}
                      {proposal?.kind === 'ready' && (
                        <div style={{ marginBottom: 8 }}>
                          <div style={{ fontSize: 12, marginBottom: 4 }}>
                            {`命中 ${proposal.preview.matchedCount} / 共 ${proposal.preview.totalMeshCount} 条 mesh`}
                            {(() => {
                              const overlapped = proposal.preview.candidates.filter(
                                c => c.overlapWith && proposal.picked.has(c.meshNodeId),
                              ).length
                              return overlapped > 0
                                ? `；${overlapped} 个勾选项已被其他模块占用（保存会被拒绝，请先调整）`
                                : ''
                            })()}
                          </div>
                          <Space size={[8, 4]} wrap>
                            {proposal.preview.candidates
                              .filter(c => c.matched)
                              .map(c => (
                                <span key={c.meshNodeId} data-module-proposal-chip={c.meshNodeId}>
                                  <Checkbox
                                    checked={proposal.picked.has(c.meshNodeId)}
                                    onChange={e =>
                                      setCardProposal(prev => {
                                        const cur = prev?.[m.moduleKey]
                                        if (!cur || cur.kind !== 'ready') return prev
                                        const next = new Set(cur.picked)
                                        if (e.target.checked) next.add(c.meshNodeId)
                                        else next.delete(c.meshNodeId)
                                        return { ...prev, [m.moduleKey]: { ...cur, picked: next } }
                                      })
                                    }
                                  >
                                    {`${c.name}（${c.meshNodeId}）`}
                                  </Checkbox>
                                </span>
                              ))}
                          </Space>
                          <Space size={8} style={{ marginTop: 4 }}>
                            <Button
                              size="small"
                              type="primary"
                              ghost
                              onClick={() => adoptCardProposal(m.moduleKey)}
                            >
                              {`采纳提议并勾选（${proposal.picked.size} 项）`}
                            </Button>
                            <Button
                              size="small"
                              onClick={() =>
                                setCardProposal(prev => ({ ...prev, [m.moduleKey]: undefined }))
                              }
                            >
                              收起提议
                            </Button>
                          </Space>
                        </div>
                      )}
                      {rowIds.length === 0 ? (
                        <div style={{ fontSize: 12, color: 'var(--muted)' }}>
                          {meshHint ?? '暂无模板 Mesh 候选（可输入名称关键词获取提议）'}
                        </div>
                      ) : (
                        <Space size={[8, 4]} wrap>
                          {rowIds.map(id => {
                            const owners = meshOwners.get(id) ?? []
                            const serverOverlap =
                              proposal?.kind === 'ready'
                                ? proposal.preview.candidates.find(c => c.meshNodeId === id)
                                    ?.overlapWith
                                : undefined
                            return (
                              <span key={id} data-module-mesh-row={id}>
                                <Checkbox
                                  checked={draftSet.has(id)}
                                  onChange={e => toggleCardMesh(m.moduleKey, id, e.target.checked)}
                                >
                                  {labelOfMesh(id, proposal)}
                                </Checkbox>
                                {matchedSet?.has(id) && <Tag color="green">命中</Tag>}
                                {serverOverlap && draftSet.has(id) && (
                                  <Tag color="orange">
                                    {`与模块 ${serverOverlap.moduleKey}（${serverOverlap.name}）重叠`}
                                  </Tag>
                                )}
                                {owners.length >= 2 && draftSet.has(id) && (
                                  <Tag color="orange">
                                    {`跨模块重复（${owners.filter(k => k !== m.moduleKey).join('、')}）`}
                                  </Tag>
                                )}
                              </span>
                            )
                          })}
                        </Space>
                      )}
                      <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 6 }}>
                        {`已选 ${draft.length} 个模板 Mesh。可手动调整；关键词不会自动覆盖选择。`}
                      </div>
                      {draft.length === 0 && (
                        <Alert
                          type="warning"
                          showIcon
                          style={{ marginTop: 6 }}
                          message="空模块：保存将被阻止——每个模块至少需勾选一个模板 Mesh"
                        />
                      )}
                      {dupIds.length > 0 && (
                        <Alert
                          type="warning"
                          showIcon
                          style={{ marginTop: 6 }}
                          message={`跨模块重复：mesh ${dupIds.join('、')} 同时勾选于多个模块，保存将被阻止`}
                        />
                      )}
                    </Card>
                  </div>
                )
              })}
            </div>
          )}
        </Spin>
      </Card>
    )
  }

  const columns: ColumnsType<MetaModelModule> = [
    { title: 'moduleKey', dataIndex: 'moduleKey', key: 'moduleKey', width: 140 },
    { title: '名称', dataIndex: 'name', key: 'name', width: 120 },
    {
      title: 'mesh 映射',
      key: 'mesh',
      render: (_, r) => r.meshNodeIds.join('/') || '—',
    },
    {
      title: '能力',
      key: 'capability',
      width: 200,
      render: (_, r) => {
        const cap = moduleCapability(r)
        return <Tag color={MODULE_CAPABILITY_COLOR[cap]}>{MODULE_CAPABILITY_LABEL[cap]}</Tag>
      },
    },
    { title: '修订', dataIndex: 'revision', key: 'revision', width: 70 },
    {
      title: '操作',
      key: 'actions',
      width: 210,
      render: (_, r) => (
        <Space size={4}>
          <Button
            size="small"
            type="link"
            onClick={() => {
              setEditing(r)
              // R3（AC-07）：表单持有未保存内容 ⇒ 上报消费方（批量提交将被禁用）
              setDirty(true)
              form.setFieldsValue({
                moduleKey: r.moduleKey,
                name: r.name,
                meshNodeIds: r.meshNodeIds,
                pivot: r.pivot ?? undefined,
                axis: r.axis ?? undefined,
              })
            }}
          >
            编辑
          </Button>
          {/* U6：带关键词配置的模块可手动打开重解析差异（自动探测也在列表上方提示） */}
          {readModuleSelectionRule(r) && reparseMap[r.moduleKey]?.reparse && (
            <Button
              size="small"
              type="link"
              danger={reparseMap[r.moduleKey].reparse!.stale}
              onClick={() => openReparseModal(r.moduleKey)}
            >
              {reparseMap[r.moduleKey].reparse!.stale ? '建议重新解析' : '重解析状态'}
            </Button>
          )}
          <Popconfirm
            title="删除该模块？模块删除前请确认无成员/动画引用"
            onConfirm={async () => {
              try {
                await provider.remove(metaModelId, r.moduleKey)
                await reload()
                // R3（AC-07）：模块集合已变 ⇒ 通知消费方失效缺件报告与旧预览
                onModulesChanged?.()
              } catch (err) {
                setError((err as Error).message)
              }
            }}
          >
            <Button size="small" type="link" danger>
              删除
            </Button>
          </Popconfirm>
        </Space>
      ),
    },
  ]

  const submit = async () => {
    let values: MetaModelModuleInput
    try {
      values = await form.validateFields()
    } catch {
      // 校验失败由表单自身显示字段错误；不产生未处理拒绝
      return
    }
    const input: MetaModelModuleInput = {
      moduleKey: values.moduleKey,
      name: values.name,
      meshNodeIds: (values.meshNodeIds ?? []).map(Number),
      pivot: toTripleOrNull(values.pivot),
      axis: toTripleOrNull(values.axis),
      // U6：提议来源元数据随保存显式携带（selectionRule + 提议时模板指纹）；无提议时省略
      // ⇒ provider 保存层继承该模块既有值（人工编辑不清除规则）。
      ...(pendingSelection
        ? {
            selectionRule: pendingSelection.rule,
            selectionSourceFingerprint: pendingSelection.fingerprint,
          }
        : {}),
    }
    const validated = validateModuleInput(input, modules, editing?.moduleKey)
    if (!validated.ok) {
      setError(`模块输入不合法：${validated.issues.map(i => `${i.at}（${i.reason}）`).join('；')}`)
      return
    }
    try {
      await provider.save(metaModelId, input, editing?.moduleKey)
      setEditing(null)
      form.resetFields()
      setError(null)
      // U6：提议元数据已随本次保存消费掉
      setPendingSelection(null)
      // R3（AC-07）：保存成功 ⇒ 未保存内容清零 + 通知消费方（模块计数/缺件报告/旧预览失效刷新）
      setDirty(false)
      await reload()
      onModulesChanged?.()
    } catch (err) {
      // 失败保留表单值（不丢弃用户配置）；dirty 维持 true（内容仍未保存）
      setError((err as Error).message)
    }
  }

  return (
    <Card
      size="small"
      title="模块定义（模板面）"
      extra={
        <Space size={8}>
          <Tooltip title={MODULE_SCOPE_LABEL.template}>
            <Tag color="blue">作用范围：元模型模板默认配置</Tag>
          </Tooltip>
          <Button
            size="small"
            icon={<PlusOutlined />}
            onClick={() => {
              setEditing(null)
              form.resetFields()
              // R3（AC-07）：新建空白表单 = 无未保存内容（覆盖前一模块的编辑态）
              setDirty(false)
              // U6：新建表单不继承上一提议的元数据
              setPendingSelection(null)
              setSelPreview(null)
              setSelPicked(new Set())
            }}
          >
            新建模块
          </Button>
        </Space>
      }
    >
      <div style={{ fontSize: 12, color: 'var(--muted)', marginBottom: 8 }}>
        {MODULE_SCOPE_LABEL.template}；实例级差异（{MODULE_SCOPE_LABEL.instance}）不在本页写入。
      </div>

      {error && (
        <Alert
          type="warning"
          showIcon
          closable
          style={{ marginBottom: 8 }}
          message="模块操作未成功"
          description={error}
          onClose={() => setError(null)}
        />
      )}
      {meshError && (
        <Alert
          type="info"
          showIcon
          style={{ marginBottom: 8 }}
          message="mesh 候选列表不可用，可直接手工录入 mesh id"
          description={meshError}
        />
      )}
      {reparseChecking && (
        <div style={{ fontSize: 12, color: 'var(--muted)', marginBottom: 8 }}>
          正在探测模板换版（关键词配置模块）…
        </div>
      )}
      {reparseError && (
        <Alert
          type="warning"
          showIcon
          closable
          style={{ marginBottom: 8 }}
          message="模板换版探测未完成"
          description={reparseError}
          onClose={() => setReparseError(null)}
        />
      )}
      {(() => {
        // U6：模板换版「建议重新解析」提示（方案 §5.1：模板模型变化时显示建议并列差异；
        // 确认后才更新既有映射与 revision；人工调整项默认保留，不被后台规则覆盖）
        const staleEntries = Object.entries<ModuleSelectionPreview>(reparseMap).filter(([, p]) => p.reparse?.stale)
        if (staleEntries.length === 0) return null
        return (
          <Alert
            type="warning"
            showIcon
            style={{ marginBottom: 8 }}
            message={`模板形状已变化：${staleEntries.length} 个关键词配置模块建议重新解析`}
            description={
              <Space size={8} wrap>
                {staleEntries.map(([moduleKey, p]) => {
                  const d = p.reparse!
                  const summary =
                    `新增 ${d.added.length} / 移除候选 ${d.removed.length} / 失效 ${d.missing.length}` +
                    (d.savedFingerprint === null ? '（未记录上次解析指纹）' : '')
                  return (
                    <Button
                      key={moduleKey}
                      size="small"
                      onClick={() => openReparseModal(moduleKey)}
                    >
                      {moduleKey}：{summary} —— 查看差异并确认
                    </Button>
                  )
                })}
              </Space>
            }
          />
        )
      })()}

      <Spin spinning={loading}>
        {modules.length === 0 && !loading ? (
          <Empty description="该元模型暂无模块定义（静态构件无需模块即可保存）" />
        ) : (
          <Table
            dataSource={modules}
            columns={columns}
            rowKey="moduleKey"
            size="small"
            pagination={false}
          />
        )}
      </Spin>

      <Divider style={{ margin: '12px 0' }} />

      <div style={{ fontWeight: 600, marginBottom: 6 }}>
        {editing ? `编辑模块：${editing.moduleKey}（改显示名不改变 moduleKey）` : '新建模块'}
      </div>
      {/* R3（AC-07）：任何表单值变更都构成「未保存内容」（轴心预览重算 + dirty 上报同源触发） */}
      <Form
        form={form}
        layout="vertical"
        size="small"
        onValuesChange={() => {
          setTick(t => t + 1)
          setDirty(true)
        }}
      >
        <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
          <Form.Item
            label="moduleKey（稳定技术标识）"
            name="moduleKey"
            rules={[{ required: true, message: '请输入 moduleKey' }]}
            style={{ width: 220 }}
          >
            <Input disabled={!!editing} placeholder="如 lampHead（禁中文/空格）" />
          </Form.Item>
          <Form.Item
            label="显示名称"
            name="name"
            rules={[{ required: true, message: '请输入名称' }]}
            style={{ width: 180 }}
          >
            <Input placeholder="如 灯头" />
          </Form.Item>
          <Form.Item
            label="mesh 映射"
            name="meshNodeIds"
            rules={[{ required: true, message: '至少一个 mesh' }]}
            style={{ flex: 1, minWidth: 260 }}
            extra={meshHint}
          >
            <Select
              mode="tags"
              placeholder="选择或输入 mesh id"
              options={meshOptions}
              showSearch
              filterOption={(input, option) =>
                `${option?.label ?? ''}`.toLowerCase().includes(input.toLowerCase())
              }
            />
          </Form.Item>
        </div>
        <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
          {(['pivot', 'axis'] as const).map(field => (
            <Form.Item key={field} label={field === 'pivot' ? '局部轴心 pivot' : '局部轴向 axis'}>
              <Space.Compact>
                {[0, 1, 2].map(i => (
                  <Form.Item key={i} name={[field, i]} noStyle>
                    <InputNumber placeholder={['X', 'Y', 'Z'][i]} style={{ width: 80 }} />
                  </Form.Item>
                ))}
              </Space.Compact>
            </Form.Item>
          ))}
        </div>
        <Space>
          <Button type="primary" size="small" onClick={submit}>
            {editing ? '保存模块' : '创建模块'}
          </Button>
          <Button
            size="small"
            onClick={() => {
              setEditing(null)
              form.resetFields()
              // R3（AC-07）：清空 = 放弃未保存内容 ⇒ dirty 复位
              setDirty(false)
              // U6：清空同时放弃未保存的提议元数据（已保存到库的规则不受影响）
              setPendingSelection(null)
            }}
          >
            清空
          </Button>
        </Space>
      </Form>

      <Divider style={{ margin: '12px 0' }} />

      {/* ───────────── U6：按名称选择 Mesh（只读提议 → 勾选调整 → 重叠检查 → 确认保存） ───────────── */}
      <div style={{ fontWeight: 600, marginBottom: 6 }}>按名称选择 Mesh（关键词提议）</div>
      <div style={{ fontSize: 12, color: 'var(--muted)', marginBottom: 8 }}>
        字面匹配（%/_/* 等按普通字符，非通配）；「任一词」= 或、「全部词」= 且、「排除词」优先。
        提议不直接落库：应用后经上方「保存模块」写入既有映射（pivot/axis/moduleKey 语义不变）。
      </div>
      <Space size={8} wrap style={{ marginBottom: 8 }}>
        <Select
          size="small"
          style={{ width: 110 }}
          value={selOperator}
          onChange={v => setSelOperator(v)}
          options={[
            { value: 'contains', label: '包含' },
            { value: 'startsWith', label: '前缀' },
            { value: 'equals', label: '精确' },
          ]}
        />
        <Select
          mode="tags"
          size="small"
          style={{ minWidth: 200 }}
          placeholder="任一词（或）"
          value={selIncludeAny}
          onChange={setSelIncludeAny}
          tokenSeparators={[',']}
        />
        <Select
          mode="tags"
          size="small"
          style={{ minWidth: 180 }}
          placeholder="全部词（且）"
          value={selIncludeAll}
          onChange={setSelIncludeAll}
          tokenSeparators={[',']}
        />
        <Select
          mode="tags"
          size="small"
          style={{ minWidth: 160 }}
          placeholder="排除词（优先）"
          value={selExcludeAny}
          onChange={setSelExcludeAny}
          tokenSeparators={[',']}
        />
        <Checkbox checked={selCaseSensitive} onChange={e => setSelCaseSensitive(e.target.checked)}>
          区分大小写
        </Checkbox>
        <Button
          size="small"
          type="primary"
          ghost
          icon={<ThunderboltOutlined />}
          loading={selLoading}
          onClick={() => void runSelectionPreview()}
        >
          解析提议
        </Button>
      </Space>
      {selError && (
        <Alert
          type="warning"
          showIcon
          closable
          style={{ marginBottom: 8 }}
          message="提议未成功"
          description={selError}
          onClose={() => setSelError(null)}
        />
      )}
      {selPreview &&
        selPreview.diagnostics.map(d => (
          <Alert
            key={d.code}
            type="info"
            showIcon
            style={{ marginBottom: 8 }}
            message={`无法提议：${d.detail}`}
          />
        ))}
      {selPreview && selPreview.diagnostics.length === 0 && (
        <>
          <div style={{ fontSize: 12, marginBottom: 4 }}>
            {`命中 ${selPreview.matchedCount} / 共 ${selPreview.totalMeshCount} 条 mesh`}
            {selPreview.candidates.some(c => c.overlapWith) &&
              '；橙色行 = 已被其他模块占用（保存会被拒绝）'}
            {pendingSelection && '；已应用提议（保存时将记录解析规则与本次模板指纹）'}
          </div>
          <Table
            size="small"
            style={{ marginBottom: 8 }}
            dataSource={selPreview.candidates}
            rowKey="meshNodeId"
            pagination={false}
            rowSelection={{
              selectedRowKeys: [...selPicked],
              onChange: keys => setSelPicked(new Set(keys as number[])),
            }}
            columns={[
              { title: 'mesh id', dataIndex: 'meshNodeId', key: 'id', width: 100 },
              { title: '名称', dataIndex: 'name', key: 'name' },
              {
                title: '命中词',
                key: 'hits',
                render: (_, c) =>
                  c.matched ? (
                    <Space size={4} wrap>
                      {c.hits.flatMap(h =>
                        h.terms.map(t => (
                          <Tag key={`${h.field}:${t}`} color="green">
                            {t}
                          </Tag>
                        )),
                      )}
                    </Space>
                  ) : (
                    <span style={{ color: 'var(--muted)' }}>未命中</span>
                  ),
              },
              {
                title: '重叠提示',
                key: 'overlap',
                render: (_, c) =>
                  c.overlapWith ? (
                    <Tag color="orange">
                      与模块 {c.overlapWith.moduleKey}（{c.overlapWith.name}）重叠
                    </Tag>
                  ) : null,
              },
            ]}
            rowClassName={c => (c.overlapWith ? 'module-selection-overlap-row' : '')}
          />
          <Space size={8}>
            <Button size="small" type="primary" onClick={applySelectionToForm}>
              {`应用勾选到表单（${selPicked.size} 项）`}
            </Button>
            <Button
              size="small"
              onClick={() => {
                setSelPreview(null)
                setSelPicked(new Set())
                setSelError(null)
              }}
            >
              收起提议
            </Button>
          </Space>
        </>
      )}

      <Divider style={{ margin: '12px 0' }} />
      <div style={{ fontWeight: 600, marginBottom: 6 }}>局部轴心预览</div>
      <PivotPreviewSvg preview={preview} />

      {/* ───────────── U6：模板换版重解析差异确认（确认后才更新既有映射与 revision） ───────────── */}
      {(() => {
        const preview = reparseTarget ? reparseMap[reparseTarget] : null
        const diff = preview?.reparse
        const row = modules.find(m => m.moduleKey === reparseTarget)
        if (!preview || !diff || !row) return null
        const nameOf = (id: number) =>
          preview.candidates.find(c => c.meshNodeId === id)?.name ?? null
        const group = (
          title: string,
          ids: number[],
          checked: Set<number>,
          toggle: (id: number, on: boolean) => void,
          note: string,
        ) => (
          <div style={{ marginBottom: 8 }}>
            <div style={{ fontWeight: 600, fontSize: 13 }}>{`${title}（${ids.length}）`}</div>
            <div style={{ fontSize: 12, color: 'var(--muted)', marginBottom: 4 }}>{note}</div>
            {ids.length === 0 ? (
              <div style={{ fontSize: 12, color: 'var(--muted)' }}>无</div>
            ) : (
              <Space size={[8, 4]} wrap>
                {ids.map(id => (
                  <Checkbox
                    key={id}
                    checked={checked.has(id)}
                    onChange={e => toggle(id, e.target.checked)}
                  >
                    {`${id}${nameOf(id) ? `（${nameOf(id)}）` : ''}`}
                  </Checkbox>
                ))}
              </Space>
            )}
          </div>
        )
        return (
          <Modal
            open
            title={`重新解析模块 ${row.moduleKey}（${row.name}）`}
            width={720}
            onCancel={() => setReparseTarget(null)}
            footer={[
              <Button key="cancel" onClick={() => setReparseTarget(null)}>
                取消
              </Button>,
              <Button
                key="apply"
                type="primary"
                loading={reparseApplying}
                onClick={() => void applyReparse()}
              >
                确认应用（更新映射与 revision）
              </Button>,
            ]}
          >
            <Alert
              type={diff.stale ? 'warning' : 'info'}
              showIcon
              style={{ marginBottom: 12 }}
              message={
                diff.stale
                  ? '模板形状与上次解析依据不一致：建议按下方差异确认后更新映射'
                  : '模板形状与上次解析依据一致：无需重新解析（可核对差异后手动调整）'
              }
              description={`解析规则：${diff.savedFingerprint === null ? '未记录上次解析指纹（本次确认将建立基准）' : '已比对模板指纹'}；确认后保存仍走既有模块写面，revision 自动 +1`}
            />
            {group(
              '仍命中（恒保留）',
              diff.kept,
              new Set(diff.kept),
              () => {},
              '规则仍命中的已保存映射，不参与勾选',
            )}
            {group(
              '新增命中（默认勾选采纳）',
              diff.added,
              reparseAdopt,
              (id, on) =>
                setReparseAdopt(prev => {
                  const next = new Set(prev)
                  if (on) next.add(id)
                  else next.delete(id)
                  return next
                }),
              '规则现在命中但尚未保存；取消勾选则本次不采纳',
            )}
            {group(
              '不再命中（默认全部保留）',
              diff.removed,
              reparseKeep,
              (id, on) =>
                setReparseKeep(prev => {
                  const next = new Set(prev)
                  if (on) next.add(id)
                  else next.delete(id)
                  return next
                }),
              '已保存、模板中仍在、但规则不再命中（含人工添加或模板改名）——默认保留，人工调整项不会被后台规则覆盖；取消勾选才移除',
            )}
            {group(
              '失效映射（默认移除）',
              diff.missing,
              reparseKeep,
              (id, on) =>
                setReparseKeep(prev => {
                  const next = new Set(prev)
                  if (on) next.add(id)
                  else next.delete(id)
                  return next
                }),
              '已保存但当前模板已无此 mesh id；保留也无法参与渲染，勾选保留仅作登记',
            )}
          </Modal>
        )
      })()}
    </Card>
  )
}

/**
 * returnTo 净化（切片 C，与切片 A 的契约见 Props.returnTo 注释）：
 * 仅接受**应用内绝对路径**（以「/」开头，拒绝协议相对「//」与「/\」跨源逃逸）；
 * 值若仍为编码形态则容忍解码一次；非法 ⇒ null（不渲染返回按钮、不跳转）。
 */
function sanitizeReturnTarget(raw: string | null | undefined): string | null {
  if (!raw) return null
  let value = raw
  if (!value.startsWith('/')) {
    try {
      value = decodeURIComponent(raw)
    } catch {
      return null
    }
  }
  if (!value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\')) return null
  return value
}

/** 集合等值（长度相等 + 互含；草稿源自勾选集，无重复项） */
function sameMeshIds(a: number[], b: number[]): boolean {
  if (a.length !== b.length) return false
  const setA = new Set(a)
  return b.every(id => setA.has(id))
}

/**
 * 独立承载的离开确认门（切片 C，保真 18 / 设计稿 :1832 back-from-modules）。
 *
 *  - 「返回聚合」：干净状态直接按 returnTo 回跳；有未保存修改 ⇒ 三选一确认
 *    （继续编辑 / 放弃并返回 / 保存模块修订——保存被双阻止或失败时留在本页继续修）；
 *  - `beforeunload`：dirty 时对**浏览器级**离开（刷新/关闭）给原生确认兜底。
 *
 * ⚠️ 边界（已知缺口，非本组件可闭合）：应用内**菜单路由切换**的拦截需要数据路由器
 * （`useBlocker`；main.tsx 现为组件式 `HashRouter`，非数据路由器会直接抛错）——改入口在
 * `frontend/src/admin/main.tsx`，超出本切片写入面，已在交付说明登记待 Lead 裁决。
 * 仅经 `useNavigate` 依赖 Router 上下文（宿主页面天然具备；嵌入形态不挂载本组件）。
 */
function StandaloneLeaveGate({
  dirty,
  saving,
  returnTo,
  onDiscard,
  onSave,
}: {
  dirty: boolean
  saving: boolean
  returnTo: string | null | undefined
  onDiscard: () => void
  onSave: () => Promise<boolean>
}) {
  const navigate = useNavigate()
  const [confirmOpen, setConfirmOpen] = useState(false)
  const target = useMemo(() => sanitizeReturnTarget(returnTo), [returnTo])

  useEffect(() => {
    if (!dirty) return
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault()
      e.returnValue = ''
    }
    window.addEventListener('beforeunload', handler)
    return () => window.removeEventListener('beforeunload', handler)
  }, [dirty])

  // 无合法回跳目标：不渲染返回按钮（beforeunload 兜底仍然生效）
  if (!target) return null

  return (
    <>
      <Button
        size="small"
        icon={<ArrowLeftOutlined />}
        onClick={() => {
          if (dirty) {
            setConfirmOpen(true)
            return
          }
          navigate(target)
        }}
      >
        返回聚合
      </Button>
      <Modal
        open={confirmOpen}
        title="部件定义有未保存修改"
        onCancel={() => setConfirmOpen(false)}
        footer={[
          <Button key="continue" onClick={() => setConfirmOpen(false)}>
            继续编辑
          </Button>,
          <Button
            key="discard"
            danger
            onClick={() => {
              onDiscard()
              setConfirmOpen(false)
              navigate(target)
            }}
          >
            放弃并返回
          </Button>,
          <Button
            key="save"
            type="primary"
            loading={saving}
            onClick={() => {
              void (async () => {
                const ok = await onSave()
                // 保存被双阻止/失败 ⇒ 不回跳；错误文案已由保存例程显式提示，弹窗保持供重试或改选
                if (!ok) return
                setConfirmOpen(false)
                navigate(target)
              })()
            }}
          >
            保存模块修订
          </Button>,
        ]}
      >
        保存后返回聚合，或放弃本次模块修改。
      </Modal>
    </>
  )
}
