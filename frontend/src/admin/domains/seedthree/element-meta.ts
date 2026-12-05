/**
 * SeedThree 植被元素元数据（administrative 详情卡权威描述，P8 ⑲ 2026-08-2x）。
 *
 * 用途：SeedThreeConfig「元素详情」卡片——每类元素描述（是否程序化生成 / 贴图资源 / 兜底措施）。
 * 数据对齐（C-052 单一权威源，本文件**只读展示**，引擎消费逻辑在
 * scene-runtime/seedthree/engine.ts + vendor/seedthree/src/api/seedthree.js buildAssets）：
 * - 贴图路径：与 engine.ts buildVegetationElements / vendor buildAssets 逐字一致；
 * - 物种贴图：vendor/seedthree/src/species/*.js 的 bark/leaf/thatchBark/spine 声明 + buildAssets
 *   （leaf 同组 _normal/_roughness/_translucency；bark 同组 _normal/_roughness；cactus clean 组；
 *   dry/dryest 可选变体；joshua thatch 组）；
 * - 程序化/兜底：P8 ⑬（程序化兜底开关）+ P8 ⑰（全量资产）后的事实状态——
 *   树无程序化兜底（缺贴图 = vendor 纯色占位材质）；草/灌木/枯枝有 canvas 程序化兜底
 *   （fallback 开关）；岩石为程序化几何 + 灰岩色（无贴图依赖，无开关）；
 *   森林环带上游 main.js 专属构建器未入 vendor → 暂不交付。
 *
 * 元数据不回写引擎（纯展示，改这里不影响运行——防耦合；若渲染语义变更需同步更新）。
 */

/** 贴图清单项（详情卡显示：相对 seedthree-assets 路径 + 是否必需） */
export interface ElementTextureRef {
  /** 相对路径（assetBase = /twin/seedthree-assets/ 或 dev /seedthree-assets/） */
  path: string
  /** true = 缺失则该元素降级/兜底；false = 可选增强（如 dry/dryest 秋色、saguaro clean） */
  required: boolean
  /** 用途说明（短） */
  role: string
}

export interface ElementMeta {
  key: 'trees' | 'grass' | 'shrubs' | 'rocks' | 'fallenLimbs' | 'forestRing'
  label: string
  /** 一句话：是什么/怎么渲染 */
  summary: string
  /** 是否程序化生成（生成方式；null = 无程序化形态） */
  procedural: string | null
  /** 程序化兜底措施（缺失/失败时）；null = 无兜底 */
  fallback: string | null
  /** 兜底开关是否存在（P8 ⑬ fallback: boolean；岩石与树无开关） */
  hasFallbackToggle: boolean
  /** 贴图清单（按消费顺序；kind 级，不被物种细分覆盖） */
  textures: ElementTextureRef[]
  /** 当前是否渲染（上游/vendor 边界；false = 未交付不可用） */
  deliverable: boolean
}

/** 树种详情（物种卡片专用）——词表物种 key → 贴图组（生成自上游 species/*.js 声明） */
export interface SpeciesTextureSet {
  bark: string[]
  leaf: string[]
  thatch?: string[]
  spine?: string[]
  /** 额外变体（clean/dry/dryest）——缺失可容忍 */
  optional: string[]
}

/**
 * 物种贴图组（C-052 权威 = vendor/seedthree/src/species/*.js；此处为展示快照，
 * 与 P8 ⑰ 同步全量资产后核对——20 物种全齐）。buildAssets 消费规则：
 * bark/leaf 各加载 albedo/normal/roughness（leaf 另 +translucency）；
 * 文件名 = 声明 basename 去 `_albedo` 后缀派生。
 */
export const SPECIES_TEXTURE_SETS: Record<string, SpeciesTextureSet> = {
  whiteOak: {
    bark: [
      'bark/white_oak_albedo.png',
      'bark/white_oak_normal.png',
      'bark/white_oak_roughness.png',
    ],
    leaf: [
      'leaves/white_oak_single_albedo.png',
      'leaves/white_oak_single_normal.png',
      'leaves/white_oak_single_roughness.png',
      'leaves/white_oak_single_translucency.png',
    ],
    optional: [
      'leaves/white_oak_single_dry_albedo.png',
      'leaves/white_oak_single_dryest_albedo.png',
    ],
  },
  redMaple: {
    bark: [
      'bark/red_maple_albedo.png',
      'bark/red_maple_normal.png',
      'bark/red_maple_roughness.png',
    ],
    leaf: [
      'leaves/red_maple_single_albedo.png',
      'leaves/red_maple_single_normal.png',
      'leaves/red_maple_single_roughness.png',
      'leaves/red_maple_single_translucency.png',
    ],
    optional: [],
  },
  tulipPoplar: {
    bark: [
      'bark/tulip_poplar_albedo.png',
      'bark/tulip_poplar_normal.png',
      'bark/tulip_poplar_roughness.png',
    ],
    leaf: [
      'leaves/tulip_poplar_single_albedo.png',
      'leaves/tulip_poplar_single_normal.png',
      'leaves/tulip_poplar_single_roughness.png',
      'leaves/tulip_poplar_single_translucency.png',
    ],
    optional: [],
  },
  sweetgum: {
    bark: ['bark/sweetgum_albedo.png', 'bark/sweetgum_normal.png', 'bark/sweetgum_roughness.png'],
    leaf: [
      'leaves/sweetgum_single_albedo.png',
      'leaves/sweetgum_single_normal.png',
      'leaves/sweetgum_single_roughness.png',
      'leaves/sweetgum_single_translucency.png',
    ],
    optional: [],
  },
  americanBeech: {
    bark: [
      'bark/american_beech_albedo.png',
      'bark/american_beech_normal.png',
      'bark/american_beech_roughness.png',
    ],
    leaf: [
      'leaves/american_beech_single_albedo.png',
      'leaves/american_beech_single_normal.png',
      'leaves/american_beech_single_roughness.png',
      'leaves/american_beech_single_translucency.png',
    ],
    optional: [],
  },
  pine: {
    bark: ['bark/pine_albedo.png', 'bark/pine_normal.png', 'bark/pine_roughness.png'],
    leaf: [
      'leaves/pine_needle_albedo.png',
      'leaves/pine_needle_normal.png',
      'leaves/pine_needle_roughness.png',
      'leaves/pine_needle_translucency.png',
    ],
    optional: [],
  },
  loblolly: {
    bark: ['bark/loblolly_albedo.png', 'bark/loblolly_normal.png', 'bark/loblolly_roughness.png'],
    leaf: [
      'leaves/loblolly_needle_albedo.png',
      'leaves/loblolly_needle_normal.png',
      'leaves/loblolly_needle_roughness.png',
      'leaves/loblolly_needle_translucency.png',
    ],
    optional: [],
  },
  douglasFir: {
    bark: [
      'bark/douglas_fir_albedo.png',
      'bark/douglas_fir_normal.png',
      'bark/douglas_fir_roughness.png',
    ],
    leaf: [
      'leaves/douglas_fir_needle_albedo.png',
      'leaves/douglas_fir_needle_normal.png',
      'leaves/douglas_fir_needle_roughness.png',
      'leaves/douglas_fir_needle_translucency.png',
    ],
    optional: [],
  },
  apple: {
    bark: [
      'bark/apple_bark_albedo.png',
      'bark/apple_bark_normal.png',
      'bark/apple_bark_roughness.png',
    ],
    leaf: [
      'leaves/apple_single_albedo.png',
      'leaves/apple_single_normal.png',
      'leaves/apple_single_roughness.png',
      'leaves/apple_single_translucency.png',
    ],
    optional: [],
  },
  cherry: {
    bark: [
      'bark/cherry_bark_albedo.png',
      'bark/cherry_bark_normal.png',
      'bark/cherry_bark_roughness.png',
    ],
    leaf: [
      'leaves/cherry_single_albedo.png',
      'leaves/cherry_single_normal.png',
      'leaves/cherry_single_roughness.png',
      'leaves/cherry_single_translucency.png',
    ],
    optional: [],
  },
  paperBirch: {
    bark: [
      'bark/paper_birch_albedo.png',
      'bark/paper_birch_normal.png',
      'bark/paper_birch_roughness.png',
    ],
    leaf: [
      'leaves/paper_birch_single_albedo.png',
      'leaves/paper_birch_single_normal.png',
      'leaves/paper_birch_single_roughness.png',
      'leaves/paper_birch_single_translucency.png',
    ],
    optional: [],
  },
  quakingAspen: {
    bark: [
      'bark/quaking_aspen_albedo.png',
      'bark/quaking_aspen_normal.png',
      'bark/quaking_aspen_roughness.png',
    ],
    leaf: [
      'leaves/quaking_aspen_single_albedo.png',
      'leaves/quaking_aspen_single_normal.png',
      'leaves/quaking_aspen_single_roughness.png',
      'leaves/quaking_aspen_single_translucency.png',
    ],
    optional: [],
  },
  americanSycamore: {
    bark: [
      'bark/american_sycamore_albedo.png',
      'bark/american_sycamore_normal.png',
      'bark/american_sycamore_roughness.png',
    ],
    leaf: [
      'leaves/american_sycamore_single_albedo.png',
      'leaves/american_sycamore_single_normal.png',
      'leaves/american_sycamore_single_roughness.png',
      'leaves/american_sycamore_single_translucency.png',
    ],
    optional: [],
  },
  floweringDogwood: {
    bark: [
      'bark/flowering_dogwood_albedo.png',
      'bark/flowering_dogwood_normal.png',
      'bark/flowering_dogwood_roughness.png',
    ],
    leaf: [
      'leaves/flowering_dogwood_single_albedo.png',
      'leaves/flowering_dogwood_single_normal.png',
      'leaves/flowering_dogwood_single_roughness.png',
      'leaves/flowering_dogwood_single_translucency.png',
    ],
    optional: [],
  },
  weepingWillow: {
    bark: [
      'bark/weeping_willow_albedo.png',
      'bark/weeping_willow_normal.png',
      'bark/weeping_willow_roughness.png',
    ],
    leaf: [
      'leaves/weeping_willow_spray_albedo.png',
      'leaves/weeping_willow_spray_normal.png',
      'leaves/weeping_willow_spray_roughness.png',
      'leaves/weeping_willow_spray_translucency.png',
    ],
    optional: [],
  },
  joshuaTree: {
    bark: [
      'bark/joshua_tree_albedo.png',
      'bark/joshua_tree_normal.png',
      'bark/joshua_tree_roughness.png',
    ],
    thatch: [
      'bark/joshua_thatch_albedo.png',
      'bark/joshua_thatch_normal.png',
      'bark/joshua_thatch_roughness.png',
    ],
    leaf: [
      'leaves/yucca_rosette_albedo.png',
      'leaves/yucca_rosette_normal.png',
      'leaves/yucca_rosette_roughness.png',
      'leaves/yucca_rosette_translucency.png',
    ],
    optional: ['leaves/yucca_rosette_dry_albedo.png', 'leaves/yucca_rosette_dryest_albedo.png'],
  },
  saguaro: {
    bark: [
      'bark/saguaro_skin_albedo.png',
      'bark/saguaro_skin_normal.png',
      'bark/saguaro_skin_roughness.png',
    ],
    leaf: [
      'leaves/saguaro_spines_albedo.png',
      'leaves/saguaro_spines_normal.png',
      'leaves/saguaro_spines_roughness.png',
      'leaves/saguaro_spines_translucency.png',
    ],
    spine: [
      'leaves/saguaro_spines_albedo.png',
      'leaves/saguaro_spines_normal.png',
      'leaves/saguaro_spines_roughness.png',
    ],
    optional: [
      'bark/saguaro_skin_clean_albedo.png',
      'bark/saguaro_skin_clean_normal.png',
      'bark/saguaro_skin_clean_roughness.png',
    ],
  },
  creosote: {
    bark: [
      'bark/creosote_branch_albedo.png',
      'bark/creosote_branch_normal.png',
      'bark/creosote_branch_roughness.png',
    ],
    leaf: [
      'leaves/creosote_albedo.png',
      'leaves/creosote_normal.png',
      'leaves/creosote_roughness.png',
      'leaves/creosote_translucency.png',
    ],
    optional: [],
  },
  blackbrush: {
    bark: [
      'bark/blackbrush_branch_albedo.png',
      'bark/blackbrush_branch_normal.png',
      'bark/blackbrush_branch_roughness.png',
    ],
    leaf: [
      'leaves/blackbrush_albedo.png',
      'leaves/blackbrush_normal.png',
      'leaves/blackbrush_roughness.png',
      'leaves/blackbrush_translucency.png',
    ],
    optional: [],
  },
  sagebrush: {
    bark: [
      'bark/sagebrush_branch_albedo.png',
      'bark/sagebrush_branch_normal.png',
      'bark/sagebrush_branch_roughness.png',
    ],
    leaf: [
      'leaves/sagebrush_albedo.png',
      'leaves/sagebrush_normal.png',
      'leaves/sagebrush_roughness.png',
      'leaves/sagebrush_translucency.png',
    ],
    optional: [],
  },
}

/** 各元素元数据（kind 级；树/森林环带在物种/上游层面补充） */
export const ELEMENT_META: Record<ElementMeta['key'], ElementMeta> = {
  trees: {
    key: 'trees',
    label: '树（程序化单株 + 实例化森林）',
    summary:
      'vendor 程序化生成单株树木（枝干/树叶生成器），按物种+种子确定性生成；exemplar → 三环桶（近 LOD0 高模 / 中 LOD1 / 远卡片）实例化展开；树图卡离屏烘焙自 LOD0 树冠。',
    procedural:
      '程序化枝干/树叶几何（vendor 生成器 weber-penn 或 dichotomous-lsystem 路径）、程序化卡片烘焙',
    fallback:
      '无程序化兜底——贴图缺失时 vendor 占位材质（棕/绿纯色 + 1×1 stand-in），几何完整但不美观',
    hasFallbackToggle: false,
    deliverable: true,
    textures: [], // 物种级，见 SPECIES_TEXTURE_SETS
  },
  grass: {
    key: 'grass',
    label: '草（交叉四边形实例 + 风）',
    summary:
      'vendor 交叉四边形簇实例化（instanced crossed-quad tufts），顶点法向上（贴地光照）、SSS 透光、全局风场弯曲；仅显示距离内全密度生成。',
    procedural: '程序化草叶兜底（canvas 6 根弯曲草叶 alpha 贴图，P8 ⑬）——真贴图缺失时启用',
    fallback: '画布程序化草叶（fallback=true 时；缺贴图自动启用）',
    hasFallbackToggle: true,
    deliverable: true,
    textures: [
      { path: 'leaves/grass_tuft.png', required: true, role: '草叶 albedo（alpha 卡）' },
      { path: 'leaves/grass_tuft_normal.png', required: false, role: '叶片凹凸细节（可选增强）' },
      { path: 'leaves/grass_tuft_roughness.png', required: false, role: '粗糙度（可选增强）' },
    ],
  },
  shrubs: {
    key: 'shrubs',
    label: '灌木（白橡树叶卡实例）',
    summary:
      'vendor scrub 构建器（leaf-card 卡片图集，当前复用白橡树叶卡）实例化；穿叶/透光同树叶材质语义。',
    procedural: '程序化叶簇兜底（canvas 叶簇贴图，P8 ⑬）——真贴图缺失时启用',
    fallback: '画布程序化叶簇（fallback=true 时；缺贴图自动启用）',
    hasFallbackToggle: true,
    deliverable: true,
    textures: [
      {
        path: 'leaves/white_oak_single_albedo.png',
        required: true,
        role: '叶卡 albedo（alpha 卡）',
      },
      { path: 'leaves/white_oak_single_normal.png', required: true, role: '叶卡法线' },
    ],
  },
  rocks: {
    key: 'rocks',
    label: '岩石（噪声位移多面体 + 三平面贴图）',
    summary:
      'vendor 程序化岩石（Icosahedron 噪声位移 + 三个变体实例化），TRIPLANAR 投影贴图（blob 几何无 UV）；无贴图依赖（灰岩纯色 0x8a8578，P8 ⑫ 保留）。',
    procedural: '程序化几何（噪声位移 blob）+ 灰岩色（无贴图完全可渲染）',
    fallback: '灰岩色纯色（无贴图时，P8 ⑫ 保留原色）',
    hasFallbackToggle: false,
    deliverable: true,
    textures: [
      { path: 'ground/rock_albedo.webp', required: true, role: '岩石 albedo（triplanar）' },
      { path: 'ground/rock_normal.webp', required: true, role: '岩石法线' },
      { path: 'ground/rock_roughness.webp', required: true, role: '岩石粗糙度' },
    ],
  },
  fallenLimbs: {
    key: 'fallenLimbs',
    label: '枯枝（白橡树树皮 PBR 地面碎枝）',
    summary:
      'vendor fallen-limbs 构建器：地面死枝段（白橡树树皮 PBR，独立静态材质 × 无风）；贴地座落（多采样最低点，P8 ⑭ 贴坡验证）。',
    procedural: '程序化树皮兜底（canvas 棕灰竖条纹理，P8 ⑬）——真贴图缺失时启用',
    fallback: '画布程序化树皮（fallback=true 时；缺贴图自动启用）',
    hasFallbackToggle: true,
    deliverable: true,
    textures: [
      { path: 'bark/white_oak_albedo.png', required: true, role: '枝干 albedo' },
      { path: 'bark/white_oak_normal.png', required: true, role: '枝干法线' },
      { path: 'bark/white_oak_roughness.png', required: true, role: '枝干粗糙度' },
    ],
  },
  forestRing: {
    key: 'forestRing',
    label: '森林环带（远景林带 billboard）',
    summary:
      '上游 main.js 专属构建器（远景林带），未入 vendor 边界（allowlist 仅 api/core 子集）→ 暂不交付。',
    procedural: null,
    fallback: null,
    hasFallbackToggle: false,
    deliverable: false,
    textures: [],
  },
}

/** 元素列表项（左栏；disabled = 未交付不可点） */
export interface ElementPanelItem {
  key: ElementMeta['key']
  label: string
  disabled?: boolean
}

/** 左侧元素列表数据源（按方案序；森林环带未交付标 disabled） */
export const ELEMENT_PANEL_ITEMS: ElementPanelItem[] = (
  ['trees', 'grass', 'shrubs', 'rocks', 'fallenLimbs', 'forestRing'] as const
).map(k => ({
  key: k,
  label: ELEMENT_META[k].label,
  disabled: !ELEMENT_META[k].deliverable,
}))
