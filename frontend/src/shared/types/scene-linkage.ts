/**
 * 场景联动映射共享类型（2026-08-27，M5 数据域；与后端 twin-feature-scene-linkage 对齐）。
 * mapping 只做「来源 → 目标」匹配（source/target/route/priority/enabled）；命令生成属 M7 联动链路。
 */
import type { SceneInstanceMeshRef } from './scene-container'

export interface SceneLinkageSourceConfig {
  containerId?: string
  level?: string
  meshKey?: string
  modelId?: number
  metaModelId?: number
  semanticId?: string
}

export interface SceneLinkageTargetConfig {
  comboId?: string
  containerTemplateId?: string
  level?: string
  mode?: 'reuse' | 'create' | 'activate'
  /**
   * SL-REPAIR S4/S5：普通联动定位意图（映射保存；服务端 intentFor 投影到命令顶层）。
   * 形状 = { kind: 'subject' } | { kind: 'object' }（refs 由服务端生成）|
   * { kind: 'view'; viewId: string }。缺省/省略 = 按已匹配主体定位。
   */
  focusIntent?: { kind: 'subject' } | { kind: 'object' } | { kind: 'view'; viewId: string }
  /** SL-REPAIR S4 增量：导航目标（与插件侧 SceneLinkageTargetRule 同值面；此前管理面未注册） */
  targetTemplateId?: string
  targetSlotId?: string
  targetViewId?: string
  subjectFrom?: 'single' | 'segment' | 'component'
}

export interface SceneLinkageRouteConfig {
  display?: 'split' | 'page' | 'overlay'
  viewportGroupId?: string
  pageKey?: string
}

export interface SceneLinkageMappingRecord {
  id: string
  name: string
  source: SceneLinkageSourceConfig
  target: SceneLinkageTargetConfig
  route: SceneLinkageRouteConfig
  priority: number
  enabled: boolean
  createdAt: string
  updatedAt: string
}

/* =====================================================================
 * CLOSE-LK-02：前端联动闭环共享类型（2026-09-05）
 * 与 dsh-plugin/src/features/scene-linkage/{resolve,command}.ts 契约逐字对齐：
 *  - resolve 请求 = { event: SceneObjectIdentity, templates[], mountedSlots[] }
 *  - resolve 响应 = { outcome: 'command'|'ignored'|'error', command?, reason?, message? }
 * ===================================================================== */

/** 标准化主体（与 scene-container 的 SceneSubject 一位对齐；后端只读镜像同构） */
export type SceneSubjectKindLk = 'single' | 'segment' | 'component'

/**
 * 投影链的逐层诊断（`level` 闭集 = 三层格；文案由 P1 投影给出，消费侧只读）。
 *
 * ⚠️ **注册的放宽项**（线上数据可能带未知码 ⇒ 不归类、不猜测）：`code` 为 `string`
 * （P1 侧是闭集 `SubjectChainDiagnosticCode`）。这是本镜像相对 P1 的**唯一**字段级放宽，
 * 由同形守卫逐项登记（见下）。
 */
export interface ProjectedChainDiagnosticLk {
  level: SceneSubjectKindLk
  code: string
  message: string
}

/**
 * 被点目标的**祖先投影链**（P2 增量可选字段；旧服务端/旧客户端忽略即可）。
 * 层字段缺省即缺层（不写 null、不占位）。
 *
 * 权威形状 = `frontend/src/scene-runtime/container/subjectResolver.ts#ProjectedSubjectChain`
 * （P1 交付，commit 42894557）；本类型是**线上镜像**（shared/types 不得依赖 scene-runtime，
 * 与 `SceneObjectIdentity` ↔ 后端 `LinkSourceIdentity` 同款做法）。判据**不在此复制**。
 *
 * 与 P1 的字段集**逐字相同**（含 `assembly`，T7-F2 收口）；唯一放宽项 = `diagnostics` **可选**
 * （线上数据可能缺该字段 ⇒ 消费侧按「无诊断」处理，不伪造）。放宽项在同形守卫里显式登记，不静默。
 *
 * 同形守卫（T7-F2 收口）：`scene-runtime/linkage/__tests__/subjectChainMirrorShape.test.ts` 以
 * **编译期断言**双向校验（字段集相等 / 生产者方向可赋值 / 放宽项显式登记 + 归一化后反向可赋值），
 * 任一侧漂移即 `tsc` 红；插件侧镜像另由**跨包文本探针**对账（插件包无法 import 前端类型）。
 *
 * ⚠️ **层字段刻意写成行内字面量**（`{ kind: 'component'; id: string }` 等）：它们**就在**上述
 * 编译期断言面内（`_componentExact` / `_lineExact` / `_assemblyExact` + 字段集双向相等）。
 * **不得**为此另抽一个「层引用」别名——t19/F1：曾存在的 `ProjectedLayerRefLk`（零引用的死导出）
 * 放宽它 vitest 与根 `tsc` 均全绿 ⇒ 它是**守护面外**的类型重构入口，已删除；此类入口不应再出现。
 */
export interface SceneLinkageProjectedChain {
  component?: { kind: 'component'; id: string }
  segment?: { kind: 'segment'; id: string }
  single?: { kind: 'single'; id: string }
  /** 线层（正式层级；当前不接屏，仅诊断/扩展） */
  line?: { tagId: number; name: string }
  /** 对象节点（可选，仅展示；本批不产出——与 P1 同形保留） */
  assembly?: { id: number; code: string; name: string }
  /** 逐层诊断（**可选**：注册的放宽项，见上方说明） */
  diagnostics?: ProjectedChainDiagnosticLk[]
}

/** 点击事件的完整对象身份（LK-02 §4.1：不得只依赖 meshName——meshName 仅展示/legacy） */
export interface SceneObjectIdentity {
  eventId: string
  /** 联动链源头事件 id（防环；首次事件缺省 = eventId） */
  originEventId?: string
  occurredAt?: number
  interactionId?: string
  /** 源 slot / 模板 / 主体（宿主 runtime 快照注入） */
  sourceSlotId: string
  sourceTemplateId: string
  sourceSubject: { kind: SceneSubjectKindLk; id: string; parentIds?: string[] } | null
  /**
   * P2（2026-09-23）：被点目标的祖先投影链（**增量可选字段**）。
   * 服务端 `subjectFrom` 的唯一取值来源（取对应层；缺层 ⇒ 结构化 ignored）。
   */
  sourceTarget?: SceneLinkageProjectedChain
  containerId?: string
  /** 稳定命中身份（优先级自上而下；至少 meshKey） */
  meshKey?: string
  modelId?: number
  metaModelId?: number
  semanticId?: string
  /** legacy adapter 显式标记（服务端匹配用；前端仅透传） */
  legacy?: boolean
  /**
   * 选中颗粒度档位（2026-10-02 构件分屏颗粒度批二，**增量可选**）：点击侧从
   * pickStrategyStore 读出随事件携带；服务端据此决定落位收窄（object = 装配并集 /
   * mesh = 被点网格 / member·缺省 = 既有整成员明细语义）。旧服务端忽略该字段。
   */
  granularity?: 'object' | 'member' | 'mesh'
  /**
   * 被点网格的持久身份（批二，**增量可选**）：`nodePath` 为 MeshNode.nodePath 权威口径
   * （点击侧经 meshCanonicalPath 推导）；mesh 档落位收窄的唯一来源。
   */
  sourceMesh?: { modelId: number; nodePath: string }
}

/** 模板只读摘要（resolve 上下文；前端从布局/容器数据组装） */
export interface LkTemplateSummary {
  id: string
  enabled: boolean
  kind: 'full-line' | SceneSubjectKindLk
  views: Array<{ id: string; name?: string }>
  subjectScope?: { kinds?: SceneSubjectKindLk[]; ids?: string[] } | null
}

/** 目标 slot 挂载快照（resolve 上下文；前端从 SceneLayoutRuntime.snapshot() 组装） */
export interface LkMountedSlotSummary {
  slotId: string
  instance?: {
    templateId: string
    subject: { kind: SceneSubjectKindLk; id: string } | null
    viewId: string
  }
}

/** LK-01 resolve 请求体 */
export interface LinkageResolveRequest {
  event: SceneObjectIdentity
  templates: LkTemplateSummary[]
  mountedSlots: LkMountedSlotSummary[]
  /**
   * P2（2026-09-23）**逐格请求槽**：本次调用只解析该目标槽位（增量可选字段）。
   *
   * 为什么需要：本批响应仍是单命令单目标（复数化属 P3），一次点击要让多个格各自收窄
   * ⇒ 消费侧按格发起多次调用，每次声明「这次问的是哪一格」。声明后服务端把**导航**规则
   * 候选集收敛到该槽位（普通联动判定不变）；缺省 = 不按槽位收敛（既有语义）。
   */
  targetSlotId?: string
}

/**
 * 定位意图（SL-REPAIR S4；设计 §6.3 拟议最小形态；与插件侧 command.ts `LinkFocusIntent`
 * 同值面镜像）：普通联动 focus 的取景依据。object 意图 refs 由服务端从标准事件生成，
 * 目标格在实际图重新定位（不使用来源窗口 world 坐标）。旧命令无 focusIntent 键 ⇒
 * 兼容解释：有效显式视角沿用；未声明视角按已匹配主体取景；显式无效视角拒绝（不猜）。
 */
export type LinkFocusIntent =
  | { kind: 'subject' }
  | { kind: 'object'; refs: SceneInstanceMeshRef[] }
  | { kind: 'view'; viewId: string }

/** 统一联动命令（前端消费；与后端 command.ts 契约一致） */
export interface SceneLinkCommand {
  commandId: string
  sourceEventId: string
  originEventId: string
  interactionId?: string
  mappingId: string
  source: {
    slotId: string
    templateId: string
    subject: { kind: string; id: string } | null
  }
  target: {
    slotId: string
    templateId: string
    viewId?: string
    subject: { kind: string; id: string } | null
    /**
     * 实例级精确显示范围（2026-10-02 颗粒度批二，**增量可选**，仅导航 open 命令携带）：
     * 消费侧（controller）组装实例规格时透传给 `SceneContainerInstanceSpec.meshRefs`；
     * 旧客户端忽略即退化为既有主体收窄语义。
     * SL-REPAIR S3 起：refs 生成按目标主体限定（single/segment 不附来源颗粒度 refs）。
     */
    meshRefs?: SceneInstanceMeshRef[]
    /**
     * SL-REPAIR S3 增量可选（设计 §4.3.3）：逐目标显示范围事实。导航命令恒携带；
     * 页面/回执据此呈现实际范围与降级原因，不以「有无 meshRefs」推断范围。
     */
    displayScope?: {
      requestedGranularity?: 'object' | 'member' | 'mesh'
      effectiveKind: 'subject' | 'object' | 'member' | 'mesh' | 'compatibility'
      degraded: boolean
      code?: string
      reason: string
    }
  }
  action: 'highlight' | 'focus' | 'sync-camera' | 'open'
  display: 'split' | 'page' | 'overlay'
  mode: 'create' | 'activate' | 'reuse'
  comboId?: string
  /** SL-REPAIR S4 增量可选：普通联动 focus 的定位意图（旧命令无该键 ⇒ 兼容解释，见类型注释） */
  focusIntent?: LinkFocusIntent
}

/** LK-01 resolve 响应（结构化失败隔离；不修改任何持久状态）
 *
 * P2 边界（2026-09-23）：**形状不变** —— 仍是单命令单目标（`command | ignored | error`）；
 * 本批不改成复数、不新增目标数组（复数化属 P3）。仅 ignored 的 `reason` 闭集增一项
 * `subject-layer-missing`（规则命中但投影链缺该层；可分辨于 `no-rule-matched`）。
 *
 * P3 边界（2026-09-23，跨窗口与多目标扇出；设计 §5.2「P3 才可复数化」/ §6 批二）：
 * 复数化走**增量可选字段**（`commands` / `targets`），只在**结果集 ≥2** 时出现：
 *  - `command` 恒为 `commands[0]`（旧客户端只读 `command`，行为逐字节不变）；
 *  - `commands` = 本批次**全部**命令（每目标一条）；
 *  - `targets` = 逐目标结论（含失败目标的可分辨诊断；`defensive-patterns`「正交结果独立上报」）。
 * **不做版本化**：路径/方法/入参未变，旧服务端不返回这两个键时新客户端按 `commands ?? [command]`
 * 退化为单命令（见 `frontend/src/scene-runtime/linkage/controller.ts`）。
 */

/** ignored 原因闭集（与 `dsh-plugin/.../resolve.ts` 的 `LinkageIgnoreReason` 一位对齐） */
export type LinkageIgnoreReason =
  | 'no-rule-matched'
  | 'rule-disabled'
  | 'target-not-mounted'
  | 'subject-mismatch'
  | 'duplicate'
  | 'loop-blocked'
  /** P2：导航规则的 `subjectFrom` 层不在 `event.sourceTarget` 上（缺层即不动，不猜、不回退） */
  | 'subject-layer-missing'
  /** SL-REPAIR S3：构件 mesh 档缺可唯一定位的稳定身份 ⇒ 拒绝该目标（不静默按主体扩大） */
  | 'mesh-identity-missing'
  | 'assembly-reference-invalid'

/** P3：逐目标结论（扇出批次的独立上报单元；失败隔离的读数） */
export interface LinkageTargetResult {
  /** 该目标命中的映射 id */
  mappingId: string
  /** 映射分类 */
  kind: 'ordinary' | 'navigation'
  outcome: 'command' | 'ignored' | 'error'
  /** `command`：目标槽位 id */
  targetSlotId?: string
  /** `command`：该目标的命令 */
  command?: SceneLinkCommand
  /** `ignored`：原因（闭集，与顶层 `reason` 同词表） */
  reason?: LinkageIgnoreReason
  /** `error`：文案（与顶层 `message` 同口径） */
  message?: string
}

export type LinkageResolveResponse =
  | {
      outcome: 'command'
      command: SceneLinkCommand
      /** P3 增量可选：扇出批次的全部命令（`command` = 首条；旧服务端不返回） */
      commands?: SceneLinkCommand[]
      /** P3 增量可选：逐目标结论（结果集 ≥2 时给出） */
      targets?: LinkageTargetResult[]
    }
  | {
      outcome: 'ignored'
      reason: LinkageIgnoreReason
      mappingId?: string
      /** SL-REPAIR S7 增量可选：拒绝的中文文案（与插件侧 LinkageResolution 同步） */
      message?: string
      /** P3 增量可选：逐目标结论 */
      targets?: LinkageTargetResult[]
    }
  | {
      outcome: 'error'
      message: string
      mappingId?: string
      /** P3 增量可选：逐目标结论 */
      targets?: LinkageTargetResult[]
    }
