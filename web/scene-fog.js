import { Color, Fog, Material, Vector3, Vector4 } from 'three'

const worldPosition = /* glsl */ `
  #ifdef CUSTOM_WORLD_POSITION
    vTunnelFogWorld = CUSTOM_WORLD_POSITION.xyz;
  #else
    vec4 tunnelFogWorld = vec4(transformed, 1.0);
    #ifdef USE_BATCHING
      tunnelFogWorld = batchingMatrix * tunnelFogWorld;
    #endif
    #ifdef USE_INSTANCING
      tunnelFogWorld = instanceMatrix * tunnelFogWorld;
    #endif
    vTunnelFogWorld = (modelMatrix * tunnelFogWorld).xyz;
  #endif
`

const mountainFog = /* glsl */ `
  varying vec3 vTunnelFogWorld;
  uniform vec4 tunnelFogRange;
  uniform vec3 tunnelFogColor;
  uniform vec3 tunnelFogHeight;
  uniform vec3 tunnelFogSunDirection;
  uniform vec3 tunnelFogSunColor;
  uniform vec2 tunnelFogTint;

  float tunnelFogExp(float value) {
    return exp(clamp(value, -50.0, 50.0));
  }

  vec3 applyTunnelMountainFog(vec3 color) {
    if (tunnelFogRange.x < 0.5) return color;
    vec3 ray = vTunnelFogWorld - cameraPosition;
    float distanceToSurface = length(ray);
    float lengthInFog = max(distanceToSurface - tunnelFogRange.y, 0.0);
    if (lengthInFog <= 0.0) return color;
    float slope = ray.y / max(distanceToSurface, 1e-6);
    float density = tunnelFogRange.z;
    float depth = density * lengthInFog;
    if (tunnelFogHeight.x > 0.5) {
      float base = tunnelFogHeight.y;
      float falloff = tunnelFogHeight.z;
      if (abs(slope) <= 1e-4) {
        depth *= tunnelFogExp(-(cameraPosition.y - base) / falloff);
      } else {
        float entryY = cameraPosition.y + slope * tunnelFogRange.y;
        float entry = tunnelFogExp(-(entryY - base) / falloff);
        float exitDensity = tunnelFogExp(-(vTunnelFogWorld.y - base) / falloff);
        depth = density * falloff * (entry - exitDensity) / slope;
      }
    }
    float alpha = min(tunnelFogRange.w, 1.0 - exp(-max(depth, 0.0)));
    float facingSun = max(dot(ray / max(distanceToSurface, 1e-6), tunnelFogSunDirection), 0.0);
    float tint = tunnelFogTint.x > 0.0 ? tunnelFogTint.x * pow(facingSun, tunnelFogTint.y) : 0.0;
    return mix(color, mix(tunnelFogColor, tunnelFogSunColor, tint), alpha);
  }
`

const FOG_KEY_SUFFIX = '/tunnel-mountain-fog'
const patchedFogMaterials = new WeakSet()
const fogUniformsByRenderer = new WeakMap()
const legacyFogUniformsByMaterial = new WeakMap()

export function createSceneFog(scene, renderer = null) {
  const seenInViewport = new WeakSet()
  const uniforms = {
    tunnelFogRange: { value: new Vector4() },
    tunnelFogColor: { value: new Color() },
    tunnelFogHeight: { value: new Vector3() },
    tunnelFogSunDirection: { value: new Vector3() },
    tunnelFogSunColor: { value: new Color() },
    tunnelFogTint: { value: { x: 0, y: 1 } },
  }
  if (renderer) fogUniformsByRenderer.set(renderer, uniforms)

  return {
    uniforms,
    registerModel(root) {
      const materials = new Set()
      root.traverse(node => {
        if (!node.isMesh) return
        for (const material of [].concat(node.material)) {
          if (material?.isMeshStandardMaterial || material?.isMeshBasicMaterial) materials.add(material)
        }
      })
      for (const material of materials) {
        const firstForViewport = !seenInViewport.has(material)
        seenInViewport.add(material)
        if (!renderer) legacyFogUniformsByMaterial.set(material, uniforms)
        if (!patchedFogMaterials.has(material)) {
          patchedFogMaterials.add(material)
          const previous = material.onBeforeCompile
          const previousKey = material.customProgramCacheKey === Material.prototype.customProgramCacheKey
            ? () => previous.toString() : material.customProgramCacheKey.bind(material)
          material.customProgramCacheKey = () => {
            const baseKey = String(previousKey())
            return baseKey.includes(FOG_KEY_SUFFIX) ? baseKey : baseKey + FOG_KEY_SUFFIX
          }
          material.onBeforeCompile = function (shader, activeRenderer) {
            previous.call(this, shader, activeRenderer)
            const targetUniforms = (activeRenderer && fogUniformsByRenderer.get(activeRenderer))
              ?? legacyFogUniformsByMaterial.get(this)
              ?? (!activeRenderer ? uniforms : null)
            if (!targetUniforms) return
            Object.assign(shader.uniforms, targetUniforms)
            if (
              shader.vertexShader.includes('vTunnelFogWorld')
              || shader.fragmentShader.includes('applyTunnelMountainFog')
            ) {
              return
            }
            if (
              !shader.vertexShader.includes('#include <common>')
              || !shader.vertexShader.includes('#include <project_vertex>')
              || !shader.fragmentShader.includes('#include <common>')
              || !shader.fragmentShader.includes('#include <opaque_fragment>')
            ) {
              return
            }
            shader.vertexShader = shader.vertexShader
              .replace('#include <common>', '#include <common>\nvarying vec3 vTunnelFogWorld;')
              .replace('#include <project_vertex>', '#include <project_vertex>\n' + worldPosition)
            shader.fragmentShader = shader.fragmentShader
              .replace('#include <common>', '#include <common>\n' + mountainFog)
              .replace('#include <opaque_fragment>', 'outgoingLight = applyTunnelMountainFog(outgoingLight);\n#include <opaque_fragment>')
          }
          material.needsUpdate = true
        } else if (firstForViewport) {
          material.needsUpdate = true
        }
      }
    },
    configure(fog, lighting) {
      scene.fog = fog?.mode === 'linear' ? new Fog(fog.color, fog.near, fog.far) : null
      const range = uniforms.tunnelFogRange.value
      range.x = 0
      if (fog?.mode !== 'mountain') return
      range.set(1, fog.start, fog.density, fog.maxOpacity)
      uniforms.tunnelFogColor.value.set(fog.color)
      uniforms.tunnelFogHeight.value.set(Number(fog.height.enabled), fog.height.base, fog.height.falloff)
      const sun = lighting?.directional
      const tint = uniforms.tunnelFogTint.value
      tint.x = 0
      if (fog.sunTint.enabled && lighting?.enabled && sun?.enabled && sun.intensity > 0) {
        uniforms.tunnelFogSunDirection.value.fromArray(sun.direction)
        uniforms.tunnelFogSunColor.value.set(sun.color)
        tint.x = fog.sunTint.strength
        tint.y = fog.sunTint.power
      }
    },
    evidence() {
      if (scene.fog) return { mode: 'linear', near: scene.fog.near, far: scene.fog.far }
      const range = uniforms.tunnelFogRange.value
      return range.x ? { mode: 'mountain', start: range.y } : { mode: 'off' }
    },
    dispose() {
      if (renderer && fogUniformsByRenderer.get(renderer) === uniforms) {
        fogUniformsByRenderer.delete(renderer)
      }
    },
  }
}
