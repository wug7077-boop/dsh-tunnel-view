import { Material, Matrix4, ShaderChunk, Vector4 } from 'three'

const vertexPars = /* glsl */ `
varying vec3 vFormalShadowWorldPos;
varying vec3 vFormalShadowWorldNormal;
varying float vFormalShadowViewDepth;
`

const vertexBody = /* glsl */ `
#include <project_vertex>
#ifdef CUSTOM_WORLD_POSITION
  vFormalShadowWorldPos = ( CUSTOM_WORLD_POSITION ).xyz;
  vFormalShadowViewDepth = -( viewMatrix * vec4( vFormalShadowWorldPos, 1.0 ) ).z;
#else
  vec4 formalShadowLocal = vec4( transformed, 1.0 );
  #ifdef USE_BATCHING
    formalShadowLocal = batchingMatrix * formalShadowLocal;
  #endif
  #ifdef USE_INSTANCING
    formalShadowLocal = instanceMatrix * formalShadowLocal;
  #endif
  vFormalShadowWorldPos = ( modelMatrix * formalShadowLocal ).xyz;
  vFormalShadowViewDepth = -mvPosition.z;
#endif
vFormalShadowWorldNormal = inverseTransformDirection( transformedNormal, viewMatrix );
`

const fragmentPars = /* glsl */ `
varying vec3 vFormalShadowWorldPos;
varying vec3 vFormalShadowWorldNormal;
varying float vFormalShadowViewDepth;

uniform sampler2DShadow uFormalShadowAtlas;
uniform mat4 uFormalShadowMatrices[4];
uniform vec4 uFormalShadowSplits;
uniform vec4 uFormalShadowBias;
uniform vec4 uFormalShadowNormalBias;
uniform vec4 uFormalShadowMeta;
uniform vec4 uFormalShadowFilter;

float formalShadowIGN( vec2 pos ) {
  return fract( 52.9829189 * fract( dot( pos, vec2( 0.06711056, 0.00583715 ) ) ) );
}

vec2 formalShadowVogel( int idx, float phi ) {
  const float goldenAngle = 2.399963229728653;
  float r = sqrt( ( float( idx ) + 0.5 ) / 7.0 );
  float theta = float( idx ) * goldenAngle + phi;
  return vec2( cos( theta ), sin( theta ) ) * r;
}

float formalShadowSampleSlot( int slot, vec3 worldPos, vec3 worldNormal, out float edgeFade ) {
  edgeFade = 1.0;
  mat4 lightMat = uFormalShadowMatrices[0];
  float dBias = uFormalShadowBias.x;
  float nBias = uFormalShadowNormalBias.x;
  vec2 tileOffset = vec2( 0.0, 0.0 );
  if ( slot == 1 ) {
    lightMat = uFormalShadowMatrices[1];
    dBias = uFormalShadowBias.y;
    nBias = uFormalShadowNormalBias.y;
    tileOffset = vec2( 0.5, 0.0 );
  } else if ( slot == 2 ) {
    lightMat = uFormalShadowMatrices[2];
    dBias = uFormalShadowBias.z;
    nBias = uFormalShadowNormalBias.z;
    tileOffset = vec2( 0.0, 0.5 );
  } else if ( slot == 3 ) {
    lightMat = uFormalShadowMatrices[3];
    dBias = uFormalShadowBias.w;
    nBias = uFormalShadowNormalBias.w;
    tileOffset = vec2( 0.5, 0.5 );
  }

  vec4 sc = lightMat * vec4( worldPos + worldNormal * nBias, 1.0 );
  vec3 coord = sc.xyz / sc.w;
  float tileSize = max( uFormalShadowFilter.x, 1.0 );
  float radiusTexels = uFormalShadowFilter.y;
  float margin = ( radiusTexels + 1.5 ) / tileSize;
  if ( coord.x < margin || coord.x > 1.0 - margin || coord.y < margin || coord.y > 1.0 - margin || coord.z < 0.0 || coord.z > 1.0 ) {
    return -1.0;
  }

  float border = min( min( coord.x, 1.0 - coord.x ), min( coord.y, 1.0 - coord.y ) );
  float fadeWidth = max( uFormalShadowFilter.w, 1e-4 );
  edgeFade = smoothstep( margin, margin + fadeWidth, border );

  float invTile = 1.0 / tileSize;
  float radiusUV = radiusTexels * invTile;
  float pad = 0.5 * invTile;
  float compareZ = clamp( coord.z + dBias, 0.0, 1.0 );
  float phi = formalShadowIGN( gl_FragCoord.xy ) * 6.28318530718;

  float lit = 0.0;
  for ( int k = 0; k < 7; k ++ ) {
    vec2 localUV = clamp( coord.xy + formalShadowVogel( k, phi ) * radiusUV, vec2( pad ), vec2( 1.0 - pad ) );
    vec2 atlasUV = tileOffset + localUV * 0.5;
    lit += texture( uFormalShadowAtlas, vec3( atlasUV, compareZ ) );
  }
  return lit / 7.0;
}

float formalShadowEvaluate( vec3 worldPos, vec3 worldNormal, float viewDepth ) {
  float strength = uFormalShadowMeta.y;
  if ( uFormalShadowMeta.x < 0.5 || strength <= 0.0 ) return 1.0;

  float cascades = uFormalShadowMeta.z;
  bool farEnabled = uFormalShadowMeta.w > 0.5;
  float blendFrac = uFormalShadowFilter.z;
  float edge = 1.0;

  // 单体/小场景：单级紧密阴影 + 边缘平滑淡出
  if ( cascades < 1.5 ) {
    float s0 = formalShadowSampleSlot( 0, worldPos, worldNormal, edge );
    if ( s0 < 0.0 ) return 1.0;
    float faded = mix( 1.0, s0, edge );
    return mix( 1.0, faded, strength );
  }

  float d0 = uFormalShadowSplits.x;
  float d1 = uFormalShadowSplits.y;
  float d2 = uFormalShadowSplits.z;
  float lit = 1.0;

  if ( viewDepth <= d0 ) {
    float s0 = formalShadowSampleSlot( 0, worldPos, worldNormal, edge );
    if ( s0 < 0.0 ) {
      float s1 = formalShadowSampleSlot( 1, worldPos, worldNormal, edge );
      lit = s1 >= 0.0 ? s1 : 1.0;
    } else {
      lit = s0;
      float startBlend = d0 * ( 1.0 - blendFrac );
      if ( viewDepth > startBlend ) {
        float edgeNext = 1.0;
        float s1 = formalShadowSampleSlot( 1, worldPos, worldNormal, edgeNext );
        if ( s1 >= 0.0 ) {
          float t = smoothstep( startBlend, d0, viewDepth );
          lit = mix( s0, s1, t );
        }
      }
    }
  } else if ( viewDepth <= d1 ) {
    float s1 = formalShadowSampleSlot( 1, worldPos, worldNormal, edge );
    if ( s1 < 0.0 ) {
      float s2 = formalShadowSampleSlot( 2, worldPos, worldNormal, edge );
      lit = s2 >= 0.0 ? s2 : 1.0;
    } else {
      lit = s1;
      float startBlend = d1 * ( 1.0 - blendFrac );
      if ( viewDepth > startBlend ) {
        float edgeNext = 1.0;
        float s2 = formalShadowSampleSlot( 2, worldPos, worldNormal, edgeNext );
        if ( s2 >= 0.0 ) {
          float t = smoothstep( startBlend, d1, viewDepth );
          lit = mix( s1, s2, t );
        }
      }
    }
  } else if ( viewDepth <= d2 ) {
    float s2 = formalShadowSampleSlot( 2, worldPos, worldNormal, edge );
    float startBlend = d2 * ( 1.0 - blendFrac );
    if ( s2 < 0.0 ) {
      if ( farEnabled ) {
        float edgeFar = 1.0;
        float sFar = formalShadowSampleSlot( 3, worldPos, worldNormal, edgeFar );
        lit = sFar >= 0.0 ? mix( 1.0, sFar, edgeFar ) : 1.0;
      } else {
        lit = 1.0;
      }
    } else {
      lit = s2;
      if ( viewDepth > startBlend ) {
        float t = smoothstep( startBlend, d2, viewDepth );
        if ( farEnabled ) {
          float edgeFar = 1.0;
          float sFar = formalShadowSampleSlot( 3, worldPos, worldNormal, edgeFar );
          float farTarget = sFar >= 0.0 ? mix( 1.0, sFar, edgeFar ) : 1.0;
          lit = mix( s2, farTarget, t );
        } else {
          lit = mix( s2, 1.0, t );
        }
      }
    }
  } else if ( farEnabled ) {
    float edgeFar = 1.0;
    float sFar = formalShadowSampleSlot( 3, worldPos, worldNormal, edgeFar );
    lit = sFar >= 0.0 ? mix( 1.0, sFar, edgeFar ) : 1.0;
  }

  return mix( 1.0, lit, strength );
}
`

const dirLightHookTarget = 'getDirectionalLightInfo( directionalLight, directLight );'
const dirLightHookReplacement = /* glsl */ `getDirectionalLightInfo( directionalLight, directLight );
		#if UNROLLED_LOOP_INDEX == 0
		if ( directLight.visible && receiveShadow && uFormalShadowMeta.x > 0.5 ) {
			float formalNLen = length( vFormalShadowWorldNormal );
			vec3 formalWorldN = formalNLen > 1e-5
				? ( vFormalShadowWorldNormal / formalNLen ) * ( gl_FrontFacing ? 1.0 : -1.0 )
				: vec3( 0.0, 1.0, 0.0 );
			directLight.color *= formalShadowEvaluate( vFormalShadowWorldPos, formalWorldN, vFormalShadowViewDepth );
		}
		#endif`

const FORMAL_SHADOW_KEY_SUFFIX = '/formal-csm-far-shadow'

/** 判断材质是否为可接入正式方向光 CSM + Far 阴影采样的 Three 受光内置材质（已自行消费共享远影的材质跳过防双重压暗）。 */
export function supportsFormalShadowMaterial(material) {
  if (!material || material.userData?.formalShadowHandled === true) return false
  return Boolean(
    material.isMeshStandardMaterial
    || material.isMeshLambertMaterial
    || material.isMeshPhongMaterial
    || material.isMeshToonMaterial,
  )
}

/**
 * 跨视口共享材质注册表：
 * - `patchedMaterials` 保证同一 `Material` 实例最多只注入一次 GLSL 钩子（彻底杜绝多视口共享材质时的重复声明链接失败）；
 * - `uniformsByRenderer` 按 `WebGLRenderer` 实例隔离每格视口私有 uniform 集，非正式视口渲染同一共享材质时自动跳过注入。
 */
const patchedMaterials = new WeakSet()
const uniformsByRenderer = new WeakMap()

/** 创建每个视口独立持有的着色器 uniform 集（多视口零共享污染）。 */
export function createFormalShadowUniforms() {
  return {
    uFormalShadowAtlas: { value: null },
    uFormalShadowMatrices: { value: [new Matrix4(), new Matrix4(), new Matrix4(), new Matrix4()] },
    uFormalShadowSplits: { value: new Vector4(45, 260, 1800, 0) },
    uFormalShadowBias: { value: new Vector4(-0.0004, -0.0005, -0.0007, -0.0012) },
    uFormalShadowNormalBias: { value: new Vector4(0.05, 0.15, 0.5, 1.5) },
    // x = enabled(0|1), y = modelShadowStrength, z = cascadeCount(1|3), w = farEnabled(0|1)
    uFormalShadowMeta: { value: new Vector4(0, 0, 1, 0) },
    // x = tileSize, y = radiusTexels, z = blendFraction, w = farEdgeFade
    uFormalShadowFilter: { value: new Vector4(2048, 1.5, 0.12, 0.06) },
  }
}

/**
 * 以幂等链式 `onBeforeCompile` 将 CSM + Far 阴影采样注入受光内置材质（Standard/Physical/Lambert/Phong/Toon）：
 * - 不修改全局 `ShaderChunk`，确保验证视口与其他视口零污染；
 * - 共享材质在多个正式视口间只包装一次钩子，编译时按 `renderer` 动态绑定各自视口的私有 uniform；
 * - 编译期检测 `shader` 文本实现严格幂等，即使外部扩展（如地表协调包装材质）链式调用源材质 `onBeforeCompile`，也绝不重复声明；
 * - 若自定义着色器已移除 `<lights_fragment_begin>`（如外环树卡），自动跳过注入，避免悬空 varying。
 */
export function createFormalShadowShaderPatcher(renderer, uniforms) {
  const seenInViewport = new WeakSet()
  if (renderer) uniformsByRenderer.set(renderer, uniforms)

  function patchMaterial(material) {
    if (!supportsFormalShadowMaterial(material)) return false
    const firstForViewport = !seenInViewport.has(material)
    seenInViewport.add(material)

    if (!patchedMaterials.has(material)) {
      patchedMaterials.add(material)
      const previous = material.onBeforeCompile
      const previousKey = material.customProgramCacheKey === Material.prototype.customProgramCacheKey
        ? () => previous.toString()
        : material.customProgramCacheKey.bind(material)
      material.customProgramCacheKey = () => {
        const baseKey = String(previousKey())
        return baseKey.includes(FORMAL_SHADOW_KEY_SUFFIX) ? baseKey : baseKey + FORMAL_SHADOW_KEY_SUFFIX
      }
      material.onBeforeCompile = function (shader, activeRenderer) {
        previous.call(this, shader, activeRenderer)
        const targetUniforms = activeRenderer ? uniformsByRenderer.get(activeRenderer) : uniforms
        if (!targetUniforms) return
        Object.assign(shader.uniforms, targetUniforms)
        if (
          shader.vertexShader.includes('vFormalShadowWorldPos')
          || shader.fragmentShader.includes('uFormalShadowAtlas')
        ) {
          return
        }
        const hasLightsInclude = shader.fragmentShader.includes('#include <lights_fragment_begin>')
        const hasExpandedDirLight = !hasLightsInclude && shader.fragmentShader.includes(dirLightHookTarget)
        if (
          !shader.vertexShader.includes('#include <common>')
          || !shader.vertexShader.includes('#include <project_vertex>')
          || !shader.fragmentShader.includes('#include <common>')
          || (!hasLightsInclude && !hasExpandedDirLight)
        ) {
          return
        }
        shader.vertexShader = shader.vertexShader
          .replace('#include <common>', '#include <common>\n' + vertexPars)
          .replace('#include <project_vertex>', vertexBody)
        shader.fragmentShader = shader.fragmentShader
          .replace('#include <common>', '#include <common>\n' + fragmentPars)
        if (hasLightsInclude) {
          const lightsChunk = ShaderChunk.lights_fragment_begin.replace(dirLightHookTarget, dirLightHookReplacement)
          shader.fragmentShader = shader.fragmentShader.replace('#include <lights_fragment_begin>', lightsChunk)
        } else {
          // 兼容已前置展开 lights_fragment_begin 但保留方向光计算锚点的受光包装（如 SeedThree 近/中环叶片受光）
          shader.fragmentShader = shader.fragmentShader.replace(dirLightHookTarget, dirLightHookReplacement)
        }
      }
      material.needsUpdate = true
      return true
    }

    if (firstForViewport) {
      material.needsUpdate = true
      return true
    }
    return false
  }

  return {
    patchMaterial,
    isPatched: material => seenInViewport.has(material),
    dispose() {
      if (renderer && uniformsByRenderer.get(renderer) === uniforms) {
        uniformsByRenderer.delete(renderer)
      }
    },
  }
}
