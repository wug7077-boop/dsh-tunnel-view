import { Mesh, PlaneGeometry, ShaderChunk, ShadowMaterial } from 'three'

export function createSceneShadows(renderer, scene) {
  let receiver
  let model
  let config
  let renders = 0
  let enabled = false
  const strength = { value: 0 }

  function registerModel(root) {
    model = root
    const materials = new Set()
    root.traverse(node => {
      if (!node.isMesh) return
      for (const material of [].concat(node.material)) {
        if (material.isMeshStandardMaterial) materials.add(material)
      }
    })
    for (const material of materials) {
      material.onBeforeCompile = shader => {
        shader.uniforms.modelShadowStrength = strength
        shader.fragmentShader = 'uniform float modelShadowStrength;\n' + shader.fragmentShader.replace(
          '#include <lights_fragment_begin>',
          ShaderChunk.lights_fragment_begin.replace('directionalLightShadow.shadowIntensity,', 'directionalLightShadow.shadowIntensity * modelShadowStrength,'),
        )
      }
    }
    updateModel()
  }

  function updateModel() {
    strength.value = enabled ? config.modelShadowStrength : 0
    model?.traverse(node => {
      if (!node.isMesh) return
      node.castShadow = enabled
      node.receiveShadow = enabled && config.modelReceiveShadow
    })
  }

  function clearReceiver() {
    if (!receiver) return
    scene.remove(receiver)
    receiver.geometry.dispose()
    receiver.material.dispose()
    receiver = undefined
  }

  return {
    registerModel,
    configure(shadow, sunlight, bounds) {
      clearReceiver()
      config = shadow
      enabled = Boolean(shadow?.canvasEnabled && shadow.castEnabled && sunlight)
      renderer.shadowMap.enabled = enabled
      if (enabled) renderer.shadowMap.needsUpdate = true
      updateModel()
      if (!enabled || !model) return
      const size = Math.max(bounds.max.x - bounds.min.x, bounds.max.y - bounds.min.y, bounds.max.z - bounds.min.z)
      receiver = new Mesh(new PlaneGeometry(size * 6, size * 6), new ShadowMaterial({ opacity: 0.5, depthWrite: false }))
      receiver.receiveShadow = true
      receiver.rotation.x = -Math.PI / 2
      receiver.position.set((bounds.min.x + bounds.max.x) / 2, bounds.min.y - 0.02, (bounds.min.z + bounds.max.z) / 2)
      receiver.onAfterRender = () => { renders++ }
      scene.add(receiver)
    },
    beforeDraw() { renders = 0 },
    evidence() { return { enabled, receiverDrawn: renders > 0, modelStrength: strength.value } },
    dispose: clearReceiver,
  }
}
