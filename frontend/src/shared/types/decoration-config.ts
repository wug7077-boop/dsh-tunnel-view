/** 标题栏风格 */
export type HeaderStyle = 'aurora-header' | 'glass-header'

/** 底部栏风格 */
export type BottomBarStyle = 'default'

/** 顶部标题栏配置 */
export interface HeaderConfig {
  enabled: boolean
  style: HeaderStyle
  title: string
  subtitle: string
  logo: string
  showStatusIndicators: boolean
  /** L0 是否显示顶部标题栏（缺省 true，向后兼容） */
  enabledOnL0?: boolean
  /** L1（含 L2/L3）是否显示顶部标题栏（缺省 true，向后兼容） */
  enabledOnL1?: boolean
}

/** 底部数据栏配置 */
export interface BottomBarConfig {
  enabled: boolean
  style: BottomBarStyle
  showDataItems: boolean
}

/** 信息面板总闸配置（服务端持久化；本机右上角「信息面板」开关仅临时显隐） */
export interface BoardsConfig {
  enabled: boolean
}

/** 浮窗单个字段配置 */
export interface SelectionPopupFieldConfig {
  key: string
  enabled: boolean
  label: string
  sortOrder: number
}

/** 浮窗样式配置 */
export interface SelectionPopupStyleConfig {
  background: string
  borderColor: string
  fontSize: number
  fontFamily: string
  borderRadius: number
}

/** 状态颜色映射 */
export type StatusColorMap = Record<string, string>

/** 浮窗配置 */
export interface SelectionPopupConfig {
  assemblyFields: SelectionPopupFieldConfig[]
  meshFields: SelectionPopupFieldConfig[]
  instanceFields: SelectionPopupFieldConfig[]
  deviceDataSlotEnabled: boolean
  statusColors: StatusColorMap
  style: SelectionPopupStyleConfig
}

/** 明暗主题（Phase 4 批 E-2：自 scene-config 域迁入；缺省暗黑，仅显式 'light' 切换光亮配色） */
export type DecorationTheme = 'light' | 'dark'

/**
 * 分屏器材质（2026-10-02 白色空间分屏器设计：docs/归档/design/previews/split-pane-white-depth-design.html）。
 * 'float' = 轻悬浮（凸，白瓷把手浮于凹槽上，缺省）；'inset' = 浅凹嵌（凹，槽加深 + 白边把手内嵌）。
 * 深浅两种主题（DecorationTheme）各自都有 float/inset 两态 = 四种组合。
 */
export type SplitterMaterial = 'float' | 'inset'

/** 完整装饰配置 */
export interface DecorationConfigData {
  /** 明暗主题（可选，向后兼容：缺省/undefined 视作 'dark'） */
  theme?: DecorationTheme
  /** 分屏器材质（可选，向后兼容：缺省/undefined 视作 'float' 悬浮） */
  splitterMaterial?: SplitterMaterial
  /** 信息面板总闸（可选，向后兼容：缺省/undefined 视作启用） */
  boards?: BoardsConfig
  header: HeaderConfig
  bottomBar: BottomBarConfig
  selectionPopup: SelectionPopupConfig
}

export const DEFAULT_SELECTION_POPUP_CONFIG: SelectionPopupConfig = {
  assemblyFields: [
    { key: 'name', enabled: true, label: '名称', sortOrder: 0 },
    { key: 'code', enabled: true, label: '编号', sortOrder: 1 },
    { key: 'type', enabled: true, label: '类型', sortOrder: 2 },
    { key: 'deviceType', enabled: true, label: '设备类型', sortOrder: 3 },
    { key: 'pickedName', enabled: true, label: '部件', sortOrder: 4 },
  ],
  meshFields: [
    { key: 'name', enabled: true, label: '名称', sortOrder: 0 },
    { key: 'modelVersionLabel', enabled: true, label: '模型', sortOrder: 1 },
    { key: 'presetName', enabled: true, label: '材质', sortOrder: 2 },
    { key: 'size', enabled: true, label: '尺寸', sortOrder: 3 },
    { key: 'visible', enabled: true, label: '可见', sortOrder: 4 },
  ],
  instanceFields: [
    { key: 'tagName', enabled: true, label: '构件号', sortOrder: 0 },
    { key: 'metaModelName', enabled: true, label: '元模型', sortOrder: 1 },
    { key: 'version', enabled: true, label: '版本', sortOrder: 2 },
    { key: 'position', enabled: true, label: '位置', sortOrder: 3 },
  ],
  deviceDataSlotEnabled: true,
  statusColors: {
    normal: '#52c41a',
    alarm: '#fa8c16',
    fault: '#ff4d4f',
    offline: '#d9d9d9',
  },
  style: {
    background: 'rgba(0, 20, 20, 0.7)',
    borderColor: 'rgba(79, 195, 247, 0.3)',
    fontSize: 13,
    fontFamily: 'monospace',
    borderRadius: 8,
  },
}

export const DEFAULT_DECORATION_CONFIG: DecorationConfigData = {
  theme: 'light',
  splitterMaterial: 'float',
  boards: { enabled: true },
  header: {
    enabled: true,
    style: 'aurora-header',
    title: '智慧城市 · 实时数据孪生系统',
    subtitle: 'SMART CITY DIGITAL TWIN PLATFORM',
    logo: 'AURORA | 数字孪生',
    showStatusIndicators: true,
    enabledOnL0: true,
    enabledOnL1: true,
  },
  bottomBar: {
    enabled: true,
    style: 'default',
    showDataItems: true,
  },
  selectionPopup: DEFAULT_SELECTION_POPUP_CONFIG,
}
