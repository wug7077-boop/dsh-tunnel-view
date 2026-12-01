import { MeshDepthMaterial, Vector2, Vector3 } from 'three'

export function createFormalTerrain(root, config, center) {
  const active = { value: 0 }
  const origin = { value: new Vector2(center.x, center.z) }
  const radius = { value: Math.max(1, config.radius) }
  const start = { value: config.fadeStart }
  const end = { value: config.fadeEnd }
  function bendMaterial(material, fade, depth = false) {
    const previous = material.onBeforeCompile
    const originalKey = material.customProgramCacheKey()
    material.customProgramCacheKey = () => originalKey + ':formal-terrain:' + fade + ':' + depth
    if (fade && !depth) material.transparent = true
    material.onBeforeCompile = function (shader, renderer) {
      previous.call(this, shader, renderer)
      Object.assign(shader.uniforms, { formalBendActive: active, formalBendOrigin: origin, formalBendRadius: radius,
        formalFadeStart: start, formalFadeEnd: end })
      shader.vertexShader = shader.vertexShader.replace('#include <common>', `#include <common>
        uniform float formalBendActive;
        uniform vec2 formalBendOrigin;
        uniform float formalBendRadius;
        varying vec2 formalTerrainWorld;
      `).replace('#include <project_vertex>', `
        mat4 formalWorld = modelMatrix;
        #ifdef USE_INSTANCING
          formalWorld = modelMatrix * instanceMatrix;
        #endif
        vec3 formalPoint = (formalWorld * vec4(transformed, 1.0)).xyz;
        formalTerrainWorld = formalPoint.xz;
        if (formalBendActive > 0.5) {
          vec2 delta = formalPoint.xz - formalBendOrigin;
          formalPoint.y -= dot(delta, delta) / (2.0 * formalBendRadius);
          transformed = (inverse(formalWorld) * vec4(formalPoint, 1.0)).xyz;
        }
        #include <project_vertex>
      `)
      if (fade) {
        shader.fragmentShader = shader.fragmentShader.replace('#include <common>', `#include <common>
          uniform float formalBendActive;
          uniform float formalFadeStart;
          uniform float formalFadeEnd;
          varying vec2 formalTerrainWorld;
        `)
        const fadeCode = depth ? `
          if (coverage < 0.01) discard;
        ` : `
          gl_FragColor.a *= coverage;
          if (gl_FragColor.a < 0.01) discard;
        `
        const chunk = depth ? '#include <alphatest_fragment>' : '#include <dithering_fragment>'
        shader.fragmentShader = shader.fragmentShader.replace(chunk, `${chunk}
          if (formalBendActive > 0.5 && formalFadeEnd > formalFadeStart) {
            float coverage = 1.0 - smoothstep(formalFadeStart, formalFadeEnd, length(formalTerrainWorld));
            ${fadeCode}
          }
        `)
      }
    }
    material.needsUpdate = true
  }
  const depthMaterials = new Map()
  function attach(root) {
    const applied = new Map()
    root.traverse(mesh => {
      if (!mesh.isMesh) return
      for (const material of [].concat(mesh.material)) {
        const previous = applied.get(material)
        applied.set(material, Boolean(previous || mesh.userData.formalTerrain))
      }
    })
    for (const [material, fade] of applied) bendMaterial(material, fade)
    root.traverse(mesh => {
      if (!mesh.isMesh || !mesh.castShadow) return
      const fade = Boolean(mesh.userData.formalTerrain)
      if (!depthMaterials.has(fade)) {
        const material = new MeshDepthMaterial()
        bendMaterial(material, fade, true)
        depthMaterials.set(fade, material)
      }
      mesh.customDepthMaterial = depthMaterials.get(fade)
    })
  }
  attach(root)

  const shadowTarget = new Vector3()
  const bend = { x: center.x, z: center.z, radius: radius.value }
  function isBentAt(cameraY) {
    return config.enabled && (config.mode === 'static' || cameraY >= config.altitude.enterHeight ||
      (active.value === 1 && cameraY > config.altitude.exitHeight))
  }
  return {
    attach,
    bendAt: cameraY => isBentAt(cameraY) ? bend : null,
    styleOutline(material) { bendMaterial(material, false) },
    update(cameraY) {
      active.value = isBentAt(cameraY) ? 1 : 0
      return active.value === 1
    },
    shadowTarget(gaze, bounds) {
      if (!active.value || gaze.y >= bounds.min.y) return gaze
      // 高空总览的注视点可能在模型下方，阴影相机仍需覆盖弯曲后的模型。
      const x = Math.max(bounds.min.x, Math.min(bounds.max.x, gaze.x))
      const z = Math.max(bounds.min.z, Math.min(bounds.max.z, gaze.z))
      const bend = ((x - origin.value.x) ** 2 + (z - origin.value.y) ** 2) / (2 * radius.value)
      return shadowTarget.set(x, Math.max(gaze.y, bounds.min.y - bend), z)
    },
    bend() { return active.value ? bend : null },
    dispose() { for (const material of depthMaterials.values()) material.dispose() },
  }
}
