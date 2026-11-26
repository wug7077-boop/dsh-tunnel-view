import type { InstancedMesh, Object3D, WebGLRenderer } from 'three'

type Layer = 'near' | 'mid' | 'far' | 'element'

/** Observe the first submitted color draw with a populated instance row. A bucket
 * can have a nonzero count while every row is a hidden, zero-scale handoff. */
export function watchFirstDraws(root: Object3D, layers: Object3D[], renderer: WebGLRenderer) {
  const first: Record<Layer, number | null> = { near: null, mid: null, far: null, element: null }
  let started = performance.now()
  const release: Array<() => void> = []

  function observe(mesh: InstancedMesh, layer: Layer) {
    if (first[layer] !== null || !mesh.isInstancedMesh) return
    const previous = mesh.onAfterRender
    mesh.onAfterRender = function (...args) {
      previous.apply(this, args)
      if (args[0] !== renderer) return
      if (first[layer] === null && [this.material].flat().includes(args[4])) {
        const rows = mesh.instanceMatrix.array
        for (let i = 0; i < mesh.count; i++) {
          const offset = i * 16
          if (Math.hypot(rows[offset], rows[offset+1], rows[offset+2]) <= 1e-8) continue
          first[layer] = performance.now() - started
          break
        }
      }
      if (first[layer] !== null) mesh.onAfterRender = previous
    }
  }
  function watch(parent: Object3D, layer: Layer) {
    const added = ({ child }: { child: Object3D }) => {
      if (layers.includes(child) || first[layer] !== null) return
      child.traverse(node => observe(node as InstancedMesh, layer))
    }
    parent.addEventListener('childadded', added)
    release.push(() => parent.removeEventListener('childadded', added))
  }
  watch(root, 'element')
  layers.forEach((group, i) => watch(group, (['near', 'mid', 'far'] as const)[i]))
  return {
    snapshot: () => ({ ...first }),
    reset() {
      started = performance.now()
      for (const key of Object.keys(first) as Layer[]) first[key] = null
    },
    dispose() { release.forEach(fn => fn()) },
  }
}
