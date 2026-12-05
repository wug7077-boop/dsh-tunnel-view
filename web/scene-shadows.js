import { Material, Mesh, PlaneGeometry, ShaderChunk, ShadowMaterial } from 'three'

export function createSceneShadows(renderer, scene) {
  let receiver
  const meshes = new Map()
  const patched = new WeakSet()
  let receives = false
  let renders = 0
  let enabled = false
  const strength = { value: 0 }

  function registerModel(root, { castShadow = true } = {}) {
    const materials = new Set()
    root.traverse(node => {
      if (!node.isMesh) return
      const existing = meshes.get(node)
      if (existing) {
        existing.castShadow = castShadow
        node.castShadow = enabled && castShadow
        return
      }
      meshes.set(node, { castShadow })
      node.castShadow = enabled && castShadow
      node.receiveShadow = receives
      for (const material of [].concat(node.material)) {
        if (material.isMeshStandardMaterial) materials.add(material)
      }
    })
    for (const material of materials) {
      if (patched.has(material)) continue
      patched.add(material)
      const previous = material.onBeforeCompile
      // Three 的默认 key 读取当前钩子的源码；替换前保留它，自定义变体仍按需取值。
      const previousKey = material.customProgramCacheKey === Material.prototype.customProgramCacheKey
        ? () => previous.toString() : material.customProgramCacheKey.bind(material)
      material.customProgramCacheKey = () => previousKey() + '/tunnel-model-shadow'
      material.onBeforeCompile = function (shader, renderer) {
        previous.call(this, shader, renderer)
        shader.uniforms.modelShadowStrength = strength
        shader.fragmentShader = 'uniform float modelShadowStrength;\n' + shader.fragmentShader.replace(
          '#include <lights_fragment_begin>',
          ShaderChunk.lights_fragment_begin.replace('directionalLightShadow.shadowIntensity,', 'directionalLightShadow.shadowIntensity * modelShadowStrength,'),
        )
      }
      material.needsUpdate = true
    }
  }

  function clearReceiver() {
    if (!receiver) return
    scene.remove(receiver)
    receiver.geometry.dispose()
    receiver.material.dispose()
    receiver = undefined
  }

  function updateBounds(bounds) {
    if (!enabled || !meshes.size || bounds.isEmpty()) return
    if (!receiver) {
      receiver = new Mesh(new PlaneGeometry(), new ShadowMaterial({ opacity: 0.5, depthWrite: false }))
      receiver.receiveShadow = true
      receiver.rotation.x = -Math.PI / 2
      receiver.onAfterRender = () => { renders++ }
      scene.add(receiver)
    }
    const side = 6 * Math.max(bounds.max.x - bounds.min.x, bounds.max.y - bounds.min.y, bounds.max.z - bounds.min.z)
    receiver.scale.set(side, side, 1)
    receiver.position.set((bounds.min.x + bounds.max.x) / 2, bounds.min.y - 0.02, (bounds.min.z + bounds.max.z) / 2)
  }

  return {
    registerModel,
    unregisterModel(root) { root.traverse(node => meshes.delete(node)) },
    updateBounds,
    configure(shadow, sunlight, bounds) {
      const casts = Boolean(shadow?.canvasEnabled && shadow.castEnabled && sunlight)
      const receiveShadow = Boolean(casts && shadow.modelReceiveShadow)
      if (enabled !== casts || receives !== receiveShadow) {
        for (const [mesh, policy] of meshes) {
          mesh.castShadow = casts && policy.castShadow
          mesh.receiveShadow = receiveShadow
        }
      }
      enabled = casts
      receives = receiveShadow
      strength.value = enabled ? shadow.modelShadowStrength : 0
      renderer.shadowMap.enabled = enabled
      if (enabled) {
        renderer.shadowMap.needsUpdate = true
        updateBounds(bounds)
      } else clearReceiver()
    },
    beforeDraw() { renders = 0 },
    evidence() { return { enabled, receiverDrawn: renders > 0, modelStrength: strength.value } },
    dispose() {
      meshes.clear()
      clearReceiver()
    },
  }
}
