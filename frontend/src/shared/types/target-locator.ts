/**
 * target-locator 读面 **DTO 结构镜像**（`ai-focus-01` `I-03`，管理端消费面）。
 *
 * 权威 = 服务端 `dsh-plugin/src/features/target-locator/types.ts`（`PL-01`–`PL-06` 冻结面）；
 * 本文件**只镜像形状**，因此：
 * - **不含**任何定位/里程/段名算法，也不含标定或段名解析规则（`INV-02`/`INV-03`；前端零自算）；
 * - **不含**第二套 `worldPosition` 推导：坐标/里程/取景值一律是服务端下发字段，前端只读展示；
 * - 运行期形状校验的**唯一实现**在 `@shared/api/target-locator.ts`（类型面 + 校验面成对，不得第二处）。
 *
 * 口径锚点（与设计一致，改动须先改设计）：
 * - `worldPosition` = 场景世界空间的**锚点**坐标（设计 §5.1.1②；不含 `model-transform`、不含
 *   实例矩阵；段/构件路径含弯曲层，且只经既有出口）；
 * - `sources` 顺序 = `kind` 固定序 → `ref` 字典序（§5.1⑤），逐值可复现；
 * - 导出 12 列固定列序（`PL-06`；CSV 与 JSON 同序），空值 = 空字段。
 */

/**
 * 目标种类（`PL-01` 闭集；首版不含别名，`D-05`）。
 *
 * `mesh`（`I-03`/`C2` 授权契约变更）＝ MeshNode 档；追加在 `KIND_ORDER` **末尾** ⇒ 既有四 kind
 * 相对序与排序结果逐值不变。
 *
 * ⚠️ **`mesh` 是「显式才返回」的档**（性能修复 `a207c6d5` 起）：检索/导出的 `kind` **缺省（= 全部）**
 * 或其它取值都**不会**带出网格候选——全域扫描不逐模型扇出网格读面（否则单次全域读 = 3240 次
 * `list(modelId)`、≈11500 行物化）。**发现网格必须显式传 `kind='mesh'`**；其稳定 id 形态为
 * `mesh:<modelId>:<nodePath>`（= MeshNode 业务键，可直接回填 `TargetRef.id`）。
 * 本口径**不改 `kind` 闭集**（设备档已于 2026-09-22 用户裁定硬删、`member` 已显式化 ⇒ 现为**五值**）、
 * 不改响应结构。
 *
 * ⚠️ `member`（`§P2`）= **成员明细（实例标签）**：场景化身（挂段/组标签下、带参考点、负责渲染），
 * 解析 = 该标签名下模型网格世界并集中心；**非「业务成员」**（`AssemblyMember`，业务组成、无坐标、
 * 不直接渲染）。`kind` 缺省（= 全部）时成员明细按最具体档归类为 `member`（同一 id 只出现一次）。
 */
export type TargetKind = 'space' | 'segment' | 'mileage' | 'mesh' | 'member'

/** 稳定目标引用（只接受稳定 id；**不得携带可直接执行的坐标**） */
export interface TargetRef {
  kind: TargetKind
  /** space/segment/member = 标签 id；mileage = 桩号；**mesh = `mesh:<modelId>:<nodePath>`** */
  id: string | number
  /** 收敛域：线标签 id（消歧顺序①，与请求同级时先生效） */
  lineTagId?: number
}

/** 候选（`score` 只反映匹配阶段：精确 3 / 前缀 2 / 受限子串 1；排序由服务端给出） */
export interface TargetCandidate {
  kind: TargetKind
  /** 稳定 id（服务端口径：标签 = `tag:<id>`；网格 = `mesh:<modelId>:<nodePath>`） */
  id: string
  displayName: string
  /**
   * **显式裸段名**（服务端读面字段，`I-02c`；与后端 `TargetCandidate.segmentName` 同形同义）。
   *
   * `focus-segment.segmentName` 必须取本字段：桩号命中段的 `displayName` 带「（K桩号）」展示后缀
   * ⇒ **不得**裁剪/正则改写它当段名（那是第二套段名解析）；非段候选（非段空间标签/网格）⇒ `null`。
   */
  segmentName: string | null
  path: string
  line: string | null
  lineTagId: number | null
  /** 候选归属标签 id（收敛域判定用；不可判定 ⇒ null） */
  tagId: number | null
  /**
   * 标签**组织种类**（服务端 `Tag.nodeKind` 只读透传，`I-01`/t34）：**仅标签身份候选**
   * （`kind='space'`/`'segment'`/`'member'`）给出（`object` / `space` / `group`）；未标注标签与桩号/网格候选
   * ⇒ **键缺席**（不是 `null`）。
   *
   * `kind` 闭集**不变**（对象仍走 `kind='space'`）：本字段只作**加注**，不参与匹配与排序。
   */
  nodeKind?: string
  /** mesh 档身份字段（服务端 `I-04` 起填充）：所属模型 id；**仅 `kind='mesh'` 候选给出**（否则键缺席） */
  modelId?: number
  /** mesh 档业务键 `nodePath`（canonical 路径）；**仅 `kind='mesh'` 候选给出**（否则键缺席） */
  nodePath?: string
  score: number
}

/** 诊断码（闭集 8 码；设备档硬删时其安装点歧义码一并退役 ⇒ 漂移即抛错，不静默吞掉新码） */
export type TargetDiagnosticCode =
  | 'target-not-found'
  | 'target-ambiguous'
  | 'target-no-position'
  | 'target-mileage-unavailable'
  | 'target-out-of-container'
  | 'target-stale-resolution'
  | 'target-invalid-expression'
  | 'target-resolution-unavailable'

/** 结构化诊断（`PL-05`）：必带 `code`/`message`/`focused=false`；`focused=false` 即「未落位」 */
export interface TargetDiagnostic {
  code: TargetDiagnosticCode
  message: string
  focused: false
  /** `target-ambiguous` 的全部同级候选（收窄后，服务端稳定排序） */
  candidates?: TargetCandidate[]
  /** 附加定位/装配事实（如冲突计数、装配 id），供人工核对 */
  detail?: Record<string, string | number | boolean | null>
}

/** 里程区间（只读下发值；`source`/`revision` 来自既有里程读面） */
export interface MileageProjection {
  start: number
  end: number
  mid: number
  source: string
  revision: string
}

/** 来源种类（§5.1⑤ 固定序） */
export type ProjectionSourceKind =
  'positioning' | 'assembly-mapping' | 'bend' | 'mileage' | 'container'

/** 结构化来源（`revision` 不可得 ⇒ `null`，不得用当前时间伪造） */
export interface ProjectionSource {
  kind: ProjectionSourceKind
  ref: string
  revision: string | null
}

/** 取景规则值面（§5.2 / `D-04`）：本包只读展示，**调用方无权改取景值** */
export interface FocusRuleProjection {
  distance: number
  /**
   * 距离来源（`I-03` 起含 `size-rule`）：容器 override / 目标类型规则 / 代码缺省 / **尺寸规则**。
   * `size-rule` 由 `I-06` 才产出（本批只开值面闭集）。
   */
  distanceSource: 'container-override' | 'type-rule' | 'default' | 'size-rule'
  forwardOffset: number
  lift: number
  /**
   * 正视/纵深分界（米；`I-01` 增量，设计 §4.1/§4.3）：`distance < 本值` ⇒ 出帧走**正视**；
   * 值面来源 = 服务端 `Config.focus.directViewThreshold` 或容器 `definition.focus` 覆盖。
   *
   * ⚠️ **本镜像取可选**（服务端权威类型该键**必填且恒给出**）：前端存在**不在本卡 inScope** 的既有夹具
   * （`frontend/src/admin/domains/control-panel/__tests__/**` 两个文件按本类型标注且无该键，禁改）
   * ⇒ 取可选以保持其编译与运行不破；与 `TargetLocationProjection.anchorKind` 同款处置。
   * `INV-07`：新增键为**增量**，旧客户端忽略即可。
   */
  directViewThreshold?: number
  /** 正视分支最小站位（米；`I-01` 增量，`INV-02`）= 站位下界 `max(distance, 本值)`；取值理由同上 */
  minStandoff?: number
  up: [number, number, number]
}

/** 位置投影（`PL-04` + §5.1.1② 口径；不可解析 ⇒ `null`，**不补零**） */
export interface TargetLocationProjection {
  /**
   * 锚点性质（`I-03`/`C1` 裁定）：`'positioning'` = 定位权威（既有四 kind 的唯一口径）；
   * `'geometry'` = 几何事实（mesh 档世界 AABB 中心，`I-05` 才产出）。
   *
   * ⚠️ **本镜像取可选**（服务端权威类型 `TargetLocationProjection.anchorKind` 是**必填**且恒给出）：
   * 前端存在**不在本卡 inScope** 的既有夹具（`frontend/src/admin/**` 两个测试文件按本类型标注且无该键，
   * 本卡明令禁改）⇒ 取可选以保持其编译与运行不破；本文件的运行期校验同口径（有值必须落闭集）。
   */
  anchorKind?: 'positioning' | 'geometry'
  worldPosition: { x: number; y: number; z: number } | null
  mileage: MileageProjection | null
  spacePath: string[]
  axis: string
  bent: boolean
  sources: ProjectionSource[]
  resolutionRevision: string
  revisionComparable: boolean
  focus: FocusRuleProjection
}

/** 解析结果（唯一解析或结构化诊断；没有第三种形态） */
export interface ResolvedTarget {
  requested: TargetRef
  /** 解析后的稳定身份（桩号命中段 ⇒ 段身份） */
  resolved: TargetRef
  candidate: TargetCandidate | null
  projection: TargetLocationProjection
}

/** `POST /resolve` 响应体：`focused` 恒 false —— 聚焦与否由客户端回传，服务端不代其宣称 */
export interface ResolveResult {
  status: 'resolved' | 'diagnostic'
  target?: ResolvedTarget
  diagnostic?: TargetDiagnostic
  focused: false
}

/** `GET /search` 响应体：无命中 = 空候选页（业务诊断走 `diagnostics`，HTTP 200） */
export interface SearchResult {
  query: string
  kind: TargetKind | null
  limit: number
  candidates: TargetCandidate[]
  nextCursor: string | null
  /** 输入快照指纹（cursor 一致性边界） */
  revision: string
  diagnostics: TargetDiagnostic[]
}

/** 导出列序（`PL-06` 冻结；CSV 与 JSON **同序**，12 列逐位固定） */
export const EXPORT_COLUMNS = [
  'kind',
  'id',
  'displayName',
  'path',
  'line',
  'worldX',
  'worldY',
  'worldZ',
  'mileage',
  'spacePath',
  'sourceKinds',
  'resolutionRevision',
] as const

export type ExportColumn = (typeof EXPORT_COLUMNS)[number]

/** 导出单行（12 列，与 `EXPORT_COLUMNS` 逐位对应；空值 = 空字段） */
export type ExportRow = Record<ExportColumn, string>

/** `GET /export` 响应体（单页 ≤ 1000、总量 ≤ 10000；超上限 `capped=true` + `notice` 显式） */
export interface ExportPage {
  format: 'csv' | 'json'
  columns: readonly ExportColumn[]
  count: number
  total: number
  exportableTotal: number
  capped: boolean
  limit: number
  nextCursor: string | null
  revision: string
  rows: ExportRow[]
  /** CSV 正文（`format='csv'`；UTF-8 无 BOM + CRLF + RFC 4180 转义，**原样保存、前端不改写**） */
  csv: string | null
  notice: string | null
  /** cursor 失效 ⇒ `target-stale-resolution`；无异常为 null */
  diagnostic: TargetDiagnostic | null
}

/** 管理端读面请求参数（`GET /search`；`limit` 默认 20 最大 100） */
export interface TargetSearchQuery {
  q: string
  /**
   * 限定目标种类。**网格候选仅在显式 `kind='mesh'` 时返回**（缺省 = 全部时不含网格，见
   * {@link TargetKind} 说明）；网格稳定 id 形态 = `mesh:<modelId>:<nodePath>`。
   */
  kind?: TargetKind
  lineTagId?: number
  containerId?: string
  limit?: number
  cursor?: string
}

/** 管理端读面请求参数（`POST /resolve`；`containerId` 只作收敛域，配置层有效性由读面判定） */
export interface TargetResolveRequest {
  kind: TargetKind
  id: string | number
  lineTagId?: number
  containerId?: string
  requireMileage?: boolean
}

/** 管理端读面请求参数（`GET /export`；单次最大 1000，总量上限 10000） */
export interface TargetExportQuery {
  /**
   * 限定目标种类。与检索面同口径：**网格行仅在显式 `kind='mesh'` 时纳入**（缺省 = 全部时不含网格）。
   */
  kind?: TargetKind
  format?: 'csv' | 'json'
  lineTagId?: number
  containerId?: string
  limit?: number
  cursor?: string
}
