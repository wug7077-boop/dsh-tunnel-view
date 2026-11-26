import type {
  LightConfig,
  GroundPlaneConfig,
  OrbitControlConfig,
  CameraViewPreset,
} from './scene-config'

export interface PanoramaCameraConfig {
  position: [number, number, number]
  near: number
  far: number
}

/**
 * 相机钳制遗留配置（sceneConfig.l0.cameraClamp）。
 * 2026-08-20 起相机钳制收敛为独立数据域（@shared/types/camera-clamp.ts + /twin/api/camera-clamp），
 * 本字段仅保留类型兼容（DB 旧数据可能含 enabled），运行时不再消费。
 */
export interface CameraClampConfig {
  enabled: boolean
}

/** L0 展示循环（twin-panorama 同款自动巡游）：按 l0.presets 顺序循环 */
export interface PanoramaTourConfig {
  enabled: boolean // 总开关（管理端配置，默认 false = 现状不变）
  holdMs: number // 单视角停留时长（过渡结束后），默认 4000
  transitionMs: number // 视角间过渡时长，默认 4000
  /** 弧线抬升比例：过渡轨迹中点抬升 = 距离 × 此值（0 = 直线），默认 0.2 */
  liftRatio?: number
  /** 巡视高度偏移（米）：加在整个巡游相机高度上（正 = 更高，负 = 更低），默认 0 */
  heightOffset?: number
  /** 回巢式巡视：每到一个巡视点后先飞回首个预设（总览位）再出发下一点，默认 true */
  viaHome?: boolean
  /** 停留绕圈漂移周期（毫秒/圈）：停留时相机绕目标持续环绕一圈所需时长，默认 30000（30s/圈） */
  driftOrbitMs?: number
}

export interface PanoramaConfig {
  fov: number
  camera: PanoramaCameraConfig
  focusDistance: number
  ambientLight: number
  ambientLightColor: string
  lights: LightConfig
  presets: CameraViewPreset[]
  groundPlane: GroundPlaneConfig
  orbitControls: OrbitControlConfig
  cameraClamp?: CameraClampConfig
  tour?: PanoramaTourConfig
}

export const DEFAULT_PANORAMA_CONFIG: PanoramaConfig = {
  fov: 55,
  camera: { position: [50, 40, 50], near: 0.1, far: 20000 },
  focusDistance: 100,
  ambientLight: 0.8,
  ambientLightColor: '#ced8e8',
  lights: {
    hemisphere: { enabled: true, skyColor: '#d6e0f0', groundColor: '#f0f0f8', intensity: 0.4 },
    directional: {
      enabled: true,
      color: '#fff4e6',
      position: [100, 200, 50],
      intensity: 1.5,
      shadow: {
        enabled: true,
        mapSize: 2048,
        modelReceiveShadow: false,
        modelShadowStrength: 0.4,
        bias: 0.0005,
        normalBias: 1.0,
        near: 0.5,
        far: 300,
        left: -500,
        right: 500,
        top: 500,
        bottom: -500,
        radius: 30,
      },
      followCamera: true,
    },
  },
  presets: [],
  groundPlane: { enabled: false, plane: 'xz' },
  orbitControls: {
    enabled: true,
    dampingFactor: 0.08,
    minDistance: 10,
    maxDistance: 20000,
    minPolarAngle: 0,
    maxPolarAngle: Math.PI * 0.65,
    minAzimuthAngle: null,
    maxAzimuthAngle: null,
  },
  cameraClamp: { enabled: true },
  tour: {
    enabled: false,
    holdMs: 4000,
    transitionMs: 4000,
    liftRatio: 0.2,
    heightOffset: 0,
    viaHome: true,
    driftOrbitMs: 30000,
  },
}
