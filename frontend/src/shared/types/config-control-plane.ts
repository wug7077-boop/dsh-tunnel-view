/**
 * 配置收敛工作台 —— 控制面**读/写契约**的前端镜像（`W-8`）。
 *
 * 契约来源（服务端单一权威，本文件只做**字段级镜像**，不新增语义、不改判）：
 * - `dsh-plugin/src/infra/config-snapshot/control-plane/tools.ts`（8 个 `tw_config_*` 的
 *   `parameters` 入参与 `output.schema` 出参 DSL，逐字段对应）；
 * - `dsh-plugin/src/infra/config-snapshot/control-plane/types.ts`（`CONFIG_SCOPE_TYPES` /
 *   `CONFIG_FIELD_SOURCES` / `CONFIG_TARGET_IDENTITY` / `ConfigDiagnostic`）；
 * - HTTP 投影：`control-plane/rest.ts`（8 条路由与工具**同一份定义**，返回值等值 ⇒ 本文件
 *   同时是工具面与 HTTP 面的类型）。
 *
 * ⚠️ 四条**不得违反**的镜像纪律：
 * 1. `writeScopes` / `mergeMode` / `precedence` / `targetIdentity` 的取值**只来自服务端 catalog**，
 *    前端**禁止**按读面 `scopes` 推断写面（`G-1`：读面 5 粒度 ≠ 可写粒度）；
 * 2. `mergeMode: null` = **未声明**（不臆测 `replace`）；`precedence.kind` = `'field-source'`
 *    是**判别码**，与「规则级 priority」**不是同一件事**（`W-4`：判别码进值）；
 * 3. Mesh 目标身份 = `modelId + nodePath`（`MeshNode` 唯一键），**禁止** `modelVersionId`、
 *    **禁止** `meshName` 当唯一引用（`INV-09` + M2 真相源）；
 * 4. **静态能力 ≠ 本次结论**（`F-5` 起）：`effectiveCapable` / `rollbackCapable` 在 catalog 与 `get`
 *    两个读面**同字段同源**，都只表示**域静态能力**（服务端 `capabilityOf(domain)` 逐字透传，
 *    `tools.ts:1069-1071`），**不是**「本次调用结论」；「**本次**是否可判定」只由 `get` 的
 *    `effective` 值 + `code` + `diagnostics[]` 表达 ⇒ 两者两态并存，**不得混读**
 *    （旧注释曾把 `get` 侧的 `effectiveCapable` 写成「本次调用结论」，是两态被混读的根源）。
 */

/** 作用域/目标**粒度**闭集（同源 `types.ts:CONFIG_SCOPE_TYPES`） */
export const CONFIG_SCOPE_TYPES = ['template', 'container', 'model', 'meshGroup', 'mesh'] as const
export type ConfigScopeType = (typeof CONFIG_SCOPE_TYPES)[number]

/** 字段级来源闭集（同源 `types.ts:CONFIG_FIELD_SOURCES`，宽 → 窄） */
export const CONFIG_FIELD_SOURCES = [
  'default',
  'global',
  'template',
  'container',
  'model',
  'meshGroup',
  'mesh',
] as const
export type ConfigFieldSource = (typeof CONFIG_FIELD_SOURCES)[number]

/** 诊断严重度（三档） */
export type ConfigSeverity = 'info' | 'warn' | 'high'

/** 合并方式；`null` = **未声明**（前端必须显示「未声明」，不得按 replace 猜） */
export type ConfigMergeMode = 'replace' | 'deep-merge'

/** 应用方式（`broadcast` = 域事件广播；`refetch` = 客户端失效重取） */
export type ConfigApplyMode = 'broadcast' | 'refetch'

/** 目标身份（`INV-09`）：`{ modelId, nodePath }`，modelId 是**模型身份**（不是版本） */
export interface ConfigTarget {
  modelId: number
  nodePath: string
}

/**
 * 作用域（`{type, id}`；`id` 可空）。
 *
 * ⚠️ `id` 的**收窄语义**（`F-5b` / R-F5-1，读面冻结口径）：对**模板粒度**的 `tw_config_get`，
 * `id`（HTTP `?scopeId=`）就是从场景容器视角**收窄**投影选择集的键 —— 值 = **场景容器 id**
 * （与域规则归属键 `owner.templateId` 同键空间），命中 ⇒ 只取该模板下的启用规则；未给且模板级
 * 规则横跨多个模板 ⇒ 如实判「不可判定」（`CONFIG_EFFECTIVE_UNAVAILABLE` + `effective:null` +
 * `desired` 照常），**不**模糊匹配、**不**回退到「唯一/第一个模板」。
 * `id` **不代表**新的一层优先级（template / global 规则本就不看 `scope.id`）⇒ 读面回显的
 * `scope.id` 只说明「本次按哪个容器收窄」，不改变分层语义。
 */
export interface ConfigScope {
  type: ConfigScopeType
  id: string | null
}

/** 诊断对象（8 个工具共用同一形状） */
export interface ConfigDiagnostic {
  code: string
  message: string
  severity?: ConfigSeverity
  domain?: string
  target?: ConfigTarget | null
}

/** 装配期/契约类错误的结构化面（`O-3`；非错误时为 `null`） */
export interface ConfigStructuredError {
  name: string
  code: string
  detail?: unknown
}

/**
 * 规范值外壳（`§3.0` 第 5 条）：`ok:false` **只**用于请求级拒绝
 * （参数 / 能力 / 门禁 / 冲突），不是基础设施故障。
 *
 * ⚠️ 结果字段**一律可选**：`reject()` 路径只带信封三字段 + `error`/`diagnostics`
 * （`t102`/F2-F3 收口）⇒ 前端必须先看 `ok` 再读结果字段。
 */
export interface ConfigEnvelope {
  ok: boolean
  code: string
  message: string
  error?: ConfigStructuredError | null
  diagnostics?: ConfigDiagnostic[]
}

/* ───────────────────────────── catalog（读） ───────────────────────────── */

/** 字段级优先级声明（`precedence`；`kind` 是判别码，区别于规则级 priority） */
export interface ConfigPrecedenceDeclaration {
  /** 宽 → 窄；**index 越大越优先** */
  order: readonly ConfigFieldSource[]
  kind: 'field-source'
}

/** 目标身份键要求（选择器生成目标时必须遵守；与 Prisma 唯一约束逐条对应） */
export interface ConfigTargetIdentity {
  mesh: string
  meshGroup: string
  model: string
}

/** 逐域能力条目（`tw_config_catalog_list` 的 `domains[]`） */
export interface ConfigCatalogEntry {
  domain: string
  /** 该域的**读**作用域集合（读面不分作用域；**不可**据此放行写面） */
  scopes: readonly ConfigScopeType[]
  /** 该域的**写**作用域集合（未声明 = 不支持；请求该粒度 ⇒ 显式拒绝） */
  writeScopes: readonly ConfigScopeType[]
  /** `null` = 未声明 */
  mergeMode: ConfigMergeMode | null
  precedence: ConfigPrecedenceDeclaration
  targetIdentity: ConfigTargetIdentity
  applyMode: ConfigApplyMode
  dependsOn: readonly string[]
  /** 读时注入的当前 envelope revision（未接线时为 `null`） */
  envelopeRevision: number | null
  /**
   * 域**静态能力**：该域**能否算 effective**。
   *
   * 判据（服务端 `types.ts:259-278`，`F-5`/B 方案起）：`true` ⟺ 该域适配器**声明并实现**了域词汇
   * 投影钩子 `ConfigDomainAdapter.projectRules`（域词汇 `owner:{templateId}` / `containerId`
   * ⇒ 模板级分层规则；无投影语义的域（单例值 / 记录行）恒 `false`）。
   *
   * `false` = **该域不支持**生效值投影（没有投影钩子 ⇒ 库内规则仍是域词汇形状，不是分层 `scope`）
   * ——**语义不是「没有配置」**（`desired` 照常返回；`types.ts:271-276`）。
   *
   * ⚠️ 这是**静态能力声明**（与 `ConfigGetResult.effectiveCapable` 同一字段、同一来源，
   * 服务端逐域透传：`tools.ts:730-732`）：它**不**表示「本次一定有值/一定可判定」。
   * 「本次是否可判定」由 `get` 的 `effective` 值（+ `fieldSources`）、`code`
   * （如 `CONFIG_EFFECTIVE_UNAVAILABLE`）与 `diagnostics[]` 表达（`tools.ts:836-847`）
   * ⇒ 两者**两态并存、不得混读**：能力 `true` 也可能本次不可判定（投影后无规则 / 域词汇不可投影）；
   * 两态不同向时以**本次结论**为准。
   */
  effectiveCapable: boolean
  /**
   * 域**静态能力**：该域能否**按快照回放**（回滚门禁判据，服务端 `types.ts:244-258`）。
   *
   * 判据 = 该域能给出**明确的写动作载荷**：快照载荷本就是写面入参形状（10 个 envelope 域的原样回放），
   * 或适配器实现了 `replay()` 把读面形状折算为写动作序列（3 个回填域）。
   *
   * `false` ⇒ 回滚请求被服务端**显式拒绝**（`CONFIG_ROLLBACK_UNSUPPORTED` ⇒ HTTP 400，零落库/零广播）
   * ⇒ 工作台**不得**提供必然失败的回滚按钮。
   */
  rollbackCapable: boolean
  /** P0 是否已接入控制面（`false` = 显式未接入，非静默） */
  supported: boolean
  unsupportedReason: string | null
}

export interface ConfigCatalogResult extends ConfigEnvelope {
  domains: ConfigCatalogEntry[]
}

/* ───────────────────────────── get（读） ───────────────────────────── */

/** 逐字段来源（effective resolver 的落点） */
export interface ConfigFieldSourceRef {
  path: string
  /**
   * 字段取值来源层（宽 → 窄 = `CONFIG_FIELD_SOURCES` 的下标，越窄越优先）。
   *
   * ⚠️ `'default'` = **域级默认值层**（`F-5b` / R-F5-3）：它是该域自身的回退语义（最宽层），
   * **不是**任何规则命中 —— 此时 `rule` 恒为 `null`。来源展示必须与规则层（如
   * `'template'` + 域规则 id）**可区分**，不得合并成同一行、也不得把 `rule:null` 读成
   * 「读面缺规则标识」。
   */
  source: ConfigFieldSource
  /** 命中规则标识（服务端给不出时为 `null`；域级默认值层**结构性**为 `null`，见上） */
  rule: string | null
}

export interface ConfigEffectiveView {
  value: unknown
  effectiveHash: string
  fieldSources: ConfigFieldSourceRef[]
}

export interface ConfigDesiredView {
  revision: number | null
  schemaVersion: number | null
  value: unknown
}

export interface ConfigGetResult extends ConfigEnvelope {
  domain: string
  scope: ConfigScope
  target: ConfigTarget | null
  desired: ConfigDesiredView
  /**
   * `null` = **本次生效值不可判定**（服务端 `ok:true` + 码 `CONFIG_EFFECTIVE_UNAVAILABLE` +
   * 该码诊断；`tools.ts:836-847`）——语义是「不可判定」，**不是**「没有配置」
   * （`desired` 仍照常返回）。
   *
   * 可达原因（`F-5` 起 `tools.ts` 的 effective 段逐条；`F-5b` 起**收窄与域级默认**并入同一份
   * 判定顺序 S1~S7）：
   * ① 该域静态能力 `effectiveCapable=false`（未声明投影钩子 `projectRules`）；
   * ② 空/缺/非数组 `rules`（含「合法清空规则」）**且**无域级默认值层；
   * ③ 域词汇**不可投影**（`projectRules` 拒绝），含三类新可达事实：给 `scopeId` 但**未命中**
   *    （该域在该模板下没有任何规则）、命中但该模板规则**全部 `enabled:false`**、
   *    模板级规则全部 `enabled:false`；以及既有的 `subject` 越期 / 归属键重复 / 载荷不可映射 /
   *    未给 `scopeId` 且多模板（多模板是**收窄缺失**，即使该域有域级默认值也**不**给默认值）；
   * ④ 投影后无可解析规则（兜底分支；原因分句与 ③ 同源，不把「未命中」说成「全部停用」）；
   * ⑤ 无投影钩子的域返回非分层 `rules` 形状。
   *
   * ⚠️ **原因文案一律以读面诊断原文为准**：页面只转述（诊断码 `CONFIG_EFFECTIVE_UNAVAILABLE` +
   * `diagnostics[].message`），**不得**在前端另写一套「为什么不可判定」的推断；
   * 上述「未命中 / 全部停用」分句是服务端 `F-5b` 起对**新可达事实**的精确表述。
   */
  effective: ConfigEffectiveView | null
  /**
   * **与 `catalog` 同源的静态域能力**（服务端 `capabilityOf(domain).effectiveCapable` 逐字透传：
   * `tools.ts:1069-1070`；与 `ConfigCatalogEntry.effectiveCapable` 同一字段、同一来源，
   * 判据见 `types.ts:259-278`）。
   *
   * ⚠️ **不是「本次调用结论」**（旧注释曾如此表述 ⇒ 是「两态」被混读的根源）：「**本次**是否可判定」
   * 由本结果的 `effective` 值、`code`（`CONFIG_EFFECTIVE_UNAVAILABLE` 等）与 `diagnostics[]`
   * 表达 ⇒ 能力字段与本次结论**两态并存、不得混读**（能力 `true` 也可能本次不可判定）；
   * 两态不同向时以**本次结论**为准。两者都**不得**读成「没有配置」。
   */
  effectiveCapable: boolean
  /**
   * **与 `catalog` 同源的静态域能力**：该域能否按快照回放（服务端 `capabilityOf(domain)
   * .rollbackCapable` 逐字透传：`tools.ts:1071`）——**不是**本次调用结论（同上一字段的纪律）。
   *
   * `false` ⇒ 回滚被服务端显式拒绝（`CONFIG_ROLLBACK_UNSUPPORTED` ⇒ HTTP 400，零落库/零广播）。
   */
  rollbackCapable: boolean
}

/* ───────────────────────────── validate（无状态） ───────────────────────────── */

export type ConfigValidationLayer = 'schema' | 'semantic' | 'runtime'
export type ConfigValidateVerdict = 'valid' | 'warning' | 'invalid' | 'deferred'

export interface ConfigValidateIssue {
  layer: ConfigValidationLayer
  path?: string | null
  code: string
  message: string
}

export interface ConfigValidateDeferred {
  layer: ConfigValidationLayer
  reason: string
}

export interface ConfigValidateResult extends ConfigEnvelope {
  verdict: ConfigValidateVerdict
  errors: ConfigValidateIssue[]
  warnings: ConfigValidateIssue[]
  deferred: ConfigValidateDeferred[]
}

/* ───────────────────────────── diff（无状态） ───────────────────────────── */

export interface ConfigDiffChange {
  path: string
  kind: 'add' | 'remove' | 'change'
  before?: unknown
  after?: unknown
}

export interface ConfigDiffSummary {
  added?: number
  removed?: number
  changed?: number
}

export interface ConfigDiffRisk {
  code: string
  level: ConfigSeverity
  message: string
}

export interface ConfigDiffResult extends ConfigEnvelope {
  baseRevision: number | null
  changed: ConfigDiffChange[]
  summary: ConfigDiffSummary
  risks: ConfigDiffRisk[]
  effectiveHashPreview: string | null
}

/* ───────────────────────────── publish / rollback（写） ───────────────────────────── */

export type ConfigPublishStatus = 'published' | 'broadcasted' | 'rejected'

/** 发布结果（含「已提交但未广播」的部分成功结构化事实） */
export interface ConfigPublishResult extends ConfigEnvelope {
  domain?: string
  scope?: ConfigScope
  /** 客户端 ACK 以既有 `commandId` 回传同一 id（缺省 `null` = 本轮不可知） */
  requestId: string | null
  revision: number | null
  effectiveHash: string | null
  status: ConfigPublishStatus
  snapshotVersion: number | null
  expectedRevision: number | null
  /** 仅冲突时非空 */
  currentRevision: number | null
  /** 发布前 revision（并发判定基线） */
  baseRevision: number | null
  /** 写入是否已提交（广播失败时仍为 `true` ⇒ 与「未提交」可区分） */
  writeCommitted?: boolean
  broadcastStatus?: 'sent' | 'skipped'
  commitEvidence?: string
  retry?: { idempotencyKey: string; maxAttempts: number }
}

export interface ConfigRollbackResult extends ConfigEnvelope {
  /** `rollbackFrom.revision` = **回滚前**的 revision */
  rollbackFrom: {
    snapshotVersion: number
    createdAt: string | null
    operator: string | null
    note: string | null
    revision: number | null
  } | null
  /** 回滚生成的**新** revision（历史不被篡改） */
  revision: number | null
  effectiveHash: string | null
  requestId: string | null
  status: ConfigPublishStatus
  retry?: { idempotencyKey: string; maxAttempts: number }
}

/* ───────────────────────────── apply-status（读） ───────────────────────────── */

export type ConfigAppliedStatus =
  'published' | 'broadcasted' | 'applying' | 'applied' | 'failed' | 'drifted' | 'unknown'

export interface ConfigClientAck {
  clientId: string
  role: 'screen' | 'admin' | 'unknown'
  status: 'applying' | 'applied' | 'failed'
  appliedRevision: number | null
  appliedHash: string | null
  code: string | null
  error: string | null
  at: string
}

export interface ConfigApplyStatusEntry {
  domain: string
  scope: ConfigScope
  target: ConfigTarget | null
  status: ConfigAppliedStatus
  desiredRevision: number | null
  appliedRevision: number | null
  effectiveHash: string | null
  appliedHash: string | null
  requestId: string | null
  attempts?: number
  publishedAt: string | null
  broadcastedAt: string | null
  /** 仅 `includeClients=true` 时非空 */
  clients: ConfigClientAck[] | null
  lastError: string | null
  updatedAt: string
}

export interface ConfigApplyStatusResult extends ConfigEnvelope {
  entries: ConfigApplyStatusEntry[]
}

/* ───────────────────────────── drift-check（读） ───────────────────────────── */

export type ConfigDriftKind =
  'revision-mismatch' | 'hash-mismatch' | 'no-ack' | 'apply-failed' | 'capability-missing'

export interface ConfigDriftFinding {
  domain: string
  scope: ConfigScope
  target: ConfigTarget | null
  kind: ConfigDriftKind
  severity: ConfigSeverity
  desiredRevision: number | null
  appliedRevision: number | null
  effectiveHash: string | null
  appliedHash: string | null
  message: string
}

export interface ConfigDriftResult extends ConfigEnvelope {
  findings: ConfigDriftFinding[]
  summary: { consistent?: number; drifted?: number; unknown?: number; failed?: number }
}

/* ───────────────────────────── HTTP 投影与错误面 ───────────────────────────── */

/**
 * 控制面 HTTP 路由（与 `control-plane/rest.ts:CONFIG_HTTP_ROUTE_TABLE` 逐条对应）。
 *
 * ⚠️ 值为 `apiClient.baseURL`（DSH 托管构建 = `/twin/api`）下的**相对**路径；服务端根为
 * `/twin/api/config/*`。本表是**前端侧唯一**路由清单（不散落在调用点）。
 */
export const CONFIG_CONTROL_PLANE_ROUTES = {
  catalogList: '/config/catalog-list',
  get: '/config/get',
  validate: '/config/validate',
  diff: '/config/diff',
  publish: '/config/publish',
  applyStatus: '/config/apply-status',
  rollback: '/config/rollback',
  driftCheck: '/config/drift-check',
} as const

/**
 * 请求失败面（**前端侧归一**，不新增服务端语义）。
 *
 * - `details` = 服务端随错误信封 `details` 原样带回的**规范值**（`RestError.details`：
 *   `{ok:false, code, message, diagnostics, error}`）——`code` / `diagnostics` 一律取自它；
 * - `transport: true` = **未拿到服务端规范值**（网络/断连/无响应体）⇒ 上游必须显示
 *   「原因未知/网络不可达」，**不得**伪造成某个配置错误码；
 * - `writeFaceAbsent: true` = 写路由未注册（HTTP 404）——服务端读面正常但
 *   `enableWriteRoutes=false`（与工具面 `enableWriteTools` 同一配置项）⇒ 本页只读。
 */
export interface ConfigControlPlaneFailure {
  httpStatus: number | null
  code: string | null
  message: string
  diagnostics: ConfigDiagnostic[]
  details: ConfigEnvelope | null
  transport: boolean
  writeFaceAbsent: boolean
}

/** revision 冲突的规范码（服务端 `CONFIG_REVISION_CONFLICT` ⇒ HTTP 409） */
export const CONFIG_REVISION_CONFLICT = 'CONFIG_REVISION_CONFLICT'
/** 同级规则冲突（effective/发布请求级拒绝；UI 必须**阻止发布**） */
export const CONFIG_RULE_CONFLICT = 'CONFIG_RULE_CONFLICT'
/** 目标引用失效（读成功但该项不可判定 ⇒ 必须出可见诊断） */
export const CONFIG_STALE_TARGET = 'CONFIG_STALE_TARGET'
/** 生效值不可判定（**本次**数据形状不可判定；**不是**「没有配置」）——可达原因见 `ConfigGetResult.effective` */
export const CONFIG_EFFECTIVE_UNAVAILABLE = 'CONFIG_EFFECTIVE_UNAVAILABLE'
/** 该域不支持按快照回放（读面 `rollbackCapable=false` ⇒ 回滚被显式拒绝，HTTP 400） */
export const CONFIG_ROLLBACK_UNSUPPORTED = 'CONFIG_ROLLBACK_UNSUPPORTED'
/** 校验未通过（`verdict=invalid`） */
export const CONFIG_VALIDATION_INVALID = 'CONFIG_VALIDATION_INVALID'
/**
 * 某层未判定（显式 deferred，**不得**读成「通过」）。
 *
 * ⚠️ 该码是 `diagnostics[].code`（**诊断码**），**不在**请求级 `CONFIG_CODES` 闭集内
 * （`types.ts:16-67` 无此成员）⇒ 它表达「有层没有判定」，不可当作信封级 `code` 判别
 * （服务端出处：`resolver.ts:389-393` 的 `STALE_TARGET_UNCHECKED_DIAGNOSTIC_CODE` + `tools.ts:620-628` 的 F4 兜底）。
 */
export const CONFIG_VALIDATION_DEFERRED = 'CONFIG_VALIDATION_DEFERRED'
/** 无 ACK 基线 ⇒ 状态只能报 unknown（不虚报 applied） */
export const CONFIG_APPLY_STATUS_UNKNOWN = 'CONFIG_APPLY_STATUS_UNKNOWN'
/** 缺 ACK 基线（漂移不可判定） */
export const CONFIG_DRIFT_NO_ACK = 'CONFIG_DRIFT_NO_ACK'
/** 域未接入控制面 */
export const CONFIG_DOMAIN_NOT_WIRED = 'CONFIG_DOMAIN_NOT_WIRED'
/** 域不在能力注册表内 */
export const CONFIG_DOMAIN_UNKNOWN = 'CONFIG_DOMAIN_UNKNOWN'
/** 请求的写粒度未声明（能力矩阵外 ⇒ 显式拒绝，不静默忽略） */
export const CONFIG_TARGET_UNSUPPORTED = 'CONFIG_TARGET_UNSUPPORTED'
/** 已提交但广播出口失败（部分成功；`writeCommitted=true` + `broadcastStatus='skipped'`） */
export const CONFIG_APPLY_FAILED = 'CONFIG_APPLY_FAILED'

/**
 * 控制面**自有**元数据键（同源 `types.ts:CONFIG_CONTROL_METADATA_KEYS`）。
 *
 * 语义：payload 里出现这些键 ⇒ 服务端**不校验**其值（由控制面拥有）。
 * 前端据此在「原始覆盖 / 期望配置」视图里把控制面字段与**领域字段**分开显示，
 * 并在编辑时把它们显式标注为「控制面字段（不在领域表单内）」——不默默编辑它们。
 */
export const CONFIG_CONTROL_METADATA_KEYS = [
  'schemaVersion',
  'revision',
  'legacySnapshot',
  'scope',
  'target',
  'provenance',
  'metadata',
] as const
export type ConfigMetadataKey = (typeof CONFIG_CONTROL_METADATA_KEYS)[number]
