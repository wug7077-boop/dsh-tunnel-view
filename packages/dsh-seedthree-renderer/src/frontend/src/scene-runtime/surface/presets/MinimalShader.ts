import { createSceneShaderMaterial } from './scene-shader-material'
import * as THREE from 'three'
import type { MaterialConfig } from './material-config'
import { SHARED_VERTEX } from './common'

export const MINIMAL_DEFAULTS: MaterialConfig = {
  primaryColor: '#d0d8f0',
  secondaryColor: '#7880a0',
  surfaceColor: '#0a0d18',
  fresnelPower: 1.0,
  gridOpacity: 0.2,
  edgeIntensity: 0.5,
  scanlineFreq: 0,
  scanlineSpeed: 0,
  noiseAmount: 0,
  rainSpeed: 0,
  lineThickness: 0.5,
  wireframeThreshold: 1,
  glowIntensity: 0,
  glowPower: 0.8,
  lineEnabled: true,
  lineOpacity: 1.0,
  edgeStrength: 0.35,
  heightFilterEnabled: false,
  heightThreshold: 105,
}

const FRAGMENT = `
  varying vec3 vWorldPos;
  varying vec3 vWorldNormal;
  varying vec3 vViewDir;

  uniform vec3 uPrimaryColor;
  uniform vec3 uSurfaceColor;
  uniform float uEdgeIntensity;
  uniform float uGridOpacity;
  uniform float uFresnelPower;
  uniform float uGlowIntensity;
  uniform float uGlowPower;
  uniform float uLineThickness;

  void main() {
    float NdotV = abs(dot(vWorldNormal, vViewDir));

    // 宽菲涅尔 — 内置软光晕（在网格/棱线之下）
    float glow = pow(1.0 - NdotV, uGlowPower);
    // 窄菲涅尔
    float fresnel = pow(1.0 - NdotV, uFresnelPower);

    vec3 dx = dFdx(vWorldPos);
    vec3 dy = dFdy(vWorldPos);
    float edge = 1.0 - abs(dot(normalize(cross(dx, dy)), normalize(vWorldNormal)));
    float edgeLine = 1.0 - smoothstep(0.97, 1.0, edge);

    vec2 grid2 = abs(fract(vWorldPos.xz / 2.0 - 0.5) - 0.5);
    float fineGrid = min(grid2.x, grid2.y);
    fineGrid = 1.0 - smoothstep(0.0, uLineThickness * 0.04, fineGrid);

    vec3 color = uSurfaceColor;
    color = mix(color, uPrimaryColor, glow * uGlowIntensity);
    color = mix(color, uPrimaryColor, edgeLine * uEdgeIntensity);
    color = mix(color, uPrimaryColor, fineGrid * uGridOpacity * 0.3);
    color = mix(color, uPrimaryColor, fresnel * 0.15);
    color = max(color, uSurfaceColor * 0.3);

    float alpha = 0.5 + (glow * uGlowIntensity * 0.3 + edgeLine * uEdgeIntensity + fineGrid * uGridOpacity * 0.3 + fresnel * 0.15) * 0.4;
    alpha = clamp(alpha, 0.25, 0.85);

    gl_FragColor = vec4(color, alpha);
  }
`

export function createMinimalMaterial(cfg?: Partial<MaterialConfig>): THREE.ShaderMaterial {
  const c = { ...MINIMAL_DEFAULTS, ...cfg }
  return createSceneShaderMaterial({
    uniforms: {
      uPrimaryColor: { value: new THREE.Color(c.primaryColor) },
      uSurfaceColor: { value: new THREE.Color(c.surfaceColor) },
      uEdgeIntensity: { value: c.edgeIntensity },
      uGridOpacity: { value: c.gridOpacity },
      uFresnelPower: { value: c.fresnelPower },
      uGlowIntensity: { value: c.glowIntensity },
      uGlowPower: { value: c.glowPower },
      uLineThickness: { value: c.lineThickness },
    },
    vertexShader: SHARED_VERTEX,
    fragmentShader: FRAGMENT,
    transparent: true,
    depthWrite: false,
    depthTest: true,
  })
}
