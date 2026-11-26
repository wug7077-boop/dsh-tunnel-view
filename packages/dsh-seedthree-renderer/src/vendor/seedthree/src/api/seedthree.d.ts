import type { DirectionalLight, Object3D, Texture } from 'three'

export function createTree(opts: {
  species: string
  seed: number
  controls: Record<string, number | boolean | string>
  lod: Record<string, number | boolean | string>
  assetsDir: string
  loadTexture?: (url: string, opts: { srgb: boolean }) => Promise<Texture | null>
  sunLight?: DirectionalLight | null
  level: string
}): Promise<{ object: Object3D; stats: unknown }>

export function setWind(opts?: { strength?: number; speed?: number }): { strength: number; speed: number }
