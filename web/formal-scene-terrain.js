import { Vector2 } from 'three'

export function createFormalTerrain(root, config, center) {
  const active = { value: 0 }
  const applied = new Map()
  const origin = { value: new Vector2(center.x, center.z) }
  const radius = { value: Math.max(1, config.radius) }
  const start = { value: config.fadeStart }
  const end = { value: config.fadeEnd }
  root.traverse(mesh => {
    if (!mesh.isMesh) return
    for (const material of [].concat(mesh.material)) {
      const previous = applied.get(material)
      applied.set(material, Boolean(previous || mesh.userData.formalTerrain))
    }
  })
  for (const [material, fade] of applied) {
    const previous = material.onBeforeCompile
    const originalKey = material.customProgramCacheKey()
    material.customProgramCacheKey = () => originalKey + ':formal-terrain:' + fade
    if (fade) material.transparent = true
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
      if (fade) shader.fragmentShader = shader.fragmentShader.replace('#include <common>', `#include <common>
        uniform float formalBendActive;
        uniform float formalFadeStart;
        uniform float formalFadeEnd;
        varying vec2 formalTerrainWorld;
      `).replace('#include <dithering_fragment>', `#include <dithering_fragment>
        if (formalBendActive > 0.5 && formalFadeEnd > formalFadeStart) {
          gl_FragColor.a *= 1.0 - smoothstep(formalFadeStart, formalFadeEnd, length(formalTerrainWorld));
          if (gl_FragColor.a < 0.01) discard;
        }
      `)
    }
    material.needsUpdate = true
  }
  return cameraY => {
    if (!config.enabled) return false
    if (config.mode === 'static' || cameraY >= config.altitude.enterHeight) active.value = 1
    else if (cameraY <= config.altitude.exitHeight) active.value = 0
    return active.value === 1
  }
}
