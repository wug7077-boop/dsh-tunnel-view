/**
 * SeedThree 植被工作台 · 差异与参数导航纯逻辑模型（I-01；I-04 环境面迁到环境预设合同）。
 *
 * 合同来源：方案 `docs/archive/plans/实施方案/2026-10-12-seedthree-workbench-ui-implementation.md`
 * §4.1（草稿与保存）/ §4.2（受控接口）/ §5（测试设计）；逐字段权威 = P-01
 * `docs/归档/evidence/2026-10-12-seedthree-workbench-implementation/parameter-coverage.csv`
 * （环境面字段域由 2026-10-13 环境预设方案 §2.3 新合同替换）。
 *
 * 覆盖：
 * - `collectSeedthreeChanges(draft, baseline, names?)`：预设范围稳定叶差异（名称经第三参
 *   注入为独立项 `presetName`——名称由页面持有，不在配置 JSON 内）；
 * - `collectSeedthreeEnvChanges(envDraft, envBaseline, names?)`：环境预设范围稳定叶差异（路径统一加
 *   `env.` 前缀；草稿/基线 = 当前环境预设的 `SceneEnvironmentConfig`；名称同款经第三参注入为
 *   独立项 `env.presetName`——名称属草稿内容，漏项会让只改名未保存计 0 处）；
 * - `buildSeedthreeParameterIndex(input)`：参数导航目录（固定参数目录来自覆盖表字段路径
 *   ——这是「参数目录」而非「物种词表」；动态条目消费已缓存 `SeedthreeSchemaResponse`
 *   描述符，descriptorKey 为身份，不用显示文本）；
 * - 分类元数据（六个 editor key / 五个树参数组 / 四个放置任务 / 六个环境分类）与范围摘要。
 *
 * **稳定叶路径口径**（collect 与 index 同一口径，是导航聚焦锚点）：
 * - 段以 `.` 连接；数组元素以数字段表示（`trees.farCard.lighting.ambient.0`、
 *   `trees.speciesMix.1.seed`）；
 * - `controls`/`lod` 字典键原样拼接（键本身可含点：`trees.controls.paramOverrides.downAngle.1`）；
 * - 预设叶路径从配置根开始（`enabled`、`trees.placement.minDist`…）；环境叶路径统一加
 *   `env.` 前缀（`env.lighting.zones.overview.shadow.left`、`env.atmosphere.fog.mode`）；
 *   预设名称为独立项 `presetName`；环境预设名称为独立项 `env.presetName`。
 *
 * 硬约束（方案 §4.2）：零 React / 零网络 / 零后端 import。因此**不 import**
 * `seedthreeViewModel`（该模块经 `SeedThreeLodControls.tsx` 传递引用 React 组件文件），
 * `descriptorKey` 与稳定值比较按同式在此内联；本文件仅 `import type` 自
 * `@shared/types/seedthree-config` 与 `@shared/types/scene-environment`。固定范围/默认值不在此
 * 复制（数值权威仍是 shared 常量与 REST 词表），此处只有中文标签目录。
 */

import type {
  SeedthreeControlDescriptor,
  SeedthreeControlsDict,
  SeedthreeElementConfig,
  SeedthreePresetConfig,
  SeedthreeSchemaResponse,
  SeedthreeTreeSpeciesConfig,
} from '@shared/types/seedthree-config'
import type { SceneEnvironmentConfig } from '@shared/types/scene-environment'

// ── 受控类型（方案 §4.2 逐字，不得改名/改语义） ──────────────────────────────

export type SeedthreeEditorKey = 'trees' | 'grass' | 'shrubs' | 'rocks' | 'fallenLimbs' | 'surface'
export type SeedthreeTreeGroup = 'shape' | 'advanced' | 'material' | 'lod' | 'placement'
export type SeedthreePlacementTopic = 'coverage' | 'distance' | 'far' | 'outer'
export type SeedthreeEnvironmentSection = 'light' | 'shadow' | 'fog' | 'motion' | 'effects' | 'all'

/** 一条稳定叶差异（保存条计数 = 数组长度；变更 Drawer 渲染前后值） */
export interface SeedthreeFieldChange {
  path: string
  label: string
  before: unknown
  after: unknown
}

/** 一条参数导航目标（搜索 → 受控定位；fieldPath 与差异 path 同一口径） */
export interface SeedthreeParameterTarget {
  /** 保存范围 + 字段路径；词表采用 descriptorKey（fieldPath 内嵌），不使用显示文本作身份 */
  id: string
  label: string
  screen: 'preset' | 'environment'
  element?: SeedthreeEditorKey
  treeGroup?: SeedthreeTreeGroup
  placementTopic?: SeedthreePlacementTopic
  environmentSection?: SeedthreeEnvironmentSection
  fieldPath: string
  /** 仅当前激活混交行条目给出；行删除或物种切换后重新生成索引 */
  mixIndex?: number
  /** 条件未满足/未交付/只读的原因；导航方按原因定位最近可见组，不自动改值 */
  unavailableReason?: string
}

// ── 分类元数据（方案 §2.1/§4.2：label 与说明一并导出，供导航与摘要消费） ─────

export interface SeedthreeClassificationMeta<K extends string> {
  key: K
  label: string
  description: string
}

/** 六个编辑元素（工作台横向元素导航；顺序即展示顺序） */
export const SEEDTHREE_EDITOR_META: readonly SeedthreeClassificationMeta<SeedthreeEditorKey>[] = [
  { key: 'trees', label: '树木', description: '树木元素：形态/分枝/材质/LOD 五组与放置任务' },
  { key: 'grass', label: '草', description: '草元素：密度、尺寸、显示距离与风动' },
  { key: 'shrubs', label: '灌木', description: '灌木元素：密度、尺寸、显示距离与兜底' },
  { key: 'rocks', label: '岩石', description: '岩石元素：密度、尺寸与显示距离（无兜底开关）' },
  { key: 'fallenLimbs', label: '枯枝', description: '枯枝元素：密度、尺寸、显示距离与兜底' },
  { key: 'surface', label: '地表协调', description: '表面预设叠加与地表协调配置' },
]

/** 树参数五组（与 TreeConfigPanel 组顺序一致；material 组消费词表 global 组） */
export const SEEDTHREE_TREE_GROUP_META: readonly SeedthreeClassificationMeta<SeedthreeTreeGroup>[] =
  [
    { key: 'shape', label: '形态与树叶', description: '词表 shape 组控件（按物种下发）' },
    { key: 'advanced', label: '高级分枝', description: '词表 advanced 组控件（按物种下发）' },
    { key: 'material', label: '树叶与材质', description: '词表 global 组控件（剔除独立 seed）' },
    { key: 'lod', label: '优化 / LOD', description: '词表 lod 组控件与移动端目标' },
    { key: 'placement', label: '放置与显示范围', description: '放置半径、间距与三环范围任务入口' },
  ]

/** 放置四任务（PlacementPanel 分区语义） */
export const SEEDTHREE_PLACEMENT_TOPIC_META: readonly SeedthreeClassificationMeta<SeedthreePlacementTopic>[] =
  [
    {
      key: 'coverage',
      label: '覆盖与疏密',
      description: '放置半径、最小/最大距离、包围盒与贴地偏移',
    },
    { key: 'distance', label: '距离与精度', description: '分层方式与近/中/远三环范围' },
    { key: 'far', label: '远景树卡', description: '远卡画质、旧光照、增强调色与距离淡出' },
    { key: 'outer', label: '更远林冠', description: '更远环开关、交接范围、外观与超远淡出' },
  ]

/** 环境六分类（EnvPanel 分组语义；`all` 为全参数视图，不承载独有字段） */
export const SEEDTHREE_ENVIRONMENT_SECTION_META: readonly SeedthreeClassificationMeta<SeedthreeEnvironmentSection>[] =
  [
    {
      key: 'light',
      label: '天空与灯光',
      description: '环境总开关、背景、天空、太阳（方向光）与环境光底座/半球光',
    },
    {
      key: 'shadow',
      label: '阴影与山影',
      description: '全景/详情两档阴影与山影（山体遮挡）',
    },
    { key: 'fog', label: '雾与云', description: '线性/山地雾与体积云' },
    { key: 'motion', label: '风与音效', description: '全局风与环境音效' },
    { key: 'effects', label: '渲染效果', description: 'AO / MSAA / SPOM 三个独立开关' },
    { key: 'all', label: '全部环境参数', description: '不筛分类的完整环境参数视图' },
  ]

// ── 稳定值比较（与 seedthreeViewModel.isSameSeedthreeValue 同口径的内联实现） ──

/** 结构稳定序列化：对象键排序，仅键顺序不同不算变更；undefined 与 null 等价（JSON 语义） */
function stableValue(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(stableValue).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableValue(v)}`).join(',')}}`
}

function isSameValue(a: unknown, b: unknown): boolean {
  return stableValue(a) === stableValue(b)
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

// ── 中文标签目录（仅标签；数值范围/默认值权威仍在 shared 常量与 REST 词表） ───

/**
 * 固定字段标签目录（来源 = P-01 覆盖表「旧控件标签」列，可精简但不含糊）。
 * 这是「参数目录」不是「物种词表」：词表控件的中文权威仍是 REST 描述符 `name`。
 */
export const SEEDTHREE_FIELD_LABELS: Record<string, string> = {
  // 预设级
  presetName: '预设名称',
  enabled: '植被层启用',
  'surface.presetId': '表面着色器预设（叠加）',
  // 树页首
  'trees.enabled': '启用树木',
  'trees.species': '树木物种',
  'trees.seed': '树木随机种子',
  'trees.showHorizontalCard': '显示远环水平树卡',
  'trees.mixMode': '混交分布方式',
  // 词表控件常用固定键（树叶材质/优化组；未知键走「树木参数 <key>」兜底）
  'trees.controls.seed': '树木种子（兼容保留）',
  'trees.controls.showLeaves': '显示树叶',
  'trees.controls.tileWorldSize': '树皮平铺尺寸',
  'trees.controls.barkTint': '树皮着色',
  'trees.controls.barkFlat': '树皮平面着色',
  'trees.controls.leafColorize': '叶片着色',
  'trees.controls.leafTintAmount': '叶片着色量',
  'trees.controls.leafAngle': '叶片角度',
  'trees.controls.leafStart': '叶片起始',
  'trees.controls.leafSizeVar': '叶片尺寸变化',
  'trees.controls.leafAlpha': '叶片透明阈值',
  'trees.controls.leafQuads': '叶片公告板',
  'trees.controls.frondGreenTint': '叶枝翠绿着色',
  'trees.controls.frondDryTint': '叶枝枯黄着色',
  'trees.controls.frondDryestTint': '叶枝焦枯着色',
  'trees.controls.frondDryness': '叶枝干枯度',
  'trees.controls.spineTint': '刺着色',
  'trees.controls.barkDamage': '树皮磨损',
  // 高级分枝稳定 path（温带 weber-penn；键即路径）
  'trees.controls.paramOverrides.downAngle.1': '高级分枝 下垂角 · L1',
  'trees.controls.paramOverrides.downAngle.2': '高级分枝 下垂角 · L2',
  'trees.controls.paramOverrides.branches.1': '高级分枝 分枝数 · L1',
  'trees.controls.paramOverrides.branches.2': '高级分枝 分枝数 · L2',
  'trees.controls.paramOverrides.curveV.0': '高级分枝 扭曲度 · L0',
  'trees.controls.paramOverrides.curveV.1': '高级分枝 扭曲度 · L1',
  'trees.controls.paramOverrides.curveV.2': '高级分枝 扭曲度 · L2',
  'trees.controls.paramOverrides.curve.0': '高级分枝 弯曲 · L0',
  'trees.controls.paramOverrides.curve.1': '高级分枝 弯曲 · L1',
  'trees.controls.paramOverrides.curve.2': '高级分枝 弯曲 · L2',
  'trees.controls.paramOverrides.length.1': '高级分枝 长度 × · L1',
  'trees.controls.paramOverrides.length.2': '高级分枝 长度 × · L2',
  'trees.controls.paramOverrides.taper.0': '高级分枝 锥度 · L0',
  'trees.controls.paramOverrides.taper.1': '高级分枝 锥度 · L1',
  'trees.controls.paramOverrides.taper.2': '高级分枝 锥度 · L2',
  'trees.controls.paramOverrides.twist.0': '高级分枝 扭转 · L0',
  'trees.controls.paramOverrides.twist.1': '高级分枝 扭转 · L1',
  'trees.controls.paramOverrides.twist.2': '高级分枝 扭转 · L2',
  'trees.controls.paramOverrides.curveRes.0': '高级分枝 分段数 · L0',
  'trees.controls.paramOverrides.curveRes.1': '高级分枝 分段数 · L1',
  'trees.controls.paramOverrides.curveRes.2': '高级分枝 分段数 · L2',
  'trees.controls.paramOverrides.radialSegments.0': '高级分枝 边数 · L0',
  'trees.controls.paramOverrides.radialSegments.1': '高级分枝 边数 · L1',
  'trees.controls.paramOverrides.radialSegments.2': '高级分枝 边数 · L2',
  'trees.controls.forceDirX': '生长力方向 X',
  'trees.controls.forceDirY': '生长力方向 Y',
  'trees.controls.forceDirZ': '生长力方向 Z',
  'trees.controls.forceStrength': '生长力强度',
  // 优化 / LOD 固定键
  'trees.lod.meshQuality': '分枝/树干质量',
  'trees.lod.lod0Density': 'LOD0 莲座叶密度',
  'trees.lod.lod1Dist': 'LOD1 切换距离',
  'trees.lod.lod2Dist': 'LOD2 切换距离',
  'trees.lod.billboardDist': '公告板距离',
  'trees.lod.lod1Pct': 'LOD1 预算',
  'trees.lod.lod2Pct': 'LOD2 预算',
  'trees.lod.lod1Density': 'LOD1 密度',
  'trees.lod.lod2Density': 'LOD2 密度',
  'trees.lod.lod1Prune': 'LOD1 修剪',
  'trees.lod.lod2Prune': 'LOD2 修剪',
  'trees.lod.mobileTarget': '移动端性能目标',
  // 放置与距离
  'trees.placement.count': '树木数量（兼容字段）',
  'trees.placement.radius': '最大放置半径',
  'trees.placement.minDist': '最小树距',
  'trees.placement.maxDist': '最大树距',
  'trees.placement.useMeshBounds': '覆盖范围跟随包围盒',
  'trees.placement.heightOffset': '贴地偏移',
  'trees.rings.nearRadius': '近景高精度距离',
  'trees.rings.middleRadius': '中景显示距离',
  'trees.rings.farRadius': '远景水平覆盖范围',
  // 远景树卡
  'trees.farCard.quality': '远环树卡画质',
  'trees.farCard.lodMetric': '远景分层方式',
  'trees.farCard.lighting.ambient.0': '环境补光 R',
  'trees.farCard.lighting.ambient.1': '环境补光 G',
  'trees.farCard.lighting.ambient.2': '环境补光 B',
  'trees.farCard.lighting.upBias': '体积法线向上偏置',
  'trees.farCard.lighting.sunCap': '太阳强度压缩上限',
  'trees.farCard.lighting.tint.0': '色调 R',
  'trees.farCard.lighting.tint.1': '色调 G',
  'trees.farCard.lighting.tint.2': '色调 B',
  'trees.farCard.colorAdjust.brightness': '增强档亮度',
  'trees.farCard.colorAdjust.tint.0': '增强档色调 R',
  'trees.farCard.colorAdjust.tint.1': '增强档色调 G',
  'trees.farCard.colorAdjust.tint.2': '增强档色调 B',
  'trees.farCard.colorAdjust.aoStrength': '增强档 AO 强度',
  'trees.farCard.colorAdjust.transmission': '增强档透光强度',
  'trees.farCard.farFade.enabled': '远环树卡距离淡出',
  'trees.farCard.farFade.mode': '淡出距离口径',
  'trees.farCard.farFade.autoDistance': '按覆盖范围自动推导区间',
  'trees.farCard.farFade.distance.start': '远环淡出起点',
  'trees.farCard.farFade.distance.end': '远环淡出终点',
  'trees.farCard.farFade.grain': '远环碎化颗粒密度',
  // 更远林冠
  'trees.outerRing.enabled': '更远环立体林冠',
  'trees.outerRing.startRadius': '意向交接起点',
  'trees.outerRing.endRadius': '新层终点（0=不限）',
  'trees.outerRing.quality': '更远环画质',
  'trees.outerRing.appearance.variation': '自然色差',
  'trees.outerRing.appearance.density': '树卡密度',
  'trees.outerRing.appearance.crownScale': '树冠大小',
  'trees.outerRing.appearance.shadows': '树下阴影与地形遮蔽',
  'trees.outerRing.appearance.volume': '树冠体积感',
  'trees.outerRing.appearance.occlusion': '冠内遮蔽',
  'trees.outerRing.appearance.transmission': '叶片透光',
  'trees.outerRing.farFade.enabled': '超远淡出',
  'trees.outerRing.farFade.distance.start': '超远淡出起点',
  'trees.outerRing.farFade.distance.end': '超远淡出终点',
  'trees.outerRing.farFade.grain': '超远碎化颗粒密度',
  // 森林环带（未交付）
  'forestRing.enabled': '森林环带启用（未交付）',
  'forestRing.count': '森林环带数量（未交付）',
  'forestRing.radius': '森林环带半径（未交付）',
  // 草 / 灌木 / 岩石 / 枯枝
  'grass.enabled': '启用草',
  'grass.density': '草密度',
  'grass.count': '草数量（兼容字段）',
  'grass.fallback': '草程序化兜底',
  'grass.wind': '草风动',
  'grass.rings.displayRadius': '草显示距离',
  'grass.scale.min': '草最小尺寸',
  'grass.scale.max': '草最大尺寸',
  'shrubs.enabled': '启用灌木',
  'shrubs.density': '灌木密度',
  'shrubs.count': '灌木数量（兼容字段）',
  'shrubs.fallback': '灌木程序化兜底',
  'shrubs.rings.displayRadius': '灌木显示距离',
  'shrubs.scale.min': '灌木最小尺寸',
  'shrubs.scale.max': '灌木最大尺寸',
  'rocks.enabled': '启用岩石',
  'rocks.density': '岩石密度',
  'rocks.count': '岩石数量（兼容字段）',
  'rocks.fallback': '岩石兜底（兼容保留，无控件）',
  'rocks.rings.displayRadius': '岩石显示距离',
  'rocks.scale.min': '岩石最小尺寸',
  'rocks.scale.max': '岩石最大尺寸',
  'fallenLimbs.enabled': '启用枯枝',
  'fallenLimbs.density': '枯枝密度',
  'fallenLimbs.count': '枯枝数量（兼容字段）',
  'fallenLimbs.fallback': '枯枝程序化兜底',
  'fallenLimbs.rings.displayRadius': '枯枝显示距离',
  'fallenLimbs.scale.min': '枯枝最小尺寸',
  'fallenLimbs.scale.max': '枯枝最大尺寸',
  // 地表协调
  'surfaceCoordination.enabled': '启用地表协调',
  'surfaceCoordination.mode': '地表模式',
  'surfaceCoordination.blend': '与原纹理混合比例',
  'surfaceCoordination.color.source': '地表颜色来源',
  'surfaceCoordination.color.fallback': '回退色',
  'surfaceCoordination.color.custom': '自定义地表颜色',
  'surfaceCoordination.color.strength': '协调强度',
  'surfaceCoordination.color.brightness': '亮度',
  'surfaceCoordination.color.saturation': '饱和度',
  'surfaceCoordination.color.warmth': '暖度',
  'surfaceCoordination.texture.source': '纹理来源（未接入）',
  'surfaceCoordination.texture.assetId': '纹理资产 id（未接入）',
  'surfaceCoordination.texture.worldSize': '纹理尺寸',
  'surfaceCoordination.texture.rotation': '纹理旋转',
  'surfaceCoordination.texture.detail': '程序纹理细节',
  'surfaceCoordination.space.origin.0': '空间原点 X（兼容字段）',
  'surfaceCoordination.space.origin.1': '空间原点 Y（兼容字段）',
  'surfaceCoordination.space.origin.2': '空间原点 Z（兼容字段）',
  'surfaceCoordination.space.seed': '空间种子（兼容字段）',
  'surfaceCoordination.patch.size': '林片尺度',
  'surfaceCoordination.patch.variation': '林片色差',
  'surfaceCoordination.detail.scale': '细节缩放（兼容字段）',
  'surfaceCoordination.detail.normalStrength': '微表面强度',
  'surfaceCoordination.roughness': '粗糙度',
  'surfaceCoordination.contact.enabled': '树下遮蔽启用（未接入）',
  'surfaceCoordination.contact.strength': '树下遮蔽强度（未接入）',
  'surfaceCoordination.contact.radiusScale': '树下遮蔽半径缩放（未接入）',
  'surfaceCoordination.contact.softness': '树下遮蔽柔和度（未接入）',
  'surfaceCoordination.mask.source': '遮罩来源（未接入）',
  'surfaceCoordination.mask.assetId': '遮罩资产 id（未接入）',
  'surfaceCoordination.mask.excludeAssetId': '遮罩排除资产（未接入）',
  'surfaceCoordination.mask.slope.min': '坡度下限（未接入）',
  'surfaceCoordination.mask.slope.max': '坡度上限（未接入）',
  'surfaceCoordination.mask.height.min': '高度下限（未接入）',
  'surfaceCoordination.mask.height.max': '高度上限（未接入）',
  'surfaceCoordination.mask.feather': '遮罩羽化（未接入）',
  'surfaceCoordination.far.mode': '超远地表模式',
  'surfaceCoordination.far.start': '回原起点',
  'surfaceCoordination.far.end': '回原终点',
  // 环境预设（SceneEnvironmentConfig 新合同；I-04）
  'env.enabled': '环境总开关',
  'env.atmosphere.enabled': '氛围（雾/风/云/音效/效果）',
  'env.background.enabled': '背景贡献',
  'env.background.mode': '背景模式',
  'env.background.color': '背景纯色',
  'env.background.gradient.type': '渐变类型',
  'env.background.gradient.radial.centerColor': '径向渐变中心色',
  'env.background.gradient.radial.midColor': '径向渐变中段色',
  'env.background.gradient.radial.midOffset': '径向渐变中段位置',
  'env.background.gradient.radial.edgeColor': '径向渐变边缘色',
  'env.background.gradient.radial.centerX': '径向渐变中心 X',
  'env.background.gradient.radial.centerY': '径向渐变中心 Y',
  'env.background.gradient.radial.radius': '径向渐变半径',
  'env.background.gradient.overlayOpacity': '渐变叠加不透明度',
  'env.background.gradient.groundOpacityScale': '地面渐变透明度比例',
  'env.background.vignette.enabled': '暗角',
  'env.background.vignette.color': '暗角颜色',
  'env.background.vignette.topOpacity': '顶部暗角强度',
  'env.background.vignette.bottomOpacity': '底部暗角强度',
  'env.background.vignette.topReach': '顶部暗角范围',
  'env.background.vignette.bottomReach': '底部暗角范围',
  'env.atmosphere.sky.enabled': '启用天空',
  'env.atmosphere.fog.enabled': '启用雾',
  'env.atmosphere.fog.distance': '线性雾距离',
  'env.atmosphere.fog.mode': '雾模式',
  'env.atmosphere.fog.mountain.color': '山地雾色',
  'env.atmosphere.fog.mountain.start': '山地雾起点',
  'env.atmosphere.fog.mountain.density': '山地雾密度',
  'env.atmosphere.fog.mountain.maxOpacity': '山地雾最大不透明度',
  'env.atmosphere.fog.mountain.height.enabled': '雾高度衰减',
  'env.atmosphere.fog.mountain.height.base': '雾基准高度',
  'env.atmosphere.fog.mountain.height.falloff': '雾衰减高度',
  'env.atmosphere.fog.mountain.sunTint.enabled': '雾向光染色',
  'env.atmosphere.fog.mountain.sunTint.strength': '染色强度',
  'env.atmosphere.fog.mountain.sunTint.power': '染色幂次',
  'env.atmosphere.cloud.enabled': '启用云',
  'env.atmosphere.cloud.count': '云数量',
  'env.atmosphere.cloud.altitude': '云高度',
  'env.atmosphere.wind.enabled': '启用全局风',
  'env.atmosphere.wind.strength': '风强度',
  'env.atmosphere.wind.speed': '风速度',
  'env.atmosphere.ambience.enabled': '启用环境音效',
  'env.atmosphere.ambience.biome': '环境生境',
  'env.atmosphere.ambience.volume': '环境音量',
  'env.atmosphere.effects.ao.enabled': 'AO 环境光遮蔽',
  'env.atmosphere.effects.msaa.enabled': 'MSAA 抗锯齿',
  'env.atmosphere.effects.spom.enabled': 'SPOM 视差遮蔽',
}

/** 视口档两档影子字段标签（zones 完整目录由 overview/detail 两档共用） */
const SHADOW_FIELD_LABELS: Record<string, string> = {
  canvasEnabled: '实时阴影贴图',
  castEnabled: '太阳投射',
  modelReceiveShadow: '模型接收阴影',
  modelShadowStrength: '接收强度',
  mapSize: '贴图大小',
  bias: '阴影偏移 bias',
  normalBias: '法线偏置 normalBias',
  radius: '柔和半径 radius',
  near: '阴影近面',
  far: '阴影远面',
  left: '正交盒左',
  right: '正交盒右',
  top: '正交盒上',
  bottom: '正交盒下',
}

/** 山影（远卡山体遮挡）独立节字段标签 */
const TERRAIN_SUN_OCCLUSION_FIELD_LABELS: Record<string, string> = {
  enabled: '山影启用',
  floor: '山影保底下限',
  softness: '山影软影带宽',
  filterRadius: '山影滤波半径',
}

/** 环境光底座（ambient）节字段标签 */
const AMBIENT_FIELD_LABELS: Record<string, string> = {
  enabled: '底座开关',
  intensity: '底座强度',
  color: '底座颜色',
}

/** 半球光（hemisphere，旧补光去向）节字段标签 */
const HEMISPHERE_FIELD_LABELS: Record<string, string> = {
  enabled: '半球光开关',
  intensity: '半球光强度',
  skyColor: '天光色',
  groundColor: '地色',
}

/** 太阳（方向光 directional）节字段标签 */
const DIRECTIONAL_FIELD_LABELS: Record<string, string> = {
  enabled: '启用太阳',
  color: '太阳颜色',
  intensity: '太阳强度',
  direction: '太阳方向',
  followGaze: '跟随注视点',
}

/** 视口档内五组节 → 叶字段标签表（阴影/山影沿用既有表） */
const ZONE_GROUP_FIELD_LABELS: Record<string, Record<string, string>> = {
  ambient: AMBIENT_FIELD_LABELS,
  hemisphere: HEMISPHERE_FIELD_LABELS,
  directional: DIRECTIONAL_FIELD_LABELS,
  shadow: SHADOW_FIELD_LABELS,
  terrainSunOcclusion: TERRAIN_SUN_OCCLUSION_FIELD_LABELS,
}

/**
 * 稳定叶路径 → 中文稳定标签：目录精确命中 → 结构模式（混交行/视口档/字典键）
 * → 原样路径兜底（含糊度为零：路径本身可见）。
 */
export function resolveSeedthreeFieldLabel(path: string): string {
  const exact = SEEDTHREE_FIELD_LABELS[path]
  if (exact) return exact
  const zoneMatch = path.match(/^env\.lighting\.zones\.(overview|detail)\.(.+)$/)
  if (zoneMatch) {
    const zoneLabel = zoneMatch[1] === 'overview' ? '全景' : '详情'
    const rest = (zoneMatch[2] ?? '').split('.')
    const group = rest[0] ?? ''
    const leaf = rest[1] ?? ''
    const table = ZONE_GROUP_FIELD_LABELS[group]
    if (table) return `环境${zoneLabel}${table[leaf] ?? zoneMatch[2] ?? path}`
  }
  const mixMatch = path.match(/^trees\.speciesMix\.(\d+)\.(.+)$/)
  if (mixMatch) {
    const row = Number(mixMatch[1]) + 1
    const rest = mixMatch[2] ?? ''
    if (rest === 'species') return `混交第 ${row} 行物种`
    if (rest === 'weight') return `混交第 ${row} 行权重`
    if (rest === 'seed') return `混交第 ${row} 行种子`
    if (rest.startsWith('controls.'))
      return `混交第 ${row} 行参数 ${rest.slice('controls.'.length)}`
    if (rest.startsWith('lod.')) return `混交第 ${row} 行优化 ${rest.slice('lod.'.length)}`
  }
  if (path.startsWith('trees.controls.')) return `树木参数 ${path.slice('trees.controls.'.length)}`
  if (path.startsWith('trees.lod.')) return `树木优化 ${path.slice('trees.lod.'.length)}`
  return path
}

// ── 差异收集（预设 + 环境） ─────────────────────────────────────────────────

/**
 * 递归收集稳定叶差异（`before` = 基线值，`after` = 草稿值）：
 * - 两侧同为普通对象 → 按键并集（排序）下钻；
 * - 两侧同为数组 → 按下标成对下钻（一侧缺失该侧记 undefined，整项一条，不逐叶展开）；
 * - 其余按叶比较（稳定序列化），不同才产出。
 */
function walkCollect(
  path: string,
  draft: unknown,
  baseline: unknown,
  out: SeedthreeFieldChange[],
): void {
  const join = (seg: string) => (path ? `${path}.${seg}` : seg)
  if (isPlainObject(draft) && isPlainObject(baseline)) {
    const keys = Array.from(new Set([...Object.keys(draft), ...Object.keys(baseline)])).sort()
    for (const key of keys) walkCollect(join(key), draft[key], baseline[key], out)
    return
  }
  if (Array.isArray(draft) && Array.isArray(baseline)) {
    const n = Math.max(draft.length, baseline.length)
    for (let i = 0; i < n; i += 1) walkCollect(join(String(i)), draft[i], baseline[i], out)
    return
  }
  if (!isSameValue(draft, baseline)) {
    out.push({ path, label: resolveSeedthreeFieldLabel(path), before: baseline, after: draft })
  }
}

/**
 * 预设范围差异（方案 §4.1.2 / §4.2）：配置叶路径逐叶比较；预设名称作为独立一项
 * `presetName`（名称由页面持有，经 `names` 注入——省略时无名称项）。
 *
 * @param draft 当前预设草稿（归一化 `SeedthreePresetConfig`）
 * @param baseline 预设基线（同形状；新建无基线时传与草稿同形的默认配置）
 * @param names `presetName` 当前名称 / `baselineName` 名称基线（缺省按 `''` 处理）
 * @returns 新数组；不改输入。保存条差异计数与变更 Drawer 共用本结果（计数 = 长度）。
 */
export function collectSeedthreeChanges(
  draft: SeedthreePresetConfig,
  baseline: SeedthreePresetConfig,
  names?: { presetName?: string; baselineName?: string },
): SeedthreeFieldChange[] {
  const out: SeedthreeFieldChange[] = []
  if (names && (names.presetName !== undefined || names.baselineName !== undefined)) {
    const before = names.baselineName ?? ''
    const after = names.presetName ?? ''
    if (before !== after) {
      out.push({ path: 'presetName', label: '预设名称', before, after })
    }
  }
  walkCollect('', draft, baseline, out)
  return out
}

/**
 * 环境范围差异：与预设同一 walker，叶路径统一加 `env.` 前缀
 * （如 `env.lighting.zones.overview.shadow.left`、`env.atmosphere.fog.mode`）。
 * 草稿/基线 = **当前环境预设**的 `SceneEnvironmentConfig`（I-04：保存绑定当前预设 id）。
 *
 * @param names `presetName` 当前名称 / `baselineName` 名称基线（缺省按 `''` 处理）。
 *   名称由页面持有、不在配置 JSON 内，但**确属草稿内容**（保存随 PUT 提交、撤销从基线还原）：
 *   与 `collectSeedthreeChanges` 同款独立项 `env.presetName`——省略该项会让「只改名未保存」
 *   计 0 处，切换/删除/回滚前的草稿确认随之放行，改名被静默丢弃（方案 §4.2）。
 */
export function collectSeedthreeEnvChanges(
  envDraft: SceneEnvironmentConfig,
  envBaseline: SceneEnvironmentConfig,
  names?: { presetName?: string; baselineName?: string },
): SeedthreeFieldChange[] {
  const out: SeedthreeFieldChange[] = []
  if (names && (names.presetName !== undefined || names.baselineName !== undefined)) {
    const before = names.baselineName ?? ''
    const after = names.presetName ?? ''
    if (before !== after) {
      out.push({ path: 'env.presetName', label: '环境预设名称', before, after })
    }
  }
  walkCollect('env', envDraft, envBaseline, out)
  return out
}

// ── 参数导航索引 ────────────────────────────────────────────────────────────

/** 条件原因链：取第一个非空原因（优先级 = 传入顺序） */
function firstReason(...candidates: Array<string | undefined>): string | undefined {
  return candidates.find(c => typeof c === 'string' && c.length > 0)
}

/** descriptorKey 同式内联（词表条目以 key 或 path 标识；见文件头零 React 边界说明） */
function keyOfDescriptor(desc: SeedthreeControlDescriptor): string {
  return desc.key ?? desc.path ?? ''
}

/** 面板固定剔除的词表键（树级种子已提升为 `trees.seed`，与 TreeConfigPanel 过滤口径一致） */
const EXCLUDED_VOCAB_KEYS = new Set(['seed'])

interface TargetSpec {
  label: string
  screen: 'preset' | 'environment'
  element?: SeedthreeEditorKey
  treeGroup?: SeedthreeTreeGroup
  placementTopic?: SeedthreePlacementTopic
  environmentSection?: SeedthreeEnvironmentSection
  fieldPath: string
  mixIndex?: number
  unavailableReason?: string
}

function pushTarget(out: SeedthreeParameterTarget[], spec: TargetSpec): void {
  out.push({
    id: `${spec.screen}:${spec.fieldPath}`,
    label: spec.label,
    screen: spec.screen,
    ...(spec.element !== undefined ? { element: spec.element } : {}),
    ...(spec.treeGroup !== undefined ? { treeGroup: spec.treeGroup } : {}),
    ...(spec.placementTopic !== undefined ? { placementTopic: spec.placementTopic } : {}),
    ...(spec.environmentSection !== undefined
      ? { environmentSection: spec.environmentSection }
      : {}),
    fieldPath: spec.fieldPath,
    ...(spec.mixIndex !== undefined ? { mixIndex: spec.mixIndex } : {}),
    ...(spec.unavailableReason !== undefined ? { unavailableReason: spec.unavailableReason } : {}),
  })
}

/** 元素族（草/灌木/岩石/枯枝同构；rocks 无兜底开关——P-01 覆盖表） */
const ELEMENT_FAMILIES: Array<{ element: SeedthreeEditorKey; root: string; name: string }> = [
  { element: 'grass', root: 'grass', name: '草' },
  { element: 'shrubs', root: 'shrubs', name: '灌木' },
  { element: 'rocks', root: 'rocks', name: '岩石' },
  { element: 'fallenLimbs', root: 'fallenLimbs', name: '枯枝' },
]

/** 视口档两档（zones 目录顺序：全景 → 详情） */
const LIGHTING_ZONES: Array<{ zone: 'overview' | 'detail'; label: string }> = [
  { zone: 'overview', label: '全景' },
  { zone: 'detail', label: '详情' },
]

/** 词表组 → 树参数组映射（material 组消费词表 global 组，与 TreeConfigPanel 同口径） */
const VOCAB_GROUP_TO_TREE_GROUP: Array<{
  schemaGroup: 'shape' | 'advanced' | 'global' | 'lod'
  treeGroup: SeedthreeTreeGroup
}> = [
  { schemaGroup: 'shape', treeGroup: 'shape' },
  { schemaGroup: 'advanced', treeGroup: 'advanced' },
  { schemaGroup: 'global', treeGroup: 'material' },
  { schemaGroup: 'lod', treeGroup: 'lod' },
]

/**
 * 2026-10-12 修订（协调者单点请求；P-01 确认点①已在 I-03 落地）：`showLeaves` /
 * `tileWorldSize` 的渲染组已由树叶材质组迁入 lod 组（方案 §3 目标 trees-lod；渲染侧见
 * `seedthreePanelFocus.ts` 的 `TREE_CONTROL_GROUP_OVERRIDES` 文档性登记）。索引的
 * `treeGroup` 与渲染组同口径，消除双权威；两键仍在词表 global 组，字典路径
 * （fieldPath = `trees.controls.<key>`）与 patch 写入位置不变。
 */
const LOD_GROUP_CONTROL_KEY_OVERRIDES: ReadonlySet<string> = new Set([
  'showLeaves',
  'tileWorldSize',
])

export interface SeedthreeParameterIndexInput {
  /** 当前预设草稿（归一化 `SeedthreePresetConfig`；页面单点持有） */
  presetDraft: SeedthreePresetConfig
  /**
   * 当前环境预设草稿（归一化 `SceneEnvironmentConfig`；I-04 起按预设 id 持有）。
   * 未提供时不收录环境参数条目。
   */
  envDraft?: SceneEnvironmentConfig
  /**
   * 已缓存词表（species key → `SeedthreeSchemaResponse | null | undefined`）。
   * 只消费页面已取回的 schema——**不在本函数内扇出请求**；未缓存的物种仅产出
   * 草稿字典可见的标注条目（词表未下发），不编造描述符。
   */
  schemasBySpecies?: Record<string, SeedthreeSchemaResponse | null | undefined>
  /**
   * 混交激活行下标（仅 speciesMix 非空时有意义）。越界/非法视为「无激活行」：
   * 动态条目回落主物种（`trees.controls.*`，无 mixIndex）——行删除后以新草稿重建
   * 索引即自然收敛，本函数不持任何缓存。
   */
  activeMixIndex?: number
}

/**
 * 构建参数导航索引（方案 §4.2）：固定条目 = 覆盖表字段路径（参数目录，非物种词表）；
 * 动态条目 = 当前编辑对象（混交激活行或主物种）已缓存 schema 的 shape/advanced/global/lod
 * 描述符 + 草稿字典中词表未下发的键（标注条目）。
 *
 * - `fieldPath` 与 `collectSeedthreeChanges` 的 path 同一口径（导航聚焦锚点）；
 * - 条件字段给 `unavailableReason`，不自动改值、不自动启用；
 * - `mixIndex` 仅对激活行条目给出；
 * - 环境外环快捷编辑不产生重复条目：快捷编辑写的就是同一份环境草稿，目标仍归环境屏。
 */
export function buildSeedthreeParameterIndex(
  input: SeedthreeParameterIndexInput,
): SeedthreeParameterTarget[] {
  const out: SeedthreeParameterTarget[] = []
  const schemas = input.schemasBySpecies ?? {}
  const trees = input.presetDraft?.trees

  if (input.presetDraft && trees) {
    collectPresetTargets(out, input, schemas)
  }
  if (input.envDraft) {
    collectEnvironmentTargets(out, input.envDraft)
  }
  return out
}

function collectPresetTargets(
  out: SeedthreeParameterTarget[],
  input: SeedthreeParameterIndexInput,
  schemas: Record<string, SeedthreeSchemaResponse | null | undefined>,
): void {
  const preset = input.presetDraft
  const trees = preset.trees
  const treeOff = trees.enabled ? undefined : '树木已停用，参数保留'
  const mixRows: SeedthreeTreeSpeciesConfig[] = Array.isArray(trees.speciesMix)
    ? trees.speciesMix
    : []
  const isMix = mixRows.length > 0
  const activeRaw = input.activeMixIndex
  const activeIndex =
    typeof activeRaw === 'number' &&
    Number.isInteger(activeRaw) &&
    activeRaw >= 0 &&
    activeRaw < mixRows.length
      ? activeRaw
      : undefined

  // 预设级：植被层总开关（预设上下条，无元素页归属）
  pushTarget(out, { label: '植被层启用', screen: 'preset', fieldPath: 'enabled' })
  pushTarget(out, {
    label: '表面着色器预设（叠加）',
    screen: 'preset',
    element: 'surface',
    fieldPath: 'surface.presetId',
  })

  // 树页首
  pushTarget(out, {
    label: '启用树木',
    screen: 'preset',
    element: 'trees',
    fieldPath: 'trees.enabled',
  })
  pushTarget(out, {
    label: '树木物种',
    screen: 'preset',
    element: 'trees',
    fieldPath: 'trees.species',
    unavailableReason: isMix ? '多物种混交模式下由混交行接管' : undefined,
  })
  pushTarget(out, {
    label: '树木随机种子',
    screen: 'preset',
    element: 'trees',
    fieldPath: 'trees.seed',
    unavailableReason: isMix ? '多物种混交模式下忽略（使用混交行种子）' : undefined,
  })

  // 混交行（全部行按 index path 建目；行删除后以新草稿重建即更新）
  if (isMix) {
    pushTarget(out, {
      label: '混交分布方式',
      screen: 'preset',
      element: 'trees',
      fieldPath: 'trees.mixMode',
    })
    mixRows.forEach((_, i) => {
      const active = i === activeIndex
      const rowBase = {
        screen: 'preset' as const,
        element: 'trees' as const,
        mixIndex: active ? i : undefined,
        unavailableReason: treeOff,
      }
      pushTarget(out, {
        ...rowBase,
        label: `混交第 ${i + 1} 行物种`,
        fieldPath: `trees.speciesMix.${i}.species`,
      })
      pushTarget(out, {
        ...rowBase,
        label: `混交第 ${i + 1} 行权重`,
        fieldPath: `trees.speciesMix.${i}.weight`,
      })
      pushTarget(out, {
        ...rowBase,
        label: `混交第 ${i + 1} 行种子`,
        fieldPath: `trees.speciesMix.${i}.seed`,
      })
    })
  }

  // 动态词表条目：当前编辑对象（激活行或主物种）
  const editingRow = isMix && activeIndex !== undefined ? mixRows[activeIndex] : undefined
  const controlsPrefix = editingRow ? `trees.speciesMix.${activeIndex}.controls` : 'trees.controls'
  const lodPrefix = editingRow ? `trees.speciesMix.${activeIndex}.lod` : 'trees.lod'
  const editingSpecies = editingRow ? editingRow.species : trees.species
  const schema = editingSpecies ? schemas[editingSpecies] : undefined
  collectVocabularyTargets(out, {
    schema,
    controlsDict: editingRow?.controls ?? trees.controls ?? {},
    lodDict: editingRow?.lod ?? trees.lod ?? {},
    controlsPrefix,
    lodPrefix,
    mixIndex: editingRow ? activeIndex : undefined,
    treeOff,
  })

  // 放置任务一：覆盖与疏密（树关闭仍可编辑——VAL-01；count 为已弃用兼容字段）
  const coverageBase = {
    screen: 'preset' as const,
    element: 'trees' as const,
    treeGroup: 'placement' as const,
    placementTopic: 'coverage' as const,
  }
  pushTarget(out, { ...coverageBase, label: '最大放置半径', fieldPath: 'trees.placement.radius' })
  pushTarget(out, { ...coverageBase, label: '最小树距', fieldPath: 'trees.placement.minDist' })
  pushTarget(out, { ...coverageBase, label: '最大树距', fieldPath: 'trees.placement.maxDist' })
  pushTarget(out, {
    ...coverageBase,
    label: '覆盖范围跟随包围盒',
    fieldPath: 'trees.placement.useMeshBounds',
  })
  pushTarget(out, { ...coverageBase, label: '贴地偏移', fieldPath: 'trees.placement.heightOffset' })
  pushTarget(out, {
    ...coverageBase,
    label: '树木数量（兼容字段）',
    fieldPath: 'trees.placement.count',
    unavailableReason: '已弃用字段，无编辑控件（树数按密度自动规划）',
  })

  // 放置任务二：距离与精度
  const distanceBase = { ...coverageBase, placementTopic: 'distance' as const }
  const lodMetric = trees.farCard?.lodMetric === 'screen' ? 'screen' : 'distance'
  const screenModeReason = lodMetric === 'screen' ? '屏幕尺寸模式下近中景不参与分档' : undefined
  pushTarget(out, {
    ...distanceBase,
    label: '远景分层方式',
    fieldPath: 'trees.farCard.lodMetric',
    unavailableReason: treeOff,
  })
  pushTarget(out, {
    ...distanceBase,
    label: '近景高精度距离',
    fieldPath: 'trees.rings.nearRadius',
    unavailableReason: firstReason(treeOff, screenModeReason),
  })
  pushTarget(out, {
    ...distanceBase,
    label: '中景显示距离',
    fieldPath: 'trees.rings.middleRadius',
    unavailableReason: firstReason(treeOff, screenModeReason),
  })
  pushTarget(out, {
    ...distanceBase,
    label: '远景水平覆盖范围',
    fieldPath: 'trees.rings.farRadius',
  })

  // 放置任务三：远景树卡
  const farBase = { ...coverageBase, placementTopic: 'far' as const }
  const quality =
    trees.farCard?.quality === 'low' || trees.farCard?.quality === 'balanced'
      ? trees.farCard.quality
      : 'legacy'
  pushTarget(out, {
    ...farBase,
    label: '远环树卡画质',
    fieldPath: 'trees.farCard.quality',
    unavailableReason: treeOff,
  })
  pushTarget(out, {
    ...farBase,
    label: '显示远环水平树卡',
    fieldPath: 'trees.showHorizontalCard',
    unavailableReason: firstReason(
      treeOff,
      quality !== 'legacy' ? '仅兼容档消费，存储值保留以便回退' : undefined,
    ),
  })
  const legacyLightingReason =
    quality === 'balanced' ? '均衡画质档不消费旧光照组（参数保留供回退）' : undefined
  const legacyLightingBase = {
    ...farBase,
    unavailableReason: firstReason(treeOff, legacyLightingReason),
  }
  pushTarget(out, {
    ...legacyLightingBase,
    label: '环境补光 R',
    fieldPath: 'trees.farCard.lighting.ambient.0',
  })
  pushTarget(out, {
    ...legacyLightingBase,
    label: '环境补光 G',
    fieldPath: 'trees.farCard.lighting.ambient.1',
  })
  pushTarget(out, {
    ...legacyLightingBase,
    label: '环境补光 B',
    fieldPath: 'trees.farCard.lighting.ambient.2',
  })
  pushTarget(out, {
    ...legacyLightingBase,
    label: '体积法线向上偏置',
    fieldPath: 'trees.farCard.lighting.upBias',
  })
  pushTarget(out, {
    ...legacyLightingBase,
    label: '太阳强度压缩上限',
    fieldPath: 'trees.farCard.lighting.sunCap',
  })
  pushTarget(out, {
    ...legacyLightingBase,
    label: '色调 R',
    fieldPath: 'trees.farCard.lighting.tint.0',
  })
  pushTarget(out, {
    ...legacyLightingBase,
    label: '色调 G',
    fieldPath: 'trees.farCard.lighting.tint.1',
  })
  pushTarget(out, {
    ...legacyLightingBase,
    label: '色调 B',
    fieldPath: 'trees.farCard.lighting.tint.2',
  })
  const colorAdjustReason = quality !== 'balanced' ? '仅均衡档生效，参数保留' : undefined
  const colorAdjustBase = { ...farBase, unavailableReason: firstReason(treeOff, colorAdjustReason) }
  pushTarget(out, {
    ...colorAdjustBase,
    label: '增强档亮度',
    fieldPath: 'trees.farCard.colorAdjust.brightness',
  })
  pushTarget(out, {
    ...colorAdjustBase,
    label: '增强档色调 R',
    fieldPath: 'trees.farCard.colorAdjust.tint.0',
  })
  pushTarget(out, {
    ...colorAdjustBase,
    label: '增强档色调 G',
    fieldPath: 'trees.farCard.colorAdjust.tint.1',
  })
  pushTarget(out, {
    ...colorAdjustBase,
    label: '增强档色调 B',
    fieldPath: 'trees.farCard.colorAdjust.tint.2',
  })
  pushTarget(out, {
    ...colorAdjustBase,
    label: '增强档 AO 强度',
    fieldPath: 'trees.farCard.colorAdjust.aoStrength',
  })
  pushTarget(out, {
    ...colorAdjustBase,
    label: '增强档透光强度',
    fieldPath: 'trees.farCard.colorAdjust.transmission',
  })
  // 距离淡出（均衡档专属；切档/开关不清参数）
  const fadeBaseReason = firstReason(
    treeOff,
    quality !== 'balanced' ? '距离淡出仅均衡档可用，参数保留' : undefined,
  )
  const fadeEnabled = trees.farCard?.farFade?.enabled === true
  const fadeAuto = trees.farCard?.farFade?.autoDistance === true
  pushTarget(out, {
    ...farBase,
    label: '远环树卡距离淡出',
    fieldPath: 'trees.farCard.farFade.enabled',
    unavailableReason: fadeBaseReason,
  })
  pushTarget(out, {
    ...farBase,
    label: '淡出距离口径',
    fieldPath: 'trees.farCard.farFade.mode',
    unavailableReason: fadeBaseReason,
  })
  pushTarget(out, {
    ...farBase,
    label: '按覆盖范围自动推导区间',
    fieldPath: 'trees.farCard.farFade.autoDistance',
    unavailableReason: firstReason(
      fadeBaseReason,
      !(Number(trees.rings?.farRadius) > 0) ? '远景范围为不限（0），无法自动推导区间' : undefined,
    ),
  })
  const fadeDistanceReason = firstReason(
    fadeBaseReason,
    !fadeEnabled ? '淡出未启用，参数保留' : undefined,
    fadeAuto ? '自适应窗口推导中，手动区间保留' : undefined,
  )
  pushTarget(out, {
    ...farBase,
    label: '远环淡出起点',
    fieldPath: 'trees.farCard.farFade.distance.start',
    unavailableReason: fadeDistanceReason,
  })
  pushTarget(out, {
    ...farBase,
    label: '远环淡出终点',
    fieldPath: 'trees.farCard.farFade.distance.end',
    unavailableReason: fadeDistanceReason,
  })
  pushTarget(out, {
    ...farBase,
    label: '远环碎化颗粒密度',
    fieldPath: 'trees.farCard.farFade.grain',
    unavailableReason: firstReason(
      fadeBaseReason,
      !fadeEnabled ? '淡出未启用，参数保留' : undefined,
    ),
  })

  // 放置任务四：更远林冠
  const outerBase = { ...coverageBase, placementTopic: 'outer' as const }
  const outerRing = trees.outerRing
  const outerOff = outerRing?.enabled ? undefined : '更远林冠未启用，参数保留'
  pushTarget(out, {
    ...outerBase,
    label: '更远环立体林冠',
    fieldPath: 'trees.outerRing.enabled',
    unavailableReason: treeOff,
  })
  const outerChildReason = firstReason(treeOff, outerOff)
  pushTarget(out, {
    ...outerBase,
    label: '意向交接起点',
    fieldPath: 'trees.outerRing.startRadius',
    unavailableReason: outerChildReason,
  })
  pushTarget(out, {
    ...outerBase,
    label: '新层终点（0=不限）',
    fieldPath: 'trees.outerRing.endRadius',
    unavailableReason: outerChildReason,
  })
  pushTarget(out, {
    ...outerBase,
    label: '更远环画质',
    fieldPath: 'trees.outerRing.quality',
    unavailableReason: outerChildReason,
  })
  pushTarget(out, {
    ...outerBase,
    label: '自然色差',
    fieldPath: 'trees.outerRing.appearance.variation',
    unavailableReason: outerChildReason,
  })
  pushTarget(out, {
    ...outerBase,
    label: '树卡密度',
    fieldPath: 'trees.outerRing.appearance.density',
    unavailableReason: outerChildReason,
  })
  pushTarget(out, {
    ...outerBase,
    label: '树冠大小',
    fieldPath: 'trees.outerRing.appearance.crownScale',
    unavailableReason: outerChildReason,
  })
  pushTarget(out, {
    ...outerBase,
    label: '树下阴影与地形遮蔽',
    fieldPath: 'trees.outerRing.appearance.shadows',
    unavailableReason: outerChildReason,
  })
  pushTarget(out, {
    ...outerBase,
    label: '树冠体积感',
    fieldPath: 'trees.outerRing.appearance.volume',
    unavailableReason: outerChildReason,
  })
  pushTarget(out, {
    ...outerBase,
    label: '冠内遮蔽',
    fieldPath: 'trees.outerRing.appearance.occlusion',
    unavailableReason: outerChildReason,
  })
  pushTarget(out, {
    ...outerBase,
    label: '叶片透光',
    fieldPath: 'trees.outerRing.appearance.transmission',
    unavailableReason: outerChildReason,
  })
  pushTarget(out, {
    ...outerBase,
    label: '超远淡出',
    fieldPath: 'trees.outerRing.farFade.enabled',
    unavailableReason: outerChildReason,
  })
  pushTarget(out, {
    ...outerBase,
    label: '超远淡出起点',
    fieldPath: 'trees.outerRing.farFade.distance.start',
    unavailableReason: firstReason(
      outerChildReason,
      outerRing?.farFade?.enabled ? undefined : '淡出未启用，参数保留',
    ),
  })
  pushTarget(out, {
    ...outerBase,
    label: '超远淡出终点',
    fieldPath: 'trees.outerRing.farFade.distance.end',
    unavailableReason: firstReason(
      outerChildReason,
      outerRing?.farFade?.enabled ? undefined : '淡出未启用，参数保留',
    ),
  })
  pushTarget(out, {
    ...outerBase,
    label: '超远碎化颗粒密度',
    fieldPath: 'trees.outerRing.farFade.grain',
    unavailableReason: outerChildReason,
  })

  // 元素族（草/灌木/岩石/枯枝）
  for (const family of ELEMENT_FAMILIES) {
    const cfg = (preset as unknown as Record<string, SeedthreeElementConfig | undefined>)[
      family.root
    ]
    const off = cfg?.enabled ? undefined : '元素已停用，参数保留'
    const base = { screen: 'preset' as const, element: family.element }
    pushTarget(out, { ...base, label: `启用${family.name}`, fieldPath: `${family.root}.enabled` })
    pushTarget(out, {
      ...base,
      label: `${family.name}密度`,
      fieldPath: `${family.root}.density`,
      unavailableReason: off,
    })
    pushTarget(out, {
      ...base,
      label: `${family.name}数量（兼容字段）`,
      fieldPath: `${family.root}.count`,
      unavailableReason: '已弃用字段，无编辑控件（密度制）',
    })
    pushTarget(out, {
      ...base,
      label:
        family.element === 'rocks' ? '岩石兜底（兼容保留，无控件）' : `${family.name}程序化兜底`,
      fieldPath: `${family.root}.fallback`,
      unavailableReason:
        family.element === 'rocks' ? '岩石为程序化几何，无兜底开关（字段兼容保留）' : off,
    })
    if (family.element === 'grass') {
      pushTarget(out, {
        ...base,
        label: '草风动',
        fieldPath: 'grass.wind',
        unavailableReason: off,
      })
    }
    pushTarget(out, {
      ...base,
      label: `${family.name}显示距离`,
      fieldPath: `${family.root}.rings.displayRadius`,
      unavailableReason: off,
    })
    pushTarget(out, {
      ...base,
      label: `${family.name}最小尺寸`,
      fieldPath: `${family.root}.scale.min`,
      unavailableReason: off,
    })
    pushTarget(out, {
      ...base,
      label: `${family.name}最大尺寸`,
      fieldPath: `${family.root}.scale.max`,
      unavailableReason: off,
    })
  }

  // 地表协调（surface 元素页；未接入项只读保留并给原因）
  const sc = preset.surfaceCoordination
  const scOff = sc?.enabled ? undefined : '地表协调未启用，参数保留'
  const scBase = { screen: 'preset' as const, element: 'surface' as const }
  const notDelivered = '未接入能力，只读保留'
  const compatOnly = '兼容保留字段，无编辑控件'
  pushTarget(out, { ...scBase, label: '启用地表协调', fieldPath: 'surfaceCoordination.enabled' })
  pushTarget(out, {
    ...scBase,
    label: '地表模式',
    fieldPath: 'surfaceCoordination.mode',
    unavailableReason: scOff,
  })
  pushTarget(out, {
    ...scBase,
    label: '与原纹理混合比例',
    fieldPath: 'surfaceCoordination.blend',
    unavailableReason: firstReason(
      scOff,
      sc?.mode !== 'blend' ? '地表模式非混合，参数保留' : undefined,
    ),
  })
  pushTarget(out, {
    ...scBase,
    label: '地表颜色来源',
    fieldPath: 'surfaceCoordination.color.source',
    unavailableReason: scOff,
  })
  pushTarget(out, {
    ...scBase,
    label: '回退色',
    fieldPath: 'surfaceCoordination.color.fallback',
    unavailableReason: scOff,
  })
  pushTarget(out, {
    ...scBase,
    label: '自定义地表颜色',
    fieldPath: 'surfaceCoordination.color.custom',
    unavailableReason: scOff,
  })
  pushTarget(out, {
    ...scBase,
    label: '协调强度',
    fieldPath: 'surfaceCoordination.color.strength',
    unavailableReason: firstReason(
      scOff,
      sc?.color?.source !== 'trees' ? '颜色来源非树木叶色，参数保留' : undefined,
    ),
  })
  for (const key of ['brightness', 'saturation', 'warmth'] as const) {
    pushTarget(out, {
      ...scBase,
      label: key === 'brightness' ? '亮度' : key === 'saturation' ? '饱和度' : '暖度',
      fieldPath: `surfaceCoordination.color.${key}`,
      unavailableReason: scOff,
    })
  }
  pushTarget(out, {
    ...scBase,
    label: '纹理来源（未接入）',
    fieldPath: 'surfaceCoordination.texture.source',
    unavailableReason: '未接入地表资产能力，只读保留',
  })
  pushTarget(out, {
    ...scBase,
    label: '纹理资产 id（未接入）',
    fieldPath: 'surfaceCoordination.texture.assetId',
    unavailableReason: '未接入地表资产能力，只读保留',
  })
  for (const key of ['worldSize', 'rotation', 'detail'] as const) {
    pushTarget(out, {
      ...scBase,
      label: key === 'worldSize' ? '纹理尺寸' : key === 'rotation' ? '纹理旋转' : '程序纹理细节',
      fieldPath: `surfaceCoordination.texture.${key}`,
      unavailableReason: scOff,
    })
  }
  for (const key of [
    'surfaceCoordination.space.origin.0',
    'surfaceCoordination.space.origin.1',
    'surfaceCoordination.space.origin.2',
    'surfaceCoordination.space.seed',
  ]) {
    pushTarget(out, {
      ...scBase,
      label: resolveSeedthreeFieldLabel(key),
      fieldPath: key,
      unavailableReason: compatOnly,
    })
  }
  pushTarget(out, {
    ...scBase,
    label: '林片尺度',
    fieldPath: 'surfaceCoordination.patch.size',
    unavailableReason: scOff,
  })
  pushTarget(out, {
    ...scBase,
    label: '林片色差',
    fieldPath: 'surfaceCoordination.patch.variation',
    unavailableReason: scOff,
  })
  pushTarget(out, {
    ...scBase,
    label: '细节缩放（兼容字段）',
    fieldPath: 'surfaceCoordination.detail.scale',
    unavailableReason: compatOnly,
  })
  pushTarget(out, {
    ...scBase,
    label: '微表面强度',
    fieldPath: 'surfaceCoordination.detail.normalStrength',
    unavailableReason: scOff,
  })
  pushTarget(out, {
    ...scBase,
    label: '粗糙度',
    fieldPath: 'surfaceCoordination.roughness',
    unavailableReason: scOff,
  })
  for (const key of ['enabled', 'strength', 'radiusScale', 'softness'] as const) {
    pushTarget(out, {
      ...scBase,
      label: resolveSeedthreeFieldLabel(`surfaceCoordination.contact.${key}`),
      fieldPath: `surfaceCoordination.contact.${key}`,
      unavailableReason: notDelivered,
    })
  }
  for (const key of [
    'source',
    'assetId',
    'excludeAssetId',
    'slope.min',
    'slope.max',
    'height.min',
    'height.max',
    'feather',
  ] as const) {
    pushTarget(out, {
      ...scBase,
      label: resolveSeedthreeFieldLabel(`surfaceCoordination.mask.${key}`),
      fieldPath: `surfaceCoordination.mask.${key}`,
      unavailableReason: notDelivered,
    })
  }
  pushTarget(out, {
    ...scBase,
    label: '超远地表模式',
    fieldPath: 'surfaceCoordination.far.mode',
    unavailableReason: scOff,
  })
  const farRestoreReason = firstReason(
    scOff,
    sc?.far?.mode !== 'original' ? '超远地表非恢复模式，参数保留' : undefined,
  )
  pushTarget(out, {
    ...scBase,
    label: '回原起点',
    fieldPath: 'surfaceCoordination.far.start',
    unavailableReason: farRestoreReason,
  })
  pushTarget(out, {
    ...scBase,
    label: '回原终点',
    fieldPath: 'surfaceCoordination.far.end',
    unavailableReason: farRestoreReason,
  })

  // 森林环带（未交付：无 editor key，仅完整参数抽屉可见）
  const forestBase = {
    screen: 'preset' as const,
    unavailableReason: '森林环带未交付，仅完整参数抽屉可见',
  }
  pushTarget(out, {
    ...forestBase,
    label: '森林环带启用（未交付）',
    fieldPath: 'forestRing.enabled',
  })
  pushTarget(out, { ...forestBase, label: '森林环带数量（未交付）', fieldPath: 'forestRing.count' })
  pushTarget(out, {
    ...forestBase,
    label: '森林环带半径（未交付）',
    fieldPath: 'forestRing.radius',
  })
}

/** 动态词表条目：已缓存 schema 描述符（descriptorKey 为身份）+ 草稿字典未知键标注 */
function collectVocabularyTargets(
  out: SeedthreeParameterTarget[],
  ctx: {
    schema: SeedthreeSchemaResponse | null | undefined
    controlsDict: SeedthreeControlsDict
    lodDict: SeedthreeControlsDict
    controlsPrefix: string
    lodPrefix: string
    mixIndex: number | undefined
    treeOff: string | undefined
  },
): void {
  const temperate = ctx.schema?.biome === 'temperate'
  const knownKeys = new Set<string>()
  for (const mapping of VOCAB_GROUP_TO_TREE_GROUP) {
    const descs = Array.isArray(ctx.schema?.[mapping.schemaGroup])
      ? (ctx.schema?.[mapping.schemaGroup] ?? [])
      : []
    const prefix = mapping.treeGroup === 'lod' ? ctx.lodPrefix : ctx.controlsPrefix
    for (const desc of descs) {
      const key = keyOfDescriptor(desc)
      if (!key || EXCLUDED_VOCAB_KEYS.has(key) || knownKeys.has(key)) continue
      knownKeys.add(key)
      pushTarget(out, {
        label: desc.name || key,
        screen: 'preset',
        element: 'trees',
        treeGroup:
          mapping.treeGroup === 'material' && LOD_GROUP_CONTROL_KEY_OVERRIDES.has(key)
            ? 'lod'
            : mapping.treeGroup,
        fieldPath: `${prefix}.${key}`,
        mixIndex: ctx.mixIndex,
        unavailableReason: firstReason(
          ctx.treeOff,
          desc.temperateOnly && !temperate ? '仅温带物种适用（当前物种不渲染）' : undefined,
        ),
      })
    }
  }
  // 草稿字典中词表未下发的键：仍入索引并标注（不编造控件，导航方定位最近可见组）
  const unknownReason = '词表未下发该参数键（无对应控件，仅草稿值保留）'
  for (const key of Object.keys(ctx.controlsDict)) {
    if (EXCLUDED_VOCAB_KEYS.has(key) || knownKeys.has(key)) continue
    pushTarget(out, {
      label: resolveSeedthreeFieldLabel(`${ctx.controlsPrefix}.${key}`),
      screen: 'preset',
      element: 'trees',
      fieldPath: `${ctx.controlsPrefix}.${key}`,
      mixIndex: ctx.mixIndex,
      unavailableReason: firstReason(ctx.treeOff, unknownReason),
    })
  }
  for (const key of Object.keys(ctx.lodDict)) {
    if (EXCLUDED_VOCAB_KEYS.has(key) || knownKeys.has(key)) continue
    pushTarget(out, {
      label: resolveSeedthreeFieldLabel(`${ctx.lodPrefix}.${key}`),
      screen: 'preset',
      element: 'trees',
      fieldPath: `${ctx.lodPrefix}.${key}`,
      mixIndex: ctx.mixIndex,
      unavailableReason: firstReason(ctx.treeOff, unknownReason),
    })
  }
}

function collectEnvironmentTargets(
  out: SeedthreeParameterTarget[],
  env: SceneEnvironmentConfig,
): void {
  // 天空与灯光（总开关/氛围门常驻卡 + 背景/天空 + 两档 zones 灯组）
  pushTarget(out, {
    label: '环境总开关',
    screen: 'environment',
    environmentSection: 'light',
    fieldPath: 'env.enabled',
  })
  pushTarget(out, {
    label: '氛围（雾/风/云/音效/效果）',
    screen: 'environment',
    environmentSection: 'light',
    fieldPath: 'env.atmosphere.enabled',
  })
  // 背景（Canvas 颜色与 DOM 渐变/暗角同源；mode 是唯一选择器）
  const bgOff = env.background?.enabled ? undefined : '背景已关闭，参数保留'
  pushTarget(out, {
    label: '背景贡献',
    screen: 'environment',
    environmentSection: 'light',
    fieldPath: 'env.background.enabled',
  })
  pushTarget(out, {
    label: '背景模式',
    screen: 'environment',
    environmentSection: 'light',
    fieldPath: 'env.background.mode',
    unavailableReason: bgOff,
  })
  pushTarget(out, {
    label: '背景纯色',
    screen: 'environment',
    environmentSection: 'light',
    fieldPath: 'env.background.color',
    unavailableReason: firstReason(
      bgOff,
      env.background?.mode !== 'color' ? '当前非纯色模式，参数保留' : undefined,
    ),
  })
  const gradientReason = firstReason(
    bgOff,
    env.background?.mode !== 'gradient' ? '当前非渐变模式，参数保留' : undefined,
  )
  for (const key of [
    'env.background.gradient.type',
    'env.background.gradient.radial.centerColor',
    'env.background.gradient.radial.midColor',
    'env.background.gradient.radial.midOffset',
    'env.background.gradient.radial.edgeColor',
    'env.background.gradient.radial.centerX',
    'env.background.gradient.radial.centerY',
    'env.background.gradient.radial.radius',
    'env.background.gradient.overlayOpacity',
    'env.background.gradient.groundOpacityScale',
  ]) {
    pushTarget(out, {
      label: resolveSeedthreeFieldLabel(key),
      screen: 'environment',
      environmentSection: 'light',
      fieldPath: key,
      unavailableReason: gradientReason,
    })
  }
  const vignetteOff = env.background?.vignette?.enabled ? undefined : '暗角未启用，参数保留'
  pushTarget(out, {
    label: '暗角',
    screen: 'environment',
    environmentSection: 'light',
    fieldPath: 'env.background.vignette.enabled',
    unavailableReason: bgOff,
  })
  for (const key of [
    'env.background.vignette.color',
    'env.background.vignette.topOpacity',
    'env.background.vignette.bottomOpacity',
    'env.background.vignette.topReach',
    'env.background.vignette.bottomReach',
  ]) {
    pushTarget(out, {
      label: resolveSeedthreeFieldLabel(key),
      screen: 'environment',
      environmentSection: 'light',
      fieldPath: key,
      unavailableReason: firstReason(bgOff, vignetteOff),
    })
  }
  // 天空（生境派生渐变）
  pushTarget(out, {
    label: '启用天空',
    screen: 'environment',
    environmentSection: 'light',
    fieldPath: 'env.atmosphere.sky.enabled',
    unavailableReason: atmosphereOffReason(env),
  })

  // 两档 zones 灯组（太阳/环境光底座/半球光，按视口档各建目）+ 阴影与山影
  for (const { zone } of LIGHTING_ZONES) {
    const zonePath = `env.lighting.zones.${zone}`
    const zoneOf = (group: string, leaf: string) => `${zonePath}.${group}.${leaf}`
    // 太阳（方向光；方向为 angles/offset 判别联合，整体替换）
    const sunOff = env.lighting?.zones?.[zone]?.directional?.enabled
      ? undefined
      : '太阳未启用，参数保留'
    for (const leaf of ['enabled', 'color', 'intensity', 'direction', 'followGaze'] as const) {
      pushTarget(out, {
        label: resolveSeedthreeFieldLabel(zoneOf('directional', leaf)),
        screen: 'environment',
        environmentSection: 'light',
        fieldPath: zoneOf('directional', leaf),
        unavailableReason: leaf === 'enabled' ? undefined : sunOff,
      })
    }
    // 环境光底座（enabled + 颜色 + 强度）
    const ambientOff = env.lighting?.zones?.[zone]?.ambient?.enabled
      ? undefined
      : '环境光底座未启用，参数保留'
    for (const leaf of ['enabled', 'intensity', 'color'] as const) {
      pushTarget(out, {
        label: resolveSeedthreeFieldLabel(zoneOf('ambient', leaf)),
        screen: 'environment',
        environmentSection: 'light',
        fieldPath: zoneOf('ambient', leaf),
        unavailableReason: leaf === 'enabled' ? undefined : ambientOff,
      })
    }
    // 半球光（旧补光去向；可与底座同开）
    const hemiOff = env.lighting?.zones?.[zone]?.hemisphere?.enabled
      ? undefined
      : '半球光未启用，参数保留'
    for (const leaf of ['enabled', 'intensity', 'skyColor', 'groundColor'] as const) {
      pushTarget(out, {
        label: resolveSeedthreeFieldLabel(zoneOf('hemisphere', leaf)),
        screen: 'environment',
        environmentSection: 'light',
        fieldPath: zoneOf('hemisphere', leaf),
        unavailableReason: leaf === 'enabled' ? undefined : hemiOff,
      })
    }
    // 阴影（四开关语义独立 + 技术参数）
    for (const key of Object.keys(SHADOW_FIELD_LABELS)) {
      pushTarget(out, {
        label: resolveSeedthreeFieldLabel(zoneOf('shadow', key)),
        screen: 'environment',
        environmentSection: 'shadow',
        fieldPath: zoneOf('shadow', key),
      })
    }
    // 山影（远卡山体遮挡，独立管线）
    for (const key of Object.keys(TERRAIN_SUN_OCCLUSION_FIELD_LABELS)) {
      pushTarget(out, {
        label: resolveSeedthreeFieldLabel(zoneOf('terrainSunOcclusion', key)),
        screen: 'environment',
        environmentSection: 'shadow',
        fieldPath: zoneOf('terrainSunOcclusion', key),
      })
    }
  }

  // 雾与云（氛围门内；氛围关闭 = 无贡献，参数保留）
  const atmoOff = atmosphereOffReason(env)
  pushTarget(out, {
    label: '启用雾',
    screen: 'environment',
    environmentSection: 'fog',
    fieldPath: 'env.atmosphere.fog.enabled',
    unavailableReason: atmoOff,
  })
  const fogOff = firstReason(
    atmoOff,
    env.atmosphere?.fog?.enabled ? undefined : '雾未启用，参数保留',
  )
  pushTarget(out, {
    label: '雾模式',
    screen: 'environment',
    environmentSection: 'fog',
    fieldPath: 'env.atmosphere.fog.mode',
    unavailableReason: fogOff,
  })
  pushTarget(out, {
    label: '线性雾距离',
    screen: 'environment',
    environmentSection: 'fog',
    fieldPath: 'env.atmosphere.fog.distance',
    unavailableReason: firstReason(
      fogOff,
      env.atmosphere?.fog?.mode !== 'linear' ? '当前为山地雾模式，参数保留' : undefined,
    ),
  })
  const mountainReason = firstReason(
    fogOff,
    env.atmosphere?.fog?.mode !== 'mountain' ? '当前为线性雾模式，参数保留' : undefined,
  )
  for (const key of ['color', 'start', 'density', 'maxOpacity'] as const) {
    pushTarget(out, {
      label: resolveSeedthreeFieldLabel(`env.atmosphere.fog.mountain.${key}`),
      screen: 'environment',
      environmentSection: 'fog',
      fieldPath: `env.atmosphere.fog.mountain.${key}`,
      unavailableReason: mountainReason,
    })
  }
  const heightOff = env.atmosphere?.fog?.mountain?.height?.enabled
    ? undefined
    : '高度衰减未启用，参数保留'
  for (const key of ['base', 'falloff'] as const) {
    pushTarget(out, {
      label: resolveSeedthreeFieldLabel(`env.atmosphere.fog.mountain.height.${key}`),
      screen: 'environment',
      environmentSection: 'fog',
      fieldPath: `env.atmosphere.fog.mountain.height.${key}`,
      unavailableReason: firstReason(mountainReason, heightOff),
    })
  }
  pushTarget(out, {
    label: '雾向光染色',
    screen: 'environment',
    environmentSection: 'fog',
    fieldPath: 'env.atmosphere.fog.mountain.sunTint.enabled',
    unavailableReason: mountainReason,
  })
  const tintOff = env.atmosphere?.fog?.mountain?.sunTint?.enabled
    ? undefined
    : '向光染色未启用，参数保留'
  for (const key of ['strength', 'power'] as const) {
    pushTarget(out, {
      label: resolveSeedthreeFieldLabel(`env.atmosphere.fog.mountain.sunTint.${key}`),
      screen: 'environment',
      environmentSection: 'fog',
      fieldPath: `env.atmosphere.fog.mountain.sunTint.${key}`,
      unavailableReason: firstReason(mountainReason, tintOff),
    })
  }
  pushTarget(out, {
    label: '启用云',
    screen: 'environment',
    environmentSection: 'fog',
    fieldPath: 'env.atmosphere.cloud.enabled',
    unavailableReason: atmoOff,
  })
  const cloudOff = firstReason(
    atmoOff,
    env.atmosphere?.cloud?.enabled ? undefined : '云未启用，参数保留',
  )
  pushTarget(out, {
    label: '云数量',
    screen: 'environment',
    environmentSection: 'fog',
    fieldPath: 'env.atmosphere.cloud.count',
    unavailableReason: cloudOff,
  })
  pushTarget(out, {
    label: '云高度',
    screen: 'environment',
    environmentSection: 'fog',
    fieldPath: 'env.atmosphere.cloud.altitude',
    unavailableReason: cloudOff,
  })

  // 风与音效
  pushTarget(out, {
    label: '启用全局风',
    screen: 'environment',
    environmentSection: 'motion',
    fieldPath: 'env.atmosphere.wind.enabled',
    unavailableReason: atmoOff,
  })
  const windOff = firstReason(
    atmoOff,
    env.atmosphere?.wind?.enabled ? undefined : '风未启用，参数保留',
  )
  pushTarget(out, {
    label: '风强度',
    screen: 'environment',
    environmentSection: 'motion',
    fieldPath: 'env.atmosphere.wind.strength',
    unavailableReason: windOff,
  })
  pushTarget(out, {
    label: '风速度',
    screen: 'environment',
    environmentSection: 'motion',
    fieldPath: 'env.atmosphere.wind.speed',
    unavailableReason: windOff,
  })
  pushTarget(out, {
    label: '启用环境音效',
    screen: 'environment',
    environmentSection: 'motion',
    fieldPath: 'env.atmosphere.ambience.enabled',
    unavailableReason: atmoOff,
  })
  const ambienceOff = firstReason(
    atmoOff,
    env.atmosphere?.ambience?.enabled ? undefined : '音效未启用，参数保留',
  )
  pushTarget(out, {
    label: '环境生境',
    screen: 'environment',
    environmentSection: 'motion',
    fieldPath: 'env.atmosphere.ambience.biome',
    unavailableReason: ambienceOff,
  })
  pushTarget(out, {
    label: '环境音量',
    screen: 'environment',
    environmentSection: 'motion',
    fieldPath: 'env.atmosphere.ambience.volume',
    unavailableReason: ambienceOff,
  })

  // 渲染效果（三独立开关，不设假总开关）
  for (const key of ['ao', 'msaa', 'spom'] as const) {
    pushTarget(out, {
      label: resolveSeedthreeFieldLabel(`env.atmosphere.effects.${key}.enabled`),
      screen: 'environment',
      environmentSection: 'effects',
      fieldPath: `env.atmosphere.effects.${key}.enabled`,
      unavailableReason: atmoOff,
    })
  }
}

/** 氛围门（atmosphere.enabled）关闭原因：门本身不给原因，门下条目统一引用 */
function atmosphereOffReason(env: SceneEnvironmentConfig): string | undefined {
  return env.atmosphere?.enabled ? undefined : '氛围已关闭（无贡献），参数保留'
}

// ── 保存范围摘要（保存条「保存当前预设 / 保存环境全局」说明的数据来源） ───────

export interface SeedthreeScopeSummary {
  /** 保存范围（screen 与索引一致） */
  screen: 'preset' | 'environment'
  /** 保存动作文案 */
  actionLabel: string
  /** 范围短标签 */
  scopeLabel: string
  /** 范围说明（preset=当前预设；environment=全局单例） */
  scopeDetail: string
  /** 差异条数（= 对应 collect 结果长度） */
  changeCount: number
  hasChanges: boolean
}

/** 预设范围摘要：保存动作只落当前预设（名称 + 配置），不影响其他记录 */
export function summarizeSeedthreePresetScope(input: {
  presetName?: string
  changes: SeedthreeFieldChange[]
}): SeedthreeScopeSummary {
  const name = input.presetName ?? ''
  const changeCount = input.changes.length
  return {
    screen: 'preset',
    actionLabel: '保存当前预设',
    scopeLabel: '当前预设',
    scopeDetail: name
      ? `保存当前预设「${name}」（仅该预设，不影响其他记录）`
      : '保存当前预设（新建预设）',
    changeCount,
    hasChanges: changeCount > 0,
  }
}

/**
 * 环境范围摘要（I-04：环境按预设 id 保存）：保存动作只落当前环境预设（名称 + 配置），
 * 与植被层预设草稿互不清空。
 */
export function summarizeSeedthreeEnvScope(input: {
  presetName?: string
  changes: SeedthreeFieldChange[]
}): SeedthreeScopeSummary {
  const name = input.presetName ?? ''
  const changeCount = input.changes.length
  return {
    screen: 'environment',
    actionLabel: '保存当前环境预设',
    scopeLabel: '当前环境预设',
    scopeDetail: name
      ? `保存当前环境预设「${name}」（仅该预设，不影响其他记录）`
      : '保存当前环境预设（新建预设）',
    changeCount,
    hasChanges: changeCount > 0,
  }
}

/** 差异分组（路径前缀 → 分组；顺序即展示顺序，「其他」兜底不丢差异） */
const CHANGE_GROUPS: Array<{ key: string; label: string; match: (path: string) => boolean }> = [
  { key: 'base', label: '预设基础', match: p => p === 'presetName' || p === 'enabled' },
  {
    key: 'trees',
    label: '树木',
    match: p => p.startsWith('trees.') || p === 'forestRing.enabled' || p.startsWith('forestRing.'),
  },
  { key: 'grass', label: '草', match: p => p.startsWith('grass.') },
  { key: 'shrubs', label: '灌木', match: p => p.startsWith('shrubs.') },
  { key: 'rocks', label: '岩石', match: p => p.startsWith('rocks.') },
  { key: 'fallenLimbs', label: '枯枝', match: p => p.startsWith('fallenLimbs.') },
  {
    key: 'surface',
    label: '地表',
    match: p => p.startsWith('surface.') || p.startsWith('surfaceCoordination.'),
  },
  { key: 'environment', label: '环境预设', match: p => p.startsWith('env.') },
]

/** 分组聚合（导出供测试对拍；不丢任何一条，未匹配路径归「其他」） */
export function groupSeedthreeChanges(changes: SeedthreeFieldChange[]): Array<{
  key: string
  label: string
  changes: SeedthreeFieldChange[]
}> {
  const list = Array.isArray(changes) ? changes : []
  const out = CHANGE_GROUPS.map(g => ({
    key: g.key,
    label: g.label,
    changes: [] as SeedthreeFieldChange[],
  }))
  const other: SeedthreeFieldChange[] = []
  for (const change of list) {
    const group = CHANGE_GROUPS.find(g => g.match(change.path))
    if (group) out.find(o => o.key === group.key)?.changes.push(change)
    else other.push(change)
  }
  if (other.length) out.push({ key: 'other', label: '其他', changes: other })
  return out.filter(g => g.changes.length > 0)
}

/** 目标的区域说明（预设屏：元素 + 参数组；环境屏：环境分类） */
export function areaOfTarget(target: SeedthreeParameterTarget): string {
  if (target.screen === 'environment') {
    const section = SEEDTHREE_ENVIRONMENT_SECTION_META.find(
      s => s.key === target.environmentSection,
    )
    return `环境 · ${section?.label ?? '全部'}`
  }
  const element = SEEDTHREE_EDITOR_META.find(e => e.key === target.element)
  if (!element) return '预设'
  const groupLabel = target.treeGroup
    ? SEEDTHREE_TREE_GROUP_META.find(g => g.key === target.treeGroup)?.label
    : target.placementTopic
      ? SEEDTHREE_PLACEMENT_TOPIC_META.find(g => g.key === target.placementTopic)?.label
      : undefined
  return groupLabel ? `预设 · ${element.label} · ${groupLabel}` : `预设 · ${element.label}`
}
