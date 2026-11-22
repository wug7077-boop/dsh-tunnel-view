export interface ReferencePointRecord {
  id: number
  tagId: number
  offsetX: number
  offsetY: number
  offsetZ: number
  axis: string | null
  enabled: boolean
  rotation: unknown
  anchorType?: string | null
  anchorId?: number | null
  revision?: number
  createdAt: string
  updatedAt: string
}
