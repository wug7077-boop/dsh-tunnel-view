import { Color, type MeshStandardMaterial } from 'three'

/** Preserve the vendor leaf material's luminance-based recoloring in WebGL. */
export function installLeafTint(material: MeshStandardMaterial, tint?: { color: number; amount: number }) {
  if (!material.map || !tint || tint.amount <= 0) return

  const color = { value: new Color(tint.color) }
  const amount = { value: tint.amount }
  const previous = material.onBeforeCompile
  const previousKey = material.customProgramCacheKey()
  material.customProgramCacheKey = () => previousKey + ':seedthree-leaf-tint'
  material.onBeforeCompile = function (shader, renderer) {
    previous.call(this, shader, renderer)
    shader.uniforms.seedthreeLeafTint = color
    shader.uniforms.seedthreeLeafTintAmount = amount
    shader.fragmentShader = 'uniform vec3 seedthreeLeafTint;\nuniform float seedthreeLeafTintAmount;\n' +
      shader.fragmentShader.replace('#include <map_fragment>', `#include <map_fragment>
        const vec3 seedthreeLuminance = vec3(0.2126, 0.7152, 0.0722);
        float seedthreeLeafLight = dot(diffuseColor.rgb, seedthreeLuminance);
        vec3 seedthreeRecolored = clamp(seedthreeLeafTint * seedthreeLeafLight /
          max(dot(seedthreeLeafTint, seedthreeLuminance), 0.08), 0.0, 1.0);
        diffuseColor.rgb = mix(diffuseColor.rgb, seedthreeRecolored, seedthreeLeafTintAmount);`)
  }
}
