import { isGpuInvalidating } from '../../rendering/resourceOwners/gpu-asset-owner'
import * as THREE from 'three'
import {
  FAR_CARD_VOLUME_GLSL,
  FAR_CARD_LIGHT_DEFAULTS,
  BALANCED_VERTEX_PARS,
  OUTGOING_LINE,
  applyViewportUniforms,
  refreshFarCardSunVisibilityUniforms,
  snapshotFarCardViewport,
  type FarCardViewportContext,
  type FarCardVolumeParams,
} from '../far-cards/material'
import { FAR_CARD_VOLUME_CONSTANTS } from '../far-cards/layout'
import {
  activeTerrainSunVisStyle,
  TERRAIN_SUN_OCCLUSION_DEFAULTS,
  TERRAIN_SUN_VIS_STYLE_NEUTRAL,
} from '../far-cards/terrain-sun-occlusion'
import {
  HOST_FAR_SHADOW_PARS,
  createHostFarShadowUniforms,
  refreshHostFarShadowUniforms,
  stripHostFarShadowUniforms,
  type HostFarShadowUniforms,
} from '../far-cards/host-far-shadow'
// 灯光批 B 流（太阳拆锚）：环境模式太阳权威 = 环境配置直连（三态解析纯函数）；
// 消费侧按帧从 store 快照取 env（zustand vanilla 用法，仓内既有先例）。
// 【过渡】旧三态帧（步 3 迁移到 environment-light-frame 新合同后删，RET-05）
import { treeCardDrawSun } from '../cover-sun'
import { getSceneEnvironment } from '../../environment/registry'
import { canopyViewWeights, canopyGrid } from './layout'
import type { CanopySunFrame, OuterRingCardAsset, OuterRingAppearance } from './types'
import { compileReferenceCardShader, referenceCardUniforms } from './reference-shader'
import {
  createMountainFogSunUniforms,
  type MountainFogViewportSunUniforms,
} from '../../components/mountain-fog'

/** 类型转发（streamer 只需 canopy/material 一个入口） */
export type { OuterRingCardAsset, OuterRingAppearance, CanopySunFrame } from './types'

/**
 * 最远环参考树卡材质：reference-forest-grass.html 的深灰绿叶色与冷暖受光。
 *
 * 参考资产直接执行 HTML 的单卡、24 视角选择与着色公式；太阳/雾由统一环境消费。
 * 旧缓存/非参考调用保留原交叉面兼容分支。
 * - `uVariation`：与参考页同式的位置色差，0 关闭；
 * - `uDensity` / `uCrownScale`：稳定整树抽样、以树根为锚缩放；
 * - `uShadows`：区域山体深度遮挡直射，并同步标准场景影图中的树下投影；
 * - `uVolume`：树冠体积法线贡献倍率（0 = 纯细节法线；1 = 均衡档默认）；
 * - `uOcclusion`：冠内遮蔽（AO 只乘环境项，不乘太阳直射、不乘雾）；
 * - `uTransmission`：叶片背光透光（随有效主光实时变化，不烘焙、不重烘树形）。
 *
 * 纹理共享、材质每桶/每视口私有；uniform 探测键 `canopyUniforms` 与旧卡
 * `farCardUniforms`/`balancedViewMix` 完全隔离（交接文档 §三.B「不复用旧材质可变 uniform」）。
 */

export const CANOPY_MAT_PROGRAM_KEY = 's3canopy-reference-v4'

/** 图集单元采样内缩：横纵各取 1 texel（fine 图集为 2304×1536，不能共用横向值）。 */
export function canopyUnitPad(asset: OuterRingCardAsset): [number, number] {
  const grid = canopyGrid(asset.descriptor.quality)
  const unit = Math.max(1, asset.descriptor.captureResolution)
  return [1 / (grid.azimuth * unit), 1 / (grid.elevation * unit)]
}

/** 视图下标 → 图集单元采样矩形（内缩 pad） */
export function canopySampleUvRect(
  asset: OuterRingCardAsset,
  viewIndex: number,
): [number, number, number, number] {
  const views = asset.views
  const i = Math.max(0, Math.min(viewIndex, views.length - 1))
  const r = views[i]?.uvRect ?? [0, 0, 1, 1]
  const [padX, padY] = canopyUnitPad(asset)
  return [r[0] + padX, r[1] + padY, r[2] - padX, r[3] - padY]
}

/** CPU 侧三视图混合解析（与 GLSL 注入同源的权重单一来源） */
export function resolveCanopyViewMix(
  asset: OuterRingCardAsset,
  dir: readonly [number, number, number],
): { indices: [number, number, number]; weights: [number, number, number] } {
  const ws = canopyViewWeights(asset.descriptor.quality, dir).slice(0, 3)
  const first = ws[0] ?? { view: 0, weight: 1 }
  const indices: [number, number, number] = [first.view, first.view, first.view]
  const weights: [number, number, number] = [first.weight, 0, 0]
  for (let i = 1; i < 3; i++) {
    const w = ws[i]
    indices[i] = w ? w.view : first.view
    weights[i] = w ? w.weight : 0
  }
  return { indices, weights }
}

function canopyCaptureCos(
  asset: OuterRingCardAsset,
  mix: ReturnType<typeof resolveCanopyViewMix>,
): number {
  return mix.indices.reduce((sum, index, i) => {
    const y = asset.views[index]?.direction[1] ?? 0
    return sum + Math.sqrt(Math.max(0, 1 - y * y)) * mix.weights[i]!
  }, 0)
}

/** appearance 默认值（= 共享 DEFAULT_SEEDTHREE_OUTER_RING_CONFIG.appearance 数值面） */
export const CANOPY_APPEARANCE_DEFAULTS: OuterRingAppearance = {
  variation: 0.38,
  density: 1,
  crownScale: 1,
  shadows: true,
  volume: 1,
  occlusion: 0.4,
  transmission: 0.15,
}

/**
 * 旧绕树根俯仰 billboard 曾因稀疏回退。本次主面改为参考页的树冠中心锚点：
 * 捕获图已经含俯视，主面朝完整观察方向，避免竖面二次压扁冠形；侧面继续竖直
 * 交叉支撑，槽位及根锚不变。捕获角与观察角之差只修正树根的屏幕投影位置。
 */
const CANOPY_VERTEX_PARS = /* glsl */ `
varying float vCanopyRootDist;
varying float vCanopyRank;
varying float vCanopyVariant;
varying vec3 vCanopyShadeWorld;
uniform float uCardYaw;
uniform float uCrownScale;
uniform vec3 uFadeCamLocal;
uniform float uCaptureCos;
`

const CANOPY_VERTEX_BILLBOARD = /* glsl */ `
  vFarCardLocalPos = position;
  vBalancedUv = uv;
  mat3 farCardInstN = mat3( 1.0 );
  vec3 farCardTreePos = vec3( 0.0 );
  #ifdef USE_INSTANCING
    farCardInstN = mat3( normalize( instanceMatrix[ 0 ].xyz ), normalize( instanceMatrix[ 1 ].xyz ), normalize( instanceMatrix[ 2 ].xyz ) );
    farCardTreePos = instanceMatrix[ 3 ].xyz;
  #endif
  // 位置 hash 同时供正面/侧面/阴影 pass 使用；调密度不会移动树或只留半张树卡。
  vCanopyRank = fract( sin( farCardTreePos.x * 17.31 + farCardTreePos.z * 11.28 ) * 4134.53 );
  vCanopyVariant = fract( sin( farCardTreePos.x * 7.31 + farCardTreePos.z * 19.58 ) * 3194.19 );
  transformed *= uCrownScale;
  float canopySlotScale = 1.0;
  #ifdef USE_INSTANCING
    canopySlotScale = length( instanceMatrix[ 1 ].xyz );
  #endif
  vec3 canopyShadeLocal = farCardTreePos + vec3( 0.0, uCanopyRadius * 0.4 * uCrownScale * canopySlotScale, 0.0 );
  vCanopyShadeWorld = ( modelMatrix * vec4( canopyShadeLocal, 1.0 ) ).xyz;
  vFarCardRot = mat3( modelMatrix ) * farCardInstN;
  vBalancedViewDirObj = normalize( transpose( farCardInstN ) * ( uCamLocal - farCardTreePos ) );
  vec3 farCardToCam = uCamLocal - farCardTreePos;
  vec3 canopyToCamera = normalize( farCardToCam );
  farCardToCam.y = 0.0;
  float farCardHoriz = length( farCardToCam );
  if ( farCardHoriz > 1e-4 ) {
    vec2 farCardDir = farCardToCam.xz / farCardHoriz;
    float farCardYawSlot = atan( -farCardInstN[ 0 ].z, farCardInstN[ 0 ].x );
    float farCardYawTarget = atan( farCardDir.x, farCardDir.y ) - uCardYaw;
    float farCardYaw = farCardYawTarget - farCardYawSlot;
    float farCardC = cos( farCardYaw );
    float farCardS = sin( farCardYaw );
    transformed.xz = vec2(
      transformed.x * farCardC + transformed.z * farCardS,
      -transformed.x * farCardS + transformed.z * farCardC
    );
  }
  if ( abs( uCardYaw ) < 1e-4 ) {
    vec3 canopyRight = cross( vec3( 0.0, 1.0, 0.0 ), canopyToCamera );
    canopyRight = length( canopyRight ) > 1e-4 ? normalize( canopyRight ) : vec3( 1.0, 0.0, 0.0 );
    vec3 canopyUp = normalize( cross( canopyToCamera, canopyRight ) );
    float canopyCenterHeight = uCanopyCenterLocal.y * uCrownScale;
    float canopyAnchorFix = canopyCenterHeight * ( uCaptureCos - length( canopyToCamera.xz ) );
    vec3 canopyOffset = vec3( 0.0, canopyCenterHeight, 0.0 )
      + canopyUp * canopyAnchorFix
      + canopyRight * position.x * uCrownScale
      + canopyUp * ( position.y - uCanopyCenterLocal.y ) * uCrownScale;
    transformed = transpose( farCardInstN ) * canopyOffset;
  }
  vCanopyRootDist = length( vec2( uFadeCamLocal.x - farCardTreePos.x, uFadeCamLocal.z - farCardTreePos.z ) );
  #ifdef FAR_CARD_INSTANCE_TINT
    vFarCardTint = aInstanceTint;
  #endif
`

const CANOPY_DEPTH_FRAGMENT_PARS = /* glsl */ `
uniform sampler2D uAlbedoAtlas;
uniform sampler2D uNormalAoAtlas;
uniform vec4 uViewRects[ 3 ];
uniform vec3 uViewWeights;
uniform vec3 uCanopyCenterLocal;
uniform float uCanopyRadius;
uniform float uUpBias;
uniform vec3 uAmbientColor;
uniform vec3 uSunColor;
uniform float uSunIntensity;
uniform vec3 uSunDirection;
uniform float uVariation;
uniform float uDensity;
uniform float uVariantIndex;
uniform float uVariantCount;
uniform float uShadows;
uniform sampler2D uSunVisMap;
uniform mat4 uSunVisMatrix;
uniform vec4 uSunVisParams;
// ★ S3 山影三视觉参数 uniform 化（窄带/保底/滤波半径；初值 = 中性缺省，运行时经
// registerTerrainSunVisStyle 按配置逐帧赋值——调参不重编译，不进 cacheKey）
uniform float uCanopySunVisBand;
uniform float uCanopySunVisFloor;
uniform float uCanopySunVisFilterRadius;
uniform float uVolume;
uniform float uOcclusion;
uniform float uTransmission;
uniform float uFadeStart;
uniform float uFadeEnd;
varying vec2 vBalancedUv;
varying float vCanopyRootDist;
varying float vCanopyRank;
varying float vCanopyVariant;
varying vec3 vCanopyShadeWorld;
varying vec3 vBalancedViewDirObj;
varying vec3 vFarCardLocalPos;
varying mat3 vFarCardRot;
#ifdef FAR_CARD_INSTANCE_TINT
varying vec3 vFarCardTint;
#endif
`

const CANOPY_FRAGMENT_PARS = /* glsl */ `
${CANOPY_DEPTH_FRAGMENT_PARS}
${HOST_FAR_SHADOW_PARS}
float canopyTerrainVisibility() {
  if ( uShadows < 0.5 ) return 1.0;
  if ( uHostFarShadowParams.x > 0.5 ) return hostFarShadowVisibility( vCanopyShadeWorld, uCanopySunVisFloor );
  if ( uSunVisParams.x < 0.5 ) return 1.0;
  vec4 canopySuv = uSunVisMatrix * vec4( vCanopyShadeWorld, 1.0 );
  vec3 canopyUvZ = canopySuv.xyz / canopySuv.w;
  if ( any( lessThan( canopyUvZ, vec3( 0.0 ) ) ) || any( greaterThan( canopyUvZ, vec3( 1.0 ) ) ) ) return 1.0;
  // ★ 2026-10-02 B1/S5：软影= shadow-map UV 空间对**窄带单点比较结果取 max**
  // （中心 1 次 + 邻域）——未遮挡点完整可见；S3 取舍：窄影带收缩/漏光待 GL 复验。
  // 保底为艺术参数（55% 缺省）。
  // ★ S3 uniform 化：固定 ±2 常量边界循环 + 半径门控 continue（WebGL1 安全，
  // radius 1→仅中心、3→±1、5→±2），窄带/保底/半径均走 uniform，调参零重编译。
  vec2 canopyVisTexel = vec2( 1.0 ) / vec2( textureSize( uSunVisMap, 0 ) );
  float canopyVis = clamp( ( unpackRGBAToDepth( texture2D( uSunVisMap, canopyUvZ.xy ) ) + uSunVisParams.y - canopyUvZ.z ) / uCanopySunVisBand + 0.5, 0.0, 1.0 );
  for ( int visDy = -2; visDy <= 2; visDy ++ )
  for ( int visDx = -2; visDx <= 2; visDx ++ ) {
    if ( abs( float( visDx ) ) > uCanopySunVisFilterRadius * 0.5 || abs( float( visDy ) ) > uCanopySunVisFilterRadius * 0.5 ) continue;
    if ( visDx == 0 && visDy == 0 ) continue;
    float canopyVisStored = unpackRGBAToDepth( texture2D( uSunVisMap, canopyUvZ.xy + vec2( float( visDx ), float( visDy ) ) * canopyVisTexel ) );
    canopyVis = max( canopyVis, clamp( ( canopyVisStored + uSunVisParams.y - canopyUvZ.z ) / uCanopySunVisBand + 0.5, 0.0, 1.0 ) );
  }
  return max( uCanopySunVisFloor, canopyVis );
}
`

/** 片元注入①：替换 `#include <map_fragment>`（三视图预乘混合 albedo/alpha） */
const CANOPY_MAP_INJECT = /* glsl */ `
  if ( vCanopyRank >= uDensity ) discard;
  if ( floor( vCanopyVariant * uVariantCount ) != uVariantIndex ) discard;
  vec4 canopyPremul = vec4( 0.0 );
  vec3 canopyNao = vec3( 0.0 );
  float canopyAoSum = 0.0;
  for ( int i = 0; i < 3; i ++ ) {
    vec2 canopyUv = mix( uViewRects[ i ].xy, uViewRects[ i ].zw, vBalancedUv );
    vec4 canopySample = texture2D( uAlbedoAtlas, canopyUv );
    vec4 canopyNa = texture2D( uNormalAoAtlas, canopyUv );
    float canopyW = i == 0 ? uViewWeights.x : ( i == 1 ? uViewWeights.y : uViewWeights.z );
    canopyPremul += vec4( canopySample.rgb * canopySample.a, canopySample.a ) * canopyW;
    // 法线/AO 跟随同一可见覆盖率混合，透明单元不能贡献黑色法线或压低冠内 AO。
    canopyNao += ( canopyNa.rgb * 2.0 - 1.0 ) * canopySample.a * canopyW;
    canopyAoSum += canopyNa.a * canopySample.a * canopyW;
  }
  // P2-4 超远淡出：树根水平距离过有效起点后 alpha 衰减（起点内=1、终点外=0 整卡 discard）；
  // 走内建 alphaTest/depthWrite 链，无透明排序问题。
  float canopyFade = smoothstep( uFadeStart, uFadeEnd, vCanopyRootDist );
  float canopyAlpha = canopyPremul.a * ( 1.0 - canopyFade );
  // 叶色按未淡出的原始 alpha 解预乘；淡出只改覆盖率，避免叶色随 alpha 下降而过曝。
  vec3 canopyAlbedo = canopyPremul.a > 1e-4 ? canopyPremul.rgb / canopyPremul.a : vec3( 0.0 );
  // 中性白橡叶色按参考页协调为深灰绿；保留纹理亮暗，避免整冠纯绿色。
  float canopyLuma = dot( canopyAlbedo, vec3( 0.2126, 0.7152, 0.0722 ) );
  canopyAlbedo = mix( canopyAlbedo, canopyLuma * vec3( 0.68, 0.85, 0.70 ), 0.48 )
    * vec3( 0.78, 0.77, 0.92 );
  diffuseColor.rgb *= canopyAlbedo;
  diffuseColor.a *= canopyAlpha;
`

/** 片元受光：参考页 forestLight；AO 仅乘环境，真实阴影仅乘太阳直射。 */
const CANOPY_FRAGMENT_INJECT = /* glsl */ `
  vec3 canopyNdetail = length( canopyNao ) > 1e-4 ? normalize( canopyNao ) : vec3( 0.0, 1.0, 0.0 );
  vec3 canopyNVolume = farCardVolumeNormal( vFarCardLocalPos, uCanopyCenterLocal, uCanopyRadius, uUpBias );
  vec3 canopyNLocal = normalize( uVolume * canopyNVolume + CANOPY_DETAIL_STRENGTH * canopyNdetail );
  vec3 canopyNWorld = normalize( vFarCardRot * canopyNLocal );
  float canopyAo = mix( 1.0, clamp( canopyAoSum / max( canopyPremul.a, 1e-4 ), 0.38, 1.0 ), uOcclusion );
  vec3 canopySunDir = normalize( uSunDirection );
  float canopyMacro = max( dot( canopyNWorld, canopySunDir ), 0.0 );
  float canopyMicro = max( dot( canopyNWorld, canopySunDir ), 0.0 );
  float canopyBack = max( dot( canopyNWorld, -canopySunDir ), 0.0 );
  // 双竖卡的颜色/投影相机各自 billboard，不能拿纸片自影压黑树冠。
  // 受影复用现有区域山体深度；树卡继续向标准场景影图投射真实地面树影。
  float canopyVisibility = canopyTerrainVisibility();
  vec3 canopyAmbient = vec3( 0.14, 0.21, 0.22 ) * canopyAo;
  vec3 canopyDaylight = vec3( 1.85, 1.74, 1.40 ) * uSunColor
    * uSunIntensity * canopyMicro * canopyVisibility * ( 0.76 + 0.24 * canopyMacro );
  vec3 canopyBacklight = vec3( 0.58, 0.70, 0.30 ) * uSunColor
    * uSunIntensity * canopyBack * canopyBack * uTransmission * ( 0.10 / 0.15 );
  vec3 canopyLight = canopyAmbient + canopyDaylight + canopyBacklight;
  // 位置为稳定身份，两张交叉卡和所有视口看到同一棵树的相同色调。
  vec3 canopyTint = vec3( 1.0 + ( vCanopyRank - 0.5 ) * uVariation * 0.65 );
  vec3 outgoingLight = diffuseColor.rgb * canopyTint * canopyLight;
`

export interface CanopyMaterialOptions {
  volume?: FarCardVolumeParams
  instanceTint?: boolean
  viewDirection?: [number, number, number]
  appearance?: OuterRingAppearance
  /**
   * 双交叉：本卡相对 front 卡的绕 Y 交叉角（rad；front=0、side=π/2）。
   * billboard 注入把卡转到「相机方向 − 该角」——两张卡保持正交、任意水平方向
   * 总有一张接近正对视线；视图混合按卡局部观察方向独立解析（per-view dirView）。
   */
  cardYaw?: number
}

/** canopy 材质 uniform 全集（`canopyUniforms` 探测键；外观热更新目标） */
export interface CanopyUniforms extends HostFarShadowUniforms {
  uCanopyCenterLocal: { value: THREE.Vector3 }
  uCanopyRadius: { value: number }
  uUpBias: { value: number }
  uAmbientColor: { value: THREE.Color }
  uSunColor: { value: THREE.Color }
  uSunIntensity: { value: number }
  uSunDirection: { value: THREE.Vector3 }
  uAlbedoAtlas: { value: THREE.Texture | null }
  uNormalAoAtlas: { value: THREE.Texture | null }
  uCamLocal: { value: THREE.Vector3 }
  uFadeCamLocal: { value: THREE.Vector3 }
  uCaptureCos: { value: number }
  uViewRects: { value: THREE.Vector4[] }
  uViewWeights: { value: THREE.Vector3 }
  uVariation: { value: number }
  uDensity: { value: number }
  uVariantIndex: { value: number }
  uVariantCount: { value: number }
  uCrownScale: { value: number }
  uShadows: { value: number }
  uSunVisMap: { value: THREE.Texture | null }
  uSunVisMatrix: { value: THREE.Matrix4 }
  uSunVisParams: { value: THREE.Vector4 }
  /** S3 山影保底（最暗保留直射当量；初值 = 中性缺省，onBeforeRender 从注册表刷） */
  uCanopySunVisFloor: { value: number }
  /** S3 山影窄带单点比较带宽（归一化深度；同上） */
  uCanopySunVisBand: { value: number }
  /** S3 山影 UV 邻域滤波半径（texel 数，1/3/5；同上） */
  uCanopySunVisFilterRadius: { value: number }
  uVolume: { value: number }
  uOcclusion: { value: number }
  uTransmission: { value: number }
  uFadeStart: { value: number }
  uFadeEnd: { value: number }
  uFadeGrain: { value: number }
  uCardYaw: { value: number }
}

/** 创建外环卡材质（视口私有；桶每实例写入 aInstanceTint 后 define 打开） */
export function createOuterRingMaterial(
  asset: OuterRingCardAsset,
  viewportContext: FarCardViewportContext,
  opts: CanopyMaterialOptions = {},
): THREE.MeshLambertMaterial {
  const volume: FarCardVolumeParams = opts.volume ?? {
    canopyCenterLocal: [0, 0, 0],
    canopyRadius: 1,
    upBias: FAR_CARD_VOLUME_CONSTANTS.upBias,
  }
  const useTint = opts.instanceTint !== false
  const appearance = { ...CANOPY_APPEARANCE_DEFAULTS, ...(opts.appearance ?? {}) }
  const cardYaw = opts.cardYaw ?? 0
  const albedoAtlas = asset.textures[0] ?? null
  const normalAoAtlas = asset.textures[1] ?? null
  const mix = resolveCanopyViewMix(asset, opts.viewDirection ?? [0, 0, 1])
  const detailStrength = FAR_CARD_VOLUME_CONSTANTS.detailStrength

  // Lambert 提供 three 正式的灯光/影图上传链；最终受光由参考公式一次计算。
  const material = new THREE.MeshLambertMaterial({
    map: albedoAtlas,
    transparent: false,
    alphaTest: asset.descriptor.alphaCutoff,
    alphaToCoverage: true,
    side: THREE.DoubleSide,
    depthWrite: true,
    color: 0xffffff,
    fog: true,
  })
  if (asset.reference) {
    material.alphaToCoverage = false
    material.toneMapped = false
    material.userData.canopyReferenceRecipe = true
  }
  if (useTint) material.defines = { ...(material.defines ?? {}), FAR_CARD_INSTANCE_TINT: '' }
  // 程序键只承载结构位（AC-5.9：调参只写 uniform 不重编译）；「实际影响烘焙的环境指纹」
  // 在烘焙缓存键上（terrain-sun-occlusion 的 bakeEnvKey——太阳/山影维度变化只失效受影响
  // 烘焙），材质可变环境参数按 gl 私有逐帧写 uniform（onBeforeRender 读本 gl 结果）。
  material.customProgramCacheKey = () =>
    `${CANOPY_MAT_PROGRAM_KEY}|reference=${asset.reference ? 1 : 0}|tint=${useTint ? 1 : 0}|detail=${detailStrength.toFixed(4)}`

  const uViewRects: THREE.Vector4[] = mix.indices.map(
    i => new THREE.Vector4(...canopySampleUvRect(asset, i)),
  )
  const uniforms: CanopyUniforms = {
    uCanopyCenterLocal: { value: new THREE.Vector3(...volume.canopyCenterLocal) },
    uCanopyRadius: { value: Math.max(volume.canopyRadius, 1e-6) },
    uUpBias: { value: volume.upBias ?? FAR_CARD_VOLUME_CONSTANTS.upBias },
    uAmbientColor: { value: new THREE.Color(...FAR_CARD_LIGHT_DEFAULTS.ambientColor) },
    uSunColor: { value: new THREE.Color(...FAR_CARD_LIGHT_DEFAULTS.sunColor) },
    uSunIntensity: { value: FAR_CARD_LIGHT_DEFAULTS.sunIntensity },
    uSunDirection: { value: new THREE.Vector3(...FAR_CARD_LIGHT_DEFAULTS.sunDirection) },
    uAlbedoAtlas: { value: albedoAtlas },
    uNormalAoAtlas: { value: normalAoAtlas },
    uCamLocal: { value: new THREE.Vector3(...(viewportContext.cameraPosition ?? [0, 0, 1])) },
    uFadeCamLocal: { value: new THREE.Vector3() },
    uCaptureCos: { value: canopyCaptureCos(asset, mix) },
    uViewRects: { value: uViewRects },
    uViewWeights: { value: new THREE.Vector3(...mix.weights) },
    uVariation: { value: appearance.variation },
    uDensity: { value: appearance.density },
    uVariantIndex: { value: 0 },
    uVariantCount: { value: 1 },
    uCrownScale: { value: appearance.crownScale },
    uShadows: { value: appearance.shadows ? 1 : 0 },
    uSunVisMap: { value: albedoAtlas },
    uSunVisMatrix: { value: new THREE.Matrix4() },
    uSunVisParams: { value: new THREE.Vector4(0, TERRAIN_SUN_OCCLUSION_DEFAULTS.bias, 0, 1) },
    // S3：三视觉参数初值 = 中性缺省（与改前编译常量同值，视觉零变化）
    uCanopySunVisFloor: { value: TERRAIN_SUN_VIS_STYLE_NEUTRAL.floor },
    uCanopySunVisBand: { value: TERRAIN_SUN_VIS_STYLE_NEUTRAL.softness },
    uCanopySunVisFilterRadius: { value: TERRAIN_SUN_VIS_STYLE_NEUTRAL.filterRadius },
    uVolume: { value: appearance.volume },
    uOcclusion: { value: appearance.occlusion },
    uTransmission: { value: appearance.transmission },
    // 淡出默认关闭：起点远超任何实际树距 → smoothstep 恒 0 → alpha 不衰减
    uFadeStart: { value: CANOPY_FADE_OFF_START },
    uFadeEnd: { value: CANOPY_FADE_OFF_START * 1.1 },
    // 碎化溶解颗粒密度（散列频率；仅参考 shader 声明消费，非 reference 材质惰性携带）
    uFadeGrain: { value: CANOPY_FADE_GRAIN_DEFAULT },
    // 双交叉：本卡相对 front 的绕 Y 交叉角（billboard 朝向 = 相机方向 − 该角）
    uCardYaw: { value: cardYaw },
    ...createHostFarShadowUniforms(),
  }
  // 深度材质只替换观察相机，淡出仍须使用所属颜色视口的距离。
  uniforms.uFadeCamLocal = uniforms.uCamLocal
  if (asset.reference) Object.assign(uniforms, referenceCardUniforms(asset, uniforms))
  // 雾统一：材质私有染色太阳三件套（onBeforeRender 按环境帧更新）+
  // 场景雾适配器跳过标记（卡片雾由 compileReferenceCardShader 自包含接入全局
  // uniform 单例，适配器再注入会重复声明 vMFWorld）。
  const mfSunUniforms: MountainFogViewportSunUniforms | null = asset.reference
    ? createMountainFogSunUniforms()
    : null
  if (mfSunUniforms) {
    material.userData.mountainFogSunUniforms = mfSunUniforms
    material.userData.mountainFogHandled = true
  }
  const ctx = snapshotFarCardViewport(viewportContext)
  // CanopyUniforms 与 FarCardUniforms 同形但无 uTint——canopy（更远环）不在旧远环
  // tint/光照覆盖范围内（独立常量链），仅借用视口太阳写入，显式断言划清边界。
  applyViewportUniforms(uniforms as unknown as Parameters<typeof applyViewportUniforms>[0], ctx)

  // 取本格已注册环境，或独立宿主传给当前覆盖的太阳。关闭时清零直射。
  let contextSun = ctx.sunDirection != null
  material.onBeforeRender = (renderer, _scene, _camera, _geometry, object) => {
    refreshHostFarShadowUniforms(uniforms, renderer)
    refreshFarCardSunVisibilityUniforms(
      uniforms as unknown as Parameters<typeof refreshFarCardSunVisibilityUniforms>[0],
      renderer,
    )
    // S3 山影三视觉参数热应用（注册表 → 材质 uniform；深度材质共享本 uniforms
    // 条目自动同步，不读 enabled——开关语义归 TerrainSunOcclusionDriver）
    const visStyle = activeTerrainSunVisStyle(renderer)
    uniforms.uCanopySunVisFloor.value = visStyle.floor
    uniforms.uCanopySunVisBand.value = visStyle.softness
    uniforms.uCanopySunVisFilterRadius.value = visStyle.filterRadius
    const envState = getSceneEnvironment(renderer)
    const config = envState?.resolved?.config ?? null
    const envSun = treeCardDrawSun(renderer, object, envState)
    // 雾统一：卡片雾已并入场景山体雾（compileReferenceCardShader 直连
    // 全局 uniform 单例，此处的 uReferenceFog 双线已删）。仅剩染色太阳三件套按环境帧
    // 更新——门语义与场景 viewport 槽一致：mountain∧sunTint∧有效环境太阳 ⇒ gate=1。
    if (asset.reference) {
      const mfSun = material.userData.mountainFogSunUniforms as
        MountainFogViewportSunUniforms | undefined
      if (mfSun) {
        // 门三条件与场景 viewport 槽完全一致：mountain ∧ sunTint.enabled ∧ 有效环境太阳
        // （复审 只判「有太阳」会在 sunTint 关闭时卡片染色而场景不染，复辟双线）
        // 门三条件（新合同）：环境总开关 ∧ 氛围门 ∧ mountain ∧ sunTint ∧ 有效环境太阳
        const atmosphere = config?.atmosphere
        const tintAllowed =
          config?.enabled === true &&
          atmosphere?.enabled === true &&
          atmosphere?.fog.enabled === true &&
          atmosphere?.fog.mode === 'mountain' &&
          atmosphere?.fog.mountain.sunTint.enabled
        const envSunForTint = envSun
        mfSun.uMFSunTintGate.value = tintAllowed && envSunForTint ? 1 : 0
        if (envSunForTint) {
          mfSun.uMFSunDir.value.set(
            envSunForTint.direction[0],
            envSunForTint.direction[1],
            envSunForTint.direction[2],
          )
          mfSun.uMFSunColor.value.setRGB(
            envSunForTint.colorLinear[0],
            envSunForTint.colorLinear[1],
            envSunForTint.colorLinear[2],
          )
        }
      }
    }
    if (envSun) {
      uniforms.uSunDirection.value.set(
        envSun.direction[0],
        envSun.direction[1],
        envSun.direction[2],
      )
      uniforms.uSunColor.value.setRGB(
        envSun.colorLinear[0],
        envSun.colorLinear[1],
        envSun.colorLinear[2],
      )
      uniforms.uSunIntensity.value = normalizeCanopySunIntensity(envSun.intensity)
    } else {
      uniforms.uSunIntensity.value = 0 // 显式无太阳（保留环境项）
    }
  }
  material.userData.canopyHasContextSun = () => contextSun
  material.userData.canopySetContextSun = (v: boolean) => {
    contextSun = v
  }

  material.onBeforeCompile = (shader, renderer) => {
    refreshHostFarShadowUniforms(uniforms, renderer)
    if (asset.reference) {
      compileReferenceCardShader(shader, uniforms, false, mfSunUniforms ?? undefined, renderer)
      material.userData.canopyShader = shader
      return
    }
    Object.assign(shader.uniforms, uniforms)
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>\n${FAR_CARD_VOLUME_GLSL}\n${BALANCED_VERTEX_PARS}
${CANOPY_VERTEX_PARS}`,
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
${CANOPY_VERTEX_BILLBOARD}`,
      )
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>\n#include <packing>\n${FAR_CARD_VOLUME_GLSL}\n${CANOPY_FRAGMENT_PARS}`,
      )
      .replace('#include <map_fragment>', CANOPY_MAP_INJECT)
      .replace(
        '#include <shadowmap_pars_fragment>',
        '#include <shadowmap_pars_fragment>\n#include <shadowmask_pars_fragment>',
      )
      .replace('#include <lights_lambert_fragment>', '')
      .replace('#include <lights_fragment_begin>', '')
      .replace('#include <lights_fragment_maps>', '')
      .replace('#include <lights_fragment_end>', '')
      .replace(
        'vec3 outgoingLight = reflectedLight.directDiffuse + reflectedLight.indirectDiffuse + totalEmissiveRadiance;',
        CANOPY_FRAGMENT_INJECT,
      )
      .replace(OUTGOING_LINE, CANOPY_FRAGMENT_INJECT)
      .replace(/CANOPY_DETAIL_STRENGTH/g, detailStrength.toFixed(4))
    shader.vertexShader = shader.vertexShader.replace(
      /CANOPY_DETAIL_STRENGTH/g,
      detailStrength.toFixed(4),
    )
    material.userData.canopyShader = shader
  }
  material.userData.canopyViewport = ctx
  material.userData.canopyUniforms = uniforms
  material.userData.canopyAsset = asset
  material.userData.canopyVolume = { ...volume }
  /** canopy 图集 AO 未预合成（法线/AO 图集 A 通道），运行时乘 uOcclusion 环境项 */
  material.userData.aoComposited = false
  material.userData.canopyViewMix = mix
  material.userData.formalShadowHandled = true
  return material
}

/** 外环卡视口更新：参考卡逐树在 GPU 选视图，旧资产保留三视图融合；只改 uniform。 */
export function updateOuterRingMaterialViewport(
  material: THREE.Material,
  asset: OuterRingCardAsset,
  viewportContext: FarCardViewportContext,
  dirTree: readonly [number, number, number],
): void {
  const ctx = snapshotFarCardViewport(viewportContext)
  material.userData.canopyViewport = ctx
  const uniforms = material.userData.canopyUniforms as
    | {
        uViewRects: { value: THREE.Vector4[] }
        uViewWeights: { value: THREE.Vector3 }
        uCamLocal: { value: THREE.Vector3 }
        uCaptureCos: { value: number }
      }
    | undefined
  if (!uniforms) return
  const mix = resolveCanopyViewMix(asset, dirTree)
  if (asset.reference) {
    if (ctx.cameraPosition) uniforms.uCamLocal.value.set(...ctx.cameraPosition)
    applyViewportUniforms(uniforms as unknown as Parameters<typeof applyViewportUniforms>[0], ctx)
    return
  }
  mix.indices.forEach((viewIndex, i) => {
    const rect = canopySampleUvRect(asset, viewIndex)
    uniforms.uViewRects.value[i]!.set(rect[0], rect[1], rect[2], rect[3])
  })
  uniforms.uViewWeights.value.set(...mix.weights)
  uniforms.uCaptureCos.value = canopyCaptureCos(asset, mix)
  if (ctx.cameraPosition) uniforms.uCamLocal.value.set(...ctx.cameraPosition)
  applyViewportUniforms(uniforms as unknown as Parameters<typeof applyViewportUniforms>[0], ctx)
  material.userData.canopyViewMix = mix
}

/**
 * 外环太阳强度收口（对齐 forestLight 能量口径；用户「树卡颜色太亮」修复）：
 * 起场景方向光强度直通 uSunIntensity，外环简化着色无 PBR 能量守恒 → 过亮。
 * 归一口径：常态主光强度 1.5（PresentationLights directional 缺省）→ 1（即预览页
 * 公式的无强度因子形态），日出日落线性跟随，过强封顶 1.2 防增亮失控。
 */
export const CANOPY_SUN_REF_INTENSITY = 1.5
export const CANOPY_SUN_MAX_SCALE = 1.2

export function normalizeCanopySunIntensity(intensity: number): number {
  if (!(intensity > 0)) return 0
  return Math.min(intensity / CANOPY_SUN_REF_INTENSITY, CANOPY_SUN_MAX_SCALE)
}

/**
 * 显式太阳下发（每帧、视口私有）：renderer 解析的有效主光帧直写三 uniform，
 * 并把材质置为「显式太阳」模式（停用材质内场景遍历回退）。null = 场景无有效主光
 * → 强度 0（保留环境项，与旧卡「无太阳不全黑」同语义）。
 * 强度经 normalizeCanopySunIntensity 收口，不再直通场景强度。
 */
export function updateOuterRingMaterialSun(
  material: THREE.Material | THREE.Material[],
  sun: CanopySunFrame | null,
): void {
  const mats = Array.isArray(material) ? material : [material]
  for (const m of mats) {
    const uniforms = m.userData?.canopyUniforms as
      | {
          uSunDirection: { value: THREE.Vector3 }
          uSunColor: { value: THREE.Color }
          uSunIntensity: { value: number }
        }
      | undefined
    if (!uniforms) continue
    if (sun) {
      uniforms.uSunDirection.value.set(...sun.direction).normalize()
      uniforms.uSunColor.value.setRGB(sun.color[0], sun.color[1], sun.color[2])
      uniforms.uSunIntensity.value = normalizeCanopySunIntensity(sun.intensity)
    } else {
      uniforms.uSunIntensity.value = 0
    }
    const setCtx = m.userData?.canopySetContextSun as ((v: boolean) => void) | undefined
    setCtx?.(true)
  }
}

/** 外环卡外观热更新（不重烘、不换池、不重写实例行） */
export function updateOuterRingMaterialAppearance(
  material: THREE.Material | THREE.Material[],
  ap: OuterRingAppearance,
): void {
  const mats = Array.isArray(material) ? material : [material]
  for (const m of mats) {
    const uniforms = m.userData?.canopyUniforms as
      | {
          uVariation: { value: number }
          uDensity: { value: number }
          uCrownScale: { value: number }
          uShadows: { value: number }
          uVolume: { value: number }
          uOcclusion: { value: number }
          uTransmission: { value: number }
        }
      | undefined
    if (!uniforms) continue
    uniforms.uVariation.value = ap.variation
    uniforms.uDensity.value = ap.density ?? CANOPY_APPEARANCE_DEFAULTS.density
    uniforms.uCrownScale.value = ap.crownScale ?? CANOPY_APPEARANCE_DEFAULTS.crownScale
    uniforms.uShadows.value = ap.shadows === false ? 0 : 1
    uniforms.uVolume.value = ap.volume
    uniforms.uOcclusion.value = ap.occlusion
    uniforms.uTransmission.value = ap.transmission
    const syncShadowMeshes = m.userData?.canopySyncShadowMeshes as (() => void) | undefined
    syncShadowMeshes?.()
  }
}

/**
 * 为投影建立独立相机/视图 uniform；外观、密度和淡出共享颜色材质的值对象，热更新
 * 自动同步。阴影相机只写这份 uniform，不能改正在另一视口使用的颜色采样。
 */
export function createOuterRingDepthMaterial(
  colorMaterial: THREE.Material,
): THREE.MeshDepthMaterial {
  const original = colorMaterial.userData.canopyUniforms as CanopyUniforms
  const uniforms = {
    ...stripHostFarShadowUniforms(original as unknown as Record<string, unknown>),
    uCamLocal: { value: original.uCamLocal.value.clone() },
    uViewRects: { value: original.uViewRects.value.map(v => v.clone()) },
    uViewWeights: { value: original.uViewWeights.value.clone() },
    uCaptureCos: { value: original.uCaptureCos.value },
  } as CanopyUniforms
  const material = new THREE.MeshDepthMaterial({
    map: original.uAlbedoAtlas.value,
    alphaTest: colorMaterial.alphaTest,
    side: THREE.DoubleSide,
    depthPacking: THREE.RGBADepthPacking,
  })
  material.defines = { ...((colorMaterial as THREE.MeshLambertMaterial).defines ?? {}) }
  material.customProgramCacheKey = () =>
    `${CANOPY_MAT_PROGRAM_KEY}|depth|reference=${colorMaterial.userData.canopyReferenceRecipe ? 1 : 0}`
  material.onBeforeCompile = shader => {
    if (colorMaterial.userData.canopyReferenceRecipe) {
      compileReferenceCardShader(shader, uniforms, true)
      material.userData.canopyDepthShader = shader
      return
    }
    Object.assign(shader.uniforms, uniforms)
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>\n${BALANCED_VERTEX_PARS}\n${CANOPY_VERTEX_PARS}`,
      )
      .replace('#include <begin_vertex>', `#include <begin_vertex>\n${CANOPY_VERTEX_BILLBOARD}`)
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <packing>', `#include <packing>\n${CANOPY_DEPTH_FRAGMENT_PARS}`)
      .replace('#include <map_fragment>', CANOPY_MAP_INJECT)
    material.userData.canopyDepthShader = shader
  }
  material.userData.canopyUniforms = uniforms
  material.userData.formalShadowHandled = true
  return material
}

/**
 * 桶生成后安装。three 的阴影 pass 直接 renderBufferDirect，须在 onBeforeShadow
 * 中显式按影图相机选视图；颜色相机的参数不变。dispose 由颜色材质/mesh 共同兜底。
 */
export function attachOuterRingShadowMaterial(
  mesh: THREE.Mesh,
  asset: OuterRingCardAsset,
  viewportContext: OuterRingViewportContext,
): () => void {
  const previousDispose = mesh.userData.canopyShadowDispose as (() => void) | undefined
  previousDispose?.()
  const color = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material
  if (!color?.userData.canopyUniforms) return () => undefined
  const depth = createOuterRingDepthMaterial(color)
  const originalDepth = mesh.customDepthMaterial
  const originalBeforeShadow = mesh.onBeforeShadow
  const originalBeforeRender = mesh.onBeforeRender
  const originalCastShadow = mesh.castShadow
  const originalReceiveShadow = mesh.receiveShadow
  const u = color.userData.canopyUniforms as CanopyUniforms
  const oldSync = color.userData.canopySyncShadowMeshes as (() => void) | undefined
  const sync = () => {
    oldSync?.()
    mesh.castShadow = u.uShadows.value > 0.5
    mesh.receiveShadow = u.uShadows.value > 0.5
  }
  color.userData.canopySyncShadowMeshes = sync
  sync()
  mesh.customDepthMaterial = depth
  const cameraLocal = new THREE.Vector3()
  const center = new THREE.Vector3()
  const direction = new THREE.Vector3()
  const slot = new THREE.Matrix4()
  const onShadow: THREE.Object3D['onBeforeShadow'] = function (
    this: THREE.Object3D,
    renderer,
    object,
    camera,
    shadowCamera,
    geometry,
    shadowMaterial,
    group,
  ) {
    originalBeforeShadow.call(
      this,
      renderer,
      object,
      camera,
      shadowCamera,
      geometry,
      shadowMaterial,
      group,
    )
    shadowCamera.updateWorldMatrix(true, false)
    cameraLocal.setFromMatrixPosition(shadowCamera.matrixWorld)
    mesh.worldToLocal(cameraLocal)
    center.set(0, 0, 0)
    const im = mesh as THREE.InstancedMesh
    if (im.isInstancedMesh && im.count > 0) {
      im.getMatrixAt(0, slot)
      center.setFromMatrixPosition(slot)
    }
    direction.copy(cameraLocal).sub(center).normalize()
    // 两张交叉卡的图集局部系与颜色桶解析一致。
    const yaw = u.uCardYaw.value
    const c = Math.cos(-yaw),
      s = Math.sin(-yaw)
    const dirTree: [number, number, number] = [
      direction.x * c + direction.z * s,
      direction.y,
      -direction.x * s + direction.z * c,
    ]
    updateOuterRingMaterialViewport(
      depth,
      asset,
      {
        viewportId: viewportContext.viewportId,
        cameraPosition: [cameraLocal.x, cameraLocal.y, cameraLocal.z],
      },
      dirTree,
    )
  }
  mesh.onBeforeShadow = onShadow
  const onRender: THREE.Object3D['onBeforeRender'] = function (this: THREE.Object3D, ...args) {
    sync()
    originalBeforeRender.apply(this, args)
  }
  mesh.onBeforeRender = onRender
  let disposed = false
  const dispose = () => {
    if (isGpuInvalidating(mesh)) return
    if (disposed) return
    disposed = true
    if (mesh.customDepthMaterial === depth) mesh.customDepthMaterial = originalDepth
    if (mesh.onBeforeShadow === onShadow) mesh.onBeforeShadow = originalBeforeShadow
    if (mesh.onBeforeRender === onRender) mesh.onBeforeRender = originalBeforeRender
    mesh.castShadow = originalCastShadow
    mesh.receiveShadow = originalReceiveShadow
    if (color.userData.canopySyncShadowMeshes === sync)
      color.userData.canopySyncShadowMeshes = oldSync
    color.removeEventListener('dispose', dispose)
    if ((mesh as THREE.InstancedMesh).isInstancedMesh)
      (mesh as THREE.InstancedMesh).removeEventListener('dispose', dispose)
    delete mesh.userData.canopyShadowDispose
    depth.dispose()
  }
  color.addEventListener('dispose', dispose)
  if ((mesh as THREE.InstancedMesh).isInstancedMesh)
    (mesh as THREE.InstancedMesh).addEventListener('dispose', dispose)
  mesh.userData.canopyShadowDispose = dispose
  return dispose
}

/** 淡出关闭占位起点（m；任何实际树距都小于它 → smoothstep 恒 0） */
export const CANOPY_FADE_OFF_START = 1e9

/** 碎化溶解颗粒密度默认值（散列频率；值越大颗粒越细/近雾化，越小越粗/碎片感） */
export const CANOPY_FADE_GRAIN_DEFAULT = 148

/** / 碎化溶解：淡出 uniform 热更新（fade=null/区间非法 → 关闭占位；不重烘、不换池） */
export function updateOuterRingMaterialFade(
  material: THREE.Material | THREE.Material[],
  fade: { start: number; end: number; grain?: number } | null,
): void {
  const mats = Array.isArray(material) ? material : [material]
  const valid =
    fade && Number.isFinite(fade.start) && Number.isFinite(fade.end) && fade.end > fade.start
  const start = valid ? fade!.start : CANOPY_FADE_OFF_START
  const end = valid ? fade!.end : CANOPY_FADE_OFF_START * 1.1
  const grain =
    valid && Number.isFinite(fade!.grain) && fade!.grain! > 0
      ? fade!.grain!
      : CANOPY_FADE_GRAIN_DEFAULT
  for (const m of mats) {
    const uniforms = m.userData?.canopyUniforms as
      | {
          uFadeStart: { value: number }
          uFadeEnd: { value: number }
          uFadeGrain: { value: number }
        }
      | undefined
    if (!uniforms) continue
    uniforms.uFadeStart.value = start
    uniforms.uFadeEnd.value = end
    uniforms.uFadeGrain.value = grain
  }
}

/** 外环资产的最小视口上下文形状（与 far-cards FarCardViewportContext 兼容） */
export type OuterRingViewportContext = FarCardViewportContext

/** TreeBucketSet 最小形状（避免 streamer→engine 循环 import；运行时传 engine 的实现） */
interface BucketSetLike {
  cards: ReadonlyArray<{ im: THREE.InstancedMesh }>
}

/**
 * 外环桶视口更新（streamer 每帧调用）：遍历池内全部外环材质，
 * 按「池中心 → 相机」观察方向切换视图与 billboard 相机 uniform。
 * 非 canopy 材质（无 `canopyUniforms`）自动跳过。
 * 双交叉：每张卡按**自身朝向**把观察方向旋到卡局部系再选视图
 * （`im.userData.cards[0]` 的绕 Y 旋转 = 卡朝向；无该矩阵的单卡形态原样使用 dirTree）。
 */
export function updateOuterRingBucketViewport(
  set: BucketSetLike,
  asset: OuterRingCardAsset,
  viewportContext: OuterRingViewportContext,
  dirTree: readonly [number, number, number],
  sun?: CanopySunFrame | null,
): void {
  for (const { im } of set.cards) {
    // 卡朝向 yaw（userData.cards[0] = makeRotationY(yaw)；three 列主序 e[0]=cos、e[2]=-sin）
    const cardMat = im.userData.cards?.[0] as THREE.Matrix4 | undefined
    const e = cardMat?.elements
    const dirView =
      e && (e[0] !== 1 || e[2] !== 0)
        ? (() => {
            const yaw = Math.atan2(-e[2]!, e[0]!)
            const c = Math.cos(-yaw)
            const s = Math.sin(-yaw)
            const x = dirTree[0]! * c + dirTree[2]! * s
            const z = -dirTree[0]! * s + dirTree[2]! * c
            return [x, dirTree[1]!, z] as [number, number, number]
          })()
        : dirTree
    const materials = Array.isArray(im.material) ? im.material : [im.material]
    for (const material of materials) {
      if (material.userData?.canopyUniforms === undefined) continue
      // 四种参考冠形各有图集；混合桶不能把首个变体的 UV 写到其它材质。
      const ownAsset = (material.userData.canopyAsset as OuterRingCardAsset | undefined) ?? asset
      updateOuterRingMaterialViewport(material, ownAsset, viewportContext, dirView)
      if (sun !== undefined) updateOuterRingMaterialSun(material, sun)
    }
  }
}
