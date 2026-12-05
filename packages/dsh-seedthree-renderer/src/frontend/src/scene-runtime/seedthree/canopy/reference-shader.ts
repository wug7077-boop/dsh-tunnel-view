import {
  REFERENCE_CARD_VERTEX,
  REFERENCE_CARD_FRAGMENT,
  REFERENCE_FOREST_LIGHT_GLSL,
} from './reference-recipe.js'
import { SUN_VIS_SOFTNESS } from '../far-cards/terrain-sun-occlusion'
import { HOST_FAR_SHADOW_PARS, stripHostFarShadowUniforms } from '../far-cards/host-far-shadow'
import {
  MOUNTAIN_FOG_VERTEX_PARS,
  MOUNTAIN_FOG_FRAGMENT_PARS,
  MOUNTAIN_FOG_FRAGMENT_INJECT,
  getMountainFogUniforms,
  createMountainFogSunUniforms,
  type MountainFogViewportSunUniforms,
} from '../../components/mountain-fog'
import type { OuterRingCardAsset } from './types'

type Uniforms = Record<string, { value: unknown }>

/** 仅适配宿主的地形、相机与环境接口；冠形、选视图和光照计算直接执行示例源码。
 *  雾统一：示例自带的 atmosphere 雾公式不再进入正式卡（uReferenceFog
 *  双线移除），卡片雾改由场景山体雾统一供给（见 compileReferenceCardShader）。 */
export function referenceCardUniforms(asset: OuterRingCardAsset, values: object): Uniforms {
  const uniforms = values as Uniforms
  return {
    uSpan: { value: asset.reference!.span },
    uTreeHeight: { value: asset.reference!.treeHeight },
    uSize: uniforms.uCrownScale!,
    uAtlas: uniforms.uAlbedoAtlas!,
    uNormalAtlas: uniforms.uNormalAoAtlas!,
    uSun: uniforms.uSunDirection!,
  }
}

const FILTER_PARS = /* glsl */ `
uniform float uDensity;
uniform float uVariantIndex;
uniform float uVariantCount;
uniform float uFadeStart;
uniform float uFadeEnd;
uniform float uFadeGrain;
uniform vec3 uFadeCamLocal;
varying float vReferenceVariant;
varying float vReferenceDistance;
`
/**
 * 超远淡出 = **稳定散列碎化溶解**（用户定案，替代旧「alpha×fade<.46」整块
 * 脱落式腐蚀——叶团是实心 alpha 区域，会整团同阈值消失，观感为一片片带明显边界的
 * 碎块）：每纹素一个以「图集 UV + 树伪随机 vShade」为种子的稳定散列，fade 下降时
 * 散点均匀铺满整卡 —— 整树完整→均匀变稀→消失，无边界无整块脱落；种子绑定几何
 * （非屏幕空间）⇒ 相机移动不闪烁。fade=1（关闭/未达起点）时散列恒不触发，行为与
 * 原始 alpha 裁剪逐位一致；阴影深度变体共用本 FILTER → 树影随卡同碎化。
 */
const FILTER = /* glsl */ `
if (vShade >= uDensity || floor(vReferenceVariant * uVariantCount) != uVariantIndex) discard;
float referenceFade=1.0-smoothstep(uFadeStart,uFadeEnd,vReferenceDistance);
if (texel.a<.46) discard;
if (fract(sin(dot(vUv*uFadeGrain+vShade*17.0,vec2(12.9898,78.233)))*43758.5453)>=referenceFade) discard;
`

function vertex(depth: boolean): string {
  return (
    `#include <common>
${MOUNTAIN_FOG_VERTEX_PARS}
#include <logdepthbuf_pars_vertex>
uniform vec3 uCamLocal;
attribute vec3 aReferenceGroundNormal;
varying vec3 vReferenceGroundNormal;
${depth ? '' : 'varying vec3 vReferenceShadeWorld;\n'}${FILTER_PARS}
${REFERENCE_CARD_VERTEX}`
      .replace('cameraPosition-root', 'uCamLocal-root')
      .replace('void main(){', `void main(){vReferenceGroundNormal=aReferenceGroundNormal;`)
      // ★ 2026-10-01：超远淡出距离用**三维空间距离**——与三维归属
      // （computeOuterOwnership）、场景山体雾（vMFWorld 到相机距离）同语义：
      // 拉远与拉高都推进 fade，不出现「水平近但高度远」时淡出失效的死角。
      .replace(
        'vUv=uv;',
        `vReferenceVariant=fract(sin(root.x*7.31+root.z*19.58)*3194.19);
vReferenceDistance=distance(uFadeCamLocal,root);vUv=uv;`,
      )
      // ★ 2026-10-01 雾统一：颜色/深度几何与山影采样点统一施加 modelMatrix，
      // 保证父节点存在平移/旋转/缩放时，色遍、深度遍、雾世界坐标与山影采样点完全重合。
      .replace(
        'gl_Position=projectionMatrix*viewMatrix*vec4(world,1.0);',
        `vec4 referenceWorldPos=modelMatrix*vec4(world,1.0);
vMFWorld=referenceWorldPos.xyz;
${depth ? '' : 'vReferenceShadeWorld=(modelMatrix*vec4(root+vec3(0.0,3.0,0.0),1.0)).xyz;\n'}gl_Position=projectionMatrix*viewMatrix*referenceWorldPos;
#include <logdepthbuf_vertex>`,
      )
  )
}

/** 无 renderer 上下文的中性雾组键（恒 uMFEnabled=0，不冒充任一 gl 的配置） */
const NEUTRAL_FOG_RENDERER = {}

export function compileReferenceCardShader(
  shader: { uniforms: Uniforms; vertexShader: string; fragmentShader: string },
  values: object,
  depth = false,
  mfSunUniforms?: MountainFogViewportSunUniforms,
  renderer?: object,
): void {
  Object.assign(
    shader.uniforms,
    depth ? stripHostFarShadowUniforms(values as Record<string, unknown>) : values,
  )
  // 雾统一（用户口径「不要做双线」）：外环卡的雾 = 场景山体雾——
  // 场景配置组（雾色/密度/起点/上限/高度衰减/总门）直连全局单例
  // （SeedthreeFog publishMountainFog 发布即全局生效，本卡零参数副本）；太阳三件套
  // 为材质私有（onBeforeRender 按环境帧更新，门语义与场景 viewport 槽一致）。
  // 由此环境全局「雾感/起点/上限/雾色/高度衰减/日光染色」对卡片与全场景一体生效。
  Object.assign(
    shader.uniforms,
    getMountainFogUniforms(renderer ?? NEUTRAL_FOG_RENDERER),
    mfSunUniforms ?? createMountainFogSunUniforms(),
  )
  shader.vertexShader = vertex(depth)
  const hostShadowDecl = depth ? '' : `varying vec3 vReferenceShadeWorld;\n${HOST_FAR_SHADOW_PARS}\n`
  const hostShadowBranch = depth
    ? ''
    : '  if(uHostFarShadowParams.x>.5) return hostFarShadowVisibility(vReferenceShadeWorld,0.0);\n'
  const legacySamplePos = depth ? 'p' : 'vReferenceShadeWorld'
  const host = /* glsl */ `
#include <common>
#include <packing>
#include <logdepthbuf_pars_fragment>
${FILTER_PARS}
${MOUNTAIN_FOG_FRAGMENT_PARS}
${hostShadowDecl}uniform vec3 uSun;
uniform vec3 uSunColor;
uniform float uSunIntensity;
uniform float uVolume;
uniform float uOcclusion;
uniform float uTransmission;
uniform float uShadows;
uniform sampler2D uSunVisMap;
uniform mat4 uSunVisMatrix;
uniform vec4 uSunVisParams;
varying vec3 vReferenceGroundNormal;
vec3 groundN(vec2 p){return normalize(vReferenceGroundNormal);}
float mountainShadow(vec3 p){
  if(uShadows<.5) return 1.0;
${hostShadowBranch}  if(uSunVisParams.x<.5) return 1.0;
  vec4 projected=uSunVisMatrix*vec4(${legacySamplePos},1.0);
  vec3 coord=projected.xyz/projected.w;
  if(any(lessThan(coord,vec3(0))) || any(greaterThan(coord,vec3(1))))return 1.0;
  float stored=unpackRGBAToDepth(texture2D(uSunVisMap,coord.xy));
  return clamp((stored+uSunVisParams.y-coord.z)/${SUN_VIS_SOFTNESS.toFixed(4)}+.5,0.0,1.0);
}
`
  // 参考强度 1、白色太阳时，这一扩展与示例 forestLight 完全相同；关太阳仍留环境项。
  const light = REFERENCE_FOREST_LIGHT_GLSL.replace(
    'direct*vis*slope',
    'direct*vis*slope*uSunIntensity*uSunColor',
  )
    .replace('vec3(.58,.7,.3)*back', 'vec3(.58,.7,.3)*back*uSunIntensity*uSunColor')
    .replace(')*.10;', ')*.10*(uTransmission/.15);')
  shader.fragmentShader = host + light + REFERENCE_CARD_FRAGMENT
  shader.fragmentShader = shader.fragmentShader.replace('if(texel.a<.46)discard;', FILTER)
  shader.fragmentShader = shader.fragmentShader.replace(
    'vec3 macro=groundN(vRoot.xz);',
    `
if(uVolume!=1.0)n=normalize(mix(vec3(0,1,0),n,uVolume));
vec3 macro=groundN(vRoot.xz);`,
  )
  shader.fragmentShader = shader.fragmentShader.replace(
    'clamp(na.a,.38,1.0),visible',
    '(uOcclusion==.4 ? clamp(na.a,.38,1.0) : clamp(mix(1.0,na.a,uOcclusion/.4),0.0,1.0)),visible',
  )
  if (depth) {
    const start = shader.fragmentShader.indexOf(' vec4 na=')
    shader.fragmentShader =
      shader.fragmentShader.slice(0, start) +
      `
#include <logdepthbuf_fragment>
gl_FragColor=packDepthToRGBA(gl_FragCoord.z);
}`
  } else {
    // 雾统一：摘除示例 atmosphere 调用（配方文件为示例预览页共用，
    // 此处只在正式编译期剥离），改在输出前按场景统一注入块合成山体雾——
    // 修改 outgoingLight（线性空间、tone mapping 之前），与全场景同一公式同一 uniform。
    shader.fragmentShader = shader.fragmentShader
      .replace('color=atmosphere(color,vWorld);', '')
      .replace(
        'gl_FragColor=vec4(color,1.0);',
        `vec3 outgoingLight=color;
${MOUNTAIN_FOG_FRAGMENT_INJECT}
#include <logdepthbuf_fragment>
gl_FragColor=vec4(outgoingLight,1.0);`,
      )
  }
}
