import * as THREE from 'three'

export const createWindUniforms = () => ({ strength: { value: 0 }, time: { value: 0 } })
export type WindUniforms = ReturnType<typeof createWindUniforms>

/** The vendor TSL position node is lost when converting to WebGL standard materials.
 * Apply the same gust frequencies in the color and shadow passes, using world-space
 * anchors so rotating an instanced slot does not rotate the wind heading. */
export function installVegetationWind(mesh: THREE.Mesh, mat: THREE.MeshStandardMaterial, uniforms: WindUniforms) {
  const geometry = mesh.geometry
  const bark = geometry.hasAttribute('aWind')
  const leaf = geometry.hasAttribute('aTreeOrigin')
  const ground = geometry.hasAttribute('aTint')
  if (!bark && !leaf && !ground) return
  const variant = bark ? 'bark' : leaf ? 'leaf' : 'ground'
  const declarations = bark ? 'attribute float aWind;' : leaf ? 'attribute vec3 aTreeOrigin; attribute float aThickness;' : ''
  const amplitude = bark ? '0.35 * aWind' : leaf ? '0.35 * clamp((seedWorld.y - aTreeOrigin.y) * 0.1, 0.0, 1.0)' : '0.22 * position.y * position.y'
  const source = `
    if (seedStrength > 0.0) {
      mat3 seedAxes = mat3(modelMatrix * instanceMatrix);
      vec3 seedWorld = (modelMatrix * instanceMatrix * vec4(position, 1.0)).xyz;
      float seedPhase = dot(seedWorld.xz, vec2(0.35, 0.27)) * ${ground ? '2.2' : '1.0'};
      float seedGust = 0.72 * sin(seedTime * 1.15 + seedPhase) + 0.28 * sin(seedTime * 2.63 + seedPhase * 1.9);
      ${ground ? 'seedGust += 0.25 * sin(seedTime * 3.1 + dot(seedWorld.xz, vec2(1.3, 1.7)));' : ''}
      vec3 seedOffset = normalize(vec3(0.85, 0.0, 0.53)) * seedStrength * seedGust * (${amplitude});
      // Hidden pool rows can have a zero matrix.
      if (abs(determinant(seedAxes)) > 1e-10) transformed += inverse(seedAxes) * seedOffset;
      ${leaf && !bark ? 'transformed += seedStrength * 0.05 * aThickness * max(position.y, 0.0) * sin((seedTime * 5.2 + aThickness * 37.7) * vec3(1.0, 1.31, 0.77)) * vec3(1.0, 0.6, 1.0);' : ''}
    }
  `
  function patch(material: THREE.Material) {
    const previous = material.onBeforeCompile
    const key = material.customProgramCacheKey()
    material.customProgramCacheKey = () => key + ':seed-wind:' + variant
    material.onBeforeCompile = function (shader, renderer) {
      previous.call(this, shader, renderer)
      shader.uniforms.seedStrength = uniforms.strength
      shader.uniforms.seedTime = uniforms.time
      const attrs = shader.vertexShader.includes('attribute float aThickness;')
        ? declarations.replace('attribute float aThickness;', '') : declarations
      shader.vertexShader = attrs + '\nuniform float seedStrength; uniform float seedTime;\n' +
        shader.vertexShader.replace('#include <project_vertex>', source + '\n#include <project_vertex>')
    }
  }
  patch(mat)
  const depth = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking, map: mat.map, alphaTest: mat.alphaTest, side: mat.side })
  patch(depth)
  mesh.customDepthMaterial = depth
  mat.addEventListener('dispose', () => depth.dispose())
}
