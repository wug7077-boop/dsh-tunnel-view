/** 解析后的段（服务端按 offsetZ 升序返回，即原桩号顺序） */
export interface ResolvedSegment {
  tagId: number
  name: string
  offsetZ: number
  /** 段的直接父节点 id（线标识，如 左线/右线）；不同线各自压缩 */
  lineId?: number | null
  /**
   * P2-G（2026-09-17）：段长 / 压缩位移 / 压实后轴向范围改由**服务端单一口径**下发
   * （`features/scene-combo/provider.ts`）。前端不再自算段名段长（旧 `parseSegmentLength` 已删）。
   * 声明为可选：兼容既有夹具与旧载荷；缺失时前端按显式警告处理（不回落自算）。
   */
  length?: number
  delta?: number
  axisRange?: [number, number]
}

/** 组合方案 */
export interface SceneCombo {
  id: number
  name: string
  /** 有序段标签 id（顺序即保存顺序；渲染时按 offsetZ 重排） */
  tagIds: number[]
  createdAt?: string
  updatedAt?: string
}

/** 列表项（含段数） */
export interface SceneComboListItem extends SceneCombo {
  segmentCount: number
}

/** 详情（含解析后的段 + 组合整体范围） */
export interface SceneComboDetail extends SceneCombo {
  segments: ResolvedSegment[]
  /**
   * 组合**整体**轴向定位范围（服务端 `comboAxisRangeOf` 对逐段 `axisRange` 求包络；空组合 ⇒ null）。
   * 2026-09-18 真收敛：大屏只读本字段（`SceneComboWsPayload.axisRange` 原样转发），
   * 前端不再自算包络。
   */
  axisRange?: [number, number] | null
}
