/**
 * 场景环境配置共享类型（I-01，2026-10-13 环境预设方案 §2.2/§2.3/§3.1）。
 *
 * 「环境预设 + 容器绑定」是环境唯一权威：原生灯光、阴影、背景和 SeedThree 天空、太阳、
 * 雾、风等环境能力全部从这里取值。纯 JSON 类型：零 three/react/UI 依赖（C-019）。
 *
 * 字段域合同（§2.3「新字段身份固定如下」）：
 *  - 叶类型沿用已有数值/颜色/渐变类型（BackgroundGradientConfig / BackgroundVignetteConfig /
 *    SeedthreeShadowLightingConfig / SeedthreeTerrainSunOcclusionConfig / SeedthreeFogConfig /
 *    SeedthreeAmbienceConfig / SeedthreeEffectsConfig），不另选同义字段名；
 *  - directional 方向为 `angles` / `offset` 判别联合：offset 必须是长度 3、有限且非零的向量；
 *    旧 position/followCamera 迁移为 offset/跟随行为，**不强行夹到 5–88°**；
 *  - `color: string | null` 仅出现在契约明确允许为空的字段（directional.color = 跟随生境
 *    太阳色；fog.mountain.color = 自动取色），其余颜色字段一律不允许 null；
 *  - 预设内部**不含** `lighting.byContainerId`、`migration`、`level`/`containerId`/`slotId`
 *    分支（容器差值只存 features.environment.override）；
 *  - `schemaVersion = 2` 固定在根；覆盖不得改 schemaVersion。
 *
 * 默认值合同（§2.2 + 2026-10-16 用户裁定）：`DEFAULT_SCENE_ENVIRONMENT_CONFIG` 是新权威下
 * 的**代码常量**；数值自 2026-10-16 起改采**迁移前旧全局环境参数**（原 `SeedthreeEnv`
 * 单例的迁移转换结果 = 「迁移：当前有效环境」预设同源，field-mapping 金样）——未绑定容器
 * 的观感与迁移前一致，而非手写缺省。仍然：**不引用、不查询任何 presentation 运行配置或
 * 旧环境读面**（数值独立冻结在此；预设表不设默认预设行，plan §2.1 不变）。
 */
import type { BackgroundGradientConfig, BackgroundVignetteConfig } from './scene-config'
import type {
  SeedthreeAmbienceConfig,
  SeedthreeEffectsConfig,
  SeedthreeLightingZone,
  SeedthreeShadowLightingConfig,
  SeedthreeTerrainSunOcclusionConfig,
} from './seedthree-config'
import type { SeedthreeFogConfig } from './seedthree-mountain-config'

/**
 * 深度可选（容器覆盖 override 专用）：对象逐字段递归可选；数组/元组**整体替换**（不逐元素
 * Partial）；判别联合成员在类型层摊平为各分支的可选形态，运行期由 validator 要求完整
 * 联合形态（「判别联合非法形态拒绝」）。
 */
export type DeepPartial<T> = T extends readonly unknown[]
  ? T
  : T extends object
    ? { [K in keyof T]?: DeepPartial<T[K]> }
    : T

/** 背景模式：纯色 / 渐变 / 透明（mode 是背景唯一选择器，渐变组不再自带 enabled） */
export type SceneEnvironmentBackgroundMode = 'color' | 'gradient' | 'transparent'

/**
 * 背景渐变参数组：沿用已有 {@link BackgroundGradientConfig} 的 radial/type/overlayOpacity/
 * groundOpacityScale 原有参数（「完整保存 gradient 的 radial/type 等原有参数」）；
 * 选择职责已由 `background.mode` 承接，故去掉渐变组自带的 `enabled`；
 * `colors` 为既有扩展数组（scene-presentation 同名扩展），合并时**整体替换**。
 */
export interface SceneEnvironmentBackgroundGradient extends Omit<
  BackgroundGradientConfig,
  'enabled'
> {
  colors?: string[]
}

/** 背景（Canvas 颜色与 DOM 渐变/暗角同源消费） */
export interface SceneEnvironmentBackgroundConfig {
  /** 背景贡献开关（关闭 = 不贡献背景；透明诉求用 mode:'transparent'） */
  enabled: boolean
  mode: SceneEnvironmentBackgroundMode
  /** 纯色（mode:'color' 消费；#rgb/#rrggbb/rgb()/rgba() 现行可接受格式） */
  color: string
  gradient: SceneEnvironmentBackgroundGradient
  vignette: BackgroundVignetteConfig
}

/** 环境光底座（enabled + 颜色 + 强度；与 hemisphere 允许同时开启） */
export interface SceneEnvironmentAmbientLightConfig {
  enabled: boolean
  color: string
  intensity: number
}

/** 半球光（承接旧 fillLight 语义：skyColor/groundColor/intensity；可与 ambient 同开） */
export interface SceneEnvironmentHemisphereLightConfig {
  enabled: boolean
  skyColor: string
  groundColor: string
  intensity: number
}

/**
 * 环境方向光方向（§2.3 判别联合，字段身份固定）：
 *  - `angles`：方位/仰角（SeedThree 方位/仰角复用 resolveSunLightFrame；数值不夹 5–88°）；
 *  - `offset`：光源偏移向量（旧 position 保留为 offset，不强行改写为角度）。
 * 合并时**整体替换**（跨 mode 逐字段合并无意义，会产生混合形态）。
 */
export type EnvironmentLightDirection =
  | { mode: 'angles'; azimuth: number; elevation: number }
  | { mode: 'offset'; offset: [number, number, number] }

/** 环境方向光（= 环境太阳；color null = 跟随生境太阳色） */
export interface EnvironmentDirectionalLight {
  enabled: boolean
  /** 颜色来源；null = 跟随生境太阳色（契约允许为空的字段） */
  color: string | null
  intensity: number
  direction: EnvironmentLightDirection
  /** 跟随注视点（旧 followCamera 保留为跟随行为） */
  followGaze: boolean
}

/** 单视口档环境光照（overview/detail 两种兼容视口配方；不按 level/容器/slot 名推断） */
export interface SceneEnvironmentLightingZoneConfig {
  ambient: SceneEnvironmentAmbientLightConfig
  hemisphere: SceneEnvironmentHemisphereLightConfig
  directional: EnvironmentDirectionalLight
  shadow: SeedthreeShadowLightingConfig
  terrainSunOcclusion: SeedthreeTerrainSunOcclusionConfig
}

/** 环境光照（zones 为唯一结构；预设内不存 byContainerId / migration） */
export interface SceneEnvironmentLightingConfig {
  zones: Record<SeedthreeLightingZone, SceneEnvironmentLightingZoneConfig>
}

/** 天空（生境派生渐变；独立开关） */
export interface SceneEnvironmentSkyConfig {
  enabled: boolean
}

/** 全局风（词表 strength 0-1 / speed 0.2-2.5 为面板范围；validator 只拦非有限/负值） */
export interface SceneEnvironmentWindConfig {
  enabled: boolean
  strength: number
  speed: number
}

/** 类体积云（当前 WebGL2 未实际交付渲染能力——保持数据字段与保存，见 §2.3 末段） */
export interface SceneEnvironmentCloudConfig {
  enabled: boolean
  count: number
  altitude: number
}

/** 氛围（原环境总开关映射为氛围门；含 sky/fog/wind/cloud/ambience/生境/effects） */
export interface SceneEnvironmentAtmosphereConfig {
  /** 氛围门（原 env 总开关去向；关闭 = 天空/雾/风/云/音效/效果无贡献） */
  enabled: boolean
  sky: SceneEnvironmentSkyConfig
  /** 雾（原两种模式及非当前模式参数完整保存） */
  fog: SeedthreeFogConfig
  wind: SceneEnvironmentWindConfig
  cloud: SceneEnvironmentCloudConfig
  ambience: SeedthreeAmbienceConfig
  effects: SeedthreeEffectsConfig
}

/**
 * 整体场景环境配置（SeedthreeEnvPreset.config / 容器绑定解析结果的唯一数据模型）。
 * 不再用 SeedThree 的「接管/native」分支表达来源。
 */
export interface SceneEnvironmentConfig {
  schemaVersion: 2
  appearance: {
    mode: 'follow-ui' | 'dark' | 'light' | 'custom'
    dark: Partial<SceneEnvironmentStyle>
    light: Partial<SceneEnvironmentStyle>
  }
  /** 新环境总开关（关闭 = 清理本环境灯光、天空、雾、风和背景贡献） */
  enabled: boolean
  background: SceneEnvironmentBackgroundConfig
  lighting: SceneEnvironmentLightingConfig
  atmosphere: SceneEnvironmentAtmosphereConfig
}

/** 明暗变体允许覆盖的视觉字段；结构身份、绑定、owner 与运行身份不属于此白名单。 */
export interface SceneEnvironmentStyle {
  background?: {
    color?: string
    gradient?: DeepPartial<Omit<SceneEnvironmentBackgroundGradient, 'groundOpacityScale'>>
    vignette?: Partial<Omit<BackgroundVignetteConfig, 'enabled'>>
  }
  lighting?: DeepPartial<{
    zones: Record<
      SeedthreeLightingZone,
      {
        ambient: Pick<SceneEnvironmentAmbientLightConfig, 'color' | 'intensity'>
        hemisphere: Pick<
          SceneEnvironmentHemisphereLightConfig,
          'skyColor' | 'groundColor' | 'intensity'
        >
        directional: Pick<EnvironmentDirectionalLight, 'color' | 'intensity'>
      }
    >
  }>
  atmosphere?: {
    fog?: {
      distance?: number
      mountain?: Partial<
        Pick<SeedthreeFogConfig['mountain'], 'color' | 'start' | 'density' | 'maxOpacity'>
      >
    }
  }
}

/**
 * 环境预设记录（SeedthreeEnvPreset 行的 REST/工具 DTO 面，§2.3 固定形态）。
 * `migrationKey` 是存储内部字段（迁移幂等用），**不开放普通 CRUD**，不出现在本 DTO。
 */
export interface SeedthreeEnvPresetRecord {
  id: string
  name: string
  config: SceneEnvironmentConfig
  revision: number
  createdAt: string
  updatedAt: string
}

/**
 * 环境预设的容器引用（§3.1 删除守卫：存在引用返回 409 附本明细；含禁用容器）。
 * 与服务端 `environment-binding-repository.ts:EnvironmentBindingRef` 同形。
 */
export interface SeedthreeEnvPresetRef {
  containerId: string
  name: string
  enabled: boolean
  revision: number
}

/**
 * 环境预设历史条目（§3.1：`configType='seedthree-env-preset/<id>'` 的 ConfigSnapshot 投影；
 * 与 `tw_config_snapshot_list` 同形）。
 */
export interface SeedthreeEnvPresetHistoryEntry {
  version: number
  operator: string
  note: string
  createdAt: string
}

/**
 * resolver 输入：当前绑定（I-03 §4.1 `resolveSceneEnvironment(binding, presetRecord, defaults)`
 * 的首参形态；与 `SceneEnvironmentBinding` 结构相容但不依赖 scene-container 类型，避免循环）。
 * `bindingRevision` = 承载该绑定的容器记录修订（`record.revision`；缺省 0）。
 */
export interface SceneEnvironmentBindingInput {
  presetId: string
  override?: DeepPartial<Omit<SceneEnvironmentConfig, 'schemaVersion'>>
  /** 承载绑定的容器记录修订（缺省 0；绑定变更 ⇒ 容器 revision 前进 ⇒ 不得沿用旧绑定结果） */
  bindingRevision?: number
}

/**
 * 本格环境解析结果（§4.1 固定形态）：`config`/`source`/`presetId`/`presetRevision`/
 * `bindingRevision`/`configFingerprint`。加载、过期、错误和 applied 状态由**运行上下文**
 * 承载（见 scene-runtime/environment/），不伪造成另一种配置来源。
 */
export interface SceneEnvironmentResolved {
  /** 生效配置（默认 → 预设 → 本容器覆盖 → 归一化；与输入零共享引用） */
  config: SceneEnvironmentConfig
  /** 生效来源：未绑定默认值 / 预设 / 含本容器覆盖 */
  source: 'default' | 'preset' | 'container-override'
  /** 已绑定环境预设 id（未绑定 = null） */
  presetId: string | null
  /** 已应用预设修订（未绑定 = null） */
  presetRevision: number | null
  /** 承载绑定的容器记录修订（未绑定/无容器 = 0） */
  bindingRevision: number
  /** 生效配置指纹（缓存键/变更比较用；非加密） */
  configFingerprint: string
}

// ── 默认值（新环境唯一默认权威；代码常量，不引用 presentation/旧环境配置） ──────────

/**
 * 太阳方向兜底角度（RET-08：随 I-06 从旧 env.sun 默认迁入新权威；sunLightFrame 对
 * azimuth/elevation 非法输入的兜底值 = 旧 SeedThree 词表缺省 320°/45°，行为不变）。
 */
export const SCENE_ENVIRONMENT_SUN_FALLBACK_AZIMUTH = 320
export const SCENE_ENVIRONMENT_SUN_FALLBACK_ELEVATION = 45

/**
 * 未绑定容器的生效默认（2026-10-16 用户裁定）：
 *  - 数值固定为迁移前旧全局环境的转换结果；两档均使用同一冻结金样，非在线读旧单例。
 *  - 半球光与太阳开启，阴影投射/接收开启，山地雾开启，风关闭；已绑定容器仍按预设与覆盖。
 *  - 与 migration-manifest 的 effective.config 完整一致，不因后续旧源改写而自动漂移。
 */
export const DEFAULT_SCENE_ENVIRONMENT_CONFIG: SceneEnvironmentConfig = {
  schemaVersion: 2,
  appearance: { mode: 'custom', dark: {}, light: {} },
  enabled: true,
  background: {
    enabled: true,
    mode: 'gradient',
    color: '#cfe4e3',
    gradient: {
      type: 'radial',
      radial: {
        centerColor: '#ffffff',
        midColor: '#cfe4e3',
        midOffset: 80,
        edgeColor: '#d9f2e1',
        centerX: 50,
        centerY: 45,
        radius: 100,
      },
      overlayOpacity: 1,
      groundOpacityScale: 0.45,
    },
    vignette: {
      enabled: false,
      color: '#c3caca',
      topOpacity: 0.54,
      bottomOpacity: 0.25,
      topReach: 64,
      bottomReach: 9,
    },
  },
  lighting: {
    zones: {
      overview: {
        ambient: { enabled: false, color: 'rgb(214,221,236)', intensity: 2 },
        hemisphere: {
          enabled: true,
          skyColor: '#c5e2ef',
          groundColor: '#829e64',
          intensity: 3,
        },
        directional: {
          enabled: true,
          color: '#ffffff',
          intensity: 4,
          direction: { mode: 'angles', azimuth: 285, elevation: 38 },
          followGaze: true,
        },
        shadow: {
          canvasEnabled: true,
          castEnabled: true,
          modelReceiveShadow: true,
          modelShadowStrength: 1,
          mapSize: 4096,
          bias: -0.001,
          normalBias: 0.1,
          radius: 1,
          near: 1,
          far: 500,
          left: -200,
          right: 200,
          top: 200,
          bottom: -200,
        },
        terrainSunOcclusion: {
          enabled: false,
          floor: 0.55,
          softness: 0.004,
          filterRadius: 3,
        },
      },
      detail: {
        ambient: { enabled: false, color: 'rgb(214,221,236)', intensity: 2 },
        hemisphere: {
          enabled: true,
          skyColor: '#c5e2ef',
          groundColor: '#829e64',
          intensity: 3,
        },
        directional: {
          enabled: true,
          color: '#ffffff',
          intensity: 4,
          direction: { mode: 'angles', azimuth: 285, elevation: 38 },
          followGaze: true,
        },
        shadow: {
          canvasEnabled: true,
          castEnabled: true,
          modelReceiveShadow: true,
          modelShadowStrength: 1,
          mapSize: 4096,
          bias: -0.001,
          normalBias: 0.1,
          radius: 1,
          near: 1,
          far: 500,
          left: -200,
          right: 200,
          top: 200,
          bottom: -200,
        },
        terrainSunOcclusion: {
          enabled: false,
          floor: 0.55,
          softness: 0.004,
          filterRadius: 3,
        },
      },
    },
  },
  atmosphere: {
    enabled: true,
    sky: { enabled: true },
    fog: {
      enabled: true,
      distance: 1000,
      mode: 'mountain',
      mountain: {
        color: null,
        start: 100,
        density: 0.0003,
        maxOpacity: 0.35,
        height: { enabled: true, base: 200, falloff: 150 },
        sunTint: { enabled: false, strength: 0.3, power: 8 },
      },
    },
    wind: { enabled: false, strength: 0.5, speed: 1 },
    cloud: { enabled: false, count: 121, altitude: 800 },
    ambience: { enabled: false, biome: 'temperate', volume: 0.6 },
    effects: {
      ao: { enabled: false },
      msaa: { enabled: false },
      spom: { enabled: false },
    },
  },
}
