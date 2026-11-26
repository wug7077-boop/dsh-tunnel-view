import type { Object3D, WebGLRenderer } from 'three'
import { getSceneEnvironment } from '../environment/registry'
import type { CanopySunFrame } from './canopy/types'
import { resolveEnvironmentLightFrame, type EnvironmentSunFrame } from './environment-light-frame'

type Triple = [number, number, number]
const coverSuns = new WeakMap<Object3D, { renderer: WebGLRenderer; sun: EnvironmentSunFrame | null }>()

/** Card materials can be shared by covers. Associate the host frame with the drawn subtree. */
export function bindCoverSun(cover: Object3D, renderer: WebGLRenderer) {
  const state = { renderer, sun: null as EnvironmentSunFrame | null }
  const frame = { direction: [0, 0, 0] as Triple, colorLinear: [0, 0, 0] as Triple, intensity: 0 }
  coverSuns.set(cover, state)
  return {
    update(sun: CanopySunFrame | null) {
      state.sun = null
      if (!sun || !Number.isFinite(sun.intensity) || sun.intensity <= 0) return
      for (let i = 0; i < 3; i++) {
        frame.direction[i] = sun.direction[i]!
        frame.colorLinear[i] = sun.color[i]!
      }
      frame.intensity = sun.intensity
      state.sun = frame
    },
    dispose() { coverSuns.delete(cover) },
  }
}

export function treeCardDrawSun(
  renderer: WebGLRenderer,
  object: Object3D | undefined,
  registered = getSceneEnvironment(renderer),
): EnvironmentSunFrame | null {
  if (registered) {
    const config = registered.resolved?.config
    return config ? resolveEnvironmentLightFrame(config, registered.zone).sun : null
  }
  for (let node = object; node; node = node.parent ?? undefined) {
    const owner = coverSuns.get(node)
    if (owner) return owner.renderer === renderer ? owner.sun : null
  }
  return null
}
