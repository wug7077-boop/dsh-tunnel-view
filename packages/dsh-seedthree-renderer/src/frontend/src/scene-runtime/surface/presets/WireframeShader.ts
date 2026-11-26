import { createSceneShaderMaterial } from './scene-shader-material'
import * as THREE from 'three'
import type { MaterialConfig } from './material-config'
import { SHARED_VERTEX } from './common'

/**
 * 按世界高度过滤棱线段：仅保留两端世界 Y 均 > threshold 的段。
 * geo.position 每两个顶点成一段（LineSegments）；保留局部坐标（行对象是 mesh 子节点），
 * 仅用 matrixWorld 把端点转世界坐标做判定。count 为奇数时忽略末顶点。
 */
export function filterEdgesByHeight(
  geo: THREE.BufferGeometry,
  matrixWorld: THREE.Matrix4,
  threshold: number,
): THREE.BufferGeometry {
  const pos = geo.attributes.position
  if (!pos) return geo
  const count = pos.count
  const out: number[] = []
  const v = new THREE.Vector3()
  for (let i = 0; i + 1 < count; i += 2) {
    v.fromBufferAttribute(pos, i).applyMatrix4(matrixWorld)
    const y1 = v.y
    v.fromBufferAttribute(pos, i + 1).applyMatrix4(matrixWorld)
    const y2 = v.y
    if (y1 > threshold && y2 > threshold) {
      out.push(
        pos.getX(i),
        pos.getY(i),
        pos.getZ(i),
        pos.getX(i + 1),
        pos.getY(i + 1),
        pos.getZ(i + 1),
      )
    }
  }
  geo.setAttribute('position', new THREE.Float32BufferAttribute(out, 3))
  geo.computeBoundingSphere()
  return geo
}

export const WIREFRAME_DEFAULTS: MaterialConfig = {
  primaryColor: '#5bd6ff',
  secondaryColor: '#1a8ab5',
  surfaceColor: '#0a1118',
  fresnelPower: 1.5,
  gridOpacity: 0,
  edgeIntensity: 0.2,
  scanlineFreq: 0,
  scanlineSpeed: 0,
  noiseAmount: 0,
  rainSpeed: 0,
  lineThickness: 0,
  wireframeThreshold: 1,
  glowIntensity: 0.5,
  glowPower: 0.8,
  lineEnabled: true,
  lineOpacity: 1.0,
  edgeStrength: 0.35,
  heightFilterEnabled: false,
  heightThreshold: 105,
}

const FRAGMENT = `
  varying vec3 vWorldNormal;
  varying vec3 vViewDir;

  uniform vec3 uSurfaceColor;
  uniform vec3 uPrimaryColor;
  uniform float uOpacity;
  uniform float uFresnelPower;
  uniform float uGlowIntensity;
  uniform float uGlowPower;
  uniform float uEdgeStrength;

  void main() {
    float NdotV = abs(dot(vWorldNormal, vViewDir));

    // 窄菲涅尔 — 锐利边缘高光
    float edge = pow(1.0 - NdotV, uFresnelPower);

    // 宽菲涅尔 — 软光晕，独立控制宽度和强度
    float glow = pow(1.0 - NdotV, uGlowPower);

    // 面底色 + 宽光晕（主色渐变）+ 窄高光
    vec3 color = uSurfaceColor;
    color = mix(color, uPrimaryColor, glow * uGlowIntensity);
    color += edge * uPrimaryColor * uEdgeStrength;

    float alpha = uOpacity + glow * uGlowIntensity * 0.5 + edge * 0.12;
    alpha = clamp(alpha, 0.03, 0.85);

    gl_FragColor = vec4(color, alpha);
  }
`

// 透明表面材质
export function createWireframeMaterial(cfg?: Partial<MaterialConfig>): THREE.ShaderMaterial {
  const c = { ...WIREFRAME_DEFAULTS, ...cfg }
  return createSceneShaderMaterial({
    uniforms: {
      uSurfaceColor: { value: new THREE.Color(c.surfaceColor) },
      uPrimaryColor: { value: new THREE.Color(c.primaryColor) },
      uOpacity: { value: c.edgeIntensity },
      uFresnelPower: { value: c.fresnelPower },
      uGlowIntensity: { value: c.glowIntensity },
      uGlowPower: { value: c.glowPower },
      uEdgeStrength: { value: c.edgeStrength },
    },
    vertexShader: SHARED_VERTEX,
    fragmentShader: FRAGMENT,
    transparent: true,
    depthWrite: false,
    depthTest: true,
  })
}

// 为 mesh 创建 EdgesGeometry 线框
export function attachWireframeEdges(mesh: THREE.Mesh, cfg: MaterialConfig): void {
  // 避免重复创建
  if (mesh.userData._wireframeLine) return

  // lineEnabled 为 false 时不创建线框
  if (cfg.lineEnabled === false) return

  const edges = new THREE.EdgesGeometry(mesh.geometry, cfg.wireframeThreshold)
  // 按高度过滤：仅保留世界 Y 高于阈值的棱线段（默认关闭）
  if (cfg.heightFilterEnabled) {
    mesh.updateWorldMatrix(true, false)
    filterEdgesByHeight(edges, mesh.matrixWorld, cfg.heightThreshold)
  }
  const lineMat = new THREE.LineBasicMaterial({
    color: new THREE.Color(cfg.primaryColor),
    transparent: true,
    opacity: cfg.lineOpacity,
    depthTest: false,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: 2,
    polygonOffsetUnits: 2,
  })
  const line = new THREE.LineSegments(edges, lineMat)
  // 基于 mesh 世界坐标生成确定性 renderOrder，避免不同 mesh 线框重叠时 z-fighting 闪烁
  const wp = new THREE.Vector3()
  mesh.getWorldPosition(wp)
  line.renderOrder = ((Math.abs(wp.x * 100 + wp.y * 1000 + wp.z * 10000) | 0) % 10000) + 1
  mesh.add(line)
  mesh.userData._wireframeLine = line
}

// 移除线框
export function detachWireframeEdges(mesh: THREE.Mesh): void {
  const line = mesh.userData._wireframeLine as THREE.LineSegments | undefined
  if (line) {
    line.geometry.dispose()
    ;(line.material as THREE.Material).dispose()
    mesh.remove(line)
    mesh.userData._wireframeLine = undefined
  }
}
