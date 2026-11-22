import { BackSide, BoxGeometry, Color, Data3DTexture, GLSL3, Group, LinearFilter, Mesh, RedFormat, ShaderMaterial, Vector3 } from 'three'
import { ImprovedNoise } from 'three/addons/math/ImprovedNoise.js'

// 密度场、摆放与采样参数迁自 SeedThree 的 core/clouds.js，授权见 licenses/SeedThree.txt。
function densityTexture() {
  const size = 72
  const bytes = new Uint8Array(size ** 3)
  const noise = new ImprovedNoise()
  const center = new Vector3()
  let i = 0
  for (let z = 0; z < size; z++) for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const falloff = 1 - center.set(x, y, z).subScalar(size / 2).divideScalar(size).length()
    bytes[i++] = (128 + 128 * noise.noise(x / 30, y / 20, z / 30)) * falloff ** 2
  }
  const texture = new Data3DTexture(bytes, size, size, size)
  texture.format = RedFormat
  texture.minFilter = texture.magFilter = LinearFilter
  texture.unpackAlignment = 1
  texture.needsUpdate = true
  return texture
}

const vertexShader = /* glsl */ `
out vec3 localOrigin;
out vec3 localDirection;
void main() {
  localOrigin = (inverse(modelMatrix) * vec4(cameraPosition, 1.0)).xyz;
  localDirection = position - localOrigin;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`

const fragmentShader = /* glsl */ `
precision highp sampler3D;
uniform sampler3D density;
uniform vec3 tint;
in vec3 localOrigin;
in vec3 localDirection;
out vec4 cloudColor;

void main() {
  vec3 direction = normalize(localDirection);
  vec3 signDir = mix(vec3(-1.0), vec3(1.0), step(vec3(0.0), direction));
  vec3 inverseDirection = signDir / max(abs(direction), vec3(1e-6));
  vec3 a = (vec3(-0.5) - localOrigin) * inverseDirection;
  vec3 b = (vec3(0.5) - localOrigin) * inverseDirection;
  vec3 entry = min(a, b);
  vec3 exit = max(a, b);
  float begin = max(0.0, max(max(entry.x, entry.y), entry.z));
  float end = min(min(exit.x, exit.y), exit.z);
  if (end <= begin) discard;
  float delta = 1.0 / (60.0 * max(max(abs(direction.x), abs(direction.y)), abs(direction.z)));
  vec4 accumulated = vec4(0.0);
  for (int i = 0; i < 64; i++) {
    float distance = begin + float(i) * delta;
    if (distance >= end || accumulated.a >= 0.95) break;
    vec3 p = localOrigin + distance * direction;
    vec3 uvw = p + vec3(0.5);
    float amount = smoothstep(0.14, 0.46, texture(density, uvw).r) * 0.13;
    float shading = texture(density, uvw - vec3(0.01)).r - texture(density, uvw + vec3(0.01)).r;
    float contribution = (1.0 - accumulated.a) * amount;
    accumulated.rgb += vec3(contribution * (shading * 3.0 + (p.x + p.y) * 0.25 + 0.2));
    accumulated.a += contribution;
  }
  if (accumulated.a < 0.004) discard;
  cloudColor = vec4(accumulated.rgb + tint, accumulated.a);
}
`

function hash(n) {
  const value = Math.sin(n * 127.1 + 311.7) * 43758.5453
  return value - Math.floor(value)
}

export function createSceneClouds(scene) {
  let layer
  let drawn = 0
  function clear() {
    if (!layer) return
    scene.remove(layer)
    const { geometry, material } = layer.children[0]
    geometry.dispose()
    material.uniforms.density.value.dispose()
    material.dispose()
    layer = undefined
  }
  return {
    configure(config, anchor) {
      clear()
      if (!config?.count || !anchor) return
      layer = new Group()
      layer.position.set(anchor.x, 0, anchor.z)
      const geometry = new BoxGeometry()
      const material = new ShaderMaterial({
        side: BackSide, transparent: true, depthWrite: false, glslVersion: GLSL3, vertexShader, fragmentShader,
        uniforms: { density: { value: densityTexture() }, tint: { value: new Color(0xe6eef7) } },
      })
      for (let i = 0; i < config.count; i++) {
        const angle = hash(i * 3.1 + 1) * Math.PI * 2
        const distance = 55 + hash(i * 2.7 + 5) * 110
        const width = 55 + hash(i * 4.3 + 7) * 55
        const cloud = new Mesh(geometry, material)
        cloud.scale.set(width, 22 + hash(i * 5.7 + 2) * 14, width * 0.85)
        cloud.position.set(Math.cos(angle) * distance, config.altitude + hash(i * 1.9 + 3) * 40, Math.sin(angle) * distance)
        cloud.renderOrder = 5
        cloud.onAfterRender = () => { drawn++ }
        layer.add(cloud)
      }
      scene.add(layer)
    },
    beforeDraw() { drawn = 0 },
    evidence() { return { count: layer?.children.length ?? 0, drawn } },
    dispose: clear,
  }
}
