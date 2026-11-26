/** SeedThree 地表协调材质：在原表面受光前混合世界空间输入，逐 Mesh 克隆且不拥有原贴图。
 *  ★ §9（2026-09-30 用户反馈「地表颜色与设置不一致」修订）：custom 源配置色即目标基色
 *  （单次线性化直通，fallback/strength 不参与）；strength 仅 trees 源生效，语义 =
 *  有效叶基色相对 fallback 的协调强度（0=回退色、1=纯物种 tint 近似色）。 */
import * as THREE from 'three'
import type { SeedthreeSurfaceCoordinationConfig } from '../../shared/types/seedthree-config'
import {
  getSurfaceLeafColors,
  subscribeSurfaceLeafColors,
  srgbHexToLinear,
  type SurfaceLeafColorEntry,
} from './surface-leaf-color'
import {
  getSurfaceContactField,
  subscribeSurfaceContact,
  CONTACT_BAND_BASE,
  CONTACT_BAND_GAIN,
  CONTACT_OCC_EXP_HARD,
  CONTACT_OCC_EXP_SOFT,
  CONTACT_UP_SOFT_FLAT,
  CONTACT_UP_SOFT_WIDE,
} from './surface-contact'

type SurfaceMaterial = THREE.Material | THREE.Material[]

/** 叶色 uniform 槽位上限；物种超出时按权重取前 MAX-1 个、其余并入第 MAX 位（加权平均色）。 */
export const SURFACE_LEAF_COLOR_MAX = 8

/**
 * 创建协调材质的可选上下文：presetId 提供时——
 * - color.source='trees' 从叶色注册表取该预设条目（M4-A）；
 * - contact.enabled 时订阅该预设接触场（surface-contact.ts，M4-B）；
 * 未提供的调用方行为不变（叶色 count=0 / 接触 enabled=0）。
 */
export interface SurfaceCoordinationOptions {
  presetId?: string | null
}

/** CPU 参考映射与 GLSL 使用同一世界坐标、原点、角度和米制尺寸。 */
export function surfaceWorldUv(
  worldPoint: THREE.Vector3,
  config: SeedthreeSurfaceCoordinationConfig,
): [number, number] {
  const x = worldPoint.x - config.space.origin[0]
  const z = worldPoint.z - config.space.origin[2]
  const angle = (config.texture.rotation * Math.PI) / 180
  const c = Math.cos(angle)
  const s = Math.sin(angle)
  return [(x * c - z * s) / config.texture.worldSize, (x * s + z * c) / config.texture.worldSize]
}

const FRAGMENT_HEADER = `
varying vec3 vSCWorldPos;
uniform vec3 uSCOrigin;
uniform float uSCWorldSize;
uniform vec2 uSCRotation;
uniform float uSCSeed;
uniform float uSCPatchSize;
uniform float uSCVariation;
uniform float uSCDetailScale;
uniform float uSCTextureDetail;
uniform float uSCNormalStrength;
uniform float uSCBlend;
uniform float uSCBrightness;
uniform float uSCSaturation;
uniform float uSCWarmth;
uniform float uSCRoughness;
uniform vec2 uSCSlope;
uniform vec2 uSCHeight;
uniform float uSCUseHeightMin;
uniform float uSCUseHeightMax;
uniform float uSCFeather;
uniform vec2 uSCFar;
uniform float uSCFarOriginal;
float scHash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float scNoise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(scHash(i), scHash(i + vec2(1.0, 0.0)), f.x),
             mix(scHash(i + vec2(0.0, 1.0)), scHash(i + vec2(1.0, 1.0)), f.x), f.y);
}
`

// ★ §9 颜色语义（2026-09-30 用户反馈「地表颜色与设置不一致」修订）：颜色来源决定注入的
// 目标基色 uniform 与分支（编译期二选一，不进同一程序）——
// - custom：uSCColor 即协调层目标基色（CPU 已把配置 hex 单次线性化），fallback 与
//   strength **不参与**（旧实现 lerp(fallback, custom, strength) 已删除，禁止暗中混入）；
// - trees：eff = mix(uSCFallbackLinear, uSCTreeColors[i], uSCStrength)（strength 仅本源生效，
//   0=回退色、1=纯物种 tint 近似色；uSCTreeColors 存注册表纯物种线性色，不预混 fallback）。
const CUSTOM_COLOR_GLSL = `
uniform vec3 uSCColor; // 目标基色 = 单次线性化的配置自定义色（受光前基准，无任何混入）
`

const TREE_COLOR_GLSL = `
uniform vec3 uSCFallbackLinear; // linear(fallback)：eff 基色的回退端点（count==0 亦走此值）
uniform float uSCStrength;      // 有效叶基色相对 fallback 的协调强度（0=回退色，1=纯物种色）
uniform int uSCTreeCount;
uniform vec3 uSCTreeColors[8];
uniform float uSCTreeWeights[8];
`

const COLOR_FRAGMENT_HEAD = `
  #include <color_fragment>
  vec2 scXZ = vSCWorldPos.xz - uSCOrigin.xz;
  vec2 scUv = vec2(scXZ.x * uSCRotation.x - scXZ.y * uSCRotation.y,
                   scXZ.x * uSCRotation.y + scXZ.y * uSCRotation.x) / uSCWorldSize;
  vec2 scDetailUv = scUv * (uSCWorldSize / uSCDetailScale);
  float scPatch = scNoise(scXZ / uSCPatchSize + vec2(uSCSeed));
  float scTexture = scNoise(scUv * 4.0 + vec2(uSCSeed * 0.13));
  float scFine = scNoise(scDetailUv + vec2(uSCSeed * 0.17));
`

const COLOR_FRAGMENT_CUSTOM = `
  // ★ §9 目标基色（custom 源）：uSCColor 即基色，直接进入受光前混合；
  // 物种分支对本源整体不注入（树地同色仅在树木色源生效）。
  vec3 treeColor = uSCColor;
`

const COLOR_FRAGMENT_TREES = `
  // ★ §9 目标基色（trees 源）：eff = mix(uSCFallbackLinear, uSCTreeColors[i], uSCStrength)；
  // count==0（注册表空/缺失）显式走 uSCFallbackLinear——与 eff 公式在 count=0 时天然一致，
  // 保留显式分支与注册表 reason 诊断。
  vec3 treeColor = uSCFallbackLinear;
  if (uSCTreeCount > 0) {
    // 物种选择场：与 scPatch 同尺度（scXZ/uSCPatchSize，林片）但独立相位偏移——
    // 世界空间稳定、跨 Mesh 连续（不随 Mesh 局部 UV/包围盒重置）；选择只看权重，与 strength 无关。
    float scLeafPick = scNoise(scXZ / uSCPatchSize + vec2(uSCSeed * 0.29));
    float scLeafFine = scNoise(scDetailUv + vec2(uSCSeed * 0.31));
    vec3 scLeafAvg = vec3(0.0);
    float scLeafTotal = 0.0;
    for (int i = 0; i < 8; i++) {
      if (i >= uSCTreeCount) break;
      scLeafAvg += mix(uSCFallbackLinear, uSCTreeColors[i], uSCStrength) * uSCTreeWeights[i];
      scLeafTotal += uSCTreeWeights[i];
    }
    // 按累积权重选物种；浮点空隙落不到任何区间时保持末物种色（防御初值）。
    vec3 scPicked = mix(uSCFallbackLinear, uSCTreeColors[uSCTreeCount - 1], uSCStrength);
    float scLeafAcc = 0.0;
    for (int i = 0; i < 8; i++) {
      if (i >= uSCTreeCount) break;
      scLeafAcc += uSCTreeWeights[i];
      if (scLeafPick <= scLeafAcc) { scPicked = mix(uSCFallbackLinear, uSCTreeColors[i], uSCStrength); break; }
    }
    // 种间细噪声插值：细尺度噪声 × 0.5 上限（插值幅度 ≤0.5，保持物种色主导），
    // 向全物种加权平均色过渡——边界自然渐变，不出现硬色块。
    treeColor = mix(scPicked, scLeafAvg / max(scLeafTotal, 1e-4), scLeafFine * 0.5);
  }
`

const COLOR_FRAGMENT_TAIL = `
  // 基色之后的链路顺序不变：patch/texture/fine 噪声 → 调色（brightness/saturation/warmth）
  // → slope/height/far 遮罩 → 与原纹理混合。
  vec3 scNew = treeColor * (1.0 + (scPatch - 0.5) * 2.0 * uSCVariation);
  scNew *= 1.0 + (scTexture - 0.5) * 0.32 * uSCTextureDetail;
  scNew *= 1.0 + (scFine - 0.5) * 0.12 * uSCTextureDetail;
  float scLuma = dot(scNew, vec3(0.2126, 0.7152, 0.0722));
  scNew = mix(vec3(scLuma), scNew, uSCSaturation) * uSCBrightness;
  scNew *= vec3(1.0 + uSCWarmth * 0.16, 1.0, 1.0 - uSCWarmth * 0.16);
  vec3 scDx = dFdx(vSCWorldPos), scDy = dFdy(vSCWorldPos);
  vec3 scGeomNormal = normalize(cross(scDx, scDy));
  float scSlope = degrees(acos(clamp(abs(scGeomNormal.y), 0.0, 1.0)));
  float scLowerSlope = uSCSlope.x <= 0.0 ? 1.0 : smoothstep(uSCSlope.x - uSCFeather, uSCSlope.x + max(uSCFeather, 0.001), scSlope);
  float scUpperSlope = uSCSlope.y >= 90.0 ? 1.0 : 1.0 - smoothstep(uSCSlope.y - uSCFeather, uSCSlope.y + max(uSCFeather, 0.001), scSlope);
  float scSlopeMask = scLowerSlope * scUpperSlope;
  float scHeightMask = 1.0;
  if (uSCUseHeightMin > 0.5) scHeightMask *= smoothstep(uSCHeight.x - uSCFeather, uSCHeight.x + max(uSCFeather, 0.001), vSCWorldPos.y);
  if (uSCUseHeightMax > 0.5) scHeightMask *= 1.0 - smoothstep(uSCHeight.y - uSCFeather, uSCHeight.y + max(uSCFeather, 0.001), vSCWorldPos.y);
  float scFarRestore = uSCFarOriginal > 0.5 ? smoothstep(uSCFar.x, uSCFar.y, distance(vSCWorldPos, cameraPosition)) : 0.0;
  float scWeight = clamp(uSCBlend * scSlopeMask * scHeightMask * (1.0 - scFarRestore), 0.0, 1.0);
  diffuseColor.rgb = mix(diffuseColor.rgb, scNew, scWeight);
`

/** §9：按颜色来源拼装片元基色段（编译期定死，custom 源不含物种分支文本）。 */
function buildColorFragment(treesSource: boolean): string {
  return (
    COLOR_FRAGMENT_HEAD +
    (treesSource ? COLOR_FRAGMENT_TREES : COLOR_FRAGMENT_CUSTOM) +
    COLOR_FRAGMENT_TAIL
  )
}

const NORMAL_FRAGMENT = `
  #include <normal_fragment_maps>
  vec2 scBumpUv = scDetailUv + vec2(uSCSeed * 0.17);
  float scBumpX = scNoise(scBumpUv + vec2(0.02, 0.0)) - scNoise(scBumpUv - vec2(0.02, 0.0));
  float scBumpZ = scNoise(scBumpUv + vec2(0.0, 0.02)) - scNoise(scBumpUv - vec2(0.0, 0.02));
  vec2 scWorldBump = vec2(scBumpX * uSCRotation.x + scBumpZ * uSCRotation.y,
                          -scBumpX * uSCRotation.y + scBumpZ * uSCRotation.x);
  vec3 scViewBump = normalize(mat3(viewMatrix) * vec3(-scWorldBump.x, 0.0, -scWorldBump.y));
  normal = normalize(normal + scViewBump * uSCNormalStrength * scWeight * 0.25);
`

// ★ M4-B 接触遮蔽 GLSL：常量从 surface-contact.ts 导入（CPU 参考与 GLSL 单一来源，严格同式）。
/**
 * GLSL float 字面量防呆：整数值补 `.0`（GLSL ES 不做 int→float 隐式转换，`mix(2, …)` 会
 * 编译失败）；非整数原样输出（String(0.08)='0.08'，精度无损——toFixed(1) 会把 0.08 舍成
 * 0.1 破坏 CPU/GLSL 同式，故不用固定位数舍入）。
 */
const glslFloat = (v: number) => (Number.isInteger(v) ? `${v}.0` : String(v))

const CONTACT_GLSL_HEADER = `
uniform sampler2D uSCContactMap; // R=最近树归一距离比 G/B=主导树树基/冠顶 Y 归一
uniform vec4 uSCContactRegion;   // xy=场原点 XZ（米） zw=场尺寸 XZ（米）
uniform vec2 uSCContactHeight;   // x=场最低 Y（米） y=Y 跨度（米）
uniform vec4 uSCContactParams;   // x=enabled(0/1) y=strength z=radiusScale w=softness
float scCSmooth(float e0, float e1, float x) {
  float scCT = clamp((x - e0) / max(e1 - e0, 1e-5), 0.0, 1.0);
  return scCT * scCT * (3.0 - 2.0 * scCT);
}
`

// 注入锚点：#include <lights_fragment_end> 之后（r184 实测 meshphysical/lambert/phong 片元
// 均含该 include，且 reflectedLight 在其后 aomap_fragment/totalDiffuse 合成前仍可写）；
// MeshBasicMaterial 无光照链（无该 include）⇒ replace 不生效 = 无接触遮蔽（无光可调，非缺陷）。
// 公式与 surface-contact.ts 的 contactShadeFactor（CPU 参考）逐式一致：
//  - 高度门过渡带 = CONTACT_BAND_BASE + CONTACT_BAND_GAIN × softness（米）；
//  - 朝向门上界 = mix(CONTACT_UP_SOFT_FLAT, CONTACT_UP_SOFT_WIDE, softness)（几何法线 y）；
//  - 占位指数 = mix(CONTACT_OCC_EXP_HARD, CONTACT_OCC_EXP_SOFT, softness)；
//  - 直射/间接分开乘：直射低系数 0.5×strength（真实阴影处直射本就 ≈0 ⇒ 接触项限制重复压暗），
//    间接高系数 strength（方案 §3.1）。
const CONTACT_GLSL_BODY = `
// ★ M4-B 树下接触遮蔽（柔和受体近似，非逐叶真实树影）：场缺失/未 ready 时 enabled=0 不遮蔽。
if (uSCContactParams.x > 0.5) {
  vec2 scCUv = (vSCWorldPos.xz - uSCContactRegion.xy) / uSCContactRegion.zw;
  if (scCUv.x >= 0.0 && scCUv.x <= 1.0 && scCUv.y >= 0.0 && scCUv.y <= 1.0) {
    vec4 scCSample = texture2D(uSCContactMap, scCUv);
    float scCBaseY = uSCContactHeight.x + scCSample.g * uSCContactHeight.y;
    float scCTopY = uSCContactHeight.x + scCSample.b * uSCContactHeight.y;
    float scCT = clamp(scCSample.r / max(uSCContactParams.z, 1e-4), 0.0, 1.0);
    float scCOcc = 1.0 - scCSmooth(0.0, 1.0, scCT);
    scCOcc = pow(scCOcc, mix(${glslFloat(CONTACT_OCC_EXP_HARD)}, ${glslFloat(CONTACT_OCC_EXP_SOFT)}, uSCContactParams.w));
    float scCBand = ${glslFloat(CONTACT_BAND_BASE)} + ${glslFloat(CONTACT_BAND_GAIN)} * uSCContactParams.w;
    float scCHGate = scCSmooth(scCBaseY - scCBand, scCBaseY, vSCWorldPos.y)
                   * (1.0 - scCSmooth(scCTopY, scCTopY + scCBand, vSCWorldPos.y));
    vec3 scCGeomN = normalize(cross(dFdx(vSCWorldPos), dFdy(vSCWorldPos)));
    float scCUpGate = scCSmooth(0.0, mix(${glslFloat(CONTACT_UP_SOFT_FLAT)}, ${glslFloat(CONTACT_UP_SOFT_WIDE)}, uSCContactParams.w), scCGeomN.y);
    float scCGate = scCHGate * scCUpGate;
    if (scCGate > 0.0 && scCOcc > 0.0) {
      reflectedLight.directDiffuse *= mix(1.0, scCOcc, 0.5 * uSCContactParams.y * scCGate);
      reflectedLight.indirectDiffuse *= mix(1.0, scCOcc, uSCContactParams.y * scCGate);
    }
  }
}
`

function supports(mat: THREE.Material): boolean {
  return (
    mat instanceof THREE.MeshPhysicalMaterial ||
    mat instanceof THREE.MeshStandardMaterial ||
    mat instanceof THREE.MeshBasicMaterial ||
    mat instanceof THREE.MeshLambertMaterial ||
    mat instanceof THREE.MeshPhongMaterial
  )
}

/** 叶色 uniform 持久值容器：注册表变化只原地改这里，程序与材质实例不动。 */
interface LeafUniformState {
  colors: THREE.Vector3[]
  weights: Float32Array
  count: { value: number }
}

/**
 * 把叶色条目写入持久 uniform 容器（≤SURFACE_LEAF_COLOR_MAX；超出按权重排序取前
 * SURFACE_LEAF_COLOR_MAX-1 个，其余物种并入末位——末位颜色 = 其余全部按权重加权平均，
 * 权重 = 其余权重和，注释即契约：大混交下远处地表取主导物种 + 平均过渡色）。
 */
function fillLeafUniforms(state: LeafUniformState, entries: SurfaceLeafColorEntry[]): void {
  const max = SURFACE_LEAF_COLOR_MAX
  const sorted = [...entries].sort((a, b) => b.weight - a.weight)
  const direct = sorted.slice(0, max - 1)
  const rest = sorted.slice(direct.length)
  let restWeight = 0
  const restColor = new THREE.Vector3()
  for (const e of rest) {
    restWeight += e.weight
    restColor.x += e.color[0] * e.weight
    restColor.y += e.color[1] * e.weight
    restColor.z += e.color[2] * e.weight
  }
  for (let i = 0; i < max; i++) {
    const e = i < direct.length ? direct[i] : null
    if (e) state.colors[i].set(e.color[0], e.color[1], e.color[2])
    else if (i === direct.length && restWeight > 0)
      state.colors[i].copy(restColor).divideScalar(restWeight)
    else state.colors[i].set(0, 0, 0)
    // 末位承载「其余全部」的权重和，保证注入权重和仍为 1
    state.weights[i] = e ? e.weight : i === direct.length && restWeight > 0 ? restWeight : 0
  }
  state.count.value = direct.length + (restWeight > 0 ? 1 : 0)
}

/** 注册表条目 → uniform 容器；无条目时 count=0（§9：GLSL 显式走 uSCFallbackLinear 回退）。 */
function applyLeafSource(state: LeafUniformState, presetId: string | null | undefined): void {
  const source = presetId ? getSurfaceLeafColors(presetId) : null
  if (!source || !source.entries.length) {
    state.count.value = 0
    state.weights.fill(0)
    return
  }
  fillLeafUniforms(state, source.entries)
}

/** ★ M4-B 接触 uniform 持久值容器：场发布/退化只原地改这里（程序与材质实例不动）。 */
interface ContactUniformState {
  map: { value: THREE.DataTexture | null }
  region: { value: THREE.Vector4 }
  height: { value: THREE.Vector2 }
  /** x=enabled(0/1，场 ready 才 1) y=strength z=radiusScale w=softness（创建时来自配置）。 */
  params: { value: THREE.Vector4 }
}

function createContactUniformState(
  contact: SeedthreeSurfaceCoordinationConfig['contact'],
): ContactUniformState {
  return {
    map: { value: null },
    region: { value: new THREE.Vector4() },
    height: { value: new THREE.Vector2() },
    params: {
      value: new THREE.Vector4(0, contact.strength, contact.radiusScale, contact.softness),
    },
  }
}

/**
 * 场快照/订阅刷新共用：场就绪（texture+region 齐）→ enabled=1 并写区域；缺失/退化
 * （'trees-disabled'/'no-slots'/'no-receivers'/未注册）→ enabled=0（不遮蔽、不报错），
 * 区域保留旧值无害（GLSL 由 enabled 门控）。
 */
function applyContactSource(state: ContactUniformState, presetId: string): void {
  const field = getSurfaceContactField(presetId)
  const ready = !!(field && field.texture && field.region)
  state.params.value.x = ready ? 1 : 0
  if (field?.texture && field.region) {
    state.map.value = field.texture
    state.region.value.set(
      field.region.originXZ[0],
      field.region.originXZ[1],
      field.region.size[0],
      field.region.size[1],
    )
    state.height.value.set(field.region.minY, Math.max(field.region.maxY - field.region.minY, 1e-3))
  } else {
    // 未 ready：旧纹理引用一并摘除——旧条目已被 dispose（替换/释放），残留引用会造成
    // 渲染器对已 dispose 纹理的冗余重上传（enabled=0 已不采样，但 uniform 仍随程序提交）。
    state.map.value = null
  }
}

function wrap(
  source: THREE.Material,
  config: SeedthreeSurfaceCoordinationConfig,
  options?: SurfaceCoordinationOptions,
): THREE.Material | null {
  if (!supports(source)) return null
  const mat = source.clone()
  mat.name = `${source.name || source.type}:SeedThreeSurfaceCoordination`
  const oldCompile = source.onBeforeCompile
  const oldKey = source.customProgramCacheKey.bind(source)
  // ★ M4-A 叶色：持久 uniform 值对象先于材质创建（onBeforeCompile 挂同一引用）——
  // 注册表变化经订阅只 set 值（colors[i].set / weights[i]=… / count），material version
  // 与 program key 均不变（数组长度固定 8，无程序重编译；禁止 dispose 重建）。
  const leafState: LeafUniformState = {
    colors: Array.from({ length: SURFACE_LEAF_COLOR_MAX }, () => new THREE.Vector3()),
    weights: new Float32Array(SURFACE_LEAF_COLOR_MAX),
    count: { value: 0 },
  }
  // 创建时快照一次；仅在显式提供 presetId 时启用 trees 叶色（未提供的调用方行为不变）。
  if (options?.presetId) applyLeafSource(leafState, options.presetId)
  // ★ M4-B 接触：contact.enabled 时材质带接触 uniforms 并订阅预设接触场（presetId 键控）；
  // 场缺失/未 ready → params.x=0（不遮蔽、不报错）。场发布只原地刷 uniform 值，
  // program key 恒定（contactOn 是编译期开关、随配置重建，参数/场均不进 key）。
  const contactOn = !!config.contact.enabled
  const contactState = contactOn ? createContactUniformState(config.contact) : null
  // ★ §9：颜色来源编译期开关（custom=目标基色直通 / trees=物种协调），决定注入文本与缓存键
  const treesSource = config.color.source === 'trees'
  if (contactState && options?.presetId) {
    const pid = options.presetId
    applyContactSource(contactState, pid)
    const unsubContact = subscribeSurfaceContact(next => {
      if (next === pid) applyContactSource(contactState, pid)
    })
    pushMaterialCleanup(mat, unsubContact)
  }
  let unsubLeaf: (() => void) | null = null
  if (options?.presetId) {
    unsubLeaf = subscribeSurfaceLeafColors(presetId => {
      if (presetId !== options.presetId) return
      applyLeafSource(leafState, presetId)
    })
  }
  pushMaterialCleanup(mat, () => {
    unsubLeaf?.()
    unsubLeaf = null
  })
  mat.onBeforeCompile = (shader, renderer) => {
    oldCompile.call(source, shader, renderer)
    if (
      !shader.vertexShader.includes('#include <project_vertex>') ||
      !shader.fragmentShader.includes('#include <color_fragment>')
    )
      return
    shader.uniforms.uSCOrigin = { value: new THREE.Vector3(...config.space.origin) }
    // ★ §9 颜色语义（用户反馈「地表颜色与设置不一致」修订）：按来源二选一——
    // custom：uSCColor = 单次线性化配置色（目标基色直通，fallback/strength 不参与）；
    // trees：uSCFallbackLinear = linear(fallback)、uSCStrength = 协调强度，
    //        GLSL 内 eff = mix(uSCFallbackLinear, uSCTreeColors[i], uSCStrength)。
    if (config.color.source === 'custom') {
      shader.uniforms.uSCColor = {
        value: new THREE.Vector3(...srgbHexToLinear(config.color.custom)),
      }
    } else {
      shader.uniforms.uSCFallbackLinear = {
        value: new THREE.Vector3(...srgbHexToLinear(config.color.fallback)),
      }
      shader.uniforms.uSCStrength = { value: config.color.strength }
    }
    shader.uniforms.uSCWorldSize = { value: config.texture.worldSize }
    const angle = (config.texture.rotation * Math.PI) / 180
    shader.uniforms.uSCRotation = { value: new THREE.Vector2(Math.cos(angle), Math.sin(angle)) }
    shader.uniforms.uSCSeed = { value: config.space.seed }
    shader.uniforms.uSCPatchSize = { value: config.patch.size }
    shader.uniforms.uSCVariation = { value: config.patch.variation }
    shader.uniforms.uSCDetailScale = { value: config.detail.scale }
    shader.uniforms.uSCTextureDetail = { value: config.texture.detail }
    shader.uniforms.uSCNormalStrength = { value: config.detail.normalStrength }
    shader.uniforms.uSCBlend = { value: config.mode === 'replace' ? 1 : config.blend }
    shader.uniforms.uSCBrightness = { value: config.color.brightness }
    shader.uniforms.uSCSaturation = { value: config.color.saturation }
    shader.uniforms.uSCWarmth = { value: config.color.warmth }
    shader.uniforms.uSCRoughness = { value: config.roughness }
    shader.uniforms.uSCSlope = {
      value: new THREE.Vector2(config.mask.slope.min, config.mask.slope.max),
    }
    shader.uniforms.uSCHeight = {
      value: new THREE.Vector2(config.mask.height.min ?? 0, config.mask.height.max ?? 0),
    }
    shader.uniforms.uSCUseHeightMin = { value: config.mask.height.min == null ? 0 : 1 }
    shader.uniforms.uSCUseHeightMax = { value: config.mask.height.max == null ? 0 : 1 }
    shader.uniforms.uSCFeather = { value: config.mask.feather }
    shader.uniforms.uSCFar = { value: new THREE.Vector2(config.far.start, config.far.end) }
    shader.uniforms.uSCFarOriginal = { value: config.far.mode === 'original' ? 1 : 0 }
    // ★ M4-A 叶色 uniforms：挂同一持久值对象引用（订阅回调原地刷新即时生效）
    shader.uniforms.uSCTreeCount = leafState.count
    shader.uniforms.uSCTreeColors = { value: leafState.colors }
    shader.uniforms.uSCTreeWeights = { value: leafState.weights }
    // ★ M4-B 接触 uniforms：同一持久引用（场发布原地刷新；enabled 由场就绪度驱动）
    if (contactState) {
      shader.uniforms.uSCContactMap = contactState.map
      shader.uniforms.uSCContactRegion = contactState.region
      shader.uniforms.uSCContactHeight = contactState.height
      shader.uniforms.uSCContactParams = contactState.params
    }
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vSCWorldPos;')
      .replace(
        '#include <project_vertex>',
        '#include <project_vertex>\nvSCWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;',
      )
    // ★ §9：颜色来源决定注入的 uniform 声明与基色分支（编译期定死，custom 源无物种文本）
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>\n${FRAGMENT_HEADER}${treesSource ? TREE_COLOR_GLSL : CUSTOM_COLOR_GLSL}${contactOn ? CONTACT_GLSL_HEADER : ''}`,
      )
      .replace('#include <color_fragment>', buildColorFragment(treesSource))
      .replace('#include <normal_fragment_maps>', NORMAL_FRAGMENT)
      .replace(
        '#include <roughnessmap_fragment>',
        '#include <roughnessmap_fragment>\nroughnessFactor = mix(roughnessFactor, uSCRoughness, scWeight);',
      )
    if (contactOn) {
      // 注入锚点 #include <lights_fragment_end>（r184 standard/physical/lambert/phong 均在；
      // Basic 无光照链 ⇒ replace 不生效 = 无接触遮蔽，无光可调，非缺陷）。
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <lights_fragment_end>',
        `#include <lights_fragment_end>\n${CONTACT_GLSL_BODY}`,
      )
    }
  }
  // ★ §9：颜色来源是编译期差异（custom 无物种分支文本），必须进程序缓存键防错误复用
  mat.customProgramCacheKey = () =>
    `${oldKey()}|seedthree-surface-v1-${treesSource ? 'trees' : 'custom'}${contactOn ? '-contact' : ''}`
  return mat
}

/** 协调材质 → 生命周期清理（叶色/接触订阅退订等；THREE.Material 无 userData，用 WeakMap 承载）。 */
const matCleanups = new WeakMap<THREE.Material, Array<() => void>>()

function pushMaterialCleanup(mat: THREE.Material, cleanup: () => void): void {
  const list = matCleanups.get(mat)
  if (list) list.push(cleanup)
  else matCleanups.set(mat, [cleanup])
}

/** 单槽清理：摘全部订阅 + WeakMap 摘除 + dispose（多槽失败路径与正常释放复用，
 *  防半成克隆订阅泄漏——死材质留在注册表订阅里还会被后续写入驱动）。 */
function releaseCoordinatedMaterial(mat: THREE.Material): void {
  const cleanups = matCleanups.get(mat)
  matCleanups.delete(mat)
  if (cleanups) for (const fn of cleanups) fn()
  mat.dispose()
}

/** 任一材质槽不支持时整体保持原表面，避免局部槽被错误覆盖。 */
export function createSurfaceCoordinationMaterial(
  base: SurfaceMaterial,
  config: SeedthreeSurfaceCoordinationConfig,
  options?: SurfaceCoordinationOptions,
): SurfaceMaterial | null {
  if (!config.enabled || config.mode === 'original') return null
  // ★ M4-B：contact.enabled 占位解除——启用时材质带接触 uniforms 并按 presetId 订阅
  // 接触场（surface-contact.ts）；资产纹理与非 all 遮罩仍为占位（保持原样）。
  if (
    config.texture.source !== 'procedural' ||
    config.mask.source !== 'all' ||
    config.mask.excludeAssetId
  )
    return null
  const sources = Array.isArray(base) ? base : [base]
  const created: THREE.Material[] = []
  for (const source of sources) {
    const mat = wrap(source, config, options)
    if (!mat) {
      created.forEach(releaseCoordinatedMaterial)
      return null
    }
    created.push(mat)
  }
  return Array.isArray(base) ? created : created[0]!
}

/** 只释放本侧克隆，原材质及其贴图由外部所有者管理。 */
export function disposeSurfaceCoordinationMaterial(material: SurfaceMaterial | null): void {
  if (!material) return
  for (const mat of Array.isArray(material) ? material : [material]) {
    releaseCoordinatedMaterial(mat)
  }
}
