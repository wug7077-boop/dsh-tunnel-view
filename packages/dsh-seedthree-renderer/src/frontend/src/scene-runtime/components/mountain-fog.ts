/**
 * 山地雾内核（实施方案 §3.2 雾段 / AC-5.4～5.7）——单一雾状态发布器 + 共享 uniform
 * 单例 + 纯公式（CPU 参考，GPU 逐式同式）+ 材质适配器。
 *
 * 架构（唯一雾合成点）：
 * - `SeedthreeFog` 是场景雾唯一拥有方：mountain 模式下 `scene.fog = null`（three 内建
 *   fog_fragment 因此是 no-op），同时经 `publishMountainFog` 发布雾状态；
 * - 各适配材质（近中实体树 Standard/降级 Standard、原远环三画质、协调/原地表、现场其他
 *   不透明/alphaTest/透明材质）经 `adaptMaterialForMountainFog` 在**各自真实 shader 输出
 *   顺序**的 `#include <opaque_fragment>` 之前（即 tone mapping / 输出变换之前，线性工作
 *   空间）修改 `outgoingLight` —— 全场景雾只合成这一次，不与内建雾叠加（无 double fog）；
 * - 天空不走距离注入（禁止按包围盒距离给天空加雾）：SkyDome 自有 shader 接收地平线雾色
 *   与**本视口**太阳做**受控**地平线混合（见 SeedthreeEnvironment）。
 *
 * R2 §8.2（回改：山地雾向光染色按视口有效太阳隔离）：
 * - uniform 分两层——**全局共享**只剩场景配置（雾色/密度/start/maxOpacity/height/总开关/
 *   染色 strength·power，各 pane 发布值相同，无竞争）；**太阳三件套
 *   （uMFSunDir/uMFSunColor/uMFSunTintGate）是每视口可变量**，归按 renderer 键位的
 *   「视口太阳槽」（`setMountainFogViewportSun` / `mountainFogViewportSunUniforms`）；
 * - 适配材质持有**材质私有**太阳三件套（不再引用任何全局太阳 uniform），并包裹
 *   `material.onBeforeRender`（链式保留既有钩子）：每视口绘制前从该 renderer 的槽拷入
 *   私有 uniform ⇒ 同一材质被两个 renderer 共享时各按各的太阳着色；
 * - 旧「lead-owner 全局太阳写手 + 500ms 接管」机制废除：不存在全局太阳状态 ⇒ 任一视口
 *   卸载/交换挂载顺序均不影响另一视口的雾色与染色（合同四输入）。
 *
 * 程序数稳定（AC-5.9）：注入源码恒定，启用/停用/浓度/颜色/高度/连续调参只写 uniform
 * （uMFEnabled 等）⇒ 零程序变体；唯一的受控程序变体切换是「适配时包裹 onBeforeCompile」
 * ——适配同时显式覆写 `customProgramCacheKey`（既有键源 + `|mfog` 尾缀；r184 默认键源 =
 * 包裹前 onBeforeCompile.toString），保证键差分语义与 three 原生一致、不因包裹而撞键；
 * 远卡自有固定 key 不含雾位（注入在创建路径内完成，uniform 门控）。
 */
import * as THREE from 'three'

// ── 纯公式（CPU 参考；GPU 注入 GLSL 逐式同式，改动必须两处同步 + 单测锁定） ────────

/** 视线斜率判定阈值：|slope| = |Δy|/d 低于此值视为水平视线，走解析极限分支 */
export const MF_SLOPE_EPS = 1e-4
/** exp 输入限幅：|x| ≤ 50 ⇒ exp(x) 有限（e^50 ≈ 5.18e21），极高山/极低相机不产生 Infinity */
export const MF_EXP_CLAMP = 50

/** 指数限幅 exp（CPU 镜像 GLSL mfExpClamp）：输入 clamp 到 ±MF_EXP_CLAMP 再取 exp */
function clampedExp(x: number): number {
  return Math.exp(Math.min(Math.max(x, -MF_EXP_CLAMP), MF_EXP_CLAMP))
}

/** 雾公式参数（与契约 `fog.mountain` 归一化字段一一对应） */
export interface MountainFogParams {
  /** 起雾距离（m）：d ≤ start 处 F=0 */
  start: number
  /** 密度（1/m）：光学深度 τ = density × 路径积分 */
  density: number
  /** 不透明度封顶（0..1） */
  maxOpacity: number
  /** 高度衰减开关 */
  heightEnabled: boolean
  /** 基准高度（m） */
  heightBase: number
  /** 衰减高度（m，>0） */
  heightFalloff: number
}

/**
 * 光学深度 τ（路径积分；CPU 参考，与 GLSL 注入逐式同式）：
 * - heightEnabled=false：`τ = density · max(d − start, 0)`（纯距离雾）；
 * - heightEnabled=true：沿视线对 `density · exp(−(y−base)/falloff)` 积分的**有界解析式**
 *   `τ = density · falloff · (e0 − e1) / slope`（e = exp(−(y−base)/falloff)，
 *   slope = (y1−y0)/d；斜视时被积函数沿射线指数变化，此式是 ∫dt 的精确闭式）；
 * - |slope| ≤ MF_SLOPE_EPS ⇒ 水平视线解析极限 `τ = density · e0 · max(d − start, 0)`
 *   （e0 取相机高度；该分支同时是 slope→0 的连续极限：斜率项 (e0−e1)/slope → e0·d/falloff，
 *   × density·falloff = density·e0·d，与极限式在 start=0 处逐值一致）；
 * - 指数输入一律 clamp（防极高山/极低相机的 exp 溢出成 Infinity）；
 * - 积分下限按合同 `l=max(d−start,0)` 截到 `t0=min(start,d)`：`τ = density·falloff·(e(t0)−e(d))/slope`
 *   （`e(t)=clampExp(−(y0+slope·t−base)/falloff)`）；d≤start 时 t0=d ⇒ e(t0)=e(d) ⇒ τ=0；
 * - **禁止**用终点高度直接乘距离冒充路径积分（合同明令）——本式是积分闭式，不是近似端点。
 */
export function mountainOpticalDepth(
  d: number,
  y0: number,
  y1: number,
  params: MountainFogParams,
): number {
  // CPU 侧防御：非正/非有限距离无雾（GPU 侧 d=length(world−camera) 天然良构，不加分支）
  if (!Number.isFinite(d) || d <= 0) return 0
  const slope = (y1 - y0) / d
  if (!params.heightEnabled) {
    return params.density * Math.max(d - params.start, 0)
  }
  if (Math.abs(slope) <= MF_SLOPE_EPS) {
    // 水平视线解析极限：相机高度处密度 × 有效路径长（GPU 同式，含 e0 的 clamp；
    // 截断后的闭式在 slope→0 时 e(t0)→e(y0)，与该分支逐值衔接 ⇒ 交界连续）
    return (
      params.density *
      clampedExp(-(y0 - params.heightBase) / params.heightFalloff) *
      Math.max(d - params.start, 0)
    )
  }
  const t0 = Math.min(params.start, d)
  const e0 = clampedExp(-(y0 + slope * t0 - params.heightBase) / params.heightFalloff)
  const e1 = clampedExp(-(y1 - params.heightBase) / params.heightFalloff)
  return (params.density * params.heightFalloff * (e0 - e1)) / slope
}

/**
 * 雾因子 F = min(maxOpacity, 1 − exp(−τ))（CPU 镜像 GLSL 同式；τ 恒 ≥ 0——
 * 斜视时 (e0−e1)/slope 两因子同号，数值残差由 max(τ,0) 吸收，与 GLSL 一致）。
 */
export function mountainFogFactor(
  d: number,
  y0: number,
  y1: number,
  params: MountainFogParams,
): number {
  const tau = Math.max(mountainOpticalDepth(d, y0, y1, params), 0)
  return Math.min(params.maxOpacity, 1 - Math.exp(-tau))
}

function normalize3(v: readonly [number, number, number]): [number, number, number] {
  const len = Math.hypot(v[0], v[1], v[2])
  if (!(len > 1e-12)) return [0, 1, 0]
  return [v[0] / len, v[1] / len, v[2] / len]
}

/**
 * 向光染色因子（CPU 参考）：视线与有效太阳方向（世界空间、指向太阳）非负点积的
 * `power` 次方 × strength；**无有效太阳（null）⇒ 0**（合同明令）。朝太阳看（点积→1）
 * 染色最强，背向为零；power ≥ 1（归一化契约 1..64）。
 */
export function sunTintFactor(
  viewDir: readonly [number, number, number],
  sunDir: readonly [number, number, number] | null,
  power: number,
  strength: number,
): number {
  if (!sunDir || !(strength > 0) || !(power >= 1)) return 0
  const v = normalize3(viewDir)
  const s = normalize3(sunDir)
  const dot = Math.max(v[0] * s[0] + v[1] * s[1] + v[2] * s[2], 0)
  return strength * Math.pow(dot, power)
}

/** 线性空间三通道 mix（GLSL mix(x,y,a) = x·(1−a) + y·a，IEEE 逐式） */
export function mixLinear3(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
  t: number,
): [number, number, number] {
  return [a[0] * (1 - t) + b[0] * t, a[1] * (1 - t) + b[1] * t, a[2] * (1 - t) + b[2] * t]
}

/** 雾合成（CPU 镜像注入块末行）：outgoing 与雾色按 F 线性混合（线性空间、tone mapping 之前） */
export function blendMountainFog(
  outgoing: readonly [number, number, number],
  fogColor: readonly [number, number, number],
  f: number,
): [number, number, number] {
  return mixLinear3(outgoing, fogColor, f)
}

/** 天空权重（CPU 参考；GLSL 同式）：w = 1 − pow(h, k)，h=clamp(vDir.y,0,1)。
 * k 与天空既有 zenith/horizon 渐变幂（0.65）同值 ⇒ 地平线全雾、向上按同一曲线衰减，无硬色带。 */
export const MOUNTAIN_FOG_SKY_WEIGHT_POWER = 0.65
export function skyMountainFogWeight(h: number, power = MOUNTAIN_FOG_SKY_WEIGHT_POWER): number {
  return 1 - Math.pow(Math.min(Math.max(h, 0), 1), power)
}

/** 完整评估（测试/调试用 CPU 镜像）：给定相机/片元位置返回雾色（含染色）与 F。
 * 与 GLSL 注入逐式同式（含 viewDir 退化回退 [0,1,0]、slope 分母 max(d,1e-6)）。 */
export function evaluateMountainFog(input: {
  cameraPos: readonly [number, number, number]
  worldPos: readonly [number, number, number]
  fogColor: readonly [number, number, number]
  params: MountainFogParams
  sunDirection: readonly [number, number, number] | null
  sunColorLinear: readonly [number, number, number] | null
  sunTint: { enabled: boolean; strength: number; power: number }
}): { fogColor: [number, number, number]; factor: number } {
  const { cameraPos, worldPos } = input
  const dx = worldPos[0] - cameraPos[0]
  const dy = worldPos[1] - cameraPos[1]
  const dz = worldPos[2] - cameraPos[2]
  const dist = Math.hypot(dx, dy, dz)
  const viewDir: [number, number, number] =
    dist > 1e-6 ? [dx / dist, dy / dist, dz / dist] : [0, 1, 0]
  const factor = mountainFogFactor(dist, cameraPos[1], worldPos[1], input.params)
  const tintActive = input.sunTint.enabled && input.sunDirection != null
  const tint = tintActive
    ? sunTintFactor(viewDir, input.sunDirection, input.sunTint.power, input.sunTint.strength)
    : 0
  const fogColor = tintActive
    ? mixLinear3(input.fogColor, input.sunColorLinear ?? input.fogColor, tint)
    : ([...input.fogColor] as [number, number, number])
  return { fogColor, factor }
}

// ── 按 gl 作用域的场景配置 uniform（§4.1：山地参数 uniform 改成 gl 作用域） ────

export interface MountainFogUniforms {
  /** 0/1 总门（本 gl 发布 null ⇒ 0，注入块成为逐值 no-op——材质卸载不恢复注入的原因） */
  uMFEnabled: { value: number }
  /** 雾色（linear 工作空间） */
  uMFColor: { value: THREE.Color }
  uMFStart: { value: number }
  uMFDensity: { value: number }
  uMFMaxOpacity: { value: number }
  uMFHeightEnabled: { value: number }
  uMFHeightBase: { value: number }
  uMFHeightFalloff: { value: number }
  /** 染色强度（本 gl 场景配置；方向/颜色/门 = 每视口槽，见 MountainFogViewportSunUniforms） */
  uMFSunTintStrength: { value: number }
  /** 染色幂次（本 gl 场景配置，契约 ≥1） */
  uMFSunTintPower: { value: number }
}

function createMountainFogConfigUniforms(): MountainFogUniforms {
  return {
    uMFEnabled: { value: 0 },
    uMFColor: { value: new THREE.Color(0, 0, 0) },
    uMFStart: { value: 0 },
    uMFDensity: { value: 0 },
    uMFMaxOpacity: { value: 0 },
    uMFHeightEnabled: { value: 0 },
    uMFHeightBase: { value: 0 },
    uMFHeightFalloff: { value: 1 },
    uMFSunTintStrength: { value: 0 },
    uMFSunTintPower: { value: 1 },
  }
}

/** gl → 场景配置组（惰性创建、对象身份持久；WeakMap 随 renderer 回收）。
 * let：仅测试隔离整表重建（__resetMountainFogForTest） */
let configGroups = new WeakMap<MountainFogViewportKey, MountainFogUniforms>()

/**
 * 本 gl 的场景配置 uniform 组（§4.1「山地参数 uniform 改成 gl 作用域」）：
 * 按 gl 键控——A=mountain / B=linear（off）可同时成立（B 组 uMFEnabled=0，A 组照常绘制）；
 * **不同预设不再共享一份全局参数**，发布/停用只影响本 gl。SkyDome 等本 gl 材质可直连本组
 * （值对象持久，参数更新就地改值）；跨 gl 共享材质在编译期按 renderer 绑定本 gl 组
 * （three 程序缓存按 renderer 隔离，见 applyMountainFogShader）。
 */
/** 空 renderer（测试桩 null/undefined）归一到中性键（WeakMap 只收对象键；恒 uMFEnabled=0） */
const NEUTRAL_RENDERER_KEY: MountainFogViewportKey = {}

export function getMountainFogUniforms(renderer: MountainFogViewportKey): MountainFogUniforms {
  const key = renderer ?? NEUTRAL_RENDERER_KEY
  let group = configGroups.get(key)
  if (!group) {
    group = createMountainFogConfigUniforms()
    configGroups.set(key, group)
  }
  return group
}

// ── 视口太阳槽（R2 §8.2：太阳方向/颜色/染色门 = 每视口可变量，按 renderer 键位） ──

/** 本视口有效太阳（dir = 世界空间、指向太阳；colorLinear = 线性空间太阳色） */
export interface MountainFogViewportSun {
  dir: [number, number, number]
  colorLinear: [number, number, number]
}

/** 视口键（WebGLRenderer 实例；WeakMap 仅要求对象键，测试可用轻量桩） */
export type MountainFogViewportKey = object

/** 视口太阳三件套 uniform（槽对象与材质私有对象同形；GLSL uniform 名一致） */
export interface MountainFogViewportSunUniforms {
  /** 有效太阳方向（世界空间、指向太阳；无太阳 = (0,1,0) 占位，门关闭） */
  uMFSunDir: { value: THREE.Vector3 }
  /** 太阳色（linear） */
  uMFSunColor: { value: THREE.Color }
  /** 0/1 染色门（本视口有有效太阳且染色配置开 ⇒ 1） */
  uMFSunTintGate: { value: number }
}

/** 按 renderer 键位的视口太阳槽（惰性创建、每 renderer 持久；renderer 销毁经 WeakMap 回收）。
 * let：仅测试隔离整表重建（__resetMountainFogForTest） */
let viewportSunSlots = new WeakMap<MountainFogViewportKey, MountainFogViewportSunUniforms>()

/** 新建一组太阳三件套（gate=0 占位；供视口槽与材质私有化各自创建，互不共享） */
export function createMountainFogSunUniforms(): MountainFogViewportSunUniforms {
  return {
    uMFSunDir: { value: new THREE.Vector3(0, 1, 0) },
    uMFSunColor: { value: new THREE.Color(1, 1, 1) },
    uMFSunTintGate: { value: 0 },
  }
}

/**
 * 读取（惰性创建）某 renderer 的视口太阳槽 uniform 对象。**对象身份持久**：SkyDome 等
 * 可在挂载时把 value 对象直接接进自己的 uniforms（槽更新即时可见，无需每帧拷贝）。
 */
export function mountainFogViewportSunUniforms(
  renderer: MountainFogViewportKey,
): MountainFogViewportSunUniforms {
  const key = renderer ?? NEUTRAL_RENDERER_KEY
  let slot = viewportSunSlots.get(key)
  if (!slot) {
    slot = createMountainFogSunUniforms()
    viewportSunSlots.set(key, slot)
  }
  return slot
}

/**
 * 写本视口有效太阳（每 pane 的 SeedthreeFog 只写自己的 gl）：
 * - sun 非 null ⇒ 归一化方向 + 写色 + 开染色门；
 * - null ⇒ 本视口无有效太阳（染色门关，方向/色保留占位值不参与）。
 * **与全局发布完全解耦**（不递增 generation、不改全局 uniform、不依赖任何 owner 周期）。
 */
export function setMountainFogViewportSun(
  renderer: MountainFogViewportKey,
  sun: MountainFogViewportSun | null,
): void {
  const slot = mountainFogViewportSunUniforms(renderer)
  if (!sun) {
    slot.uMFSunTintGate.value = 0
    return
  }
  slot.uMFSunDir.value.set(sun.dir[0], sun.dir[1], sun.dir[2])
  if (slot.uMFSunDir.value.lengthSq() > 1e-12) {
    slot.uMFSunDir.value.normalize()
  } else {
    slot.uMFSunDir.value.set(0, 1, 0)
  }
  slot.uMFSunColor.value.setRGB(sun.colorLinear[0], sun.colorLinear[1], sun.colorLinear[2])
  slot.uMFSunTintGate.value = 1
}

/** 中性太阳三件套（gate=0）：无材质上下文的注入路径（远卡创建路径单参调用）回退用——
 * R2 后不存在全局太阳 uniform，远卡接视口槽归 far-cards 领地（本批不动 ⇒ 染色中性关）。 */
let neutralSunUniforms: MountainFogViewportSunUniforms | null = null
function getNeutralMountainFogSunUniforms(): MountainFogViewportSunUniforms {
  if (!neutralSunUniforms) neutralSunUniforms = createMountainFogSunUniforms()
  return neutralSunUniforms
}

/** 中性场景配置组（uMFEnabled=0 恒 no-op）：编译期缺 renderer 时的安全回退（禁止冒充任一 gl） */
let neutralConfigUniforms: MountainFogUniforms | null = null
function getNeutralMountainFogConfigUniforms(): MountainFogUniforms {
  if (!neutralConfigUniforms) neutralConfigUniforms = createMountainFogConfigUniforms()
  return neutralConfigUniforms
}

// ── 单一雾状态发布器 ──────────────────────────────────────────────────────────

/** 场景级雾状态（雾参数是场景配置，非每视口可变量 ⇒ 全局一份，AC-5.3/5.7 注释见 SeedthreeFog）。
 * R2 §8.2：**不含太阳字段**——太阳是每视口状态，归视口槽（见 setMountainFogViewportSun）。 */
export interface MountainFogState {
  colorLinear: [number, number, number]
  start: number
  density: number
  maxOpacity: number
  heightEnabled: boolean
  heightBase: number
  heightFalloff: number
  sunTintEnabled: boolean
  sunTintStrength: number
  sunTintPower: number
  /** 发布代次：每次 publish 递增（订阅方据此感知变更） */
  generation: number
}

export interface MountainFogPublishState {
  colorLinear: [number, number, number]
  start: number
  density: number
  maxOpacity: number
  heightEnabled: boolean
  heightBase: number
  heightFalloff: number
  sunTintEnabled: boolean
  sunTintStrength: number
  sunTintPower: number
}

type MountainFogListener = (state: MountainFogState | null) => void

/** 本 gl 的雾运行时（状态/代次/订阅/所有权全部按 gl 隔离——不同预设不再共享一份参数） */
interface MountainFogGlRuntime {
  state: MountainFogState | null
  generation: number
  listeners: Set<MountainFogListener>
  owners: Set<symbol>
}

let runtimes = new WeakMap<MountainFogViewportKey, MountainFogGlRuntime>()

function runtimeOf(renderer: MountainFogViewportKey): MountainFogGlRuntime {
  let rt = runtimes.get(renderer)
  if (!rt) {
    rt = { state: null, generation: 0, listeners: new Set(), owners: new Set() }
    runtimes.set(renderer, rt)
  }
  return rt
}

/** 当前生效雾状态（本 gl；null = 未发布/停用；返回发布时的内部快照引用，勿改写） */
export function getMountainFogState(renderer: MountainFogViewportKey): MountainFogState | null {
  return runtimeOf(renderer).state
}

/** 订阅本 gl 雾状态变更（发布即回调，含 null 停用）；返回取消订阅函数 */
export function subscribeMountainFog(
  renderer: MountainFogViewportKey,
  cb: MountainFogListener,
): () => void {
  const rt = runtimeOf(renderer)
  rt.listeners.add(cb)
  return () => {
    rt.listeners.delete(cb)
  }
}

function writeUniforms(renderer: MountainFogViewportKey, state: MountainFogState): void {
  const u = getMountainFogUniforms(renderer)
  u.uMFEnabled.value = 1
  u.uMFColor.value.setRGB(state.colorLinear[0], state.colorLinear[1], state.colorLinear[2])
  u.uMFStart.value = state.start
  u.uMFDensity.value = state.density
  u.uMFMaxOpacity.value = state.maxOpacity
  u.uMFHeightEnabled.value = state.heightEnabled ? 1 : 0
  u.uMFHeightBase.value = state.heightBase
  u.uMFHeightFalloff.value = state.heightFalloff
  // 发布只写本 gl 场景配置——染色 strength/power；方向/色/门归每视口槽，发布器不触碰
  u.uMFSunTintStrength.value = state.sunTintStrength
  u.uMFSunTintPower.value = state.sunTintPower
}

/**
 * 发布本 gl 雾状态（唯一写点；每次调用本 gl 代次 +1 并通知本 gl 订阅方）。数组字段**复制
 * 快照**（防外改污染）；null = 停用（本 gl uMFEnabled=0，已注入材质的注入块由 uMFEnabled
 * 总门关闭为逐值 no-op——**只影响本 gl**，A=mountain/B=linear 交错不再互相清雾）。
 * 发布不含太阳——太阳经本 gl 视口槽独立写入（setMountainFogViewportSun），两条链路解耦。
 */
export function publishMountainFog(
  renderer: MountainFogViewportKey,
  state: MountainFogPublishState | null,
): void {
  const rt = runtimeOf(renderer)
  rt.generation += 1
  if (state) {
    const next: MountainFogState = {
      colorLinear: [...state.colorLinear] as [number, number, number],
      start: state.start,
      density: state.density,
      maxOpacity: state.maxOpacity,
      heightEnabled: state.heightEnabled,
      heightBase: state.heightBase,
      heightFalloff: state.heightFalloff,
      sunTintEnabled: state.sunTintEnabled,
      sunTintStrength: state.sunTintStrength,
      sunTintPower: state.sunTintPower,
      generation: rt.generation,
    }
    rt.state = next
    writeUniforms(renderer, next)
  } else {
    rt.state = null
    getMountainFogUniforms(renderer).uMFEnabled.value = 0
  }
  const snapshot = rt.state
  for (const cb of [...rt.listeners]) cb(snapshot)
}

// ── 发布所有权（每 gl 一份）：每个挂载的 SeedthreeFog 对**自己的 gl** 声明所有权，
// 该 gl 最后一个释放者才停用本 gl 雾——「取消一个视口不得使另一个失效」（AC-5.7）。
// §4.1：不能只保留「最后一个 owner 才关闭」的**全局**计数（不同预设不再发布相同
// 参数）⇒ 计数按 gl 隔离；太阳归每视口槽，无 lead/接管语义。

/** 声明本 gl 的雾发布所有权（组件挂载时调用）；返回所有权凭据 */
export function acquireMountainFogOwner(renderer: MountainFogViewportKey): symbol {
  const rt = runtimeOf(renderer)
  const owner = Symbol('mountain-fog-owner')
  rt.owners.add(owner)
  return owner
}

/** 释放本 gl 所有权；仅当**本 gl 最后一个**所有者释放时才停用本 gl 雾（其余视口不受影响） */
export function releaseMountainFogOwner(renderer: MountainFogViewportKey, owner: symbol): void {
  const rt = runtimeOf(renderer)
  rt.owners.delete(owner)
  if (rt.owners.size === 0) publishMountainFog(renderer, null)
}

/** 测试隔离：清空全部 gl 运行时/配置组/视口槽表（WeakMap 不可迭代 ⇒ 直接换实例） */
export function __resetMountainFogForTest(): void {
  runtimes = new WeakMap()
  configGroups = new WeakMap()
  viewportSunSlots = new WeakMap()
  neutralSunUniforms = null
  neutralConfigUniforms = null
}

// ── GLSL 注入（与上方纯公式逐式同式；改动必须两处同步 + 单测锁定） ────────────────

/**
 * 顶点声明：世界空间片元位置（实例化/批处理材质同内建矩阵链口径：batching → instancing
 * → model，与 r184 project_vertex/worldpos_vertex 完全同序）。
 */
export const MOUNTAIN_FOG_VERTEX_PARS = /* glsl */ `
varying vec3 vMFWorld;
`

/**
 * 顶点注入（插在 `#include <project_vertex>` **之后**——复审 begin_vertex 后的
 * transformed 尚未应用 morph/skinning（二者在 morphtarget_vertex/skinning_vertex 内直接写
 * transformed，恰在 project_vertex 之前完成），batching/instancing 也在 project_vertex 内
 * 才并入矩阵链。此处 transformed 已是最终几何位置，矩阵链补齐 USE_BATCHING / USE_INSTANCING
 * 分支（uniform 名与内建逐字一致）；非蒙皮/非实例路径退化为纯 modelMatrix，行为同旧式。
 * 白名单四类 ShaderLib（basic/lambert/phong/standard）均含 project_vertex 锚点。
 */
export const MOUNTAIN_FOG_VERTEX_INJECT = /* glsl */ `
vec4 mfWorld4 = vec4( transformed, 1.0 );
#ifdef USE_BATCHING
  mfWorld4 = batchingMatrix * mfWorld4;
#endif
#ifdef USE_INSTANCING
  mfWorld4 = instanceMatrix * mfWorld4;
#endif
vMFWorld = ( modelMatrix * mfWorld4 ).xyz;
`

/** 片元声明 + 公式辅助（mfExpClamp 与 CPU clampedExp 同式）。
 * R2 §8.2：uMFSunDir/uMFSunColor/uMFSunTintGate 绑**每视口/材质私有**对象（非全局单例）；
 * uMFSunTintStrength/uMFSunTintPower 绑全局配置单例（各 pane 发布值相同，无竞争）。 */
export const MOUNTAIN_FOG_FRAGMENT_PARS = /* glsl */ `
uniform float uMFEnabled;
uniform vec3 uMFColor;
uniform float uMFStart;
uniform float uMFDensity;
uniform float uMFMaxOpacity;
uniform float uMFHeightEnabled;
uniform float uMFHeightBase;
uniform float uMFHeightFalloff;
uniform vec3 uMFSunDir;
uniform vec3 uMFSunColor;
uniform float uMFSunTintGate;
uniform float uMFSunTintStrength;
uniform float uMFSunTintPower;
varying vec3 vMFWorld;
float mfExpClamp( const in float x ) {
  return exp( clamp( x, -50.0, 50.0 ) );
}
`

/**
 * 片元注入块（插在 `#include <opaque_fragment>` **之前**——tone mapping / 输出变换之前，
 * 线性工作空间合成一次；此后走材质原有 tonemapping/colorspace 链）。花括号限域防与宿主
 * shader 变量名冲突。transparent/alphaTest 材质同样适用：合成发生在 alpha 混合**之前**的
 * 颜色计算上，rgb 与 a 同源同缩放 ⇒ alpha 边缘不产生白边（合同 AC-5.6）。
 * **uMFEnabled 总门（复审）**：整块由 `uMFEnabled > 0.5` 门控——publishMountainFog(null)
 * 只置 uMFEnabled=0、其余 uniform 保留停用前值，无门时 mountain→off/linear 后雾会按残留
 * uniform 永久绘制（真实 GPU 复现）；SkyDome 侧同门（见 SeedthreeEnvironment），两侧一致。
 * 门在块内（注入位于片元主函数中段，不能用 return）。
 */
export const MOUNTAIN_FOG_FRAGMENT_INJECT = /* glsl */ `
{
  if ( uMFEnabled > 0.5 ) {
    vec3 mfToVert = vMFWorld - cameraPosition;
    float mfDist = length( mfToVert );
    vec3 mfViewDir = mfDist > 1e-6 ? mfToVert / mfDist : vec3( 0.0, 1.0, 0.0 );
    float mfSlope = ( vMFWorld.y - cameraPosition.y ) / max( mfDist, 1e-6 );
    float mfTau;
    if ( uMFHeightEnabled < 0.5 ) {
      mfTau = uMFDensity * max( mfDist - uMFStart, 0.0 );
    } else if ( abs( mfSlope ) <= 1e-4 ) {
      mfTau = uMFDensity * mfExpClamp( - ( cameraPosition.y - uMFHeightBase ) / uMFHeightFalloff ) * max( mfDist - uMFStart, 0.0 );
    } else {
      float mfT0 = min( uMFStart, mfDist );
      float mfE0 = mfExpClamp( - ( cameraPosition.y + mfSlope * mfT0 - uMFHeightBase ) / uMFHeightFalloff );
      float mfE1 = mfExpClamp( - ( vMFWorld.y - uMFHeightBase ) / uMFHeightFalloff );
      mfTau = uMFDensity * uMFHeightFalloff * ( mfE0 - mfE1 ) / mfSlope;
    }
    float mfF = min( uMFMaxOpacity, 1.0 - exp( - max( mfTau, 0.0 ) ) );
    vec3 mfFogColor = uMFColor;
    if ( uMFSunTintGate > 0.5 ) {
      float mfSunDot = max( dot( mfViewDir, normalize( uMFSunDir ) ), 0.0 );
      mfFogColor = mix( uMFColor, uMFSunColor, uMFSunTintStrength * pow( mfSunDot, uMFSunTintPower ) );
    }
    outgoingLight = mix( outgoingLight, mfFogColor, mfF );
  }
}
`

/** 注入目标的形状（three WebGLProgramParametersWithUniforms 的结构子集，避免内部类型依赖） */
export interface MountainFogShaderTarget {
  uniforms: Record<string, { value: unknown }>
  vertexShader: string
  fragmentShader: string
}

/**
 * 把山地雾注入应用到一份 shader。uniform 绑定（§4.1 gl 作用域）：
 * - 场景配置组：绑定 `getMountainFogUniforms(renderer)` 的**本 gl 组**（编译期按 renderer
 *   绑定；three 程序缓存按 renderer 隔离 ⇒ 同一材质在 A/B 两 gl 各绑各组，A=mountain/
 *   B=linear 交错不串）；`renderer` 缺省绑中性组（uMFEnabled=0，恒 no-op——禁止用缺省
 *   路径冒充任一 gl 的配置）；
 * - 太阳三件套（uMFSunDir/uMFSunColor/uMFSunTintGate）：绑定传入的材质私有对象（适配路径
 *   由 onBeforeRender 每帧从本 gl 视口槽拷入）；缺省绑中性组（gate=0，不臆造太阳）。
 * 各锚点注入为**链式安全**：`#include <common>` / `#include <project_vertex>` 字面量在既有
 * 注入（如远卡）展开后仍保留为替换前缀，String.replace 只替换首个字面量 ⇒ 追加注入落在
 * 既有注入之后、语义叠加。锚点缺失时 replace 无操作 ⇒ 退化为不生效（不崩）。
 */
export function applyMountainFogShader(
  shader: MountainFogShaderTarget,
  sunUniforms?: MountainFogViewportSunUniforms,
  renderer?: MountainFogViewportKey,
): void {
  Object.assign(
    shader.uniforms,
    renderer ? getMountainFogUniforms(renderer) : getNeutralMountainFogConfigUniforms(),
  )
  Object.assign(shader.uniforms, sunUniforms ?? getNeutralMountainFogSunUniforms())
  shader.vertexShader = shader.vertexShader
    .replace('#include <common>', `#include <common>\n${MOUNTAIN_FOG_VERTEX_PARS}`)
    .replace(
      '#include <project_vertex>',
      `#include <project_vertex>\n${MOUNTAIN_FOG_VERTEX_INJECT}`,
    )
  shader.fragmentShader = shader.fragmentShader
    .replace('#include <common>', `#include <common>\n${MOUNTAIN_FOG_FRAGMENT_PARS}`)
    .replace(
      '#include <opaque_fragment>',
      `${MOUNTAIN_FOG_FRAGMENT_INJECT}\n#include <opaque_fragment>`,
    )
}

// ── 材质适配器 ────────────────────────────────────────────────────────────────

/** 已适配材质去重（WeakSet 随材质回收；与 userData.mountainFogHandled 双保险） */
const adaptedMaterials = new WeakSet<THREE.Material>()
/** 已拒绝材质去重：场景每次修订重 traverse 时对同一不可适配材质不重复记录阻断清单 */
const rejectedMaterials = new WeakSet<THREE.Material>()

/** 阻断清单（未适配材质；上限 128 条 FIFO 防泄漏），元素 `${type}#${uuid}` */
let unsupportedMaterials: string[] = []

/** 未适配材质清单（诊断/交付说明用；不得据此宣称全场景完成） */
export function getMountainFogUnsupportedMaterials(): readonly string[] {
  return unsupportedMaterials
}

function recordUnsupported(material: THREE.Material): void {
  unsupportedMaterials.push(`${material.type}#${material.uuid}`)
  if (unsupportedMaterials.length > 128) unsupportedMaterials = unsupportedMaterials.slice(-128)
}

/** 适配白名单（合同五类；Physical 是 Standard 子类 ⇒ isMeshStandardMaterial 覆盖）。
 * Meshtoon/Matcap/Points/Sprite/LineDashed 等虽也有 opaque_fragment 锚点，但不在本批
 * 合同白名单 ⇒ 记入阻断清单（见交付说明）。 */
function isMountainFogAdaptable(material: THREE.Material): boolean {
  const m = material as unknown as Record<string, unknown>
  return !!(
    m.isMeshStandardMaterial ||
    m.isMeshBasicMaterial ||
    m.isMeshLambertMaterial ||
    m.isMeshPhongMaterial
  )
}

/** 已适配材质 → 材质私有太阳三件套（R2 §8.2；WeakMap 随材质回收；该同一组对象会 assign 进
 * 此材质在**所有** renderer 上编译出的程序 ⇒ onBeforeRender 按当前 renderer 槽覆盖后上传） */
const materialSunUniforms = new WeakMap<THREE.Material, MountainFogViewportSunUniforms>()

/**
 * 每视口绘制前的太阳拷贝：把 `renderer` 的视口槽三件套拷入材质私有 uniform。
 * 快速路径（合同「不做无谓拷贝」）：雾总门关 ⇒ 直接返回（染色门值无所谓，注入块不执行）；
 * 槽空/门关 ⇒ 只关门（标量写，不拷向量）。three r184 调用序：material.onBeforeRender →
 * renderBufferDirect（uniform 上传），拷贝恰在上传前生效；两 renderer 交替绘制互不污染
 * （单线程 GL，每次绘制「拷贝→上传→画」原子完成）。
 */
function copyViewportSunToUniforms(
  renderer: MountainFogViewportKey,
  target: MountainFogViewportSunUniforms,
): void {
  // 本 gl 雾总门关 ⇒ 直接返回（染色门值无所谓，注入块不执行；他 gl 的门不影响本判定）
  if (getMountainFogUniforms(renderer).uMFEnabled.value === 0) return
  const slot = viewportSunSlots.get(renderer)
  if (!slot || slot.uMFSunTintGate.value === 0) {
    if (target.uMFSunTintGate.value !== 0) target.uMFSunTintGate.value = 0
    return
  }
  target.uMFSunDir.value.copy(slot.uMFSunDir.value)
  target.uMFSunColor.value.copy(slot.uMFSunColor.value)
  target.uMFSunTintGate.value = 1
}

/**
 * 给材质接入山地雾（组合式包裹既有 onBeforeCompile——**链式调用不覆盖**，远卡等已有
 * 注入的材质其钩子先行执行）。返回是否**新**注入。
 * - 已注入（本函数或创建路径置 `userData.mountainFogHandled`，如远卡/天空）⇒ false；
 * - 自定义 ShaderMaterial / 白名单外材质 ⇒ false 并记入阻断清单；
 * - **太阳三件套私有化（R2 §8.2）**：adapt 时给材质自建 uMFSunDir/uMFSunColor/uMFSunTintGate
 *   （WeakMap 持有，不引用任何全局太阳 uniform），并同时包裹 `material.onBeforeRender`
 *   （保存原函数、链式调用）：每视口绘制前从该 renderer 的视口槽拷入私有 uniform ⇒
 *   同一材质被两个 renderer 共享时各按各的太阳（§8.2 合同；替换旧的 lead-owner 全局太阳）；
 * - 程序缓存键（复审）：r184 默认 `customProgramCacheKey = onBeforeCompile.toString`，
 *   包裹后所有材质的默认键文本收敛为同一个 wrapper 源码 ⇒ 「仅既有钩子不同」的两个材质
 *   会撞键、后编译者复用先编译者程序、既有注入静默丢失。故 adapt 时一并覆写
 *   `customProgramCacheKey`：自有键（实例属性，如远卡）保留并追加 `|mfog`；无自有键则取
 *   **包裹前**钩子源码（= three 原生默认键源）追加 `|mfog` ⇒ 键差分语义与原生一致。
 * - 注入后置 `needsUpdate`：键改变 ⇒ 一次受控程序变体切换（每材质恰一次；此后调参只写
 *   uniform，AC-5.9）。
 */
export function adaptMaterialForMountainFog(material: THREE.Material): boolean {
  if (adaptedMaterials.has(material)) return false
  const userData = (material.userData ?? {}) as { mountainFogHandled?: boolean }
  if (userData.mountainFogHandled === true) return false
  if (!isMountainFogAdaptable(material)) {
    if (!rejectedMaterials.has(material)) {
      rejectedMaterials.add(material)
      recordUnsupported(material)
    }
    return false
  }
  const previous = material.onBeforeCompile
  const previousCacheKey = material.customProgramCacheKey
  const hasOwnCacheKey =
    Object.prototype.hasOwnProperty.call(material, 'customProgramCacheKey') &&
    typeof previousCacheKey === 'function'
  const sunUniforms = createMountainFogSunUniforms()
  materialSunUniforms.set(material, sunUniforms)
  material.onBeforeCompile = function (this: THREE.Material, shader, renderer) {
    previous.call(this, shader, renderer)
    // §4.1：场景配置组按 renderer（gl）绑定本 gl 组（每 gl 程序各绑各组，互不串）
    applyMountainFogShader(shader, sunUniforms, renderer)
  }
  // R2 §8.2：每视口绘制前「槽 → 私有」太阳拷贝。包裹保存原函数并在其后调用（链式不覆盖，
  // 远卡/协调材质既有 onBeforeRender 先行执行）。r184 实际签名 (renderer, scene, camera,
  // geometry, object, group)——本包裹只消费 renderer，其余原样透传。
  const previousBeforeRender = material.onBeforeRender
  material.onBeforeRender = function (
    this: THREE.Material,
    renderer,
    scene,
    camera,
    geometry,
    object,
    group,
  ) {
    previousBeforeRender.call(this, renderer, scene, camera, geometry, object, group)
    copyViewportSunToUniforms(renderer, sunUniforms)
  }
  material.customProgramCacheKey = function (this: THREE.Material) {
    // 自有键（实例属性）优先保留；否则回退包裹前钩子源码（与 three 默认键同源）
    const base = hasOwnCacheKey
      ? (previousCacheKey as (this: THREE.Material) => string).call(this)
      : previous.toString()
    return `${base}|mfog`
  }
  material.userData.mountainFogHandled = true
  adaptedMaterials.add(material)
  material.needsUpdate = true
  return true
}

/** 测试隔离：清空阻断清单与去重标记（WeakSet 随材质回收，无需清理） */
export function __resetMountainFogAdapterForTest(): void {
  unsupportedMaterials = []
}
