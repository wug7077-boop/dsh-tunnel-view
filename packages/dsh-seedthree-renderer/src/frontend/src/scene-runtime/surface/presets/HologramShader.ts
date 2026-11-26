import { createSceneShaderMaterial } from './scene-shader-material'
import * as THREE from 'three'
import type { MaterialConfig } from './material-config'
import { SHARED_VERTEX } from './common'

export const HOLOGRAM_DEFAULTS: MaterialConfig = {
  primaryColor: '#40e0d0',
  secondaryColor: '#80fff0',
  surfaceColor: '#0b1018',
  fresnelPower: 1.5,
  gridOpacity: 0,
  edgeIntensity: 0,
  scanlineFreq: 20,
  scanlineSpeed: 2,
  noiseAmount: 0.02,
  rainSpeed: 0,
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
  uniform vec3 uSurfaceColor;
  uniform float uFresnelPower;
  uniform float uGlowIntensity;
  uniform float uGlowPower;
  uniform float uScanlineFreq;
  uniform float uScanlineSpeed;
  uniform float uNoiseAmount;
  uniform float uTime;

  float random(vec2 st) {
    return fract(sin(dot(st.xy, vec2(12.9898, 78.233))) * 43758.5453123);
  }

  void main() {
    float NdotV = abs(dot(vWorldNormal, vViewDir));

    // 宽菲涅尔 — 内置软光晕（在扫描线之下）
    float glow = pow(1.0 - NdotV, uGlowPower);
    // 窄菲涅尔
    float fresnel = pow(1.0 - NdotV, uFresnelPower);

    float scanline = sin(vWorldPos.y * uScanlineFreq + uTime * uScanlineSpeed) * 0.5 + 0.5;
    scanline = smoothstep(0.25, 0.75, scanline);

    float noise = random(vWorldPos.xy + uTime) * uNoiseAmount;

    float alpha = 0.3 + scanline * 0.35 + fresnel * 0.4 + noise + glow * uGlowIntensity * 0.3;
    alpha = clamp(alpha, 0.1, 0.85);

    vec3 color = uSurfaceColor;
    color = mix(color, uPrimaryColor, glow * uGlowIntensity);
    color = mix(color, uPrimaryColor, scanline * 0.6 + fresnel * 0.8);
    color += noise * uPrimaryColor;
    color += uSurfaceColor * 0.15;

    gl_FragColor = vec4(color, alpha);
  }
`

export function createHologramMaterial(cfg?: Partial<MaterialConfig>): THREE.ShaderMaterial {
  const c = { ...HOLOGRAM_DEFAULTS, ...cfg }
  return createSceneShaderMaterial({
    uniforms: {
      uPrimaryColor: { value: new THREE.Color(c.primaryColor) },
      uSurfaceColor: { value: new THREE.Color(c.surfaceColor) },
      uFresnelPower: { value: c.fresnelPower },
      uGlowIntensity: { value: c.glowIntensity },
      uGlowPower: { value: c.glowPower },
      uScanlineFreq: { value: c.scanlineFreq },
      uScanlineSpeed: { value: c.scanlineSpeed },
      uNoiseAmount: { value: c.noiseAmount },
      uTime: { value: 0 },
    },
    vertexShader: SHARED_VERTEX,
    fragmentShader: FRAGMENT,
    transparent: true,
    depthWrite: false,
    depthTest: true,
    blending: THREE.NormalBlending,
    premultipliedAlpha: false,
  })
}
