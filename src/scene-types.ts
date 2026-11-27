type Vector3 = [number, number, number]
type Light = { enabled: boolean; intensity: number }

export interface SceneLighting {
  enabled: boolean
  ambient: Light & { color: string }
  hemisphere: Light & { skyColor: string; groundColor: string }
  directional: Light & { color: string; direction: Vector3; distance?: number; followGaze: boolean }
}

export type SceneBackground =
  | { mode: 'transparent' }
  | { mode: 'color'; color: string }
  | { mode: 'gradient'; centerColor: string; midColor?: string; edgeColor: string; centerX: number; centerY: number; midOffset: number; opacity?: number; gradientType?: 'linear'; radius?: number }

export interface SceneVignette {
  color: string
  topOpacity: number
  bottomOpacity: number
  topReach: number
  bottomReach: number
}

export interface SceneEnvironmentView {
  zone: 'overview' | 'detail'
  theme: 'light' | 'dark'
}

export interface SceneShadow {
  canvasEnabled: boolean
  castEnabled: boolean
  modelReceiveShadow: boolean
  modelShadowStrength: number
  mapSize: number
  near: number
  far: number
  left: number
  right: number
  bottom: number
  top: number
  bias: number
  normalBias: number
  radius: number
}

export interface ScenePreset {
  id: string
  name: string
  revision: number
}

export type SceneFog =
  | { mode: 'linear'; color: string; near: number; far: number }
  | {
    mode: 'mountain'; color: string; start: number; density: number; maxOpacity: number
    height: { enabled: boolean; base: number; falloff: number }
    sunTint: { enabled: boolean; strength: number; power: number }
  }

export interface SceneBaseline {
  version: string
  container: { id: string; name: string }
  slot: { id: string; containerId: string }
  model: { id: string; name: string; file: string; sha256: string; position: Vector3; rotation: Vector3; scale: Vector3 }
  camera: { position: Vector3; target: Vector3 }
  lighting?: SceneLighting
  background?: SceneBackground
  shadow?: SceneShadow
  fog?: SceneFog
  sky?: { zenith: string; horizon: string }
  vignette?: SceneVignette
  environmentView?: SceneEnvironmentView
  ambience?: { biome: 'temperate' | 'desert'; volume: number }
  wind?: { strength: number; speed: number }
  cloud?: { count: number; altitude: number }
  environmentPreset?: ScenePreset
  source?: unknown
}
