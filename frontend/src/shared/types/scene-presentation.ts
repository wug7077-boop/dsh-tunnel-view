/**
 * 场景表现配置共享类型（2026-08-27，M4 数据域；与后端 twin-feature-scene-presentation 对齐）。
 * 容器级 binding（presetId/override）由 scene-container 域 features.presentation 持有。
 * 2026-09-28 雾收敛：fog 字段整体退役（场景雾唯一权威 = 环境预设）。
 * 2026-08-31 方案 Phase B 双权威收口（C-052）：删除 M7 预建的 cameraPresets/tours 字段——
 * 相机位资产归 camera-position 域、自动巡游归 camera-tour 域（独立功能域，不再存 presentation）。
 * 2026-10-15 环境预设方案 I-06（RET-06）：**环境字面整体摘除**——lights（原生灯组）/顶层
 * background/rendering.background（纯色与显隐）/backgroundGradient/backgroundVignette/
 * rendering.shadowMap 不再是本 schema 的一部分；环境唯一权威 = 环境预设 + 容器绑定
 * （`SceneEnvironmentConfig`，§2.3）。任何写口提交 retired 字段由控制面 400 + 字段路径拒绝
 * （dsh-plugin features/scene-presentation/retired-fields.ts 同清单）。保留原域：
 * camera/controls（deprecated）/toneMapping/grid/ground/groundPlane/reflection/marker/
 * gaze/debug/focus 与 rendering.toneMapping（非环境表现职责）。
 */
export interface ScenePresentationCamera {
  projection?: 'perspective' | 'orthographic'
  fov?: number
  near?: number
  far?: number
  position?: [number, number, number]
  target?: [number, number, number]
  presetId?: string
}

// （`ScenePresentationLights` 原生灯组类型已随 RET-06 摘除——环境灯光唯一权威 =
//  环境预设 lighting.zones + 容器绑定 override，类型见 shared/types/scene-environment.ts。）

/** 地面平面（旧 groundPlane：xz/xy/yz） */
export interface ScenePresentationGroundPlane {
  enabled?: boolean
  plane?: 'xz' | 'xy' | 'yz'
}

/** 网格底板（旧 grid.shadowPlane 全字段） */
export interface ScenePresentationShadowPlane {
  enabled?: boolean
  color?: string
  opacity?: number
  roughness?: number
  metalness?: number
  size?: number
  followCamera?: boolean
  position?: [number, number, number]
  yOffset?: number
  edgeFade?: number
  shadowColor?: string
  shadowStrength?: number
}

/** 地面反射（旧 grid.reflection 全字段） */
export interface ScenePresentationReflection {
  enabled?: boolean
  mirror?: number
  blur?: [number, number]
  mixBlur?: number
  resolution?: number
  mixStrength?: number
  depthScale?: number
  position?: [number, number, number]
}

/** 网格（旧 l1.grid 全字段） */
export interface ScenePresentationGrid {
  visible?: boolean
  enabled?: boolean
  style?: 'matrix' | 'solid'
  size?: number
  divisions?: number
  opacity?: number
  position?: [number, number, number]
  yOffset?: number
  majorSpacing?: number
  minorSpacing?: number
  majorEnabled?: boolean
  majorLineWidth?: number
  minorLineWidth?: number
  color?: string
  fadeDistance?: number
  followCamera?: boolean
  enablePicking?: boolean
  shadowPlane?: ScenePresentationShadowPlane
  reflection?: ScenePresentationReflection
}

/**
 * OrbitControls 全量（旧 l0/l1.orbitControls）。
 * @deprecated 2026-09-04 轨道控制已迁移到独立 orbit-controls 规则目录；本字段仅保留旧 JSON
 * 兼容读取（presentation 单例不写入/不消费 controls），渲染器经 OrbitControlsEffect 读规则目录。
 */
export interface ScenePresentationControls {
  enabled?: boolean
  dampingFactor?: number
  minDistance?: number
  maxDistance?: number
  minPolarAngle?: number
  maxPolarAngle?: number
  minAzimuthAngle?: number | null
  maxAzimuthAngle?: number | null
}

/** 注视点（旧 l1/l2.gazePoint 全字段） */
export interface ScenePresentationGaze {
  visible?: boolean
  enabled?: boolean
  color?: string
  size?: number
  style?: 'crosshair' | 'dot' | 'ring'
  defaultFormula?: { heightOffset?: number; forwardOffset?: number }
}

/** 调试辅助（旧 debug 全字段） */
export interface ScenePresentationDebug {
  axes?: boolean
  centerline?: boolean
  fps?: boolean
  coordinateAxes?: {
    enabled?: boolean
    sizeX?: number
    sizeY?: number
    sizeZ?: number
    opacity?: number
    showLabels?: boolean
    fontSize?: number
  }

  l2Crosshair?: boolean
  showCameraCoords?: boolean
}

/**
 * @deprecated 2026-10-02 退役：双击聚焦距离改为**三档统一 size-rule 自适应**
 * （3×包围球半径夹 [10,500]，见 scene-runtime/pick/focusScopeBridge 的
 * focusDistanceFromSphere；mesh 档同口径）。管理端配置项已删除，消费端不再读取
 * 本字段（兜底常量 FOCUS_DISTANCE_FALLBACK=100）。类型与字段保留仅为存量配置
 * 数据兼容，不做迁移清除。
 */
export interface ScenePresentationFocus {
  /** @deprecated 已退役——双击聚焦距离随物体大小自适应，本值不再被消费 */
  distance?: number
  /** ★ 2026-10-02 双击聚焦自适应**封顶距离**（米，缺省 500，归一化夹 [50,2000]）：
   * 距离 = 3×目标包围球半径，夹 [10, maxDistance]——超大目标（如地形整mesh）自然
   * 落到本封顶值（等效「过大用固定距离」且行为连续无突变）。三档统一消费；
   * 异常形态兜底常量（100）不跟随本配置。 */
  maxDistance?: number
}

/** 场景表现配置（单例 Json；M7 迁移收口旧 L0/L1/L2 字段映射；2026-08-31 扩展全字段；
 * 2026-10-15 I-06 环境退役：lights、background、rendering.background 系列、shadowMap、
 * fog 字段已摘除） */
export interface ScenePresentationConfig {
  camera?: ScenePresentationCamera
  controls?: ScenePresentationControls
  toneMapping?: { type?: string; exposure?: number }
  grid?: ScenePresentationGrid
  ground?: { visible?: boolean; color?: string }
  groundPlane?: ScenePresentationGroundPlane
  reflection?: ScenePresentationReflection
  marker?: { visible?: boolean; color?: string }
  gaze?: ScenePresentationGaze
  debug?: ScenePresentationDebug
  /** @deprecated 双击聚焦距离（2026-10-02 退役——随物体大小自适应，见 ScenePresentationFocus） */
  focus?: ScenePresentationFocus
  /** rendering 扩展（Phase 4 2026-09-07；I-06 后只保留色调映射同义双读） */
  rendering?: {
    /** 色调映射（旧 sceneConfig.rendering.toneMapping——presentation 顶层 toneMapping 同义，
     *  双读兼容：CanvasGlobals/ToneMappingSetter 以顶层 bindingTone 优先，此字段为单例归位副本） */
    toneMapping?: { type?: string; exposure?: number }
  }
}
