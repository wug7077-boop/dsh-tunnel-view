import { createSceneShaderMaterial } from './scene-shader-material'
import * as THREE from 'three'
import type { MaterialConfig } from './material-config'
import { SHARED_VERTEX } from './common'

export const CYBERPUNK_DEFAULTS: MaterialConfig = {
  primaryColor: '#ff0088',
  secondaryColor: '#00ffff',
  surfaceColor: '#0f0618',
  fresnelPower: 3.0,
  gridOpacity: 0.5,
  edgeIntensity: 0,
  scanlineFreq: 0,
  scanlineSpeed: 0,
  noiseAmount: 0,
  rainSpeed: 1.5,
  lineThickness: 0,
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
  uniform float uFresnelPower;
  uniform float uGlowIntensity;
  uniform float uGlowPower;
  uniform float uRainSpeed;
  uniform float uGridOpacity;
  uniform float uTime;

  void main() {
    float NdotV = abs(dot(vWorldNormal, vViewDir));

    // 宽菲涅尔 — 内置软光晕（在数据雨/网格之下）
    float glow = pow(1.0 - NdotV, uGlowPower);
    // 窄菲涅尔 — 锐利边缘高光
    float fresnel = pow(1.0 - NdotV, uFresnelPower);

    float rain = fract(vWorldPos.x * 37.0 + uTime * uRainSpeed);
    rain = smoothstep(0.85, 0.95, rain) * 0.7;

    vec2 grid = abs(fract(vWorldPos.xz / 3.0 - 0.5) - 0.5);
    float gridLine = min(grid.x, grid.y);
    gridLine = 1.0 - smoothstep(0.0, 0.03, gridLine);

    vec3 color = uSurfaceColor;
    color = mix(color, uPrimaryColor, glow * uGlowIntensity);
    color = mix(color, uSecondaryColor, fresnel * 0.9);
    color = mix(color, uSecondaryColor, rain);
    color = mix(color, uPrimaryColor, gridLine * uGridOpacity * 0.5);
    color = max(color, uSurfaceColor * 0.3);

    float alpha = 0.4 + glow * uGlowIntensity * 0.3 + fresnel * 0.45 + rain * 0.3 + gridLine * uGridOpacity * 0.3;
    alpha = clamp(alpha, 0.15, 0.9);

    gl_FragColor = vec4(color, alpha);
  }
`

export function createCyberpunkMaterial(cfg?: Partial<MaterialConfig>): THREE.ShaderMaterial {
  const c = { ...CYBERPUNK_DEFAULTS, ...cfg }
  return createSceneShaderMaterial({
    uniforms: {
      uPrimaryColor: { value: new THREE.Color(c.primaryColor) },
      uSecondaryColor: { value: new THREE.Color(c.secondaryColor) },
      uSurfaceColor: { value: new THREE.Color(c.surfaceColor) },
      uFresnelPower: { value: c.fresnelPower },
      uGlowIntensity: { value: c.glowIntensity },
      uGlowPower: { value: c.glowPower },
      uRainSpeed: { value: c.rainSpeed },
      uGridOpacity: { value: c.gridOpacity },
      uTime: { value: 0 },
    },
    vertexShader: SHARED_VERTEX,
    fragmentShader: FRAGMENT,
    transparent: true,
    depthWrite: false,
    depthTest: true,
  })
}
