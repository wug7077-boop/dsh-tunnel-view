/**
 * SeedThree 植被层配置（seedthree 域独立表 SeedthreePreset.config；I-06 收敛后本文件不再
 * 持旧环境单例契约——共享叶类型与新环境见 types/scene-environment.ts，旧契约快照 =
 * shared/migrations/legacy-seedthree-env-types.ts，离线转换与历史 fixture 专用）。
 *
 * 纯 JSON 类型：零 three/react/UI 依赖（C-019 shared 零 UI 依赖）。
 * 词表权威（C-052）= SeedThree 代码（vendor/seedthree/src），经服务端词表工具
 * `tw_seedthree_schema` 实时查询——本文件**不硬编码**物种/旋钮枚举：
 * `controls`/`lod` 为词表键值字典（键来自 getSchema，值为 number|boolean|string）。
 *
 * 语义（方案 docs/归档/plans/2026-08-21-seedthree-domain-integration-plan.md §1.1）：
 * - 植被层（SeedthreePreset，per-mesh 绑定，多 mesh 独立实例）：树/森林环带/草/灌木/岩石/枯枝，
 *   每类元素独立开关；
 * - 旧环境单例（SeedthreeEnv）已随 2026-10-13 环境预设方案 I-06 退役（RET-01；
 *   环境唯一权威 = 环境预设 + 容器绑定）。
 */

import {
  DEFAULT_SEEDTHREE_OUTER_RING_CONFIG,
  DEFAULT_SEEDTHREE_SURFACE_COORDINATION_CONFIG,
  normalizeSeedthreeOuterRingConfig,
  normalizeSeedthreeSurfaceCoordinationConfig,
  type SeedthreeOuterRingConfig,
  type SeedthreeSurfaceCoordinationConfig,
} from './seedthree-mountain-config'

export {
  DEFAULT_SEEDTHREE_FILL_LIGHT_CONFIG,
  DEFAULT_SEEDTHREE_MOUNTAIN_FOG_CONFIG,
  DEFAULT_SEEDTHREE_OUTER_RING_CONFIG,
  DEFAULT_SEEDTHREE_SURFACE_COORDINATION_CONFIG,
  normalizeSeedthreeOuterRingConfig,
  normalizeSeedthreeSurfaceCoordinationConfig,
  patchSeedthreeOuterRingConfig,
  patchSeedthreeSurfaceCoordinationConfig,
  resolveSeedthreeOuterRingBoundary,
  resolveSeedthreeOuterRingPartition,
  SEEDTHREE_MOUNTAIN_RANGES,
} from './seedthree-mountain-config'
export type {
  SeedthreeFillLightConfig,
  SeedthreeFogConfig,
  SeedthreeMountainFogConfig,
  SeedthreeOuterRingConfig,
  SeedthreeSurfaceCoordinationConfig,
} from './seedthree-mountain-config'

/** 词表驱动的动态参数值（键来自 SeedThree getSchema：number/boolean/color/dropdown） */
export type SeedthreeKnobValue = number | boolean | string

/** 控件覆盖字典（键 = 词表 key 或 path，如 `paramOverrides.downAngle.1`） */
export type SeedthreeControlsDict = Record<string, SeedthreeKnobValue>

/**
 * 多物种混交单项（P8 ㉔ 2026-08-2x，用户「可以选取多种树进行分布」——**由用户决定
 * 是否启用**：speciesMix 非空 = 多物种混交模式；空 = 单物种模式（trees.species/
 * seed/controls/lod 兜底，旧数据零迁移））：
 * - species：物种 key（词表 listSpecies）；weight：分布权重（块占比，归一化在生成端）；
 * - seed/controls/lod：**每物种独立**（不同物种词表 keys 不同，per-物种形态参数）。
 */
export interface SeedthreeTreeSpeciesConfig {
  /** 物种 key（词表 listSpecies，如 'whiteOak'） */
  species: string
  /** 分布权重（块数量占比；0 = 不参与，生成端按权重和归一化为概率） */
  weight: number
  /** 随机种子 1..9999（该物种的形态种子，独立于树木位置种子） */
  seed: number
  /** 控件部分覆盖（词表键；缺省 = 该物种默认） */
  controls: SeedthreeControlsDict
  /** LOD/优化选项（词表 LOD_OPTIONS 键；缺省 = 默认 LOD 链） */
  lod: SeedthreeControlsDict
}

/**
 * 远卡画质与 LOD 度量（方案 §7.1 适配层字段；不写入 vendor `controls`/`lod` 词表）：
 * - quality：'legacy' 兼容档（现有含光贴图三交叉卡）/ 'low' 节能 / 'balanced' 均衡；
 * - lodMetric：'distance' 保持旧语义（XZ 距离分层）/ 'screen' 屏幕尺寸分层（M5）。
 *
 * 2026-09-11 三维距离分层（方案 §1/§7.3，仅语义说明，不改枚举与默认值）：
 * - 'distance'：近环/中环改为「相机到树根的空间（三维）距离」与 rings.nearRadius /
 *   rings.middleRadius 比较（含高度差，镜头升高时树木更早退到远景）；远环覆盖仍按
 *   水平（XZ）距离与 rings.farRadius 比较，farRadius=0 仍表示不限制；
 * - 'screen'：近/中环不参与分档（rings 近/中值原样保留，切回 'distance' 即生效）。
 * 管理端文案应区分「近中环空间距离」与「远环水平覆盖距离」，不要统一称作三维距离。
 *
 * 归一化后必有值；缺失或非法值一律回退 { quality:'legacy', lodMetric:'distance' }。
 */
export interface SeedthreeFarCardConfig {
  quality: 'legacy' | 'low' | 'balanced'
  lodMetric: 'distance' | 'screen'
  /** 旧远环光照三旋钮（2026-09-30 配置化；缺省 = 原实现常量，旧行为零变化） */
  lighting: SeedthreeFarCardLightingConfig
  /** 增强档（balanced/p2）调色（2026-10-02 用户要求；热 uniform 不重烘；
   *  legacy/low 不消费、携带不报错；可选字段——归一化恒填充，缺省全中性 = 零视觉变化） */
  colorAdjust?: SeedthreeFarCardColorAdjustConfig
  /** 距离碎化淡出（2026-10-09 方案 §2.1，与 trees.outerRing.farFade 分别控制各自表示）；
   *  可选兼容旧原始 JSON 与既有调用——归一化后恒填完整对象，缺省关闭 = 零视觉变化 */
  farFade?: SeedthreeFarCardFadeConfig
}

/**
 * 旧远环（far-cards 材质）光照配置（2026-09-30 由实现常量升级为配置项）：
 * - `ambient`：环境补光底座（**linear RGB 三通道**，非 sRGB hex）——无条件加在每个
 *   像素上，无太阳时唯一的亮度来源；整体调暗/调亮的主旋钮（加法）；
 * - `upBias`：体积法线向上偏置——只调明暗**分布**（顶面受光对比），不调整体明暗；
 * - `sunCap`：场景太阳强度压缩上限（`min(1.55·I/(I+1.5), sunCap)`）——阳面峰值封顶；
 * - `tint`：整体乘法色调（**linear RGB 三通道**，2026-09-30 tint 旋钮）——按通道缩放
 *   底色，保持纹理明暗对比（与环境补光的加法抬亮互补：<1 压该通道、>1 提该通道，
 *   默认 [1,1,1] = 零变化）。
 *
 * 默认值 = 2026-09-29 定标实现常量（`far-cards/material.ts` ambient/上限、
 * `far-cards/layout.ts` upBias——本文件为三者的单一来源，材质层反向引用本默认）。
 */
export interface SeedthreeFarCardLightingConfig {
  ambient: [number, number, number]
  upBias: number
  sunCap: number
  /** 整体乘法色调（linear RGB；[1,1,1] = 原样） */
  tint: [number, number, number]
}

/** 旧远环光照默认值 = 2026-09-29 定标实现常量（材质层/布局层反向引用，单一来源） */
export const DEFAULT_SEEDTHREE_FAR_CARD_LIGHTING: SeedthreeFarCardLightingConfig = {
  ambient: [0.34, 0.37, 0.34],
  upBias: 0.5,
  sunCap: 1.25,
  tint: [1, 1, 1],
}

/**
 * 增强档（balanced/p2 近环同源卡）调色配置（2026-10-02 用户反馈「树偏黑，可增加
 * 颜色调节」）：材质侧乘法热 uniform，保存即生效、不重烘不换资产。
 * - `brightness`：亮度倍率（0.2..2，默认 1）——乘在底色上，直射/环境同比例缩放；
 * - `tint`：乘法色调（每通道 0.2..2，默认 [1,1,1]；乘法保持明暗对比）；
 * - `aoStrength`：冠内 AO 强度（0..1，默认 1；调小可提亮树冠内部阴影）；
 * - `transmission`：叶片透光强度（0..1，默认 0.45；2026-10-02 用户实测背光全黑——
 *   近环基准 0.16 偏暗且捕获缺透光色时贡献为零，默认提亮并兜底暖绿）。
 * 除 transmission（观感修订默认值）外全中性；legacy/low 不消费该组（旧 lighting 组仍归它们）。
 */
export interface SeedthreeFarCardColorAdjustConfig {
  brightness: number
  tint: [number, number, number]
  aoStrength: number
  transmission: number
}

/** 增强调色默认值（全中性零变化） */
export const DEFAULT_SEEDTHREE_FAR_CARD_COLOR_ADJUST: SeedthreeFarCardColorAdjustConfig = {
  brightness: 1,
  tint: [1, 1, 1],
  aoStrength: 1,
  transmission: 0.45,
}

/**
 * 均衡远环树卡距离碎化淡出配置（2026-10-09 方案 §2.1；与 `trees.outerRing.farFade`
 * 分别控制各自表示，互不接管）：
 * - `enabled` / 启用距离淡出：显式开启才消费；关闭保留全部数值（草稿语义）；
 * - `distance.start` / 远环淡出起点（m）：树根到当前渲染相机的三维世界距离达到此值
 *   后开始碎化；有限数，≥ 0；
 * - `distance.end` / 远环淡出终点（m）：达到此值后树卡全部裁切；有限数，必须 > start
 *   （不使用 0=不限语义）；
 * - `grain` / 远环碎化颗粒密度：卡片 UV 网格分格数（整数 8..500），值越大碎点越细；
 *   无米单位。
 * 800/1400/148 是方案采用的可调初值，沿用现有外环（outerRing.farFade）量级；
 * 默认关闭 = 零视觉变化。
 */
export interface SeedthreeFarCardFadeConfig {
  enabled: boolean
  /**
   * 距离口径（2026-10-12 多模式方案 §2.1）：'perTree' 逐树树根距离（默认，兼容旧
   * JSON——缺字段归一化为本值）；'unified' 整层统一（层距离中位数，全层同步碎化）。
   */
  mode: 'perTree' | 'unified'
  /**
   * 窗口自适应（2026-10-12 多模式方案 §2.3）：true 时消费端按 rings.farRadius 推导
   * start/end（0.75×/1.15×），手动区间保留草稿不消费、保存不阻塞；缺字段回退 false。
   */
  autoDistance: boolean
  distance: { start: number; end: number }
  grain: number
}

/**
 * 距离碎化淡出默认值（2026-10-09 方案 §2.1 冻结：false / 800 / 1400 / 148；
 * 2026-10-12 多模式方案 §2.1 增补 mode:'perTree' / autoDistance:false——旧 JSON
 * 缺字段归一化落此默认，渲染零视觉变化）
 */
export const DEFAULT_SEEDTHREE_FAR_CARD_FADE: SeedthreeFarCardFadeConfig = {
  enabled: false,
  mode: 'perTree',
  autoDistance: false,
  distance: { start: 800, end: 1400 },
  grain: 148,
}

/**
 * ★ 2026-10-12 多模式方案 §2.3：autoDistance 窗口推导（消费端解析，推导值不落
 * JSON——保存的只有开关意图与手动草稿）。farRadius>0 且 autoDistance 时以
 * 0.75×/1.15× 覆盖半径替换手动区间（mode/grain/enabled 原样保留）；否则原样返回。
 * 纯函数：不修改输入对象。farRadius≤0（无限覆盖）无从推导，回退手动区间，
 * 面板侧禁用该开关并提示。系数为方案初值，视觉验收按现场调节，不进面板。
 */
export function resolveFarCardFadeWindow(
  fade: SeedthreeFarCardFadeConfig,
  farRadius: number,
): SeedthreeFarCardFadeConfig {
  if (!fade.autoDistance || !(farRadius > 0)) return fade
  return {
    ...fade,
    distance: {
      start: Math.round(farRadius * 0.75),
      end: Math.round(farRadius * 1.15),
    },
  }
}

/** 树（核心元素，词表驱动） */
export interface SeedthreeTreeConfig {
  enabled: boolean
  /** 远环水平树冠卡开关；默认关闭，避免水平卡片受 bloom 提亮白边 */
  showHorizontalCard: boolean
  /** 物种 key（词表 listSpecies，如 'whiteOak'；默认 DEFAULT_SPECIES='whiteOak'）——
   *  P8 ㉔：speciesMix 为空时的单物种模式键（多物种模式忽略） */
  species: string
  /** 随机种子 1..9999（同一物种+种子 = 同一棵树，种子是主调参旋钮；多物种模式忽略） */
  seed: number
  /** 控件部分覆盖（词表键；缺省 = 物种默认；多物种模式忽略） */
  controls: SeedthreeControlsDict
  /** LOD/优化选项（词表 LOD_OPTIONS 键；缺省 = 默认 LOD 链；多物种模式忽略） */
  lod: SeedthreeControlsDict
  /** ★ P8 ㉔ 多物种混交（成片分布）：非空 = 多物种模式（块级成片混交，用户可选）；
   *  空 = 单物种模式（上列字段兜底） */
  speciesMix: SeedthreeTreeSpeciesConfig[]
  /** 多物种分布方式（2026-09-28 随机混交方案 §3.1）：patch = 成片（块内单一物种、
   *  相邻块不同，现状默认）；random = 随机（块内逐棵按权重抽物种、株间交错）。
   *  仅 speciesMix 非空时有意义；单物种模式保留不删（切回多物种时沿用上次选择）。
   *  权重语义随模式：patch = 块数量占比；random = 株数占比（生成端按权重和归一化）。 */
  mixMode: 'patch' | 'random'
  /** 放置（exemplar + InstancedMesh + LOD 链距离驱动，方案 §2.2 性能模型） */
  placement: SeedthreePlacementConfig
  /** 流送环范围（渲染切换距离；对齐森林覆盖 ForestConfig 半径链形态） */
  rings: SeedthreeRingsConfig
  /** 远卡画质与 LOD 度量（方案 §7.1；旧数据缺字段 → 回退兼容档 + distance） */
  farCard: SeedthreeFarCardConfig
  /** 独立更远环；关闭时旧树卡范围及画质行为不变。 */
  outerRing: SeedthreeOuterRingConfig
}

/**
 * 流送三环范围（对齐森林覆盖 ForestConfig 的 nearRadius/middleRadius/farRadius 形态）：
 * - nearRadius：近环范围（m）——< 该距离的块显示 LOD0 高模桶；
 * - middleRadius：中环范围（m）——< 该距离的块显示 LOD1 桶；
 * - farRadius：远环范围（m，树图卡桶）——0 = 不限（P7 远环永显语义），>0 = 超出该
 *   距离的块隐藏（对齐森林 farRadius 超距卸载，按块级整块显隐）。
 * 注意：与词表 lod1Dist/lod2Dist 职责分离——词表旋钮驱动 vendor 几何 LOD 链生成，
 * 本配置驱动渲染流送切换（纯前端配置，不污染词表；C-052）。
 *
 * 2026-09-11 三维距离分层（方案 §1/§7.3，仅语义说明，字段与默认值不变）：
 * - lodMetric='distance' 时近/中环按「相机到树根的空间（三维）距离」比较（含高度差）；
 * - farRadius 始终按水平（XZ）距离比较，与近/中环不同度量（三者不强制递增）。
 */
export interface SeedthreeRingsConfig {
  nearRadius: number
  middleRadius: number
  farRadius: number
}

/** 放置：覆盖范围自适应绑定 mesh 包围盒（useMeshBounds）或手动半径 */
export interface SeedthreePlacementConfig {
  /**
   * 树木数量（InstancedMesh 实例数）——**已弃用**（P8 ⑤ 2026-08-2x：不再使用棵树
   * 限制）：放置只由「最大放置半径 + 最小距离 + 最大距离」密度规划驱动，树数 =
   * 泊松盘自然密度（generateSlotsPoisson，上限 20000 防爆防呆）。字段保留仅为
   * 兼容旧数据（读取被忽略）。
   */
  count: number
  /** 最大放置半径（m；useMeshBounds 时按绑定 mesh 包围盒自适应，radius 忽略） */
  radius: number
  /** 最小距离（m）——树与树最小间距（泊松盘全局约束，密度上限） */
  minDist: number
  /** 最大距离（m）——树与树最大间距（泊松扩展步长上界，密度下限/均匀性；≥ minDist） */
  maxDist: number
  /** true = 覆盖范围跟随绑定 mesh 包围盒（radius 忽略） */
  useMeshBounds: boolean
  /** 贴地偏移（m，埋深/抬高） */
  heightOffset: number
}

/** 森林环带（billboard 背景） */
export interface SeedthreeForestRingConfig {
  enabled: boolean
  count: number
  radius: number
}

/** 草（几何实例化 + 风；P8 ⑦：数量 → 密度制；P8 ⑱：独立显示距离） */
export interface SeedthreeGrassConfig {
  enabled: boolean
  /**
   * 生成数量——**已弃用**（P8 ⑦ 2026-08-2x）改为密度制：count = density × 近中环
   * 块面积自动推导（保留字段仅为旧数据兼容，读取忽略）。
   */
  count: number
  /** 草密度（株/m²；近中环块内按块面积 × 密度生成，默认 0.25） */
  density: number
  /** 程序化兜底（P8 ⑬ 2026-08-2x）：贴图缺失（grass_tuft_*）时用 canvas 程序化草叶 */
  fallback: boolean
  /** 草风动开关（false = 草叶静止） */
  wind: boolean
  /** 独立近/中环（P8 ⑱；缺省跟随树环） */
  rings: SeedthreeElementRingsConfig
  /** 尺寸范围（2026-09-04：按种子在 min..max 间取均匀倍率；1 = 默认大小） */
  scale: SeedthreeElementScaleConfig
}

/**
 * 元素环（P8 ⑱ 2026-08-2x 用户「每种元素单独设近环中环远环」——语义最终拍板：
 * **不要中环**——元素无 LOD 形态，「稀疏中环」无视觉意义且与回退语义冲突）：
 * - displayRadius：显示距离（m）——块外沿距相机 < 该值 → **全密度**显示；超出 → 隐藏。
 *   0 = 该类隐藏。
 * 每类元素（草/灌木/岩石/枯枝）独立设置；缺省 = 继承树的近环（normalize）。
 */
export interface SeedthreeElementRingsConfig {
  displayRadius: number
}

/**
 * 尺寸范围（2026-09-04 元素 scale 方案）：scale.min/max 为每个实例的
 * **均匀缩放倍率**（1 = 当前默认视觉尺寸基线）。同一预设下各实例以其既有的
 * 种子随机值在 min..max 内取一个倍率；不提供单独 X/Y/Z 缩放。
 * 归一化：有限正数、钳制 0.1..5、反序自动交换；老预设缺省归一化为 {1,1}。
 */
export interface SeedthreeElementScaleConfig {
  /** 最小尺寸倍率（0.1..5；1 = 当前默认大小） */
  min: number
  /** 最大尺寸倍率（0.1..5；≥ min，归一化自动交换反序） */
  max: number
}

/**
 * 灌木/岩石/枯枝（同构元素；P8 ⑦：数量 → 密度制，范围只在树近/中环） */
export interface SeedthreeElementConfig {
  enabled: boolean
  /** 生成数量——已弃用（P8 ⑦ 2026-08-2x）改为密度制（保留字段仅为旧数据兼容） */
  count: number
  /** 元素密度（株/m²；近中环块内按块面积 × 密度生成） */
  density: number
  /** 程序化兜底（P8 ⑬）：贴图缺失时用 canvas 程序化形态（灌木叶簇/枯枝树皮；岩石本为程序化几何，无贴图依赖） */
  fallback: boolean
  /** 元素环（P8 ⑱：每类元素独立显示距离；缺省继承树近环） */
  rings: SeedthreeElementRingsConfig
  /** 尺寸范围（2026-09-04：按种子在 min..max 间取均匀倍率；1 = 默认大小） */
  scale: SeedthreeElementScaleConfig
}

/**
 * 表面着色器预设叠加（P10 ② 2026-08-2x，用户需求「地形的材质改为着色器预设，
 * 上面正常 SeedThree 植被」）：
 * 同一绑定 mesh 上，SeedThree 植被（覆盖组，挂场景不占 mesh 材质）与材质库表面预设
 * （tron/hologram/cyberpunk/minimal/wireframe/outline/ground）**天然共存**——表面预设
 * 经本引用接入，由 surface-resolver 统一解析。presetId 为空/预设已删/覆盖层类型
 * （forest/groundcover）→ 无表面叠加（植被照常，降级不白屏）。
 */
export interface SeedthreeSurfaceConfig {
  /** 材质库预设 id（surface 族 / ground；null = 不叠加表面） */
  presetId: string | null
}

/** 植被层配置（SeedthreePreset.config）——逐类元素开关，全部默认关 */
export interface SeedthreePresetConfig {
  /** 植被层总开关 */
  enabled: boolean
  trees: SeedthreeTreeConfig
  forestRing: SeedthreeForestRingConfig
  grass: SeedthreeGrassConfig
  shrubs: SeedthreeElementConfig
  rocks: SeedthreeElementConfig
  fallenLimbs: SeedthreeElementConfig
  /** 表面着色器预设叠加（P10 ②；null = 不叠加，植被下方保持 mesh 原表面） */
  surface: SeedthreeSurfaceConfig
  /** 地表协调只作用于用户配置绑定且材质匹配的 Mesh。 */
  surfaceCoordination: SeedthreeSurfaceCoordinationConfig
}

/** 环境音效（biome 词表 = SeedThree BIOMES：temperate/desert） */
export interface SeedthreeAmbienceConfig {
  enabled: boolean
  biome: string
  /** 音量 0..1（Web Audio 需用户手势解锁，P5 实现注意） */
  volume: number
}

/** 渲染效果（词表：spom 视差地形 / gtao N8AO / aa MSAA——对齐 SeedThree envState） */
export interface SeedthreeEffectsConfig {
  ao: { enabled: boolean }
  msaa: { enabled: boolean }
  spom: { enabled: boolean }
}

// ── 环境光照基础件（2026-10-13 环境预设方案 I-06 收敛）──────────────────────────
// 新环境（`SceneEnvironmentConfig`，shared/types/scene-environment.ts）为基础叶类型沿用
// 本文件的 `SeedthreeShadowLightingConfig` / `SeedthreeTerrainSunOcclusionConfig` /
// `SeedthreeAmbienceConfig` / `SeedthreeEffectsConfig`（不另选同义字段名，§2.3）。
// 旧聚合面（zone 组合 / `SeedthreeEnvConfig` 单例 / `byContainerId` 容器差值 / `migration`
// 驱动 / env 归一化与默认值）已摘除——离线转换器与历史 fixture 的唯一出处 =
// `shared/migrations/legacy-seedthree-env-types.ts`（I-06 EXEMPT 路径，禁止生产 import）。

/** 视口档位（环境区间的两档别名：overview/detail；任意命名 slot 都可消费） */
export type SeedthreeLightingZone = 'overview' | 'detail'

/** 环境光底座（新环境 lighting.zones[].ambient 与旧 resolver 共用的叶类型） */
export interface SeedthreeAmbientLightingConfig {
  intensity: number
  /** `#rgb`/`#rrggbb`/`rgb()` CSS 形态（归一化原样保留合法形态） */
  color: string
}

/**
 * 山影（远卡山体遮挡）视觉参数——只乘树卡太阳直射项，与原生影图互不重叠。
 * （新环境 lighting.zones[].terrainSunOcclusion 复用本类型；缺省 = 下面常量。）
 */
export interface SeedthreeTerrainSunOcclusionConfig {
  /** 山影总开关（缺省 true 保留 M4 既有行为） */
  enabled: boolean
  /** 山影最暗保留的直射当量（艺术可读性下限，0..1） */
  floor: number
  /** 窄带单点比较软过渡带宽（归一化深度，0.001..0.05） */
  softness: number
  /** shadow-map UV 邻域滤波半径（texel 数，只认 1/3/5；1 = 仅中心单点） */
  filterRadius: number
}

/** 阴影技术参数（环境方向光的阴影叶类型；显式 false/0/负 bias 不得被 truthy 回退重置） */
export interface SeedthreeShadowLightingConfig {
  /** Canvas 实时阴影贴图总闸（本视口是否生成实时 shadow map） */
  canvasEnabled: boolean
  /** 环境方向光投射（同时供接收链 shadowEnabled 的环境模式有效值） */
  castEnabled: boolean
  modelReceiveShadow: boolean
  modelShadowStrength: number
  /** 方向光真实贴图大小（旧 rendering.shadowMap.mapSize 元数据不作为来源） */
  mapSize: number
  /** 允许负值（偏移修正） */
  bias: number
  normalBias: number
  radius: number
  near: number
  far: number
  left: number
  right: number
  top: number
  bottom: number
}

/** 山影缺省（far-cards/terrain-sun-occlusion 生产消费的现编译常量，视觉零变化） */
export const DEFAULT_SEEDTHREE_TERRAIN_SUN_OCCLUSION: SeedthreeTerrainSunOcclusionConfig = {
  enabled: true,
  floor: 0.55,
  softness: 0.004,
  filterRadius: 3,
}

// （`SeedthreeZoneLightingConfig`/zone 差值/`SeedthreeEnvConfig` 单例 / zone 默认值 / env
//  归一化原文见 shared/migrations/legacy-seedthree-env-types.ts——I-06 摘除，生产不再引用）

export const DEFAULT_SEEDTHREE_PRESET_CONFIG: SeedthreePresetConfig = {
  enabled: false,
  trees: {
    enabled: false,
    showHorizontalCard: false,
    species: 'whiteOak',
    seed: 1,
    controls: {},
    lod: {},
    speciesMix: [],
    mixMode: 'patch',
    placement: {
      count: 24,
      radius: 40,
      minDist: 4,
      maxDist: 8,
      useMeshBounds: true,
      heightOffset: 0,
    },
    rings: { nearRadius: 35, middleRadius: 70, farRadius: 0 },
    farCard: {
      quality: 'legacy',
      lodMetric: 'distance',
      lighting: DEFAULT_SEEDTHREE_FAR_CARD_LIGHTING,
      colorAdjust: DEFAULT_SEEDTHREE_FAR_CARD_COLOR_ADJUST,
      farFade: DEFAULT_SEEDTHREE_FAR_CARD_FADE,
    },
    outerRing: DEFAULT_SEEDTHREE_OUTER_RING_CONFIG,
  },
  forestRing: { enabled: false, count: 48, radius: 90 },
  grass: {
    enabled: false,
    count: 2000,
    density: 0.25,
    fallback: true,
    wind: true,
    rings: { displayRadius: 35 },
    scale: { min: 1, max: 1 },
  },
  shrubs: {
    enabled: false,
    count: 40,
    density: 0.002,
    fallback: true,
    rings: { displayRadius: 35 },
    scale: { min: 1, max: 1 },
  },
  rocks: {
    enabled: false,
    count: 24,
    density: 0.001,
    fallback: true,
    rings: { displayRadius: 35 },
    scale: { min: 1, max: 1 },
  },
  fallenLimbs: {
    enabled: false,
    count: 12,
    density: 0.0005,
    fallback: true,
    rings: { displayRadius: 35 },
    scale: { min: 1, max: 1 },
  },
  surface: { presetId: null },
  surfaceCoordination: DEFAULT_SEEDTHREE_SURFACE_COORDINATION_CONFIG,
}

/** 太阳强度可配区间（面板控件与归一化共用，避免两处魔法数） */
export const SEEDTHREE_SUN_INTENSITY_MIN = 0
export const SEEDTHREE_SUN_INTENSITY_MAX = 10

/**
 * 太阳自定义色归一（2026-09-28 随访需求）：仅接受 `#rgb` / `#rrggbb`（大小写不敏感），
 * 统一输出 **6 位小写** `#rrggbb`；其余（空串 / 颜色名 / `rgb()` / 非字符串 / 缺省）⇒ `null`
 * —— `null` 的语义是**跟随生境太阳色**（旧行为），不是"黑色"。
 */
export function normalizeSeedthreeSunColor(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const matched = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.exec(raw.trim())
  if (!matched) return null
  const hex = matched[1]!.toLowerCase()
  const full =
    hex.length === 3
      ? hex
          .split('')
          .map(c => c + c)
          .join('')
      : hex
  return `#${full}`
}

/** 太阳色预设分组（面板快捷色；`label` 为分组标题，`colors` 为色块） */
export interface SeedthreeSunColorPresetGroup {
  label: string
  colors: string[]
}

/**
 * 太阳色预设（2026-09-28 随访需求）：面板颜色选择器里的快捷色。
 * **每个色值必须是规范形 `#rrggbb` 小写**——面板给什么、存下来就是什么（用例守护：预设即规范形，
 * 避免"点了预设却存成另一种颜色或存不上"）。
 */
export const SEEDTHREE_SUN_COLOR_PRESETS: SeedthreeSunColorPresetGroup[] = [
  { label: '日间', colors: ['#ffffff', '#fff2d9', '#ffe6b8', '#ffd08a'] },
  { label: '黄昏与夜间', colors: ['#ffb066', '#ff8f5a', '#8fa8ff', '#5f6fd8'] },
  { label: '工程照明', colors: ['#fff4d6', '#ffd28a', '#dfe6ee', '#c8d8ff'] },
]

// （旧 env 默认值段原文见 shared/migrations/legacy-seedthree-env-types.ts：I-06 摘除
//  DEFAULT_SEEDTHREE_ZONE_LIGHTING / DEFAULT_SEEDTHREE_ENV_LIGHTING / DEFAULT_SEEDTHREE_ENV_CONFIG——
//  新环境缺省权威 = shared/types/scene-environment.ts 的 DEFAULT_SCENE_ENVIRONMENT_CONFIG）

// ── 归一化（植被层；防 NaN/负值/越界；深度合并不覆盖已存在字段） ───────────────

/** 有限数值或回退（NaN/Infinity/非数值 → fallback） */
function numOr(v: unknown, fallback: number): number {
  const n = typeof v === 'number' ? v : Number(v)
  return Number.isFinite(n) ? n : fallback
}

/** 布尔或回退 */
function boolOr(v: unknown, fallback: boolean): boolean {
  return typeof v === 'boolean' ? v : fallback
}

/** 字典覆盖（仅取词表键值；值限 number/boolean/string） */
function dictOr(v: unknown, fallback: SeedthreeControlsDict): SeedthreeControlsDict {
  if (!v || typeof v !== 'object') return { ...fallback }
  const out: SeedthreeControlsDict = { ...fallback }
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (typeof val === 'number' || typeof val === 'boolean' || typeof val === 'string') {
      out[k] = val
    }
  }
  return out
}

/**
 * 多物种混交归一化（P8 ㉔ 2026-08-2x）：过滤非法项（species 非空、weight>0、seed 1..9999），
 * controls/lod 逐项深度过滤；结果是空数组 = 单物种模式（默认/旧数据零迁移）。
 * 同物种多行**允许**（每行独立种子 = 同物种不同形态变体混交）。
 */
export function normalizeSeedthreeSpeciesMix(raw: unknown): SeedthreeTreeSpeciesConfig[] {
  if (!Array.isArray(raw)) return []
  const out: SeedthreeTreeSpeciesConfig[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const it = item as Partial<SeedthreeTreeSpeciesConfig>
    if (typeof it.species !== 'string' || !it.species) continue
    const weight = Math.max(0, numOr(it.weight, 1))
    if (weight <= 0) continue
    out.push({
      species: it.species,
      weight,
      seed: Math.max(1, Math.round(numOr(it.seed, 1))),
      controls: dictOr(it.controls, {}),
      lod: dictOr(it.lod, {}),
    })
  }
  return out
}

/**
 * 三环半径归一化（对齐森林 ForestConfig normalizeForestRadiusChain 精神：严格递增
 * 防倒挂——每环至少比上一环大 1m；farRadius=0 保留「不限」语义（P7 远环永显），
 * >0 时也纳入递增链）。
 */
export function normalizeSeedthreeRings(
  raw: unknown,
  d: SeedthreeRingsConfig,
): SeedthreeRingsConfig {
  const r = (raw ?? {}) as Partial<SeedthreeRingsConfig>
  const near = Math.max(0, numOr(r.nearRadius, d.nearRadius))
  const middle = Math.max(near + 1, numOr(r.middleRadius, d.middleRadius))
  const farRaw = numOr(r.farRadius, d.farRadius)
  const far = farRaw <= 0 ? 0 : Math.max(middle + 1, farRaw)
  return { nearRadius: near, middleRadius: middle, farRadius: far }
}

/**
 * 元素环归一化（P8 ⑱）：displayRadius ≥ 0（0 = 该类隐藏）；旧数据兼容——
 * P8 ⑱ 中间形态（nearRadius/middleRadius）与 P8 ⑦ 旧无 rings 数据均归一化到
 * displayRadius（优先显式 displayRadius > nearRadius > 树环近红；middleRadius 忽略）。
 * 缺省 = 归一化树近环（元素随树近环连锁，旧数据行为不变）。
 */
export function normalizeSeedthreeElementRings(
  raw: unknown,
  d: SeedthreeElementRingsConfig,
): SeedthreeElementRingsConfig {
  const r = (raw ?? {}) as Partial<SeedthreeElementRingsConfig> & {
    nearRadius?: number
    middleRadius?: number
  }
  const display = numOr(r.displayRadius, numOr(r.nearRadius, d.displayRadius))
  return { displayRadius: Math.max(0, display) }
}

/**
 * 元素尺寸范围归一化（2026-09-04 元素 scale 方案）：
 * - 两值必须为有限正数（NaN/Infinity/非数值 → 回退 1）；
 * - 钳制 0.1..5（越界收敛到边界）；
 * - min > max（反序）→ 交换为正确区间；min === max = 固定倍率。
 * 老预设缺省（无 scale 字段）→ { min: 1, max: 1 }，升级后视觉不变。
 */
export function normalizeSeedthreeElementScale(raw: unknown): SeedthreeElementScaleConfig {
  const SCALE_MIN = 0.1
  const SCALE_MAX = 5
  const r = (raw ?? {}) as Partial<SeedthreeElementScaleConfig>
  const clamp = (v: number) => Math.min(SCALE_MAX, Math.max(SCALE_MIN, v))
  const rawMin = numOr(r.min, 1)
  const rawMax = numOr(r.max, 1)
  // 反序交换：语义上 min 恒为「较小端」。先把两原始值各自钳制，再按大小归一为区间。
  const lo = clamp(Math.min(rawMin, rawMax))
  const hi = clamp(Math.max(rawMin, rawMax))
  return { min: lo, max: hi }
}

/**
 * 旧远环光照归一化（2026-09-30 配置化）：ambient/tint 三通道 clamp 0..2（linear 值，
 * >1 允许作为提亮余量）、upBias clamp 0..2、sunCap clamp 0..2；非法/缺失 → 默认
 * （= 原实现常量，旧数据零迁移零变化）。
 */
export function normalizeSeedthreeFarCardLighting(raw: unknown): SeedthreeFarCardLightingConfig {
  const r = (raw ?? {}) as Partial<SeedthreeFarCardLightingConfig>
  const d = DEFAULT_SEEDTHREE_FAR_CARD_LIGHTING
  const amb = Array.isArray(r.ambient) ? r.ambient : []
  const tnt = Array.isArray(r.tint) ? r.tint : []
  const ch = (v: unknown, fallback: number) => Math.min(2, Math.max(0, numOr(v, fallback)))
  return {
    ambient: [ch(amb[0], d.ambient[0]), ch(amb[1], d.ambient[1]), ch(amb[2], d.ambient[2])],
    upBias: ch(r.upBias, d.upBias),
    sunCap: ch(r.sunCap, d.sunCap),
    tint: [ch(tnt[0], d.tint[0]), ch(tnt[1], d.tint[1]), ch(tnt[2], d.tint[2])],
  }
}

/**
 * 均衡远环树卡距离淡出归一化（2026-10-09 方案 §2.2 第 1、2 条）：
 * - 缺组/非对象/缺字段：逐字段填默认（旧 JSON 读入后淡出关闭），已提供的合法字段保留；
 * - `enabled` 只收布尔，非法类型回退 false（其余字段照常处理）；
 * - 距离只接受有限 number（字符串等非 number 类型视为已提供的非法值）：**缺失**填默认
 *   且不影响开关；**已提供的**非法数/负数，或归一后反向/等长区间，视为非法区间——
 *   整段距离回退 800/1400 并关闭效果（grain 独立钳制，不受牵连）；
 * - grain 非法值（NaN/±Infinity/非数值/缺失）回退 148；有限值四舍五入后钳到 8..500；
 * - 返回嵌套独立对象（distance 单独新建），不修改原始对象与默认对象。
 */
export function normalizeSeedthreeFarCardFadeConfig(raw: unknown): SeedthreeFarCardFadeConfig {
  const d = DEFAULT_SEEDTHREE_FAR_CARD_FADE
  const r = (raw !== null && typeof raw === 'object' ? raw : {}) as {
    enabled?: unknown
    mode?: unknown
    autoDistance?: unknown
    distance?: unknown
    grain?: unknown
  }
  const enabled = typeof r.enabled === 'boolean' ? r.enabled : false
  // 2026-10-12 多模式方案 §2.2：mode 只收两枚举值（旧 JSON 缺字段落 perTree）；
  // autoDistance 只收布尔（缺字段落 false）——两字段非法回退不牵连其余字段
  const mode = r.mode === 'unified' ? 'unified' : 'perTree'
  const autoDistance = r.autoDistance === true
  const dist = (r.distance !== null && typeof r.distance === 'object' ? r.distance : {}) as {
    start?: unknown
    end?: unknown
  }
  const startProvided = dist.start !== undefined
  const endProvided = dist.end !== undefined
  const startNum = typeof dist.start === 'number' ? dist.start : Number.NaN
  const endNum = typeof dist.end === 'number' ? dist.end : Number.NaN
  // 已提供的值非法（非有限数 / 负起点）→ 非法区间；缺失 → 填默认且不算非法
  const startInvalid = startProvided && !(Number.isFinite(startNum) && startNum >= 0)
  const endInvalid = endProvided && !Number.isFinite(endNum)
  const effectiveStart = startProvided && Number.isFinite(startNum) ? startNum : d.distance.start
  const effectiveEnd = endProvided && Number.isFinite(endNum) ? endNum : d.distance.end
  const intervalInvalid = startInvalid || endInvalid || effectiveStart >= effectiveEnd
  return {
    enabled: intervalInvalid ? false : enabled,
    mode,
    autoDistance,
    distance: intervalInvalid
      ? { ...d.distance }
      : { start: Math.max(0, effectiveStart), end: effectiveEnd },
    grain:
      typeof r.grain === 'number' && Number.isFinite(r.grain)
        ? Math.min(500, Math.max(8, Math.round(r.grain)))
        : d.grain,
  }
}

/**
 * 均衡远环树卡距离淡出保存校验（2026-10-09 方案 §2.2 第 3 条）：
 * - 无组（undefined/null/非对象）或关闭组（enabled 非 true）不阻塞保存，返回 null
 *   （草稿保留，重新开启后再检查——切档不丢参数）；
 * - 启用组必须满足 §2.1 表完整范围：起点为不小于 0 的有限数、终点为大于起点的有限数、
 *   颗粒密度为 8..500 整数；任一不满足返回中文报错（拦「草稿被静默纠正后误保存」）。
 */
export function validateSeedthreeFarCardFadeConfig(raw: unknown): string | null {
  if (raw === null || typeof raw !== 'object') return null
  const r = raw as {
    enabled?: unknown
    autoDistance?: unknown
    distance?: unknown
    grain?: unknown
  }
  // 关闭组不阻塞：非法区间等草稿值保留，重新开启后再检查
  if (r.enabled !== true) return null
  // 2026-10-12 多模式方案 §2.2：自适应开启时消费端按 farRadius 推导窗口，
  // 手动区间仅草稿不消费 → 不阻塞保存（切回手动时由面板即时校验防守）
  if (r.autoDistance === true) return null
  const dist = (r.distance !== null && typeof r.distance === 'object' ? r.distance : {}) as {
    start?: unknown
    end?: unknown
  }
  if (typeof dist.start !== 'number' || !Number.isFinite(dist.start) || dist.start < 0) {
    return '远环淡出起点必须为不小于 0 的有限数值'
  }
  if (typeof dist.end !== 'number' || !Number.isFinite(dist.end)) {
    return '远环淡出终点必须为有限数值'
  }
  if (dist.end <= dist.start) {
    return '远环淡出终点必须大于起点'
  }
  if (
    typeof r.grain !== 'number' ||
    !Number.isFinite(r.grain) ||
    !Number.isInteger(r.grain) ||
    r.grain < 8 ||
    r.grain > 500
  ) {
    return '远环碎化颗粒密度必须为 8～500 的整数'
  }
  return null
}

/** 远卡配置归一化：缺省/非法值回退 { quality:'legacy', lodMetric:'distance' }（方案 §7.1） */
export function normalizeSeedthreeFarCardConfig(raw: unknown): SeedthreeFarCardConfig {
  const r = (raw ?? {}) as Partial<SeedthreeFarCardConfig>
  const quality: SeedthreeFarCardConfig['quality'] =
    r.quality === 'low' || r.quality === 'balanced' ? r.quality : 'legacy'
  const lodMetric: SeedthreeFarCardConfig['lodMetric'] =
    r.lodMetric === 'screen' ? 'screen' : 'distance'
  return {
    quality,
    lodMetric,
    lighting: normalizeSeedthreeFarCardLighting(r.lighting),
    colorAdjust: normalizeSeedthreeFarCardColorAdjust(r.colorAdjust),
    farFade: normalizeSeedthreeFarCardFadeConfig(r.farFade),
  }
}

/**
 * 增强档调色归一化（2026-10-02）：brightness/tint 逐通道 clamp 0.2..2、aoStrength
 * clamp 0..1；非法/缺失逐项回退中性默认（不整组丢弃）。
 */
export function normalizeSeedthreeFarCardColorAdjust(
  raw: unknown,
): SeedthreeFarCardColorAdjustConfig {
  const r = (raw ?? {}) as Partial<SeedthreeFarCardColorAdjustConfig>
  const d = DEFAULT_SEEDTHREE_FAR_CARD_COLOR_ADJUST
  const tnt = Array.isArray(r.tint) ? r.tint : []
  const ch = (v: unknown, fallback: number) => Math.min(2, Math.max(0.2, numOr(v, fallback)))
  const ao = (v: unknown) => Math.min(1, Math.max(0, numOr(v, d.aoStrength)))
  const tr = (v: unknown) => Math.min(1, Math.max(0, numOr(v, d.transmission)))
  return {
    brightness: ch(r.brightness, d.brightness),
    tint: [ch(tnt[0], d.tint[0]), ch(tnt[1], d.tint[1]), ch(tnt[2], d.tint[2])],
    aoStrength: ao(r.aoStrength),
    transmission: tr(r.transmission),
  }
}

/**
 * 有效 LOD 度量（方案 §7.1 / §9）：`lodMetric='screen'` 只有在**配置显式选择**且调用方
 * 声明 `screenLodAvailable: true`（= 本仓库已含 M5 `far-cards/screen-lod.ts`）时才生效；
 * 否则一律回退 `distance`（旧语义逐位不变）。缺省 false 是刻意的：未接线的调用点不会
 * 因为预设里出现 `screen` 而静默改变分档。
 */
export function resolveFarCardLodMetric(
  cfg: SeedthreeFarCardConfig,
  opts: { screenLodAvailable?: boolean } = {},
): 'distance' | 'screen' {
  return cfg.lodMetric === 'screen' && opts.screenLodAvailable === true ? 'screen' : 'distance'
}

/** 把任意 JSON（DB 读出/工具入参）归一化为合法 SeedthreePresetConfig（缺省补默认、非法值回退） */
export function normalizeSeedthreePresetConfig(raw: unknown): SeedthreePresetConfig {
  const r = (raw ?? {}) as Partial<SeedthreePresetConfig>
  const d = DEFAULT_SEEDTHREE_PRESET_CONFIG
  const trees = (r.trees ?? {}) as Partial<SeedthreeTreeConfig>
  const placement = (trees.placement ?? {}) as Partial<SeedthreePlacementConfig>
  const ring = (r.forestRing ?? {}) as Partial<SeedthreeForestRingConfig>
  const grass = (r.grass ?? {}) as Partial<SeedthreeGrassConfig>
  const shrubs = (r.shrubs ?? {}) as Partial<SeedthreeElementConfig>
  const rocks = (r.rocks ?? {}) as Partial<SeedthreeElementConfig>
  const limbs = (r.fallenLimbs ?? {}) as Partial<SeedthreeElementConfig>
  // ★ P8 ⑱：树环先归一化，元素环缺省继承树近环（旧数据无 rings → 跟随树近环，行为不变）
  const treesRings = normalizeSeedthreeRings(trees.rings, d.trees.rings)
  const elemRings = (rawRings: unknown): SeedthreeElementRingsConfig =>
    normalizeSeedthreeElementRings(rawRings, { displayRadius: treesRings.nearRadius })
  return {
    enabled: boolOr(r.enabled, d.enabled),
    trees: {
      enabled: boolOr(trees.enabled, d.trees.enabled),
      showHorizontalCard: boolOr(trees.showHorizontalCard, d.trees.showHorizontalCard),
      species: typeof trees.species === 'string' && trees.species ? trees.species : d.trees.species,
      seed: Math.max(1, Math.round(numOr(trees.seed, d.trees.seed))),
      controls: dictOr(trees.controls, d.trees.controls),
      lod: dictOr(trees.lod, d.trees.lod),
      speciesMix: normalizeSeedthreeSpeciesMix(trees.speciesMix),
      mixMode: trees.mixMode === 'random' ? 'random' : 'patch',
      placement: {
        count: Math.max(0, Math.round(numOr(placement.count, d.trees.placement.count))),
        radius: Math.max(0, numOr(placement.radius, d.trees.placement.radius)),
        minDist: Math.max(0, numOr(placement.minDist, d.trees.placement.minDist)),
        maxDist: Math.max(
          Math.max(0, numOr(placement.minDist, d.trees.placement.minDist)) + 0.5,
          numOr(placement.maxDist, d.trees.placement.maxDist),
        ),
        useMeshBounds: boolOr(placement.useMeshBounds, d.trees.placement.useMeshBounds),
        heightOffset: numOr(placement.heightOffset, d.trees.placement.heightOffset),
      },
      rings: treesRings,
      farCard: normalizeSeedthreeFarCardConfig(trees.farCard),
      outerRing: normalizeSeedthreeOuterRingConfig(trees.outerRing, treesRings),
    },
    forestRing: {
      enabled: boolOr(ring.enabled, d.forestRing.enabled),
      count: Math.max(0, Math.round(numOr(ring.count, d.forestRing.count))),
      radius: Math.max(0, numOr(ring.radius, d.forestRing.radius)),
    },
    grass: {
      enabled: boolOr(grass.enabled, d.grass.enabled),
      count: Math.max(0, Math.round(numOr(grass.count, d.grass.count))),
      density: Math.max(0, numOr(grass.density, d.grass.density)),
      fallback: boolOr(grass.fallback, d.grass.fallback),
      wind: boolOr(grass.wind, d.grass.wind),
      rings: elemRings(grass.rings),
      scale: normalizeSeedthreeElementScale(grass.scale),
    },
    shrubs: {
      enabled: boolOr(shrubs.enabled, d.shrubs.enabled),
      count: Math.max(0, Math.round(numOr(shrubs.count, d.shrubs.count))),
      density: Math.max(0, numOr(shrubs.density, d.shrubs.density)),
      fallback: boolOr(shrubs.fallback, d.shrubs.fallback),
      rings: elemRings(shrubs.rings),
      scale: normalizeSeedthreeElementScale(shrubs.scale),
    },
    rocks: {
      enabled: boolOr(rocks.enabled, d.rocks.enabled),
      count: Math.max(0, Math.round(numOr(rocks.count, d.rocks.count))),
      density: Math.max(0, numOr(rocks.density, d.rocks.density)),
      fallback: boolOr(rocks.fallback, d.rocks.fallback),
      rings: elemRings(rocks.rings),
      scale: normalizeSeedthreeElementScale(rocks.scale),
    },
    fallenLimbs: {
      enabled: boolOr(limbs.enabled, d.fallenLimbs.enabled),
      count: Math.max(0, Math.round(numOr(limbs.count, d.fallenLimbs.count))),
      density: Math.max(0, numOr(limbs.density, d.fallenLimbs.density)),
      fallback: boolOr(limbs.fallback, d.fallenLimbs.fallback),
      rings: elemRings(limbs.rings),
      scale: normalizeSeedthreeElementScale(limbs.scale),
    },
    surface: {
      presetId: (() => {
        const surf = (r.surface ?? {}) as Partial<SeedthreeSurfaceConfig>
        return typeof surf.presetId === 'string' && surf.presetId
          ? surf.presetId
          : d.surface.presetId
      })(),
    },
    surfaceCoordination: normalizeSeedthreeSurfaceCoordinationConfig(r.surfaceCoordination),
  }
}

// ── env 归一化卸除（I-06 RET-01/07）────────────────────────────────────────────
// 旧 env.lighting schema/migration 版本常量、`normalizeSeedthreeEnvLightingConfig`、
// `normalizeSeedthreeEnvConfig` 及其 zone/shadow/山影归一 helper 已全部摘除——唯一保留地 =
// `shared/migrations/legacy-seedthree-env-types.ts`（离线转换器与历史 fixture 专用，
// 生产源码禁止 import）。`LIGHTING_MAP_SIZES` 与 `normalizeSeedthreeLightingColor` 为
// 新环境校验/面板复用的活常量，原地保留（下方）。

/** 方向光贴图大小合法档位（越档回退分区默认；旧 rendering.shadowMap.mapSize 元数据不参与）。
 *  导出供 EnvPanel 面板复用（复审 P3：两处维护一旦分叉，UI 会产出被归一化静默改写的值）。 */
export const LIGHTING_MAP_SIZES = [512, 1024, 2048, 4096, 8192] as const

/**
 * 环境光照颜色归一：接受 `#rgb`/`#rrggbb` 与 `rgb()`/`rgba()` CSS 形态（**原样保留**——
 * 存量 presentation 值含 `rgb(214,221,236)`，T19 不得因 hex-only 校验重置）；其余回退默认。
 * 与 `normalizeSeedthreeSunColor`（仅 #hex、null=跟生境）语义不同，勿混用。
 */
export function normalizeSeedthreeLightingColor(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback
  const t = raw.trim()
  if (/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(t)) return t
  // 复审 P3：大小写不敏感（与面板保族判断 /CSS 规范一致——手写 RGB(255,0,0) 不被静默回默认色）
  if (/^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*(,\s*(0|1|0?\.\d+)\s*)?\)$/i.test(t)) {
    return t
  }
  return fallback
}

// （旧 env.lighting 归一化对象——normalizeShadowLighting / normalizeTerrainSunOcclusion /
// normalizeZoneLighting / normalizeZoneLightingPartial / normalizeSeedthreeEnvLightingConfig /
// normalizeSeedthreeEnvConfig 及 zone 差值搬运 helper——已随 RET-01/07 摘除；原文快照在
// shared/migrations/legacy-seedthree-env-types.ts，离线转换器与历史 fixture 专用，生产禁止 import。）

// ── REST 词表/记录类型（seedthree 域 REST /twin/api/seedthree*） ─────────────
// 词表描述符结构来自服务端 vocab.ts（vendor api/seedthree.js getSchema 封装），
// 前端不硬编码物种/旋钮（C-052 词表权威 = SeedThree 代码，实时查询）。

/** 物种词表条目（tw_seedthree_species_list / GET /seedthree/species） */
export interface SeedthreeSpeciesItem {
  key: string
  name: string
  latin: string
  biome: string
  foliageType: string
  cactus: boolean
  generator: string
}

/**
 * 词表控制描述符（getSchema 条目）：
 * - number：{ key|path, name, min, max, step, default }
 * - dropdown：{ key, name, options: { label: value }, default }
 * - bool：{ key, name, type: 'bool', default }
 * - color：{ key, name, type: 'color', default: int }
 * 高级分枝条目用 path（如 paramOverrides.downAngle.1）而非 key。
 */
export interface SeedthreeControlDescriptor {
  key?: string
  path?: string
  name: string
  group: string
  type?: 'bool' | 'color'
  default?: number | boolean | string
  min?: number
  max?: number
  step?: number
  options?: Record<string, number>
  /** 温带物种专属（LOD 预算/裁剪）；非温带物种不渲染 */
  temperateOnly?: boolean
}

/** 物种旋钮词表（tw_seedthree_schema / GET /seedthree/schema/:species） */
export interface SeedthreeSchemaResponse {
  species: string
  name: string
  latin: string
  biome: string
  foliageType: string
  cactus: boolean
  generator: string
  shape: SeedthreeControlDescriptor[]
  advanced: SeedthreeControlDescriptor[]
  global: SeedthreeControlDescriptor[]
  lod: SeedthreeControlDescriptor[]
}

/** 植被层预设记录（SeedthreePreset 行映射；config 为 raw JSON，前端归一化消费） */
export interface SeedthreePresetRecord {
  id: string
  name: string
  config: unknown
  isBuiltin: boolean
  createdAt: string
}
