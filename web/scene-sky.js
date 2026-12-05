import { BackSide, Color, Mesh, ShaderMaterial, SphereGeometry } from 'three'

const vertexShader = /* glsl */ `
varying vec3 skyDirection;
void main() {
  skyDirection = position;
  vec4 clip = projectionMatrix * vec4(mat3(viewMatrix) * position, 1.0);
  gl_Position = clip.xyww;
  #ifdef USE_REVERSED_DEPTH_BUFFER
    gl_Position.z = 0.0;
  #endif
}
`

const fragmentShader = /* glsl */ `
varying vec3 skyDirection;
uniform vec3 zenith;
uniform vec3 horizon;
uniform vec4 tunnelFogRange;
uniform vec3 tunnelFogColor;
uniform vec3 tunnelFogSunDirection;
uniform vec3 tunnelFogSunColor;
uniform vec2 tunnelFogTint;
void main() {
  vec3 ray = normalize(skyDirection);
  float upper = pow(clamp(ray.y, 0.0, 1.0), 0.65);
  vec3 color = mix(horizon, zenith, upper);
  if (tunnelFogRange.x > 0.5) {
    float facingSun = max(dot(ray, tunnelFogSunDirection), 0.0);
    float tint = tunnelFogTint.x > 0.0 ? tunnelFogTint.x * pow(facingSun, tunnelFogTint.y) : 0.0;
    color = mix(color, mix(tunnelFogColor, tunnelFogSunColor, tint), 1.0 - upper);
  }
  gl_FragColor = vec4(color, 1.0);
}
`

export function createSceneSky(scene, fogUniforms) {
  let mesh
  let triangles = 0
  function clear() {
    if (!mesh) return
    scene.remove(mesh)
    mesh.geometry.dispose()
    mesh.material.dispose()
    mesh = undefined
  }

  return {
    configure(config) {
      if (!config) {
        clear()
        return
      }
      if (!mesh) {
        mesh = new Mesh(new SphereGeometry(1, 32, 16), new ShaderMaterial({
          vertexShader, fragmentShader, side: BackSide, depthWrite: false,
          uniforms: { ...fogUniforms, zenith: { value: new Color() }, horizon: { value: new Color() } },
        }))
        mesh.frustumCulled = false
        mesh.renderOrder = -100
        mesh.onAfterRender = () => { triangles = mesh.geometry.index.count / 3 }
        scene.add(mesh)
      }
      mesh.material.uniforms.zenith.value.set(config.zenith)
      mesh.material.uniforms.horizon.value.set(config.horizon)
    },
    beforeDraw() { triangles = 0 },
    drawnTriangles() { return triangles },
    dispose: clear,
  }
}
