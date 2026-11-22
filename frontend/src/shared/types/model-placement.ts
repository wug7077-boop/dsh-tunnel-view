/**
 * 参考点**读模型** DTO — 管理后台绑定设备至参考点（服务端 `ReferencePointRecord` 投影）。
 *
 * I-02（AC-05~AC-07）与 I-01 冻结契约对齐：读面**带 revision 与锚点对**。
 * 读模型与写载荷（`ReferencePointPatchDto`）**分离**：本接口的字段是「读到的展示事实」，
 * 不是可写字段集合 —— `id`/`tagId` 与派生展示字段不得被当作 patch 提交。旧实现用
 * `Partial<ReferencePointDto>` 当写载荷，把「未传 = 保持」误当「未传 = 清空」，
 * 是 AC-05「编辑 offset 丢锚点」的直接成因。
 */
export interface ReferencePointDto {
  id: number
  tagId: number
  offsetX: number
  offsetY: number
  offsetZ: number
  axis: string | null
  enabled: boolean
  rotation?: [number, number, number]
  /**
   * 写入并发令牌（I-01）：行创建即 1，每次成功写入 +1。服务端读写路径**恒显式产出**；
   * 类型上标可选仅为既有夹具零改动，且让「读面缺列」可判别（缺省 ⇒ 不带令牌，见迁移窗口）。
   */
  revision?: number
  /** 显式锚点类型（D-04）：null = 未声明（走 legacy 父链）；'tag' | 'mesh' = 已声明 */
  anchorType?: string | null
  /** 显式锚点标识（D-04）：anchorType='tag' ⇒ 标签 id；'mesh' ⇒ 网格节点 id */
  anchorId?: number | null
}

/**
 * 参考点**写载荷**（patch 语义；与服务端 `ReferencePointPatch` + `expectedRevision` 逐键对齐）。
 *
 * 语义（方案 §3.1）：键**缺省 = 保持旧值**；显式 `null` 只对可空字段（axis/anchorType/anchorId）
 * 表达清空；`expectedRevision` **必填**（N-1 关窗后无令牌写被服务端显式拒绝）。
 * **只有本接口的键是可写字段**：读模型的 id/tagId/revision 不在其中（并发令牌是 expectedRevision）。
 */
export interface ReferencePointPatchDto {
  offsetX?: number
  offsetY?: number
  offsetZ?: number
  axis?: string | null
  enabled?: boolean
  rotation?: [number, number, number]
  anchorType?: string | null
  anchorId?: number | null
  /**
   * 写入并发令牌（**必填**，N-1 已关窗）：0 = 要求参考点尚不存在（新建）；> 0 = 要求当前 revision
   * 恰为此值（先经读面取 revision）。服务端/REST 面对缺令牌写入一律拒绝
   * （`REFERENCE_POINT_REVISION_REQUIRED`，400）⇒ 类型层不再允许无令牌写
   * （与工具面 `required: true` 同口径；无「缺省 = 迁移窗口」的表达）。
   */
  expectedRevision: number
}

import type { ModelTransform } from './scene-config'
import type { LinearBendCurveDto } from './meta-model'

/** 部署后的模型实例 — 大屏使用 */
export interface DeployedModelInstance {
  /** 内部**模型 id**（实例标签绑定 `Model.id`；2026-10-12 P3 契约改名，旧键 modelVersionId 退役） */
  modelId: number
  modelName: string
  /** 元模型名（instanced 装饰构件按此判定分组） */
  metaModelName: string
  /** 纯装饰构件：InstancedMesh 合并渲染 */
  isDecorative: boolean
  worldPosition: [number, number, number]
  /** 线性参考偏移（米）与展示标签，行业层按需解释 */
  linearOffset: number
  linearOffsetLabel: string
  /** Euler angles in radians */
  rotation?: [number, number, number]
  /** Model coordinate transform, per modelId */
  modelTransform?: ModelTransform | null
  /**
   * 稳定实例标识（如 tagId）。同一 modelId 可能被多个部署实例共享，
   * 用稳定标识区分实例（HoverHighlighter 按 modelId+instanceKey 定位），
   * 避免实例数组索引在模型重建/查询 refetch 后变化导致 hover 失效。
   */
  instanceKey?: string
  /**
   * 线性弯曲逐段曲线采样（仅**非装饰**且被曲线接管的实例；缺失 = 保持刚体摆放，D5 降级）。
   * 形状与口径见 `./meta-model` 的 `LinearBendCurveDto`（单一维护点）。
   */
  bend?: LinearBendCurveDto
}
