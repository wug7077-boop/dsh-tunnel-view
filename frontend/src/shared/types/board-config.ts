/** 数据看板 key（固定 4 套，顺序即轮播顺序） */
export type BoardKey = 'overview' | 'env' | 'traffic' | 'cctv'

/** 数据看板全局配置（独立表 board_config，结构级管理） */
export interface BoardConfigData {
  /** 轮播总开关 */
  enabled: boolean
  /** 轮播间隔（秒） */
  intervalSec: number
  /** 各套看板启用状态 */
  boards: { key: BoardKey; enabled: boolean }[]
}

export const DEFAULT_BOARD_CONFIG: BoardConfigData = {
  enabled: true,
  intervalSec: 8,
  boards: [
    { key: 'overview', enabled: true },
    { key: 'env', enabled: true },
    { key: 'traffic', enabled: true },
    { key: 'cctv', enabled: true },
  ],
}
