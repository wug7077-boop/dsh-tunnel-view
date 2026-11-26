/**
 * @deprecated 2026-09-08 scene-config 域已退役——本文件现为「大屏默认值 + 共享展示类型」的
 * 现居地（历史命名，勿按名误判为在役配置域）。admin 只读页已于 2026-09-29 整体退役；
 * 整包预设机制（ScenePreset/BUILTIN_SCENE_PRESETS/mergeScenePresets）已于 2026-09-29 删除，
 * 主题切换由 decoration 域 theme 管理。运行时消费面：DEFAULT_SCENE_CONFIG（渲染器默认/兜底）
 * 与各共享类型（ground/panorama/model/scene-presentation 复用）。新代码请勿再消费本域。
 */
import type { PanoramaConfig } from './panorama-config'

export type GazePointStyle = 'crosshair' | 'dot' | 'ring'

export interface CoordinateAxesConfig {
  enabled: boolean
  sizeX: number
  sizeY: number
  sizeZ: number
  opacity: number
  colors: { x: string; y: string; z: string }
  tickStep: number
  showLabels: boolean
  fontSize: number
}

export interface CenterlineConfig {
  enabled: boolean
  opacity: number
  // 中心线自动从空间树 bore 节点生成，不再手动配置 lines
}

export interface DebugConfig {
  showFps: boolean
  coordinateAxes: CoordinateAxesConfig
  centerline: CenterlineConfig
  l2Crosshair: boolean
  showCameraCoords: boolean
}

export interface DetailGazePointConfig {
  enabled: boolean
  color: string
  size: number
  style: GazePointStyle
}

export interface CameraViewPreset {
  name: string
  position: [number, number, number]
  target: [number, number, number]
  /** 绕地平面法线的旋转角度（度），旋转 camera.up */
  rotationAngle: number
}

export interface ModelTransform {
  upAxis: 'y' | 'z' | 'ny' | 'nz'
  forwardAxis: 'x' | 'y' | 'z' | 'nx' | 'ny' | 'nz'
  scale: number
  offset: [number, number, number]
}

export type GroundPlane = 'xz' | 'xy' | 'yz'

export interface GroundPlaneConfig {
  enabled: boolean
  plane: GroundPlane
}

export type GridStyle = 'matrix' | 'solid'

export interface GroundReflectionConfig {
  /** 是否启用 */
  enabled: boolean
  /** 反射强度 0-1 */
  mirror: number
  /** 模糊度 [水平, 垂直] */
  blur: [number, number]
  /** 模糊混合度 0-1（0=只有清晰，1=全是模糊） */
  mixBlur: number
  /** 反射分辨率 */
  resolution: number
  /** 混合强度 */
  mixStrength: number
  /** 深度缩放 */
  depthScale: number
  /** 反射面位置 [x, y, z]，默认 [0,0,0]（跟随网格位置） */
  position: [number, number, number]
}

export interface GroundShadowPlaneConfig {
  /** 是否启用实心底板（承接模型软阴影，透出 CSS 底色） */
  enabled: boolean
  /** 底板颜色，默认白色 */
  color: string
  /** 底板透明度 0-1，参考 0.85（透出 CSS 渐变底） */
  opacity: number
  /** 粗糙度 0-1，参考 0.85（防止反光） */
  roughness: number
  /** 金属度 0-1，参考 0.05（轻微反光点缀） */
  metalness: number
  /** 底板尺寸（米），默认 20000（超大平面视觉无限） */
  size: number
  /** 跟随相机 XZ 移动（视觉无限延伸，边缘始终在视野外），默认 true。
   *  开启时 X/Z 锁定相机脚下（position 的 X/Z 不生效），关闭时底板固定在该位置 */
  followCamera: boolean
  /** 底板中心位置 [x, y, z]（米），默认 [0,0,0]。
   *  跟随相机开启时仅 Y 生效（X/Z 被相机覆盖） */
  position: [number, number, number]
  /** 沿平面法线偏移（米），叠加在 position 之上。负值远离模型避免穿插 */
  yOffset: number
  /** 边缘透明淡出起始位置 0-1（1=不淡出），默认 0.65 */
  edgeFade: number
  /** 阴影颜色（渐变模式下底板只输出阴影，默认黑） */
  shadowColor: string
  /** 阴影强度 0-1（阴影区域黑色透明度，默认 0.4） */
  shadowStrength: number
}

export interface GridConfig {
  /** 是否启用 */
  enabled: boolean
  /** 地面风格：matrix=科幻网格, solid=实心底板 */
  style: GridStyle
  /** 实心底板配置（style=solid 时使用，也可与网格叠加） */
  shadowPlane: GroundShadowPlaneConfig
  /** 整体透明度 0-1 */
  opacity: number
  /** 网格中心位置 [x, y, z]（米），默认 [0,0,0] */
  position: [number, number, number]
  /** Y 轴偏移（米），微调网格高度，叠加在 position.y 之上 */
  yOffset: number
  /** 主网格间距（米），仅 tron/matrix/aurora 使用 */
  majorSpacing: number
  /** 次网格间距（米），仅 tron/matrix/aurora 使用 */
  minorSpacing: number
  /** 主网格开关 */
  majorEnabled: boolean
  /** 主网格线宽，范围 0.1~2.0 */
  majorLineWidth: number
  /** 次网格线宽，范围 0.1~2.0 */
  minorLineWidth: number
  /** 网格线颜色（hex 字符串） */
  color: string
  /** 距离淡出距离（米） */
  fadeDistance: number
  /** 网格尺寸（米），默认 200（跟随相机时覆盖视野） */
  size: number
  /** 跟随相机 XZ 移动（视觉无限延伸），默认 true */
  followCamera: boolean
  /** 是否启用 GPU Picking（点击获取世界坐标） */
  enablePicking: boolean
  /** 地面倒影反射 */
  reflection: GroundReflectionConfig
}

/**
 * @deprecated 2026-09-04 轨道控制已迁移到独立 orbit-controls 规则目录（容器级）；
 * 本接口仅保留旧 scene-config JSON 类型兼容，运行时不再作为消费源（渲染器经
 * OrbitControlsEffect 读 orbit-controls 规则目录，无规则回退渲染器默认）。
 */
export interface OrbitControlConfig {
  enabled: boolean
  dampingFactor: number
  minDistance: number
  maxDistance: number
  minPolarAngle: number
  maxPolarAngle: number
  minAzimuthAngle: number | null
  maxAzimuthAngle: number | null
}

export interface DirectionalShadowConfig {
  enabled: boolean
  mapSize: number
  /** 模型表面接收阴影（模型互投 + 自阴影），默认 false（避免黑纹）。
   *  开启后出现黑斑/条纹时调大 normalBias */
  modelReceiveShadow: boolean
  /** 模型表面阴影强度 0-1（默认 0.4）。
   *  隧道等凹面结构的自阴影会把表面罩暗，削弱后保留阴影形状但不黑死 */
  modelShadowStrength: number
  bias: number
  /** 法线偏移（沿法线推开采样点，消除阴影缝隙/斑点），单位米 */
  normalBias: number
  near: number
  far: number
  left: number
  right: number
  top: number
  bottom: number
  /** 阴影模糊半径 0-20，越大边缘越柔和（PCFSoft 生效） */
  radius: number
}

export interface LightConfig {
  hemisphere: {
    enabled: boolean
    skyColor: string
    groundColor: string
    intensity: number
  }
  directional: {
    enabled: boolean
    color: string
    position: [number, number, number]
    intensity: number
    /** 灯光跟随相机（position 作为相对相机的偏移），阴影始终朝向相机可见 */
    followCamera: boolean
    shadow: DirectionalShadowConfig
  }
}

export interface DetailCameraConfig {
  position: [number, number, number]
  near: number
  far: number
}

export interface DetailConfig {
  fov: number
  camera: DetailCameraConfig
  ambientLight: number
  ambientLightColor: string
  lights: LightConfig
  gazePoint: DetailGazePointConfig
  presets: CameraViewPreset[]
  groundPlane: GroundPlaneConfig
  grid: GridConfig
  orbitControls: OrbitControlConfig
}

export interface SegmentConfig {
  ambientLight: number
  ambientLightColor: string
  lights: LightConfig
  gazePoint: SegmentGazePointConfig
}

export interface SegmentGazePointConfig {
  enabled: boolean
  color: string
  size: number
  style: GazePointStyle
  defaultFormula: {
    heightOffset: number
    forwardOffset: number
  }
}

export type ToneMappingType = 'none' | 'linear' | 'reinhard' | 'cineon' | 'aces' | 'agx' | 'neutral'

export interface ToneMappingConfig {
  type: ToneMappingType
  exposure: number
}

export interface ShadowMapConfig {
  enabled: boolean
  mapSize: number
}

export type GradientType = 'radial' | 'linear'

export interface RadialGradientParams {
  /** 渐变中心色（场景视觉焦点处颜色） */
  centerColor: string
  /** 渐变中间色（可选的 3-stop 中间色标，如参考惯例 #F5F7FA） */
  midColor?: string
  /** 中间色标位置百分比 0-100，默认 65 */
  midOffset?: number
  /** 渐变边缘色（远处与雾色融合） */
  edgeColor: string
  /** 中心位置 X% [0-100]，参考值 50 */
  centerX: number
  /** 中心位置 Y% [0-100]，参考值 40（略偏上） */
  centerY: number
  /** 半径倍率 0-200（占 viewport 对角线的百分比），默认 100 */
  radius: number
}

export interface BackgroundGradientConfig {
  /** 是否启用渐变背景 */
  enabled: boolean
  /** 渐变类型 */
  type: GradientType
  /** 径向渐变参数 */
  radial: RadialGradientParams
  /** 渐变叠加透明度 0-1 */
  overlayOpacity: number
  /** 启用渐变时，地面的透明度缩放倍率，默认 0.7 */
  groundOpacityScale: number
}

export interface BackgroundPreset {
  name: string
  color: string
  /** 渐变配置（可选，无此字段时仅纯色） */
  gradient?: {
    type: GradientType
    centerColor: string
    midColor?: string
    midOffset?: number
    edgeColor: string
    centerX: number
    centerY: number
    radius: number
  }
  /** 页面暗角遮罩（可选）：应用预设时开启 twin-panorama 同款暗角 */
  vignette?: boolean
}

/** 页面暗角遮罩（twin-panorama 同款两层线性渐变），参数全部可配置 */
export interface BackgroundVignetteConfig {
  enabled: boolean
  /** 暗角基色，默认 '#081515'（panorama rgba(8,21,21) 基色） */
  color: string
  /** 左上暗角强度 0-1，默认 0.84 */
  topOpacity: number
  /** 底部暗角强度 0-1，默认 0.58 */
  bottomOpacity: number
  /** 左上渐变延伸（%），默认 56 */
  topReach: number
  /** 底部渐变延伸（%），默认 24 */
  bottomReach: number
}

export interface RenderingConfig {
  toneMapping: ToneMappingConfig
  // I-06（RET-06/08，2026-10-13 环境预设方案）：shadowMap/background/backgroundEnabled/
  // backgroundPresets/backgroundGradient/backgroundVignette 全部摘除——环境背景与阴影唯一
  // 权威 = 环境预设（SceneEnvironmentConfig.background/lighting.zones[].shadow）+ 容器绑定；
  // 本 rendering 只保留非环境职责 toneMapping。fog 已于 2026-09-28 退役。
}

/** @deprecated 2026-09-08 scene-config 域已退役，仅旧 JSON 兼容读（见文件头） */
export interface SceneConfigData {
  /** @deprecated 2026-09-08 渲染表现能力已迁移至 scene-presentation 扩展面（场景表现配置），本字段仅旧 JSON 兼容读 */
  rendering: RenderingConfig
  /** @deprecated 2026-09-08 调试元素（坐标轴/标尺/中心线/FPS）属展示辅助，已由场景表现/容器规则目录承接或移除，本字段仅旧 JSON 兼容读 */
  debug: DebugConfig
  /** @deprecated 2026-09-08 L0 视点/巡游等已迁移至对应规则目录（相机位/巡游预设），灯光改默认常量，本字段仅旧 JSON 兼容读 */
  l0: PanoramaConfig
  /** @deprecated 2026-09-08 L1 视点/巡游等已迁移至对应规则目录（相机位/巡游预设），灯光改默认常量，本字段仅旧 JSON 兼容读 */
  l1: DetailConfig
  /** @deprecated 2026-09-08 L2 视点/巡游等已迁移至对应规则目录（相机位/巡游预设），灯光改默认常量，本字段仅旧 JSON 兼容读 */
  l2: SegmentConfig
}

export const DEFAULT_SCENE_CONFIG: SceneConfigData = {
  l0: {
    fov: 55,
    tour: {
      holdMs: 4000,
      enabled: false,
      liftRatio: 0.1,
      heightOffset: 0,
      transitionMs: 10000,
    },
    camera: {
      far: 90000,
      near: 0.1,
      position: [50, 40, 50],
    },
    lights: {
      hemisphere: {
        enabled: true,
        skyColor: '#8899cc',
        intensity: 1.5,
        groundColor: '#334455',
      },
      directional: {
        color: '#fff4e6',
        shadow: {
          far: 500,
          top: 150,
          bias: 0.0005,
          left: -150,
          near: 1,
          right: 150,
          bottom: -150,
          radius: 20,
          enabled: false,
          mapSize: 4096,
          normalBias: 1,
          modelReceiveShadow: false,
          modelShadowStrength: 0.4,
        },
        enabled: true,
        position: [500, 500, 500],
        intensity: 3.5,
        followCamera: true,
      },
    },
    presets: [
      {
        name: '总览',
        target: [506, -228, -73],
        position: [-3342, 1687, 719],
        rotationAngle: 0,
      },
      {
        name: '田东底面',
        target: [14, 105, 767],
        position: [14, 450, 1350],
        rotationAngle: 0,
      },
      {
        name: '正坑底面',
        target: [-30, 105, -650],
        position: [-30, 450, -40],
        rotationAngle: 0,
      },
      {
        name: '夹门山底面',
        target: [39, 105, -2198],
        position: [39, 450, -1570],
        rotationAngle: 0,
      },
      {
        name: '林场底面',
        target: [284, 105, 2813],
        position: [284, 450, 3430],
        rotationAngle: 0,
      },
    ],
    cameraClamp: {
      enabled: true,
    },
    groundPlane: {
      plane: 'xz',
      enabled: false,
    },
    ambientLight: 1,
    focusDistance: 100,
    orbitControls: {
      enabled: true,
      maxDistance: 6000,
      minDistance: 1,
      dampingFactor: 0.08,
      maxPolarAngle: 1.74532925199433,
      minPolarAngle: 0,
      maxAzimuthAngle: null,
      minAzimuthAngle: null,
    },
    ambientLightColor: '#8899bb',
  },
  l1: {
    fov: 55,
    grid: {
      size: 2000,
      color: 'rgb(12,13,13)',
      style: 'matrix',
      enabled: true,
      opacity: 0.65,
      yOffset: -0.5,
      position: [0, 0, 0],
      reflection: {
        blur: [150, 50],
        mirror: 0.35,
        enabled: false,
        mixBlur: 0.6,
        position: [0, 0, 6700],
        depthScale: 0.8,
        resolution: 1024,
        mixStrength: 0.7,
      },
      shadowPlane: {
        size: 1000,
        color: '#ffffff',
        enabled: true,
        opacity: 0.65,
        yOffset: -0.5,
        edgeFade: 0.7,
        position: [0, 0, 0],
        metalness: 0.05,
        roughness: 0.6,
        shadowColor: '#000000',
        followCamera: true,
        shadowStrength: 0.6,
      },
      fadeDistance: 400,
      followCamera: true,
      majorEnabled: false,
      majorSpacing: 10,
      minorSpacing: 10,
      enablePicking: false,
      majorLineWidth: 0.6,
      minorLineWidth: 0.15,
    },
    camera: {
      far: 100000,
      near: 0.1,
      position: [10, 8, 10],
    },
    lights: {
      hemisphere: {
        enabled: true,
        skyColor: 'rgb(241,197,116)',
        intensity: 0.5,
        groundColor: '#334455',
      },
      directional: {
        color: 'rgb(190,231,244)',
        shadow: {
          far: 500,
          top: 150,
          bias: 0.0035,
          left: -150,
          near: 1,
          right: 150,
          bottom: -150,
          radius: 2,
          enabled: true,
          mapSize: 4096,
          normalBias: 1,
          modelReceiveShadow: false,
          modelShadowStrength: 0.9,
        },
        enabled: true,
        position: [70, 20, -10],
        intensity: 1,
        followCamera: true,
      },
    },
    presets: [
      {
        name: '1',
        target: [-8, 3, 25],
        position: [-34, 22, -32],
        rotationAngle: 0,
      },
      {
        name: '2',
        target: [0, 0, 0],
        position: [-50, 8, -50],
        rotationAngle: 0,
      },
      {
        name: '3',
        target: [-40, 5, 6705],
        position: [-53, 8, 6677],
        rotationAngle: 0,
      },
    ],
    gazePoint: {
      size: 1.2,
      color: '#ff0000',
      style: 'crosshair',
      enabled: false,
    },
    groundPlane: {
      plane: 'xz',
      enabled: false,
    },
    ambientLight: 2,
    orbitControls: {
      enabled: true,
      maxDistance: 3000,
      minDistance: 1,
      dampingFactor: 0.08,
      maxPolarAngle: 1.570796326794897,
      minPolarAngle: 0,
      maxAzimuthAngle: null,
      minAzimuthAngle: null,
    },
    ambientLightColor: '#bcccdf',
  },
  l2: {
    lights: {
      hemisphere: {
        enabled: true,
        skyColor: '#8899cc',
        intensity: 0.5,
        groundColor: '#334455',
      },
      directional: {
        color: '#fff4e6',
        shadow: {
          far: 500,
          top: 150,
          bias: 0.0005,
          left: -150,
          near: 1,
          right: 150,
          bottom: -150,
          radius: 20,
          enabled: true,
          mapSize: 4096,
          normalBias: 1,
          modelReceiveShadow: false,
          modelShadowStrength: 0.4,
        },
        enabled: true,
        position: [100, 200, 50],
        intensity: 1.5,
        followCamera: false,
      },
    },
    gazePoint: {
      size: 1.2,
      color: '#ff0000',
      style: 'crosshair',
      enabled: true,
      defaultFormula: {
        heightOffset: 5,
        forwardOffset: 15,
      },
    },
    ambientLight: 0.8,
    ambientLightColor: '#8899bb',
  },
  debug: {
    showFps: false,
    centerline: {
      enabled: false,
      opacity: 0.3,
    },
    l2Crosshair: false,
    coordinateAxes: {
      sizeX: 50,
      sizeY: 15,
      sizeZ: 50,
      colors: {
        x: '#ff4444',
        y: '#44ff44',
        z: '#4444ff',
      },
      enabled: false,
      opacity: 0.4,
      fontSize: 2,
      tickStep: 5,
      showLabels: true,
    },
    showCameraCoords: false,
  },
  rendering: {
    // I-06（RET-06/08）：环境字段（shadowMap/background*/…/fog）摘除——环境唯一权威 =
    // 环境预设；非环境职责（toneMapping）原地保留作为渲染默认底。
    toneMapping: {
      type: 'aces',
      exposure: 1.1,
    },
  },
}
