/**
 * 通用空间节点（线性参考/轴偏移语义）。
 * 由行业数据（如桩号空间树）经适配层映射而来，scene-runtime 只消费通用字段。
 */
export type AxisSpaceNodeType = 'route' | 'centerline' | 'section' | 'segment' | 'position'

export interface AxisSpaceNode {
  id: number
  /**
   * 显式身份串（P2 G7 I-01；G7 设计 §6.2 + PL-01）：
   * 新权威路径下 id = tagId、identity = 'tag:<tagId>'；**禁止**把旧 SpaceNode 数字 id、
   * 旧 AxisSpaceNode.id 与新 tagId 因**整数同值**互相推断。
   * 过渡兼容投影（projectSpaceNodesFromAuthority）不填本字段（旧形状无身份语义）。
   */
  identity?: string
  modelVersionId?: number | null
  parentId: number | null
  type: AxisSpaceNodeType
  name: string
  /** 线性参考起点（米） */
  linearStart: number | null
  /** 线性参考终点（米） */
  linearEnd: number | null
  offsetX: number | null
  offsetY: number | null
  offsetZ: number | null
  centerlineAxis: string | null
  sortOrder: number
  linearInterval?: [number, number]
  linearMarks?: Array<{
    linearOffset: number
    position?: { x: number; y: number; z: number } | null
    target?: { x: number; y: number; z: number } | null
  }>
  cameraPreset?: {
    enabled: boolean
    position: [number, number, number]
    target: [number, number, number]
  }
  children?: AxisSpaceNode[]
}
