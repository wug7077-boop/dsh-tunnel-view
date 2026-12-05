import * as THREE from 'three'
import type { FarCardAsset } from './types'
import { isNearSourceDescriptor } from './near-source'
import { createNearSourceMaterial } from './near-source-material'
import { balancedViewWeights, FAR_CARD_VOLUME_CONSTANTS } from './layout'
import { DEFAULT_SEEDTHREE_FAR_CARD_LIGHTING } from '../../../shared/types/seedthree-config'
import {
  activeTerrainSunVisStyle,
  getTerrainSunOcclusionGlobal,
  TERRAIN_SUN_OCCLUSION_DEFAULTS,
  TERRAIN_SUN_VIS_STYLE_NEUTRAL,
} from './terrain-sun-occlusion'
import {
  HOST_FAR_SHADOW_PARS,
  createHostFarShadowUniforms,
  refreshHostFarShadowUniforms,
  type HostFarShadowUniforms,
} from './host-far-shadow'
// 灯光批 B 流（太阳拆锚）：环境模式太阳权威 = 环境配置直连（三态解析纯函数，
// 不依赖灯对象）；消费侧按帧从 store 快照取 env（zustand vanilla 用法，仓内既有先例）。
// 【过渡】旧三态帧（步 3 迁移到 environment-light-frame 新合同后删，RET-05）
import { treeCardDrawSun } from '../cover-sun'
// M5-B 山地雾：共享 uniform 对象 + 注入器（见 components/mountain-fog.ts；
// 注入点 = #include <opaque_fragment> 之前，tone mapping 前线性空间合成一次）
// R2 §8.2：太阳三件套改材质私有（createMountainFogSunUniforms）+ 每帧从视口槽
// （renderer 键位）拷贝——远卡与实体树/地表同按「本视口有效太阳」染色，不共享全局太阳
import {
  applyMountainFogShader,
  createMountainFogSunUniforms,
  getMountainFogUniforms,
  mountainFogViewportSunUniforms,
} from '../../components/mountain-fog'

/**
 * 节能档远卡材质（方案 §5.1 轻量着色组合 / §5.2 坐标与双面约束 / §5.4 输出接缝 / §10 material.ts）。
 *
 * 做法：`MeshBasicMaterial` + `onBeforeCompile` 注入体积明暗，而不是手写 `ShaderMaterial`——
 * 后者会**丢掉** three r184 的 fog / tone mapping / colorspace / alphaTest / alphaToCoverage
 * 链路（方案 §5.4 明令不能认为 ShaderMaterial 天然绕过这些）。注入点只有一个：
 * `vec3 outgoingLight = reflectedLight.indirectDiffuse;`（map 已按 sRGB 解码进 linear），
 * 之后仍走 `<tonemapping_fragment>` → `<colorspace_fragment>` → `<fog_fragment>`。
 *
 * 着色（§5.1，节能档不读取细节法线、AO 已在烘焙期预合成进底色，故此处**不再乘 AO**）：
 * ```
 * Nvolume = normalize((P - C)/r² + (0, upBias/r, 0))     // 卡片局部空间，逐片元
 * L       = ambient + sunColor * sunIntensity * max(dot(Nworld, sunDir), 0)
 *           （ambient 可被补光受控映射——uAmbientMode uniform 分支，mode=0 逐值本式）
 * output  = albedoLinear * instanceTint * L
 * ```
 * 逐片元算 Nvolume（不能在顶点插值：体积法线是非线性的），实例旋转以 `mat3` varying 传递
 * （每实例常量，插值精确；列向量归一化 ⇒ 均匀缩放下等价逆转置，见 §5.2.5）。
 *
 * 双面/交叉：Nvolume 只由**卡片局部坐标**决定，与面朝向无关——同一棵树的
 * 交叉卡在中轴处得到同一树空间法线，因此不产生黑 X 接缝；DoubleSide 背面不会把树冠法线
 * 翻成朝下（法线根本不来自几何面法线）。
 *
 * 程序 key 的 `|sunvis=1` 位（复审登记的取舍，维持现状）：两个 key 的注入源码
 * **完全相同**，可见度分支由 `uSunVisParams.x` uniform 门控，key 拆分对当前渲染数值
 * 零影响——拆分是为未来「启用态 shader 差异化」（如 #define 化、禁用路径裁剪）预留
 * 程序身份位。代价：启/停各多一次首编（three 程序缓存按 key 复用，往返有界 2 个
 * program），且每 tint 位（0/1）的 key 变体翻倍（同样有界）。禁用态 key 与旧实现
 * **逐字符相同** ⇒ 升级零程序扰动（合同「uniform 出现但禁用时不换 key、不重编译」）。
 */

/** 视口上下文：每个渲染视口一份；材质私有、纹理共享 */
export interface FarCardViewportContext {
  /** 视口标识（overview / detail / 其它） */
  viewportId: string
  /** 该视口的动态状态（M3/M4 着色消费；本模块只负责隔离与承载，不写回共享资产） */
  sunDirection?: [number, number, number]
  fogColor?: string
  fogNear?: number
  fogFar?: number
  exposure?: number
  cameraPosition?: [number, number, number]
}

/** 视口上下文的**值级快照**：数组字段必须复制元素（t11 F1 / §7.3 跨视口污染回归） */
export function snapshotFarCardViewport(ctx: FarCardViewportContext): FarCardViewportContext {
  const out: FarCardViewportContext = { ...ctx }
  if (ctx.sunDirection) out.sunDirection = [...ctx.sunDirection] as [number, number, number]
  if (ctx.cameraPosition) out.cameraPosition = [...ctx.cameraPosition] as [number, number, number]
  return out
}

/** 材质默认环境/太阳项（标定后成为实现常量；不暴露给普通界面，方案 §5.1 末段）。
 * ambient 默认值来自共享契约 `DEFAULT_SEEDTHREE_FAR_CARD_LIGHTING`（* 配置化后的单一来源；admin 面板/归一化/材质层同源，防漂移）。 */
export const FAR_CARD_LIGHT_DEFAULTS = {
  /** 环境项：无太阳时也保留稳定亮度，绝不全黑 */
  ambientColor: [...DEFAULT_SEEDTHREE_FAR_CARD_LIGHTING.ambient] as [number, number, number],
  /** 太阳色（linear 工作空间） */
  sunColor: [1, 0.97, 0.9] as [number, number, number],
  /** 太阳强度（场景有方向光时由 onBeforeRender 覆盖） */
  sunIntensity: 0.85,
  /** 太阳方向（世界空间，指向太阳；场景无方向光时使用） */
  sunDirection: [0.3, 0.86, 0.41] as [number, number, number],
  /** 整体乘法色调（linear；[1,1,1] = 原样；共享契约 `trees.farCard.lighting.tint`） */
  tint: [...DEFAULT_SEEDTHREE_FAR_CARD_LIGHTING.tint] as [number, number, number],
} as const

/** 太阳强度压缩上限默认值（共享契约单一来源；前为字面量 1.25） */
export const FAR_CARD_SUN_INTENSITY_CAP_DEFAULT = DEFAULT_SEEDTHREE_FAR_CARD_LIGHTING.sunCap

/**
 * 旧远环动态档使用 MeshBasicMaterial 手写漫反射，没有 PBR 的能量约束。
 * 场景太阳强度（正式场景可达 6.1）不能直接乘到树卡底色，否则亮面冲白、
 * 冠体明暗被色调映射压平。连续压缩强度保留日照调节手感，并限制峰值。
 * `cap` = 压缩上限（配置项 `trees.farCard.lighting.sunCap`；缺省 = 定标默认）。
 */
export function normalizeFarCardSunIntensity(
  intensity: number,
  cap: number = FAR_CARD_SUN_INTENSITY_CAP_DEFAULT,
): number {
  if (!(intensity > 0) || !Number.isFinite(intensity)) return 0
  const ceiling = Number.isFinite(cap) && cap >= 0 ? cap : FAR_CARD_SUN_INTENSITY_CAP_DEFAULT
  return Math.min((1.55 * intensity) / (intensity + 1.5), ceiling)
}

// ── 旧远环光照运行时覆盖（配置化）─────────────────────────────────
// 配置权威 = 预设 `trees.farCard.lighting`（shared 契约归一化）；运行时写点唯一 =
// `setFarCardLightingOverride`（SeedThreeRenderer 配置回放 effect 调用）。
// 新建材质创建时读取运行时；存量材质由 set 即时刷 uniform（dispose 事件自动出册）。
// canopy（更远环）材质有独立常量链，**不在**本覆盖范围内。

/** 旧远环光照覆盖（缺省键 = 维持对应实现缺省，零变化） */
export interface FarCardLightingOverride {
  /** 环境补光（linear RGB 三通道；整体亮度底座） */
  ambient?: [number, number, number]
  /** 体积法线向上偏置（明暗分布） */
  upBias?: number
  /** 太阳强度压缩上限（阳面峰值封顶；onBeforeRender 每帧读取） */
  sunCap?: number
  /** 整体乘法色调（linear RGB 三通道；[1,1,1] = 原样） */
  tint?: [number, number, number]
}

/**
 * S1 修订（审查 backlit-fix-followup）：兼容卡 lighting 由「模块单值
 * 最后写入」改为 **renderer 弱键控 + owner 列表**——每个 ManagedSeedthree 实例一项
 * （SeedThreeRenderer 侧按档位发布：增强档不发布旧档补偿），draw/onBeforeRender 按
 * 正在绘制的 renderer 取「最后存活注册」；注销只移除自身（同 S2 合同）。
 * `farCardLightingRuntime`（全局镜像）保留两个职责：材质**创建期**的初值（创建时
 * 无 renderer 语境，取最后注册值的近似——首帧即被 onBeforeRender 按本 renderer
 * 校准）与取证句柄读取。残余限界（登记）：同 renderer 多个兼容预设异配置——最后
 * 存活注册者胜；材质创建期初值为跨 renderer 近似。
 */
type FarCardLightingOwner = { value: FarCardLightingOverride }
const farCardLightingByRenderer = new WeakMap<THREE.WebGLRenderer, Array<FarCardLightingOwner>>()
let farCardLightingRuntime: FarCardLightingOverride = {}
/** 存量远卡材质登记（仅本模块两处创建点登记；dispose 事件出册防泄漏） */
const farCardMaterialRegistry = new Set<THREE.Material>()

const activeFarCardLighting = (renderer: THREE.WebGLRenderer): FarCardLightingOverride => {
  const list = farCardLightingByRenderer.get(renderer)
  return list && list.length > 0 ? list[list.length - 1]!.value : farCardLightingRuntime
}

function resolveAmbient(): [number, number, number] {
  return farCardLightingRuntime.ambient ?? FAR_CARD_LIGHT_DEFAULTS.ambientColor
}

function resolveTint(): [number, number, number] {
  return farCardLightingRuntime.tint ?? FAR_CARD_LIGHT_DEFAULTS.tint
}

function resolveUpBias(volumeUpBias: number | undefined): number {
  const v = farCardLightingRuntime.upBias
  if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v
  return volumeUpBias ?? FAR_CARD_VOLUME_CONSTANTS.upBias
}

/** S1：onBeforeRender 内的 sunCap 归一取值——按正在绘制的 renderer 的活注册值 */
function resolveSunCapFor(renderer: THREE.WebGLRenderer): number {
  const v = activeFarCardLighting(renderer).sunCap
  return typeof v === 'number' && Number.isFinite(v) && v >= 0
    ? v
    : FAR_CARD_SUN_INTENSITY_CAP_DEFAULT
}

/** 当前生效覆盖（测试/取证读取；返回副本防外改） */
export function getFarCardLightingOverride(): FarCardLightingOverride {
  return { ...farCardLightingRuntime }
}

/**
 * 写入运行时覆盖并**即时刷存量材质**：ambient/upBias 写 uniform 的 value 引用
 * （onBeforeCompile `Object.assign` 共享同一 uniform 对象，已编译/未编译材质均生效）；
 * sunCap 由 onBeforeRender 每帧读取，无需遍历。`null/undefined` = 恢复实现缺省
 * （只对**新建**材质完整生效；存量材质已写过的 uniform 不回退——面板总是携带
 * 完整 lighting 对象，逐键覆盖语义对正常链路无感）。返回刷写的存量材质数。
 */
export function setFarCardLightingOverride(
  next: FarCardLightingOverride | null | undefined,
): number {
  farCardLightingRuntime = next && typeof next === 'object' ? { ...next } : {}
  const ambient = farCardLightingRuntime.ambient
  const upBias = farCardLightingRuntime.upBias
  const tint = farCardLightingRuntime.tint
  let applied = 0
  for (const m of farCardMaterialRegistry) {
    const uniforms = m.userData.farCardUniforms as FarCardUniforms | undefined
    if (!uniforms) continue
    if (ambient) uniforms.uAmbientColor.value.setRGB(ambient[0], ambient[1], ambient[2])
    if (typeof upBias === 'number' && Number.isFinite(upBias) && upBias >= 0) {
      uniforms.uUpBias.value = upBias
    }
    if (tint) uniforms.uTint.value.setRGB(tint[0], tint[1], tint[2])
    applied++
  }
  return applied
}

/** 测试/诊断：清空运行时覆盖（恢复实现缺省；注册表由 dispose 事件自管理） */
export function __resetFarCardLightingOverride(): void {
  farCardLightingRuntime = {}
}

/** S1：注册式 lighting 覆盖（renderer 键控 owner 列表；返回注销函数）。注册/注销后
 * 即时刷存量材质（以「本 renderer 现存活值/全局镜像」近似——uniform 逐帧由
 * onBeforeRender 按绘制 renderer 校准，见 refreshFarCardLightingUniforms）。 */
export function registerFarCardLightingOverride(
  renderer: THREE.WebGLRenderer,
  next: FarCardLightingOverride | null | undefined,
): () => void {
  const owner: FarCardLightingOwner = {
    value: next && typeof next === 'object' ? { ...next } : {},
  }
  const list = farCardLightingByRenderer.get(renderer) ?? []
  list.push(owner)
  farCardLightingByRenderer.set(renderer, list)
  farCardLightingRuntime = owner.value // 全局镜像（创建期初值/取证）
  applyFarCardLightingToRegistry(owner.value)
  return () => {
    const cur = farCardLightingByRenderer.get(renderer)
    if (!cur) return
    const i = cur.indexOf(owner)
    if (i >= 0) cur.splice(i, 1)
    const remain = activeFarCardLighting(renderer)
    farCardLightingRuntime = remain
    applyFarCardLightingToRegistry(remain)
  }
}

/** onBeforeRender 每帧按绘制 renderer 校准 lighting 三 uniform（归属正确性主路径） */
function refreshFarCardLightingUniforms(
  uniforms: FarCardUniforms,
  renderer: THREE.WebGLRenderer,
): void {
  const lighting = activeFarCardLighting(renderer)
  const ambient = lighting.ambient
  if (ambient) uniforms.uAmbientColor.value.setRGB(ambient[0], ambient[1], ambient[2])
  const upBias = lighting.upBias
  if (typeof upBias === 'number' && Number.isFinite(upBias) && upBias >= 0) {
    uniforms.uUpBias.value = upBias
  }
  const tint = lighting.tint
  if (tint) uniforms.uTint.value.setRGB(tint[0], tint[1], tint[2])
  // sunCap 不走 uniform：onBeforeRender 的强度归一调用点按 renderer 活值直取
  // （resolveSunCapFor）；创建期初值仍走 resolveSunCapFor(renderer)（全局镜像近似）。
}

/** 即时把给定 lighting 刷到全部登记材质（注册/注销时刻；每帧路径见上方校准） */
function applyFarCardLightingToRegistry(lighting: FarCardLightingOverride): number {
  const ambient = lighting.ambient
  const upBias = lighting.upBias
  const tint = lighting.tint
  let applied = 0
  for (const m of farCardMaterialRegistry) {
    const uniforms = m.userData.farCardUniforms as FarCardUniforms | undefined
    if (!uniforms) continue
    if (ambient) uniforms.uAmbientColor.value.setRGB(ambient[0], ambient[1], ambient[2])
    if (typeof upBias === 'number' && Number.isFinite(upBias) && upBias >= 0) {
      uniforms.uUpBias.value = upBias
    }
    if (tint) uniforms.uTint.value.setRGB(tint[0], tint[1], tint[2])
    applied++
  }
  return applied
}

// ── 唯一有效补光（实施方案 §3.2 / AC-5.1）：远卡 ambient 受控映射 ────────
// env.enabled && fillLight.enabled ⇒ 兼容远卡原固定 ambient 下限**受控映射**为配置
// 半球补光（PresentationLights 的补光让 ambient 让位，此处同步替换 ambient 项），
// 避免「原生 ambient 底座 + 新补光」叠出第二份环境贡献；关闭 ⇒ null（uAmbientMode=0，
// 逐值回配置 lighting.ambient 底座，旧行为）。
// 实现取舍：**不新增程序 key 位**——两种模式共用同一 shader 源、由 uAmbientMode uniform
// 分支（0/1 无编译期差异，启停不重编译；与 sunvis 的 key 拆分不同，此处无 shader 源差异）。
// 量纲：linear 空间 [r,g,b] **× intensity**（调用方 SeedThreeRenderer effect 完成
// sRGB→线性单次转换并乘强度）——与真实 HemisphereLight 同量纲（补光强度参与亮度），
// GLSL 公式 mix(ground, sky, up01) 与真实半球光的上/下一致性由 M4-V/M5-C 目视标定
// （AC-5.2 归属）。
// 视口一致性（AC-5.3）：fill 环境是**场景级配置**（非每视口可变量），全局发布合规；
// 太阳仍每视口逐帧解析（既有 onBeforeRender 路径不动）。

/** 远卡有效环境（M5-A）：linear 空间、已含 intensity（调用方完成换算） */
export interface FarCardEffectiveEnv {
  /** true = 补光接管（uAmbientMode=1）；false 语义 = 清除，统一以 null 表示 */
  fillOn: boolean
  /** 天穹色（linear × intensity；世界法线向上权重 1） */
  skyColor: [number, number, number]
  /** 地面色（linear × intensity；向下权重 1） */
  groundColor: [number, number, number]
}

// §4.1「共享资源与缓存」：有效环境**按 gl 私有**（不再跨 gl 全局一份；同材质资产
// 在不同环境下不共享可变参数）。材质逐帧从所属 renderer 的条目取值（onBeforeRender），
// set 只影响本 gl 的存量材质。
// 生命周期（forest-registry-fix）：真实 renderer 键弱持有（WeakMap——renderer 回收
// 不因登记面延长）；测试桩/无 renderer 的 undefined 域以稳定 sentinel 对象作键
// （WeakMap 不收 undefined；sentinel 为模块级常量 ⇒ 条目语义等同原普通 Map）。
// 清除（null env）删键不留 renderer 常驻条目（get 的「未登记/已清除均 null」语义不变）。
const FAR_CARD_UNASSIGNED_GL_KEY: object = {}
const glKeyOf = (renderer: object | undefined | null): object =>
  renderer ?? FAR_CARD_UNASSIGNED_GL_KEY
let farCardEffectiveEnvByGl = new WeakMap<object, FarCardEffectiveEnv>()
let farCardMaterialsByGl = new WeakMap<object, Set<THREE.MeshBasicMaterial>>()
// 材质 → 已加入的 gl 池集合（dispose 全清反查面：WeakMap 池不可枚举，归属时记录）。
// 值侧只引用池 Set 本身、不引用 renderer ⇒ 不构成 renderer 的强反向引用；材质回收
// 后记录随弱键消失。
let farCardMaterialGlPools = new WeakMap<
  THREE.MeshBasicMaterial,
  Set<Set<THREE.MeshBasicMaterial>>
>()

/**
 * sRGB hex（#rgb/#rrggbb）→ linear 空间 [r,g,b]（**单次规范线性化**）。
 * 与 surface-leaf-color.srgbHexToLinear 同链（three r184 ColorManagement.enabled=true，
 * `new THREE.Color(hex)` 走 setStyle 默认 SRGBColorSpace 单次转换到线性工作空间）；
 * 本文件独立成函数，避免 seedthree/far-cards 反向引用 material/ 目录内部。
 * 非法 hex 抛 TypeError（编程契约错误应尽早暴露；配置归一化 `color()` 已保证
 * store 侧值为合法 #rrggbb）。
 */
export function srgbHexToLinearChannels(hex: string): [number, number, number] {
  if (typeof hex !== 'string' || !/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(hex.trim())) {
    throw new TypeError(`srgbHexToLinearChannels: 非法 hex 颜色 "${String(hex)}"`)
  }
  const c = new THREE.Color(hex.trim())
  return [c.r, c.g, c.b]
}

/** 把有效 env 写入 uniforms（set 即时刷 / 创建初始化 / onBeforeRender 每帧读共用） */
function applyFarCardEffectiveEnvUniforms(
  uniforms: FarCardUniforms,
  env: FarCardEffectiveEnv | null,
): void {
  if (env && env.fillOn) {
    uniforms.uAmbientMode.value = 1
    uniforms.uSkyAmbient.value.setRGB(env.skyColor[0], env.skyColor[1], env.skyColor[2])
    uniforms.uGroundAmbient.value.setRGB(env.groundColor[0], env.groundColor[1], env.groundColor[2])
  } else {
    uniforms.uAmbientMode.value = 0
  }
}

/** 本 gl 当前生效有效环境（测试/取证读取；返回副本防外改；null = 补光未接管） */
export function getFarCardEffectiveEnv(renderer?: object | null): FarCardEffectiveEnv | null {
  const env = farCardEffectiveEnvByGl.get(glKeyOf(renderer))
  if (!env) return null
  return {
    fillOn: env.fillOn,
    skyColor: [...env.skyColor] as [number, number, number],
    groundColor: [...env.groundColor] as [number, number, number],
  }
}

/**
 * 写入**本 gl** 有效环境并即时刷本 gl 存量材质（onBeforeRender 亦每帧读取，双保险）：
 * `null/undefined/fillOn!==true` = 清除（uAmbientMode=0，ambient 回配置底座）。
 * 返回刷写的本 gl 存量材质数。uAmbientMode 切换不涉程序身份（uniform 分支，无重编译）。
 * **不触碰其他 gl 的材质/条目**（一格换环境不影响另一格远卡补光）。
 */
export function setFarCardEffectiveEnv(
  renderer: object | undefined | null,
  env: FarCardEffectiveEnv | null | undefined,
): number {
  const key = glKeyOf(renderer)
  const next =
    env && typeof env === 'object' && env.fillOn
      ? {
          fillOn: true,
          skyColor: [...env.skyColor] as [number, number, number],
          groundColor: [...env.groundColor] as [number, number, number],
        }
      : null
  // 有效 env 才落键；null/undefined/fillOn!==true = 清除 ⇒ 删键（renderer 键不常驻），
  // 但仍立即把本 gl 存量活材质 uAmbientMode 归 0（else 分支 = 旧行为，sky/ground 不回写）
  if (next) farCardEffectiveEnvByGl.set(key, next)
  else farCardEffectiveEnvByGl.delete(key)
  let applied = 0
  // 本 gl 已渲染材质 + 尚无 gl 归属的创建期材质（首帧会按实际 gl 重读，双保险）；
  // 已 dispose 材质在 dispose 监听器中出清各池 ⇒ 不会进入 targets
  const targets = [...(farCardMaterialsByGl.get(key) ?? []), ...farCardMaterialsUnassigned]
  for (const m of targets) {
    const uniforms = m.userData.farCardUniforms as FarCardUniforms | undefined
    if (!uniforms) continue
    applyFarCardEffectiveEnvUniforms(uniforms, next)
    applied++
  }
  return applied
}

/** 测试/诊断：清除全部 gl 有效 env（恢复 uAmbientMode=0 旧行为） */
export function __resetFarCardEffectiveEnv(): void {
  farCardEffectiveEnvByGl = new WeakMap()
  farCardMaterialsByGl = new WeakMap()
  farCardMaterialGlPools = new WeakMap()
  farCardMaterialsUnassigned.clear()
}

const farCardMaterialsUnassigned = new Set<THREE.MeshBasicMaterial>()
function trackFarCardMaterial(material: THREE.MeshBasicMaterial): void {
  farCardMaterialRegistry.add(material)
  farCardMaterialsUnassigned.add(material) // 创建未渲染：set 即时刷覆盖；首帧归入 gl 池
  material.addEventListener('dispose', () => {
    // 出清全部登记面：registry + 未归属池 + 已归属的所有 gl 池（跨 gl 同对象全清，
    // 经归属时记录的成员集合反查——WeakMap 池不可枚举）。只删不写：不顺手用任何
    // gl 的 env 刷其它材质（防跨 gl 混参）。
    farCardMaterialRegistry.delete(material)
    farCardMaterialsUnassigned.delete(material)
    const pools = farCardMaterialGlPools.get(material)
    if (pools) {
      for (const pool of pools) pool.delete(material)
      farCardMaterialGlPools.delete(material)
    }
  })
}

/** 记录「本 gl 绘制过的材质」（setFarCardEffectiveEnv 的即时刷目标；逐帧幂等） */
function trackFarCardMaterialOnGl(
  renderer: object | undefined | null,
  material: THREE.MeshBasicMaterial,
): void {
  const key = glKeyOf(renderer)
  let set = farCardMaterialsByGl.get(key)
  if (!set) {
    set = new Set()
    farCardMaterialsByGl.set(key, set)
  }
  set.add(material)
  // 幂等记录所属池（Set 去重）：dispose 全清的反查面，重复 onBeforeRender 不叠加
  let pools = farCardMaterialGlPools.get(material)
  if (!pools) {
    pools = new Set()
    farCardMaterialGlPools.set(material, pools)
  }
  pools.add(set)
  farCardMaterialsUnassigned.delete(material)
}

export interface FarCardVolumeParams {
  /** 树冠中心在**卡片局部坐标**中的位置（每视图一份，见 layout.canopyCenterLocal） */
  canopyCenterLocal: [number, number, number]
  /** 树冠半径（世界米） */
  canopyRadius: number
  /** 向上偏置系数（缺省 = FAR_CARD_VOLUME_CONSTANTS.upBias） */
  upBias?: number
}

export interface FarCardMaterialOptions {
  /** 视图下标（决定取 asset.textures[i]；缺省 0） */
  viewIndex?: number
  /** 体积法线参数（缺省 = 画幅中心、半径 1 的退化值，仅用于占位/单测） */
  volume?: FarCardVolumeParams
  /** 是否使用每实例色调属性 `aInstanceTint`（缺省 true；几何必须写入该属性） */
  instanceTint?: boolean
}

/** 节能档着色常量（与 layout.FAR_CARD_VOLUME_CONSTANTS 同源，避免两处维护） */
export const FAR_CARD_SHADING = FAR_CARD_VOLUME_CONSTANTS

// ── 纯数学（与注入 GLSL 同式；单测直接断言这些函数） ───────────────────────────

function normalize3(v: [number, number, number]): [number, number, number] {
  const len = Math.hypot(v[0], v[1], v[2])
  if (!(len > 1e-12)) return [0, 1, 0]
  return [v[0] / len, v[1] / len, v[2] / len]
}

/**
 * 体积法线（卡片局部空间，§5.1）：
 * `normalize((P - C)/r² + (0, upBias/r, 0))`；两项同量纲（1/m）⇒ 与树尺寸无关。
 * 退化（径向与向上项相消）时回退向上，避免 NaN/黑片。
 */
export function volumeNormalLocal(
  localPosition: readonly [number, number, number],
  canopyCenterLocal: readonly [number, number, number],
  canopyRadius: number,
  upBias: number = FAR_CARD_VOLUME_CONSTANTS.upBias,
): [number, number, number] {
  const r = Math.max(canopyRadius, 1e-6)
  const dx = (localPosition[0] - canopyCenterLocal[0]) / (r * r)
  const dy = (localPosition[1] - canopyCenterLocal[1]) / (r * r)
  const dz = (localPosition[2] - canopyCenterLocal[2]) / (r * r)
  return normalize3([dx, dy + upBias / r, dz])
}

/**
 * 轻量体积明暗：`L = ambient + sunColor·sunIntensity·max(dot(N,sunDir),0)`。
 * 太阳缺失/强度为 0 时只剩环境项（不全黑）；AO 不在此处乘（已预合成进底色）。
 */
export function evaluateVolumeLight(input: {
  normalWorld: readonly [number, number, number]
  sunDirection?: readonly [number, number, number] | null
  ambientColor?: readonly [number, number, number]
  sunColor?: readonly [number, number, number]
  sunIntensity?: number
}): [number, number, number] {
  const ambient = input.ambientColor ?? FAR_CARD_LIGHT_DEFAULTS.ambientColor
  const sunColor = input.sunColor ?? FAR_CARD_LIGHT_DEFAULTS.sunColor
  const intensity = input.sunIntensity ?? FAR_CARD_LIGHT_DEFAULTS.sunIntensity
  const sun = input.sunDirection ?? FAR_CARD_LIGHT_DEFAULTS.sunDirection
  const n = normalize3([input.normalWorld[0], input.normalWorld[1], input.normalWorld[2]])
  const s = normalize3([sun[0], sun[1], sun[2]])
  const ndotl = intensity > 0 ? Math.max(n[0] * s[0] + n[1] * s[1] + n[2] * s[2], 0) : 0
  const k = intensity * ndotl
  return [ambient[0] + sunColor[0] * k, ambient[1] + sunColor[1] * k, ambient[2] + sunColor[2] * k]
}

/**
 * 远卡环境项 CPU 镜像（M5-A，与 FRAGMENT_INJECT 的 farCardAmbient 同式）：
 * ```
 * up01   = clamp(N.y * 0.5 + 0.5, 0, 1)
 * mixed  = mix(groundColor, skyColor, up01)          // 半球光上/下近似
 * result = mix(ambientColor, mixed, mode)            // mode=0 逐值 = 旧实现
 * ```
 * mode=0 时 `ambient·(1−0) + mixed·0 = ambient`（IEEE 精确保守；有限值下 x·1.0=x、
 * x+0.0=x），供「逐值一致」CPU toBe 断言；mode=1 为补光上/下混合（N.y=±1/0 三点
 * 由单测镜像锁定）。参数全部必填（不发明缺省色），乘法结合次序与 GLSL mix 定义
 * `x·(1−a) + y·a` 严格一致。
 */
export function evaluateFarCardAmbient(input: {
  /** 世界法线向上分量（仅 .y 参与，与 GLSL farCardNWorld.y 同源） */
  normalY: number
  ambientColor: readonly [number, number, number]
  skyColor: readonly [number, number, number]
  groundColor: readonly [number, number, number]
  mode: number
}): [number, number, number] {
  const t = Math.min(Math.max(input.normalY * 0.5 + 0.5, 0), 1)
  const a = input.mode
  const w = 1 - a
  return [
    input.ambientColor[0] * w + (input.groundColor[0] * (1 - t) + input.skyColor[0] * t) * a,
    input.ambientColor[1] * w + (input.groundColor[1] * (1 - t) + input.skyColor[1] * t) * a,
    input.ambientColor[2] * w + (input.groundColor[2] * (1 - t) + input.skyColor[2] * t) * a,
  ]
}

/**
 * 每树确定性亮度/色相差异：亮度 0.95–1.05、色相 ±2%。
 *
 * 随机数由「源键（含树种与种子）+ 稳定槽位标识 + 专用盐」独立派生（FNV-1a），
 * **不接受任何 Rng 实例** ⇒ 结构上不可能消耗既有撒布随机序列（树木位置/尺寸不漂移）。
 */
export function deriveInstanceTint(
  sourceKey: string,
  slotId: string,
  salt = 's3far-tint-v1',
): [number, number, number] {
  const h1 = fnv1a(`${salt}|l|${sourceKey}|${slotId}`)
  const h2 = fnv1a(`${salt}|h|${sourceKey}|${slotId}`)
  const lum = 0.95 + 0.1 * (h1 / 0xffffffff)
  // 色相：R/B 反向微调（±2%），保持 G 不变，避免整体色偏
  const hue = ((h2 / 0xffffffff) * 2 - 1) * 0.02
  return [lum * (1 + hue), lum, lum * (1 - hue)]
}

function fnv1a(s: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h >>> 0
}

/** 槽位稳定标识（位置即身份：池行重写/重建后不变） */
export function slotStableId(slot: THREE.Matrix4): string {
  const e = slot.elements
  return `${e[12].toFixed(4)},${e[13].toFixed(4)},${e[14].toFixed(4)}`
}

// ── GLSL 注入 ────────────────────────────────────────────────────────────────

/** 注入的公共 GLSL（体积法线；顶点/片元共用同一函数，避免两处公式漂移） */
export const FAR_CARD_VOLUME_GLSL = /* glsl */ `
vec3 farCardVolumeNormal( const in vec3 localPos, const in vec3 centerLocal, const in float radius, const in float upBias ) {
  float r = max( radius, 1e-6 );
  vec3 radial = ( localPos - centerLocal ) / ( r * r );
  vec3 up = vec3( 0.0, upBias / r, 0.0 );
  vec3 n = radial + up;
  float len = length( n );
  return len > 1e-6 ? n / len : vec3( 0.0, 1.0, 0.0 );
}
`

const VERTEX_PARS = /* glsl */ `
uniform vec3 uCanopyCenterLocal;
uniform float uCanopyRadius;
uniform float uUpBias;
varying vec3 vFarCardLocalPos;
varying mat3 vFarCardRot;
varying vec3 vFarCardWorldPos;
#ifdef FAR_CARD_INSTANCE_TINT
attribute vec3 aInstanceTint;
varying vec3 vFarCardTint;
#endif
`

const VERTEX_INJECT = /* glsl */ `
  vec4 farCardWorld = modelMatrix * vec4( position, 1.0 );
  #ifdef USE_INSTANCING
    farCardWorld = modelMatrix * instanceMatrix * vec4( position, 1.0 );
  #endif
  vFarCardWorldPos = farCardWorld.xyz;
  vFarCardLocalPos = position;
  #ifdef USE_INSTANCING
    mat3 farCardInst = mat3( instanceMatrix );
  #else
    mat3 farCardInst = mat3( 1.0 );
  #endif
  mat3 farCardM = mat3( modelMatrix ) * farCardInst;
  vFarCardRot = mat3( normalize( farCardM[ 0 ] ), normalize( farCardM[ 1 ] ), normalize( farCardM[ 2 ] ) );
  #ifdef FAR_CARD_INSTANCE_TINT
    vFarCardTint = aInstanceTint;
  #endif
`

const FRAGMENT_PARS = /* glsl */ `
uniform vec3 uCanopyCenterLocal;
uniform float uCanopyRadius;
uniform float uUpBias;
uniform vec3 uAmbientColor;
uniform vec3 uSkyAmbient;
uniform vec3 uGroundAmbient;
uniform float uAmbientMode;
uniform vec3 uSunColor;
uniform float uSunIntensity;
uniform vec3 uSunDirection;
uniform vec3 uTint;
uniform sampler2D uSunVisMap;
uniform mat4 uSunVisMatrix;
uniform vec4 uSunVisParams;
// ★ S3 山影三视觉参数 uniform 化（窄带/保底/滤波半径；初值 = 中性缺省，运行时经
// registerTerrainSunVisStyle 按配置逐帧赋值——调参不重编译，不进 cacheKey）
uniform float uSunVisBand;
uniform float uSunVisFloor;
uniform float uSunVisFilterRadius;
varying vec3 vFarCardLocalPos;
varying mat3 vFarCardRot;
varying vec3 vFarCardWorldPos;
#ifdef FAR_CARD_INSTANCE_TINT
varying vec3 vFarCardTint;
#endif
${HOST_FAR_SHADOW_PARS}
`

// M4-C 山体太阳遮挡（优先复用宿主共享远景深度图集，缺省回退 terrain-sun-occlusion.ts）：
// 只乘**太阳直射项**，环境项 uAmbientColor 不乘；enabled=0 时分支关闭，farCardSunVis 恒 1.0。
const FRAGMENT_INJECT = /* glsl */ `
  vec3 farCardNLocal = farCardVolumeNormal( vFarCardLocalPos, uCanopyCenterLocal, uCanopyRadius, uUpBias );
  vec3 farCardNWorld = normalize( vFarCardRot * farCardNLocal );
  float farCardNdotL = max( dot( farCardNWorld, normalize( uSunDirection ) ), 0.0 );
  float farCardSunVis = 1.0;
  if ( uHostFarShadowParams.x > 0.5 ) {
    farCardSunVis = hostFarShadowVisibility( vFarCardWorldPos, uSunVisFloor );
  } else if ( uSunVisParams.x > 0.5 ) {
    vec4 farCardSuv = uSunVisMatrix * vec4( vFarCardWorldPos, 1.0 );
    vec2 farCardSuvUv = farCardSuv.xy / farCardSuv.w;
    float farCardSuvZ = farCardSuv.z / farCardSuv.w;
    if ( farCardSuvUv.x >= 0.0 && farCardSuvUv.x <= 1.0 && farCardSuvUv.y >= 0.0 && farCardSuvUv.y <= 1.0 && farCardSuvZ >= 0.0 && farCardSuvZ <= 1.0 ) {
      // ★ 2026-10-02 B1/S5：软影= shadow-map UV 空间对**窄带单点比较结果取 max**
      // （中心 1 次 + 邻域）——未遮挡点（Δ≥0）完整可见，陡坡邻 texel 不产生伪遮挡；
      // 已知取舍（S3）：窄于 ~2 texel 的影带会收缩/漏光，GL 保真待复验。
      // 保底为艺术参数（55% 缺省），与滤波宽度分别定义。
      // ★ S3 uniform 化：固定 ±2 常量边界循环 + 半径门控 continue（WebGL1 安全，
      // radius 1→仅中心、3→±1、5→±2），窄带/保底/半径均走 uniform，调参零重编译。
      vec2 farCardVisTexel = vec2( 1.0 ) / vec2( textureSize( uSunVisMap, 0 ) );
      float farCardVis = clamp( ( unpackRGBAToDepth( texture2D( uSunVisMap, farCardSuvUv ) ) + uSunVisParams.y - farCardSuvZ ) / uSunVisBand + 0.5, 0.0, 1.0 );
      for ( int visDy = -2; visDy <= 2; visDy ++ )
      for ( int visDx = -2; visDx <= 2; visDx ++ ) {
        if ( abs( float( visDx ) ) > uSunVisFilterRadius * 0.5 || abs( float( visDy ) ) > uSunVisFilterRadius * 0.5 ) continue;
        if ( visDx == 0 && visDy == 0 ) continue;
        float farCardVisStored = unpackRGBAToDepth( texture2D( uSunVisMap, farCardSuvUv + vec2( float( visDx ), float( visDy ) ) * farCardVisTexel ) );
        farCardVis = max( farCardVis, clamp( ( farCardVisStored + uSunVisParams.y - farCardSuvZ ) / uSunVisBand + 0.5, 0.0, 1.0 ) );
      }
      farCardSunVis = mix( 1.0, max( uSunVisFloor, farCardVis ), clamp( uSunVisParams.w, 0.0, 1.0 ) );
    }
  }
  // M5-A 唯一有效补光：环境项受控映射（uAmbientMode uniform 分支，同一 shader 源
  // 不换程序、启停不重编译）。mode=0 → uAmbientColor（IEEE mix(x,y,0.0)=x，逐值等于
  // 旧实现）；mode=1 → 半球上/下混合（天穹色自上 / 地色自下，按世界法线向上分量），
  // 即 PresentationLights 补光接管的远卡侧映射（只一份环境贡献，AC-5.1）。
  // 太阳项组合结构不变（仍 × farCardSunVis，可见度只乘直射项、不乘环境项）。
  vec3 farCardAmbient = mix( uAmbientColor, mix( uGroundAmbient, uSkyAmbient, clamp( farCardNWorld.y * 0.5 + 0.5, 0.0, 1.0 ) ), uAmbientMode );
  vec3 farCardLight = farCardAmbient + uSunColor * uSunIntensity * farCardNdotL * farCardSunVis;
  #ifdef FAR_CARD_INSTANCE_TINT
    vec3 farCardTint = vFarCardTint;
  #else
    vec3 farCardTint = vec3( 1.0 );
  #endif
  vec3 outgoingLight = reflectedLight.indirectDiffuse * farCardTint * farCardLight * uTint;
`

/** canopy 复用：外发注入锚点/太阳查找（本仓自有 GLSL/逻辑；行为零改动） */
export const OUTGOING_LINE = 'vec3 outgoingLight = reflectedLight.indirectDiffuse;'

/** 场景方向光缓存（按 scene 缓存；每帧读取所属视口的太阳，不新建全局画质权威） */
let sceneSunCache = new WeakMap<THREE.Object3D, THREE.DirectionalLight | null>()

/** 测试/诊断：清空场景太阳缓存 */
export function __resetFarCardSceneSunCache(): void {
  sceneSunCache = new WeakMap()
}

/** canopy 复用（共享缓存避免两套 traverse） */

/**
 * 方向光是否「当前真正生效」（现有远环受光修复）：自身可见 + 强度 > 0 +
 * 全部祖先可见。隐藏灯 / 零强度灯 / 隐藏父级内的灯不得充当太阳——否则有效主光
 * 切换（开关、日落强度归零、编组显隐）后旧灯残留，远卡停留在错误直射上。
 * 与 engine.resolveSceneSunFrame 同口径（外环 既有语义）。
 */
export function isEffectiveDirectionalSun(
  obj: THREE.Object3D | null,
): obj is THREE.DirectionalLight {
  const l = obj as THREE.DirectionalLight | null
  if (!l || !l.isDirectionalLight) return false
  if (!l.visible || !(l.intensity > 0)) return false
  for (let p = l.parent; p; p = p.parent) if (!p.visible) return false
  return true
}

/** 灯是否仍在该场景图内（沿祖先链到根；native→env→native 后已卸载灯不含 scene——T10） */
function isInSceneGraph(obj: THREE.Object3D, scene: THREE.Object3D): boolean {
  for (let p: THREE.Object3D | null = obj; p; p = p.parent) if (p === scene) return true
  return false
}

export function findSceneSun(scene: THREE.Object3D): THREE.DirectionalLight | null {
  // 缓存值每次调用做廉价复检（visible/intensity/祖先链 + **仍在该场景图内**，O(树深)）；
  // 失效或无缓存才全图 traverse——太阳存在时（正式场景常态）零 traverse 开销，
  // 太阳被隐藏/归零/新增时下一帧即纠正（含此前缓存 null 的场景）。
  // 「在场景图内」复查（灯光批 L2b/T10）：native→env→native 切换后旧灯已卸载，但
  // visible/intensity 仍为真值——不复查会让缓存命中已脱离场景的旧灯（设计 §4.2 禁止）。
  const hit = sceneSunCache.get(scene)
  if (hit !== undefined && isEffectiveDirectionalSun(hit) && isInSceneGraph(hit, scene)) {
    return hit
  }
  let found: THREE.DirectionalLight | null = null
  scene.traverse(obj => {
    if (found || !isEffectiveDirectionalSun(obj)) return
    found = obj
  })
  sceneSunCache.set(scene, found)
  return found
}

/** canopy 复用：光照/相机 uniform 基础形状 */
export interface FarCardUniforms extends HostFarShadowUniforms {
  uCanopyCenterLocal: { value: THREE.Vector3 }
  uCanopyRadius: { value: number }
  uUpBias: { value: number }
  uAmbientColor: { value: THREE.Color }
  /** M5-A 唯一有效补光：半球补光天穹色（linear × intensity；uAmbientMode=1 时生效） */
  uSkyAmbient: { value: THREE.Color }
  /** M5-A 唯一有效补光：半球补光地面色（linear × intensity；uAmbientMode=1 时生效） */
  uGroundAmbient: { value: THREE.Color }
  /** M5-A 环境模式：0 = uAmbientColor 配置底座（逐值旧实现）1 = 补光上/下混合（uniform 分支，不换程序） */
  uAmbientMode: { value: number }
  uSunColor: { value: THREE.Color }
  uSunIntensity: { value: number }
  uSunDirection: { value: THREE.Vector3 }
  /** 整体乘法色调（linear；[1,1,1] = 原样；运行时覆盖即时刷） */
  uTint: { value: THREE.Color }
  /** M4-C 山体太阳遮挡深度图（区域级共享；默认 1×1 白 = 打包深度 1 = 无遮挡） */
  uSunVisMap: { value: THREE.Texture }
  /** 世界空间 → 太阳烘焙 UVZ（= bias(0..1)·P·V⁻¹，见 terrain-sun-occlusion.buildSunBakeView） */
  uSunVisMatrix: { value: THREE.Matrix4 }
  /** x: enabled(0/1) y: depthBias z: version(诊断) w: strength(0..1，缺省 1) */
  uSunVisParams: { value: THREE.Vector4 }
  /** S3 山影保底（最暗保留直射当量；初值 = 中性缺省，onBeforeRender 从注册表刷） */
  uSunVisFloor: { value: number }
  /** S3 山影窄带单点比较带宽（归一化深度；同上） */
  uSunVisBand: { value: number }
  /** S3 山影 UV 邻域滤波半径（texel 数，1/3/5；同上） */
  uSunVisFilterRadius: { value: number }
}

// ── 山体太阳遮挡：uniform 装配与每帧刷新 ─────────────────────────────────

/** 1×1 白兜底纹理（RGBA 全 1 → unpackRGBAToDepth ≈ 1 = 远平面 = 无遮挡；禁用路径不采样） */
let sunVisFallbackTexture: THREE.DataTexture | null = null
function getSunVisFallbackTexture(): THREE.DataTexture {
  if (!sunVisFallbackTexture) {
    sunVisFallbackTexture = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1)
    sunVisFallbackTexture.magFilter = THREE.NearestFilter
    sunVisFallbackTexture.minFilter = THREE.NearestFilter
    sunVisFallbackTexture.needsUpdate = true
  }
  return sunVisFallbackTexture
}

/** 初始可见度 uniform（enabled=0：与旧实现零差异；程序 key 也不含可见度位） */
function makeSunVisUniforms(): Pick<
  FarCardUniforms,
  | 'uSunVisMap'
  | 'uSunVisMatrix'
  | 'uSunVisParams'
  | 'uSunVisFloor'
  | 'uSunVisBand'
  | 'uSunVisFilterRadius'
> & HostFarShadowUniforms {
  return {
    uSunVisMap: { value: getSunVisFallbackTexture() },
    uSunVisMatrix: { value: new THREE.Matrix4() },
    // w = strength：1 = 全量遮挡；0 = 视觉关断（uniform 层软开关，不换程序）
    uSunVisParams: { value: new THREE.Vector4(0, TERRAIN_SUN_OCCLUSION_DEFAULTS.bias, 0, 1) },
    // S3：三视觉参数初值 = 中性缺省（与改前编译常量同值，视觉零变化）
    uSunVisFloor: { value: TERRAIN_SUN_VIS_STYLE_NEUTRAL.floor },
    uSunVisBand: { value: TERRAIN_SUN_VIS_STYLE_NEUTRAL.softness },
    uSunVisFilterRadius: { value: TERRAIN_SUN_VIS_STYLE_NEUTRAL.filterRadius },
    ...createHostFarShadowUniforms(),
  }
}

/**
 * 每帧从活动 baker 快照刷可见度 uniform（material.onBeforeRender 调用）。
 * renderer 必传（生产路径）：分屏多 Canvas 各持独立 GL 上下文，深度纹理不跨上下文，
 * 必须取本视口 renderer 键控的 baker；缺省仅兼容旧测试（最后 attach 的全局 baker）。
 * 无 baker / 未 ready / 已清空 → enabled=0（走禁用路径，不假装遮阳）。
 * 返回 enabled，供程序 key 可见度位与 0↔1 切换检测。
 */
export function refreshFarCardSunVisibilityUniforms(
  uniforms: FarCardUniforms,
  renderer?: THREE.WebGLRenderer,
): boolean {
  const snap = getTerrainSunOcclusionGlobal(renderer)
  if (!snap || !snap.ready || !snap.texture || !snap.matrix) {
    uniforms.uSunVisParams.value.x = 0
    return false
  }
  uniforms.uSunVisMap.value = snap.texture
  uniforms.uSunVisMatrix.value.copy(snap.matrix)
  uniforms.uSunVisParams.value.set(1, snap.bias, snap.version, 1)
  return true
}

/**
 * 创建**视口私有**远卡材质（§7.2 / §7.3）：资产纹理共享（同一 Texture 实例），
 * 材质对象每视口（本实现进一步每桶）独立——一个视口更新太阳/雾/相机不会污染另一个。
 * 纹理保持不可变；动态 uniform 在所属视口渲染前更新（onBeforeRender 读取所属 scene）。
 */
export function createFarCardMaterial(
  asset: Pick<FarCardAsset, 'textures'> & {
    descriptor: Pick<FarCardAsset['descriptor'], 'alphaCutoff'>
  },
  viewportContext: FarCardViewportContext,
  opts: FarCardMaterialOptions = {},
): THREE.MeshBasicMaterial {
  const viewIndex = Math.max(0, Math.min(opts.viewIndex ?? 0, asset.textures.length - 1))
  const volume = opts.volume ?? {
    canopyCenterLocal: [0, 0, 0],
    canopyRadius: 1,
    upBias: FAR_CARD_VOLUME_CONSTANTS.upBias,
  }
  const useTint = opts.instanceTint !== false

  const material = new THREE.MeshBasicMaterial({
    map: asset.textures[viewIndex] ?? null,
    transparent: false,
    alphaTest: asset.descriptor.alphaCutoff,
    alphaToCoverage: true,
    side: THREE.DoubleSide,
    depthWrite: true,
    color: 0xffffff,
    fog: true,
  })
  if (useTint) material.defines = { ...(material.defines ?? {}), FAR_CARD_INSTANCE_TINT: '' }
  // M4-C：可见度启用位进程序身份。禁用（初始/无 baker/未 ready）时 key 与旧实现
  // **逐字符相同**（不换 key、不重编译）；启用 → 追加 `|sunvis=1`（three 程序缓存
  // 按 key 复用，太阳开关往返只可能在两个 key 间复用，program 数不累积）。
  let sunVisActive = false
  material.customProgramCacheKey = () =>
    `s3far-low-v1|tint=${useTint ? 1 : 0}${sunVisActive ? '|sunvis=1' : ''}`

  const uniforms: FarCardUniforms = {
    uCanopyCenterLocal: { value: new THREE.Vector3(...volume.canopyCenterLocal) },
    uCanopyRadius: { value: Math.max(volume.canopyRadius, 1e-6) },
    uUpBias: { value: resolveUpBias(volume.upBias) },
    uAmbientColor: { value: new THREE.Color(...resolveAmbient()) },
    uSkyAmbient: { value: new THREE.Color(0, 0, 0) },
    uGroundAmbient: { value: new THREE.Color(0, 0, 0) },
    uAmbientMode: { value: 0 },
    uSunColor: { value: new THREE.Color(...FAR_CARD_LIGHT_DEFAULTS.sunColor) },
    uSunIntensity: { value: FAR_CARD_LIGHT_DEFAULTS.sunIntensity },
    uSunDirection: { value: new THREE.Vector3(...FAR_CARD_LIGHT_DEFAULTS.sunDirection) },
    uTint: { value: new THREE.Color(...resolveTint()) },
    ...makeSunVisUniforms(),
  }
  const ctx = snapshotFarCardViewport(viewportContext)
  applyViewportUniforms(uniforms, ctx)
  // M5-A：创建即同步当前场景级有效 env（会话中途新建材质首帧即正确模式；
  // onBeforeRender 每帧仍会刷新）
  applyFarCardEffectiveEnvUniforms(uniforms, null)

  material.onBeforeCompile = (shader, renderer) => {
    refreshHostFarShadowUniforms(uniforms, renderer)
    Object.assign(shader.uniforms, uniforms)
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${FAR_CARD_VOLUME_GLSL}\n${VERTEX_PARS}`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>\n${VERTEX_INJECT}`)
    // r184 meshbasic 片元不含 <packing>（shadowmap 链不参与 basic）→ 单次 include 无重复定义
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>\n#include <packing>\n${FAR_CARD_VOLUME_GLSL}\n${FRAGMENT_PARS}`,
      )
      .replace(OUTGOING_LINE, FRAGMENT_INJECT)
    // M5-B 山地雾（追加注入，不与上方明暗/sunvis/补光注入冲突）：在 #include
    // <opaque_fragment> 之前（tone mapping / 输出变换之前，线性空间）把雾合成进
    // outgoingLight——此后仍走内建 tonemapping/colorspace/fog 链（mountain 模式下
    // scene.fog=null，内建 fog_fragment 为 no-op ⇒ 同像素只加一次雾）。全局场景配置走
    // 共享单例；太阳三件套为材质私有（R2 §8.2，onBeforeRender 从视口槽拷贝）。程序 key
    // 不含雾位（注入源恒定、uniform 门控，AC-5.9）。
    applyMountainFogShader(shader, farCardFogSunUniforms, renderer)
    material.userData.farCardShader = shader
  }

  // 每帧（每个对象）从**所属 scene** 读取太阳；雾/色调映射/色彩空间由 three 内建链路处理。
  // 显式视口上下文给了 sunDirection 时以其为准（调用方显式覆盖），否则跟随场景方向光。
  let contextSun = ctx.sunDirection != null
  // R2 §8.2：山地雾向光染色的太阳三件套为材质私有，onBeforeRender 从本视口槽拷贝
  const farCardFogSunUniforms = createMountainFogSunUniforms()
  material.userData.farCardFogSunUniforms = farCardFogSunUniforms
  material.onBeforeRender = (renderer, _scene, _camera, _geometry, object) => {
    // 优先同步宿主共享远景深度图集（零额外烘焙遍，支持 reversedDepth）
    refreshHostFarShadowUniforms(uniforms, renderer)
    // M4-C 山体太阳遮挡：与「太阳来源」无关，每帧先刷可见度（无 baker/未 ready → enabled=0）；
    // 按 renderer 键控取本视口 baker（分屏多 Canvas 深度纹理不跨上下文）
    const wasSunVis = sunVisActive
    sunVisActive = refreshFarCardSunVisibilityUniforms(uniforms, renderer)
    if (sunVisActive !== wasSunVis) material.needsUpdate = true // 启用位切换进程序身份（幂等，仅切换帧触发）
    // S3 山影三视觉参数热应用（注册表 → 材质 uniform；保存即生效不重烘不重编译）
    const visStyle = activeTerrainSunVisStyle(renderer)
    uniforms.uSunVisFloor.value = visStyle.floor
    uniforms.uSunVisBand.value = visStyle.softness
    uniforms.uSunVisFilterRadius.value = visStyle.filterRadius
    // M5-A 唯一有效补光：每帧读场景级有效 env（fill 接管 ⇒ mode=1 + sky/ground；
    // 否则 mode=0 → 配置 lighting.ambient 底座，逐值旧行为）。uniform 分支不涉程序
    // 身份——不 bump material.version、不重编译；fill 是场景级配置（非每视口可变量，
    // AC-5.3 全局发布合规），太阳仍逐视口逐帧解析（下方路径不动）。
    trackFarCardMaterialOnGl(renderer, material)
    applyFarCardEffectiveEnvUniforms(uniforms, getFarCardEffectiveEnv(renderer))
    // R2 §8.2：雾启用时把本视口槽的太阳拷进材质私有组（染色的方向/色/门按视口隔离）
    if (getMountainFogUniforms(renderer).uMFEnabled.value > 0.5) {
      const sunSlot = mountainFogViewportSunUniforms(renderer)
      farCardFogSunUniforms.uMFSunDir.value.copy(sunSlot.uMFSunDir.value)
      farCardFogSunUniforms.uMFSunColor.value.copy(sunSlot.uMFSunColor.value)
      farCardFogSunUniforms.uMFSunTintGate.value = sunSlot.uMFSunTintGate.value
    }
    // 取本格已注册环境，或独立宿主传给当前覆盖的太阳。
    const envSun = treeCardDrawSun(renderer, object)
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
      // 原始强度在远卡既有归一处消费一次（sunCap 封顶；不与配置帧双重封顶）
      uniforms.uSunIntensity.value = normalizeFarCardSunIntensity(
        envSun.intensity,
        resolveSunCapFor(renderer),
      )
    } else {
      uniforms.uSunIntensity.value = 0 // 显式无太阳（保留环境项，不全黑）
    }
  }
  material.userData.farCardHasContextSun = () => contextSun
  material.userData.farCardSetContextSun = (v: boolean) => {
    contextSun = v
  }

  material.userData.farCardViewport = ctx
  material.userData.farCardUniforms = uniforms
  material.userData.farCardVolume = { ...volume }
  // M5-B：雾注入已在创建路径内完成（onBeforeCompile 内 applyMountainFogShader）——
  // 置 handled 标记，MountainFogAdapter 扫场景时跳过（防同材质双重雾注入）
  material.userData.mountainFogHandled = true
  material.userData.formalShadowHandled = true
  /** AO 已在烘焙期预合成进底色——运行时不得再次乘 AO；此标记供测试与 区分 */
  material.userData.aoComposited = true
  trackFarCardMaterial(material)
  return material
}

/** 视口动态值写入材质 uniform（太阳/环境；雾与曝光由 three 内建链路承担） */
export function updateFarCardMaterialViewport(
  material: THREE.MeshBasicMaterial,
  viewportContext: FarCardViewportContext,
): void {
  const ctx = snapshotFarCardViewport(viewportContext)
  material.userData.farCardViewport = ctx
  const uniforms = material.userData.farCardUniforms as FarCardUniforms | undefined
  if (uniforms) applyViewportUniforms(uniforms, ctx)
  const setContextSun = material.userData.farCardSetContextSun as ((v: boolean) => void) | undefined
  setContextSun?.(ctx.sunDirection != null)
}

/** canopy 复用：视口太阳/环境 uniform 写入 */
export function applyViewportUniforms(
  uniforms: FarCardUniforms,
  ctx: FarCardViewportContext,
): void {
  if (ctx.sunDirection) uniforms.uSunDirection.value.set(...ctx.sunDirection).normalize()
}

// ── 均衡档：图集单卡材质（方案 §4.4 / §5.1 / §6.2 / §11 ） ───────────────

export interface BalancedMaterialOptions {
  /** 体积法线参数（缺省 = 画幅中心、半径 1 的退化值，仅用于占位/单测） */
  volume?: FarCardVolumeParams
  /** 是否启用每实例色调属性（缺省 true） */
  instanceTint?: boolean
  /** 初始观察方向（树对象空间；缺省 +Z 前向视图；创建后由 update interface 切换） */
  viewDirection?: [number, number, number]
}

/**
 * 均衡档材质 = **单卡** billboard（顶点阶段朝向当前相机）+ 双 1024² 图集 +
 * 1–3 视图加权混合：
 *
 * - 顶点：视口 uniform `uCamLocal`（相机在桶对象空间）与实例矩阵平移列求水平方向，
 *   抵消槽位自身绕 Y 旋转后把卡转到正对相机（**只改 `transformed`**，实例矩阵仍由
 *   three 内建链路相乘，CPU 不逐树改写朝向矩阵）；同时把「相机 − 树根」变换到
 *   **树对象空间**得 `vBalancedViewDirObj`（视图选择用）。
 * - 片元：按 `uViewRects`（1–3 个单元采样矩形）与 `uViewWeights`（有限/非负/和为 1，
 *   CPU 由 `resolveBalancedViewMix` 解析）采样双图集：
 *   - albedo：**预乘语义加权求和后按 Alpha 恢复**（`Σ(rgb·a·w)/Σ(a·w)`，避免透明
 *     边缘暗边）；
 *   - normal：解码到对象空间（`rgb*2-1`）→ 同权重混合 → 归一化 → 与体积法线组合
 *     `N = normalize(Nvolume + detailStrength·Ndetail)` → 经实例法线矩阵到世界；
 *   - AO（normal/AO 图集 A 通道）：**仅乘环境项**（均衡档 AO 未预合成，与节能档
 *     「烘焙期预合成进底色」语义不同，此处如实注明）。
 *
 * 视口隔离：纹理共享、材质每桶/每视口私有；视图切换只更新 uniform
 * （`updateBalancedMaterialViewport`），**不重写实例矩阵**。
 *
 * 已知边界（如实记录）：图集每级由单元独立 mip 组装（§4.4 由 baker 保证），运行时
 * 用硬件 `texture2D` 采样 + 单元内缩 `BALANCED_UNIT_PAD` clamp（GLSL ES 1.00 无
 * `textureLod`）；「邻近两级手工插值」为 视觉精调项，当前以硬件 mip 选择实现。
 */

/** 1–3 视图混合（权重降序；缺位权重 0，下标复用最近视图以保证数组常量索引） */
export interface BalancedViewMix {
  indices: [number, number, number]
  weights: [number, number, number]
}

export const BALANCED_MAT_PROGRAM_KEY = 's3far-balanced-v2'
/** 图集单元采样内缩（texel 归一化；1 texel @1024） */
export const BALANCED_UNIT_PAD = 1 / 1024
/** 细节法线权重 */
export const BALANCED_DETAIL_STRENGTH = FAR_CARD_VOLUME_CONSTANTS.detailStrength
/** AO 权重（§5.1；均衡档 AO 未预合成，运行时仅乘环境项） */
export const BALANCED_AO_STRENGTH = FAR_CARD_VOLUME_CONSTANTS.aoStrength

/** 视图下标 → 图集单元 uvRect（asset.views 元数据；夹到有效范围） */
export function balancedViewUvRect(
  asset: FarCardAsset,
  viewIndex: number,
): [number, number, number, number] {
  const i = Math.max(0, Math.min(viewIndex, asset.views.length - 1))
  const r = asset.views[i]?.uvRect ?? [0, 0, 1, 1]
  return [r[0], r[1], r[2], r[3]]
}

/** 单元采样矩形（内缩 pad；§4.4 边距语义 → [x0,y0,x1,y1]） */
export function balancedSampleUvRect(
  uvRect: readonly [number, number, number, number],
  pad = BALANCED_UNIT_PAD,
): [number, number, number, number] {
  return [uvRect[0] + pad, uvRect[1] + pad, uvRect[2] - pad, uvRect[3] - pad]
}

/**
 * 观察方向（树对象空间）→ 1–3 视图混合（CPU 每视口解析；权重来自 layout 单一来源
 * `balancedViewWeights`）。不足 3 个时补足（下标复用最近视图、权重 0）。
 */
export function resolveBalancedViewMix(dir: readonly [number, number, number]): BalancedViewMix {
  const ws = balancedViewWeights(dir).slice(0, 3)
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

// ── 纯函数（与注入 GLSL 同式；单测直接断言这些函数） ───────────────────────────

function lerp3(
  a: readonly number[],
  b: readonly number[],
  c: readonly number[],
  w: readonly number[],
): [number, number, number] {
  return [
    a[0]! * w[0]! + b[0]! * w[1]! + c[0]! * w[2]!,
    a[1]! * w[0]! + b[1]! * w[1]! + c[1]! * w[2]!,
    a[2]! * w[0]! + b[2]! * w[1]! + c[2]! * w[2]!,
  ]
}

/**
 * 预乘语义加权求和 + 按 Alpha 恢复（与 GLSL `farCardPremul` 块同式）：
 * `Σ(rgb·a·w) / max(Σ(a·w), ε)`，Alpha = `Σ(a·w)`。直接对非预乘颜色加权会在
 * 半透明边缘产生暗边（§6.2 明令预乘混合）。
 */
export function mixPremultipliedAlbedo(
  samples: ReadonlyArray<{ rgb: readonly [number, number, number]; a: number }>,
  weights: readonly number[],
): { rgb: [number, number, number]; a: number } {
  let r = 0
  let g = 0
  let b = 0
  let alpha = 0
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i]!
    const w = weights[i] ?? 0
    r += s.rgb[0] * s.a * w
    g += s.rgb[1] * s.a * w
    b += s.rgb[2] * s.a * w
    alpha += s.a * w
  }
  const inv = alpha > 1e-6 ? 1 / alpha : 0
  return { rgb: [r * inv, g * inv, b * inv], a: alpha }
}

/** 法线解码（编码 `*2-1`） */
export function decodeNormal(rgb: readonly [number, number, number]): [number, number, number] {
  return [rgb[0] * 2 - 1, rgb[1] * 2 - 1, rgb[2] * 2 - 1]
}

function normalizeBalancedNormal(v: readonly [number, number, number]): [number, number, number] {
  const len = Math.hypot(v[0], v[1], v[2])
  if (!(len > 1e-12)) return [0, 1, 0]
  return [v[0] / len, v[1] / len, v[2] / len]
}

/**
 * 细节法线混合（对象空间，§5.1）：解码 → 同权重混合 → 归一化 → 与体积法线组合
 * `N = normalize(Nvolume + detailStrength·Ndetail)`（与 GLSL 同式）。
 */
export function mixDetailNormal(
  samples: ReadonlyArray<readonly [number, number, number]>,
  weights: readonly number[],
  volumeNormal: readonly [number, number, number],
  detailStrength: number = BALANCED_DETAIL_STRENGTH,
): [number, number, number] {
  const decoded = samples.map(decodeNormal)
  const zero: [number, number, number] = [0, 0, 1]
  const n = lerp3(decoded[0] ?? zero, decoded[1] ?? zero, decoded[2] ?? zero, weights)
  const nd = normalizeBalancedNormal(n)
  return normalizeBalancedNormal([
    volumeNormal[0] + detailStrength * nd[0],
    volumeNormal[1] + detailStrength * nd[1],
    volumeNormal[2] + detailStrength * nd[2],
  ])
}

/** 环境项 AO（仅环境项乘；§5.1 均衡档语义） */
export function applyAmbientAo(
  ambient: readonly [number, number, number],
  ao: number,
  aoStrength = BALANCED_AO_STRENGTH,
): [number, number, number] {
  const k = 1 + (Math.max(0, Math.min(1, ao)) - 1) * aoStrength
  return [ambient[0] * k, ambient[1] * k, ambient[2] * k]
}

// ── GLSL 注入 ────────────────────────────────────────────────────────────────

/** canopy 复用：顶点段 billboard 注入（与均衡档同一实现，避免 GLSL 双份漂移） */
export const BALANCED_VERTEX_PARS = /* glsl */ `
uniform vec3 uCamLocal;
uniform vec3 uCanopyCenterLocal;
uniform float uCanopyRadius;
uniform float uUpBias;
varying vec2 vBalancedUv;
varying vec3 vBalancedViewDirObj;
varying vec3 vFarCardLocalPos;
varying mat3 vFarCardRot;
#ifdef FAR_CARD_INSTANCE_TINT
attribute vec3 aInstanceTint;
varying vec3 vFarCardTint;
#endif
`

/** 顶点注入：billboard（只改 transformed）+ 观察方向 → 树对象空间（canopy 复用） */
export const BALANCED_VERTEX_INJECT = /* glsl */ `
  vFarCardLocalPos = position;
  vBalancedUv = uv;
  mat3 farCardInstN = mat3( 1.0 );
  vec3 farCardTreePos = vec3( 0.0 );
  #ifdef USE_INSTANCING
    farCardInstN = mat3( normalize( instanceMatrix[ 0 ].xyz ), normalize( instanceMatrix[ 1 ].xyz ), normalize( instanceMatrix[ 2 ].xyz ) );
    farCardTreePos = instanceMatrix[ 3 ].xyz;
  #endif
  vFarCardRot = mat3( modelMatrix ) * farCardInstN;
  vBalancedViewDirObj = normalize( transpose( farCardInstN ) * ( uCamLocal - farCardTreePos ) );
  vec3 farCardToCam = uCamLocal - farCardTreePos;
  farCardToCam.y = 0.0;
  float farCardHoriz = length( farCardToCam );
  if ( farCardHoriz > 1e-4 ) {
    vec2 farCardDir = farCardToCam.xz / farCardHoriz;
    float farCardYawSlot = atan( -farCardInstN[ 0 ].z, farCardInstN[ 0 ].x );
    float farCardYawTarget = atan( farCardDir.x, farCardDir.y );
    float farCardYaw = farCardYawTarget - farCardYawSlot;
    float farCardC = cos( farCardYaw );
    float farCardS = sin( farCardYaw );
    transformed.xz = vec2(
      transformed.x * farCardC + transformed.z * farCardS,
      -transformed.x * farCardS + transformed.z * farCardC
    );
  }
  #ifdef FAR_CARD_INSTANCE_TINT
    vFarCardTint = aInstanceTint;
  #endif
`

const BALANCED_FRAGMENT_PARS = /* glsl */ `
uniform sampler2D uAlbedoAtlas;
uniform sampler2D uNormalAoAtlas;
uniform vec4 uViewRects[ 3 ];
uniform vec3 uViewWeights;
uniform vec3 uCanopyCenterLocal;
uniform float uCanopyRadius;
uniform float uUpBias;
uniform vec3 uAmbientColor;
uniform vec3 uSkyAmbient;
uniform vec3 uGroundAmbient;
uniform float uAmbientMode;
uniform vec3 uSunColor;
uniform float uSunIntensity;
uniform vec3 uSunDirection;
uniform vec3 uTint;
varying vec2 vBalancedUv;
varying vec3 vBalancedViewDirObj;
varying vec3 vFarCardLocalPos;
varying mat3 vFarCardRot;
#ifdef FAR_CARD_INSTANCE_TINT
varying vec3 vFarCardTint;
#endif
`

/** 片元注入①：替换 `#include <map_fragment>`（三视图预乘混合 albedo/alpha） */
const BALANCED_MAP_INJECT = /* glsl */ `
  vec4 farCardPremul = vec4( 0.0 );
  vec3 farCardNao = vec3( 0.0 );
  float farCardAoSum = 0.0;
  for ( int i = 0; i < 3; i ++ ) {
    vec2 farCardUv = mix( uViewRects[ i ].xy, uViewRects[ i ].zw, vBalancedUv );
    vec4 farCardSample = texture2D( uAlbedoAtlas, farCardUv );
    vec4 farCardNa = texture2D( uNormalAoAtlas, farCardUv );
    float farCardW = i == 0 ? uViewWeights.x : ( i == 1 ? uViewWeights.y : uViewWeights.z );
    farCardPremul += vec4( farCardSample.rgb * farCardSample.a, farCardSample.a ) * farCardW;
    farCardNao += farCardNa.rgb * farCardW;
    farCardAoSum += farCardNa.a * farCardW;
  }
  float farCardAlpha = farCardPremul.a;
  vec3 farCardAlbedo = farCardAlpha > 1e-4 ? farCardPremul.rgb / farCardAlpha : vec3( 0.0 );
  diffuseColor.rgb *= farCardAlbedo;
  diffuseColor.a *= farCardAlpha;
`

/** 片元注入②：法线解码/混合/世界变换 + AO 环境项 + 宿主共享远影（替换 outgoingLight 一行） */
const BALANCED_FRAGMENT_INJECT = /* glsl */ `
  vec3 farCardNdetail = normalize( farCardNao * 2.0 - 1.0 );
  vec3 farCardNVolume = farCardVolumeNormal( vFarCardLocalPos, uCanopyCenterLocal, uCanopyRadius, uUpBias );
  vec3 farCardNLocal = normalize( farCardNVolume + BALANCED_DETAIL_STRENGTH * farCardNdetail );
  vec3 farCardNWorld = normalize( vFarCardRot * farCardNLocal );
  float farCardAo = mix( 1.0, farCardAoSum, BALANCED_AO_STRENGTH );
  float farCardSunVis = uHostFarShadowParams.x > 0.5
    ? hostFarShadowVisibility( vBalancedWorldPos, uSunVisFloor )
    : 1.0;
  vec3 farCardAmbient = mix( uAmbientColor, mix( uGroundAmbient, uSkyAmbient, clamp( farCardNWorld.y * 0.5 + 0.5, 0.0, 1.0 ) ), uAmbientMode );
  vec3 farCardLight = farCardAmbient * farCardAo
    + uSunColor * uSunIntensity * max( dot( farCardNWorld, normalize( uSunDirection ) ), 0.0 ) * farCardSunVis;
  #ifdef FAR_CARD_INSTANCE_TINT
    vec3 farCardTint = vFarCardTint;
  #else
    vec3 farCardTint = vec3( 1.0 );
  #endif
  vec3 outgoingLight = reflectedLight.indirectDiffuse * farCardTint * farCardLight * uTint;
`

/**
 * 创建均衡档材质（视口私有）：单卡 billboard + 双图集三视图混合。
 * `map` 指向 albedo 图集（启用内建 alphaTest/alphaToCoverage 链路；实际采样被
 * `BALANCED_MAP_INJECT` 替换为三视图预乘混合，不使用纹理 transform）。
 */
export function createBalancedFarCardMaterial(
  asset: FarCardAsset,
  viewportContext: FarCardViewportContext,
  opts: BalancedMaterialOptions = {},
): THREE.MeshBasicMaterial | THREE.MeshStandardMaterial {
  if (isNearSourceDescriptor(asset.descriptor)) return createNearSourceMaterial(asset)
  const volume = opts.volume ?? {
    canopyCenterLocal: [0, 0, 0],
    canopyRadius: 1,
    upBias: FAR_CARD_VOLUME_CONSTANTS.upBias,
  }
  const useTint = opts.instanceTint !== false
  const albedoAtlas = asset.textures[0] ?? null
  const normalAoAtlas = asset.textures[1] ?? null
  const mix = resolveBalancedViewMix(opts.viewDirection ?? [0, 0, 1])

  const material = new THREE.MeshBasicMaterial({
    map: albedoAtlas,
    transparent: false,
    alphaTest: asset.descriptor.alphaCutoff,
    alphaToCoverage: true,
    side: THREE.DoubleSide,
    depthWrite: true,
    color: 0xffffff,
    fog: true,
  })
  if (useTint) material.defines = { ...(material.defines ?? {}), FAR_CARD_INSTANCE_TINT: '' }
  material.customProgramCacheKey = () =>
    `${BALANCED_MAT_PROGRAM_KEY}|tint=${useTint ? 1 : 0}|detail=${BALANCED_DETAIL_STRENGTH}|ao=${BALANCED_AO_STRENGTH}`

  const uViewRects: THREE.Vector4[] = mix.indices.map(
    i => new THREE.Vector4(...balancedSampleUvRect(balancedViewUvRect(asset, i))),
  )
  const uniforms: FarCardUniforms & {
    uAlbedoAtlas: { value: THREE.Texture | null }
    uNormalAoAtlas: { value: THREE.Texture | null }
    uCamLocal: { value: THREE.Vector3 }
    uViewRects: { value: THREE.Vector4[] }
    uViewWeights: { value: THREE.Vector3 }
  } = {
    uCanopyCenterLocal: { value: new THREE.Vector3(...volume.canopyCenterLocal) },
    uCanopyRadius: { value: Math.max(volume.canopyRadius, 1e-6) },
    uUpBias: { value: resolveUpBias(volume.upBias) },
    uAmbientColor: { value: new THREE.Color(...resolveAmbient()) },
    // M5-A：三 uniform 随接口在位；均衡档 shader 现已消费（残留②闭合）——同一 mix
    // 公式、uniform 分支不换程序 key；AO 仍只乘环境项（烘焙 AO 通道语义不变）。
    uSkyAmbient: { value: new THREE.Color(0, 0, 0) },
    uGroundAmbient: { value: new THREE.Color(0, 0, 0) },
    uAmbientMode: { value: 0 },
    uSunColor: { value: new THREE.Color(...FAR_CARD_LIGHT_DEFAULTS.sunColor) },
    uSunIntensity: { value: FAR_CARD_LIGHT_DEFAULTS.sunIntensity },
    uSunDirection: { value: new THREE.Vector3(...FAR_CARD_LIGHT_DEFAULTS.sunDirection) },
    uTint: { value: new THREE.Color(...resolveTint()) },
    uAlbedoAtlas: { value: albedoAtlas },
    uNormalAoAtlas: { value: normalAoAtlas },
    uCamLocal: { value: new THREE.Vector3(...(viewportContext.cameraPosition ?? [0, 0, 1])) },
    uViewRects: { value: uViewRects },
    uViewWeights: { value: new THREE.Vector3(...mix.weights) },
    ...makeSunVisUniforms(),
  }
  // M5-A/残留②：均衡档同样消费模块级有效环境（创建即刷当前快照；每帧刷新见
  // onBeforeRender）——三环同源环境补光，切均衡档不再出现环境断层
  applyFarCardEffectiveEnvUniforms(uniforms as FarCardUniforms, null)
  const ctx = snapshotFarCardViewport(viewportContext)
  applyViewportUniforms(uniforms, ctx)

  // 与节能档同构的太阳跟随（§5.2.6 / V4）——每帧（每对象）从**所属 scene**
  // 读方向光更新 uSunDirection/uSunColor/uSunIntensity；无太阳时强度 0（保留环境项，
  // 不全黑）。显式视口上下文给了 sunDirection 时以其为准（调用方覆盖）。
  let contextSun = ctx.sunDirection != null
  // R2 §8.2：同节能档——雾染色太阳三件套材质私有 + 每帧从本视口槽拷贝
  const farCardFogSunUniforms = createMountainFogSunUniforms()
  material.userData.farCardFogSunUniforms = farCardFogSunUniforms
  material.onBeforeRender = (renderer, _scene, _camera, _geometry, object) => {
    refreshHostFarShadowUniforms(uniforms, renderer)
    uniforms.uSunVisFloor.value = activeTerrainSunVisStyle(renderer).floor
    // S1：每帧按绘制 renderer 校准 lighting 三 uniform（同 createFarCardMaterialImpl）
    refreshFarCardLightingUniforms(uniforms as FarCardUniforms, renderer)
    // M5-A/残留②：每帧读本 gl 有效环境（fill 接管 ⇒ mode=1，否则 0 回配置底座）
    trackFarCardMaterialOnGl(renderer, material)
    applyFarCardEffectiveEnvUniforms(uniforms as FarCardUniforms, getFarCardEffectiveEnv(renderer))
    // R2 §8.2：雾启用时把本视口槽的太阳拷进材质私有组（染色的方向/色/门按视口隔离）
    if (getMountainFogUniforms(renderer).uMFEnabled.value > 0.5) {
      const sunSlot = mountainFogViewportSunUniforms(renderer)
      farCardFogSunUniforms.uMFSunDir.value.copy(sunSlot.uMFSunDir.value)
      farCardFogSunUniforms.uMFSunColor.value.copy(sunSlot.uMFSunColor.value)
      farCardFogSunUniforms.uMFSunTintGate.value = sunSlot.uMFSunTintGate.value
    }
    // 取本格已注册环境，或独立宿主传给当前覆盖的太阳。
    const envSun = treeCardDrawSun(renderer, object)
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
      // 原始强度在远卡既有归一处消费一次（sunCap 封顶；不与配置帧双重封顶）
      uniforms.uSunIntensity.value = normalizeFarCardSunIntensity(
        envSun.intensity,
        resolveSunCapFor(renderer),
      )
    } else {
      uniforms.uSunIntensity.value = 0 // 显式无太阳（保留环境项，不全黑）
    }
  }
  material.userData.farCardHasContextSun = () => contextSun
  material.userData.farCardSetContextSun = (v: boolean) => {
    contextSun = v
  }

  material.onBeforeCompile = (shader, renderer) => {
    refreshHostFarShadowUniforms(uniforms, renderer)
    Object.assign(shader.uniforms, uniforms)
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>\n${FAR_CARD_VOLUME_GLSL}\n${BALANCED_VERTEX_PARS}\nvarying vec3 vBalancedWorldPos;`,
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>\n${BALANCED_VERTEX_INJECT}\nvec4 balancedCardWorld = vec4( transformed, 1.0 );\n#ifdef USE_INSTANCING\n  balancedCardWorld = instanceMatrix * balancedCardWorld;\n#endif\nvBalancedWorldPos = ( modelMatrix * balancedCardWorld ).xyz;`,
      )
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>\n${FAR_CARD_VOLUME_GLSL}\n${BALANCED_FRAGMENT_PARS}\nvarying vec3 vBalancedWorldPos;\nuniform float uSunVisFloor;\n${HOST_FAR_SHADOW_PARS}`,
      )
      .replace('#include <map_fragment>', BALANCED_MAP_INJECT)
      .replace(OUTGOING_LINE, BALANCED_FRAGMENT_INJECT)
      .replace(/BALANCED_DETAIL_STRENGTH/g, BALANCED_DETAIL_STRENGTH.toFixed(4))
      .replace(/BALANCED_AO_STRENGTH/g, BALANCED_AO_STRENGTH.toFixed(4))
    // 顶点段也含常量占位（保持两段同式）
    shader.vertexShader = shader.vertexShader.replace(
      /BALANCED_DETAIL_STRENGTH/g,
      BALANCED_DETAIL_STRENGTH.toFixed(4),
    )
    // M5-B 山地雾（追加注入）：同节能档——#include <opaque_fragment> 之前线性合成一次，
    // 场景配置走共享单例、太阳三件套材质私有（R2 §8.2 视口槽拷贝）、uMFEnabled 门控、
    // 程序 key 不含雾位（AC-5.9）。
    applyMountainFogShader(shader, farCardFogSunUniforms, renderer)
    material.userData.farCardShader = shader
  }
  material.userData.farCardViewport = ctx
  material.userData.farCardUniforms = uniforms
  material.userData.farCardVolume = { ...volume }
  // M5-B：同节能档——创建路径已注入山地雾，置 handled 标记防适配器重复注入
  material.userData.mountainFogHandled = true
  material.userData.formalShadowHandled = true
  /** 均衡档 AO 未预合成：运行时仅乘环境项 */
  material.userData.aoComposited = false
  material.userData.balancedViewMix = mix
  trackFarCardMaterial(material)
  return material
}

/**
 * 均衡档视口更新：按观察方向切换 1–3 视图（只改 uniform；不重写实例矩阵）。
 * `dirTree` = 观察方向（树对象空间），与资产视图方向表同空间。
 */
export function updateBalancedMaterialViewport(
  material: THREE.MeshBasicMaterial | THREE.MeshStandardMaterial,
  asset: FarCardAsset,
  viewportContext: FarCardViewportContext,
  dirTree: readonly [number, number, number],
): void {
  if (material.userData.nearSource) {
    material.userData.farCardViewport = snapshotFarCardViewport(viewportContext)
    return // 相机由实际 draw 更新；逐树选图由顶点 shader 计算。
  }
  const ctx = snapshotFarCardViewport(viewportContext)
  material.userData.farCardViewport = ctx
  const uniforms = material.userData.farCardUniforms as
    | (FarCardUniforms & {
        uViewRects: { value: THREE.Vector4[] }
        uViewWeights: { value: THREE.Vector3 }
        uCamLocal: { value: THREE.Vector3 }
      })
    | undefined
  if (!uniforms) return
  const mix = resolveBalancedViewMix(dirTree)
  mix.indices.forEach((viewIndex, i) => {
    const rect = balancedSampleUvRect(balancedViewUvRect(asset, viewIndex))
    uniforms.uViewRects.value[i]!.set(rect[0], rect[1], rect[2], rect[3])
  })
  uniforms.uViewWeights.value.set(...mix.weights)
  if (ctx.cameraPosition) uniforms.uCamLocal.value.set(...ctx.cameraPosition)
  applyViewportUniforms(uniforms, ctx)
  material.userData.balancedViewMix = mix
}
