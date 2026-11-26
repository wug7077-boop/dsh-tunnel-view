import { createSceneShaderMaterial } from './scene-shader-material'
import * as THREE from 'three'
import type { MaterialConfig } from './material-config'
import { SHARED_VERTEX } from './common'

export const TRON_DEFAULTS: MaterialConfig = {
  primaryColor: '#00d4ff',
  secondaryColor: '#ff6600',
  surfaceColor: '#0b0d1e',
  fresnelPower: 2.0,
  gridOpacity: 0.4,
  edgeIntensity: 0.75,
  scanlineFreq: 20,
  scanlineSpeed: 2,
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
  uniform vec3 uSecondaryColor;
  uniform vec3 uSurfaceColor;
  uniform float uEdgeIntensity;
  uniform float uGridOpacity;
  uniform float uFresnelPower;
  uniform float uGlowIntensity;
  uniform float uGlowPower;
  uniform float uTime;

  float gridLines(vec3 pos, float size) {
    vec2 grid = abs(fract(pos.xz / size - 0.5) - 0.5);
    float line = min(grid.x, grid.y);
    return 1.0 - smoothstep(0.0, 0.02, line);
  }

  void main() {
    float NdotV = abs(dot(vWorldNormal, vViewDir));

    // 宽菲涅尔 — 内置软光晕
    float glow = pow(1.0 - NdotV, uGlowPower);
    // 窄菲涅尔 — 锐利边缘高光
    float fresnel = pow(1.0 - NdotV, uFresnelPower);

    vec3 dx = dFdx(vWorldPos);
    vec3 dy = dFdy(vWorldPos);
    float edge = 1.0 - abs(dot(normalize(cross(dx, dy)), normalize(vWorldNormal)));
    edge = smoothstep(0.95, 1.0, edge);

    float grid = gridLines(vWorldPos, 2.0);
    float fineGrid = gridLines(vWorldPos, 0.5) * 0.3;
    float totalGrid = (grid + fineGrid) * uGridOpacity;

    vec3 color = uSurfaceColor;
    // 宽光晕在网格/棱线之下
    color = mix(color, uPrimaryColor, glow * uGlowIntensity);
    color = mix(color, uPrimaryColor, edge * uEdgeIntensity);
    color = mix(color, uPrimaryColor, totalGrid);
    color = mix(color, uSecondaryColor, fresnel * 0.6);
    color = max(color, uSurfaceColor * 0.3);

    float alpha = 0.45 + (glow * uGlowIntensity * 0.5 + edge * uEdgeIntensity + totalGrid + fresnel) * 0.4;
    alpha = clamp(alpha, 0.2, 0.9);

    gl_FragColor = vec4(color, alpha);
  }
`

export function createTronMaterial(cfg?: Partial<MaterialConfig>): THREE.ShaderMaterial {
  const c = { ...TRON_DEFAULTS, ...cfg }
  return createSceneShaderMaterial({
    uniforms: {
      uPrimaryColor: { value: new THREE.Color(c.primaryColor) },
      uSecondaryColor: { value: new THREE.Color(c.secondaryColor) },
      uSurfaceColor: { value: new THREE.Color(c.surfaceColor) },
      uEdgeIntensity: { value: c.edgeIntensity },
      uGridOpacity: { value: c.gridOpacity },
      uFresnelPower: { value: c.fresnelPower },
      uGlowIntensity: { value: c.glowIntensity },
      uGlowPower: { value: c.glowPower },
      uTime: { value: 0 },
    },
    vertexShader: SHARED_VERTEX,
    fragmentShader: FRAGMENT,
    transparent: true,
    depthWrite: false,
    depthTest: true,
  })
}
