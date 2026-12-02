import { readFile } from 'node:fs/promises'
import type { SceneAssetInput, SceneVector } from './scene-assets-contract.js'
import { asRecord } from './domain-error.js'
import type { EnvironmentContainer } from './scene-environment-bindings.js'

type Subject = { id: string; kind: 'segment' | 'component'; parentIds: [] }
export type Slot = { id: string; name: string; rect: { x: number; y: number; w: number; h: number }; sortOrder: number
  initial: { templateId: string; subject: Subject | null } }
export type Container = {
  id: string
  name: string
  revision: number
  generation?: string
  legacyEnvironment?: boolean
  enabled?: boolean
  definition: {
    templateKind: string
    assetRefs: { tagRefs: { tagIds: number[]; recursive?: boolean }[]; meshRefs?: { modelId: number; role?: string; meshPattern?: string }[] }
    features: { environment: { presetId: string | null } }
  }
}
type LegacyRule<T> = { owner: { templateId: string; subject: null }; enabled: boolean; params: T }
export type Camera = { name: string; position: SceneVector; target: SceneVector }
/** 正式场景目录：容器与布局，以及它们引用的资产和镜头；兼容旧目录中的地形规则。 */
export type FormalCatalog = {
  containers: Container[]
  layouts: { id: string; name: string; revision: number; gridTemplate?: string; config: { slots: Slot[] } }[]
  legacyAssets: SceneAssetInput[]
  cameraRules: LegacyRule<{ presets: Camera[] }>[]
  terrainRules?: unknown[]
}

const defaultCatalog = new URL('../fixtures/formal-scene/catalog.json', import.meta.url)

/** 读取场景目录；未指定 `catalogFile` 时读取随包的默认夹具。 */
export async function loadFormalCatalog(catalogFile?: string): Promise<FormalCatalog> {
  const file = catalogFile ?? defaultCatalog
  let source: unknown
  try {
    source = JSON.parse(await readFile(file, 'utf8'))
  } catch {
    throw new Error(`无法读取正式场景目录：${file instanceof URL ? file.pathname : file}。请检查文件路径和 JSON 格式。`)
  }
  const { containers, layouts, legacyAssets, cameraRules, terrainRules } = asRecord(source)
  if (!Array.isArray(containers) || !containers.length || !Array.isArray(layouts) || !layouts.length ||
      !Array.isArray(legacyAssets) || !Array.isArray(cameraRules) ||
      (terrainRules !== undefined && !Array.isArray(terrainRules))) {
    throw new Error('正式场景目录格式无效：需要 containers、layouts、legacyAssets 和 cameraRules 数组，'
      + 'containers 与 layouts 不能为空，terrainRules 如提供也须为数组。')
  }
  // 顶层结构已核对；各条目的字段沿用目录自身的约定，由读取它们的地方取用。
  return { containers, layouts, legacyAssets, cameraRules, terrainRules: terrainRules ?? [] } as FormalCatalog
}

// 两种大屏页面各自请求的布局编号，见 web/formal-scene.js。
export const formalBoards = {
  overview: { layoutId: 'layout-overview', name: '全线大屏', path: '/twin/scene-overview' },
  work: { layoutId: 'layout-work', name: '作业三屏', path: '/twin/scene-triple' },
} as const

function screenOf(catalog: FormalCatalog, containerId: string) {
  const layout = catalog.layouts.find(layout => layout.config.slots.some(slot => slot.initial.templateId === containerId))
  return Object.values(formalBoards).find(board => board.layoutId === layout?.id)?.path ?? (layout && '/twin/scene?layout=' + encodeURIComponent(layout.id))
}

/** 各容器默认引用的环境预设；容器排在哪种大屏的布局里，就从预设管理页链接到那种大屏。 */
export function environmentContainers(catalog: FormalCatalog): EnvironmentContainer[] {
  return catalog.containers.map(container => ({
    id: container.id, name: container.name.replace('|', '与'), enabled: container.enabled ?? true,
    presetId: container.definition.features.environment.presetId,
    href: screenOf(catalog, container.id),
  }))
}
