export interface ApiResponse<T> {
  code: number
  data: T
  message: string
}

export interface Paginated<T> {
  items: T[]
  total: number
  page: number
  pageSize: number
}

export interface ScreenConfig {
  configJson: {
    panels: PanelConfig[]
    carousel?: CarouselConfig
  }
}

export interface PanelConfig {
  id: string
  type: 'echarts' | 'text' | 'image'
  position: { x: number; y: number; w: number; h: number }
  config: Record<string, unknown>
}

export interface CarouselConfig {
  interval: number
  panels: string[]
}
