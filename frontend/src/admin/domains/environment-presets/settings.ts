export type SeedthreeEnvironmentSection = 'light' | 'shadow' | 'fog' | 'motion' | 'effects' | 'all'
export type SeedthreeTier = 'wide' | 'mid' | 'narrow'
export const SEEDTHREE_ENVIRONMENT_SECTION_META: { key: SeedthreeEnvironmentSection; label: string; description: string }[] = [
  { key: 'light', label: '天空与灯光', description: '背景、天空、太阳、环境光与半球光' },
  { key: 'shadow', label: '阴影与山影', description: '实时阴影和山体遮挡' },
  { key: 'fog', label: '雾与云', description: '线性雾、山地雾和体积云' },
  { key: 'motion', label: '风与音效', description: '全局风和环境声' },
  { key: 'effects', label: '渲染效果', description: 'AO、MSAA 和 SPOM' },
  { key: 'all', label: '全部环境参数', description: '显示全部设置' },
]
export const biomeLabel = (biome?: string | null) =>
  biome === 'temperate' ? '温带' : biome === 'desert' ? '沙漠' : biome || '—'
