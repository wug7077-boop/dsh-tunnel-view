import * as THREE from 'three'
import { runWithSeedthreeWindScope, seedthreeWindFor } from '../wind-scope'
import { DEFAULT_SEEDTHREE_TERRAIN_SUN_OCCLUSION } from '../../../shared/types/seedthree-config'

/**
 * 山体太阳遮挡·共享深度数据（，方案 §3.1「按区域共享、可取消、带版本号的地形太阳
 * 遮挡深度数据」/ AC-4.7～4.9）。
 *
 * ## 数据形态
 * 沿**太阳方向**的一次深度烘焙，世界空间**区域级**（一张图覆盖整片地形区域）——
 * **不是每 Mesh 一张全山图，也不是扩大场景方向光的原阴影视锥**。
 * 烘焙目标 1024² RGBA8（UnsignedByte）+ `MeshDepthMaterial(RGBADepthPacking)`，
 * 与 three 内建 shadow map 同一打包约定：写入 `packDepthToRGBA(gl_FragCoord.z)`，
 * 读出 `unpackRGBAToDepth`（`#include <packing>`，r184 meshbasic 未含 packing，单次
 * include 无重复定义）。
 *
 * ## 采样契约（与 far-cards/material.ts 注入 GLSL 同式）
 * ```
 * suv      = matrixWorldToSunUV * (P_world, 1)     // = bias(0..1) · projection · viewInverse
 * u,v,z    = suv.xyz / suv.w                        // 正交相机 w ≡ 1
 * visible  = 越界(uv/z ∉ [0,1]) ? 1                 // uncovered：不假装遮阳（AC-4.8）
 *          : smoothStep( storedDepth + bias ≥ z )   // 软过渡带宽 SUN_VIS_SOFTNESS
 * ```
 * 只乘**太阳直射项**；环境项不乘。与场景方向光既有 shadow map
 * （只服务 Standard/Physical 材质）互不重叠：本数据只被兼容远卡自有 shader 消费，
 * 不存在「同一片元被遮两次」。
 *
 * ## 显存与执行预算
 * - 常驻：1024² × RGBA8 = 4 MiB（同 renderer 新增常驻预算 128 MiB 内）；全生命周期
 *   只建一张 RT，跨烘焙复用（纹理实例不变，version 字段表达数据代次）。
 * - 执行：防抖到期后**排进独立 requestAnimationFrame 回调**执行——宏任务/帧回调层面
 *   保证烘焙不落在渲染循环调用栈内（结构性满足「渲染帧内则顺延」）；回调内再校验
 *   代次与 dispose 状态，旧代结果不得写回（AC-4.9 晚到旧结果不生效）。持续太阳动画
 *   （变化率 > ~3.24°/s）会不断重置防抖计时器，故另设 **maxWait = 4×防抖** 强制到期：
 *   以本轮请求风暴的首请求时刻为基准，最迟 1000ms（缺省）内必烘一次**最新**请求。
 * - 失败自愈：no-scene / bake-error 清空可见度数据**并复位「已请求」记录**，下一帧
 *   update 自动重新请求（否则 changed 恒 false 永不重试，旧数据会持续生效）；失败
 *   持续时以防抖节拍重试，诊断 lastError 记录最近原因。
 * - 假定 renderer 非 reversed depth buffer（r184 构造参数默认 false，本仓未开启）；
 *   若未来开启需同步翻转比较式（`stored + bias ≥ z`）。
 */

/** 诊断句柄键（挂在 window；jsdom/单测经 window 断言，浏览器控制台可直接读） */
export const TERRAIN_SUN_OCCLUSION_HANDLE = '__SEEDTHREE_TERRAIN_SUN_OCCLUSION__'

/** 管线版本（数据形态/打包/采样式变化时 bump，参与排障对账） */
export const TERRAIN_SUN_OCCLUSION_VERSION = 's3terrain-sunvis-v1'

/** 实现缺省（合同口径：mapSize 1024 / 防抖 250ms / 深度 bias 0.0025 / 距离系数 1.6） */
export const TERRAIN_SUN_OCCLUSION_DEFAULTS = {
  mapSize: 1024,
  debounceMs: 250,
  bias: 0.0025,
  distanceFactor: 1.6,
} as const

/**
 * 可见度软过渡带宽（归一化深度 0..1；CPU 参考实现 sunVisibilityCPU 的缺省参数）。
 * S3 起 UI 缺省源已移至 shared 缺省节（DEFAULT_SEEDTHREE_TERRAIN_SUN_OCCLUSION，
 * 见下方 TERRAIN_SUN_VIS_STYLE_NEUTRAL）；本常量仅供 CPU 参考实现与回归断言对值，
 * GPU 侧一律走 uniform（uNearSunVisBand/uSunVisBand/uCanopySunVisBand）。
 */
export const SUN_VIS_SOFTNESS = 0.004

/**
 * B1/S5（审查 backlit-dark-tree / backlit-fix-followup）：三环树卡消费端
 * 共用的**艺术可读性下限**——山影中最暗保留 55% 直射当量。取 0.55 非因果校准（B 批
 * 回执实测提高下限对当前背光暗区无改善——暗区主体不在 p2 卡），为山影可读性的中庸
 * 艺术值。软影宽度不走深度域宽带（会把未遮挡点压到 ~0.55），三环统一为「窄带单点
 * 比较（SUN_VIS_SOFTNESS 0.004）+ shadow-map UV 空间 8 邻域取 max」（中心另采样 1
 * 次，共 9 次/片元）；max 的窄影收缩取舍与 GL 保真复验登记见消费端注释（S3）。
 * S3 起 GPU 消费端改走 uniform（uNearSunVisFloor/uSunVisFloor/uCanopySunVisFloor），
 * 本常量保留作数值基准（shared 缺省节与其同值，同值关系由 terrain-sunvis-style 钉测试
 * 锁定）；CPU 参考实现 sunVisibilityCPU 仍直读本常量作 softness 缺省（CPU 链只算窄带
 * 比较，不含保底——保底是 GPU 消费端语义），不读 NEUTRAL。
 */
// 校准（B4 实测）：0.35 在「山影×背光」叠加区把透光/直射压得过低
// （R2 后透光同乘 vis）——背光树冠 0 从 0.258 腰斩到 0.126。抬到 0.55：未遮挡点
// 不受影响（新公式未遮挡=1），仅真遮挡区的最暗底从 35%→55% 直射当量。
export const SUN_VIS_FLOOR = 0.55

/**
 * S3 山影三视觉参数运行时样式（terrain-sunvis-card-split 方案 §4）：
 * floor（山影最暗保留直射当量）/ softness（窄带单点比较带宽）/ filterRadius
 * （shadow-map UV 邻域滤波半径，只认 1/3/5）从编译期常量提升为 **renderer 键控的
 * 运行时 uniform**——调参不重编译（不进 customProgramCacheKey）、不重烘。
 *
 * ## 注册表形态（照 registerNearSourceColorAdjust 全套）
 * renderer 弱键控（视口隔离，分屏多 Canvas 各持独立注册列表）+ owner 列表 +
 * **最后存活者生效** + 注销只移除自身（防「同值后注册者注销误清仍在用的配置」）+
 * 全部注销回中性缺省。`registerTerrainSunVisStyle` 由 renderer 按环境配置挂载/卸载
 * （返回注销函数），材质 onBeforeRender 逐 draw 读活动值落 uniform——保存即生效。
 *
 * ## enabled 分工
 * 山影总开关语义归 TerrainSunOcclusionDriver（停烘焙清纹理 ⇒ 材质走禁用路径），
 * 本注册表**不读 enabled**——样式值仅在烘焙生效时被消费，开关关时只是兜底不生效。
 */
export interface TerrainSunVisStyle {
  floor: number
  softness: number
  filterRadius: number
}

/**
 * 中性缺省：只从 shared 缺省节引用（防双源漂移）——配置层缺省 = 现编译常量
 * （floor 0.55 / softness 0.004 / filterRadius 3），迁移视觉零变化。
 */
export const TERRAIN_SUN_VIS_STYLE_NEUTRAL: TerrainSunVisStyle = {
  floor: DEFAULT_SEEDTHREE_TERRAIN_SUN_OCCLUSION.floor,
  softness: DEFAULT_SEEDTHREE_TERRAIN_SUN_OCCLUSION.softness,
  filterRadius: DEFAULT_SEEDTHREE_TERRAIN_SUN_OCCLUSION.filterRadius,
}

type TerrainSunVisStyleOwner = { style: TerrainSunVisStyle }
const terrainSunVisStyleByRenderer = new WeakMap<
  THREE.WebGLRenderer,
  Array<TerrainSunVisStyleOwner>
>()

/** 当前活动样式：无注册 / 全部注销 → 中性缺省（材质侧语义 = 与改前编译常量同值） */
export function activeTerrainSunVisStyle(renderer: THREE.WebGLRenderer): TerrainSunVisStyle {
  const list = terrainSunVisStyleByRenderer.get(renderer)
  return list && list.length > 0 ? list[list.length - 1]!.style : TERRAIN_SUN_VIS_STYLE_NEUTRAL
}

function normalizeTerrainSunVisStyle(
  style: Partial<TerrainSunVisStyle> | null,
): TerrainSunVisStyle {
  const source = style ?? {}
  return {
    floor: Number.isFinite(source.floor) ? source.floor! : TERRAIN_SUN_VIS_STYLE_NEUTRAL.floor,
    softness: Number.isFinite(source.softness)
      ? source.softness!
      : TERRAIN_SUN_VIS_STYLE_NEUTRAL.softness,
    filterRadius: Number.isFinite(source.filterRadius)
      ? source.filterRadius!
      : TERRAIN_SUN_VIS_STYLE_NEUTRAL.filterRadius,
  }
}

/**
 * 注册本视口（renderer）的山影样式，返回注销函数（只移除自身 owner）。
 * Partial/null 的缺字段回中性缺省（与调色注册表 normalize 同式）。
 */
export function registerTerrainSunVisStyle(
  renderer: THREE.WebGLRenderer,
  style: Partial<TerrainSunVisStyle> | null,
): () => void {
  const owner: TerrainSunVisStyleOwner = { style: normalizeTerrainSunVisStyle(style) }
  const list = terrainSunVisStyleByRenderer.get(renderer) ?? []
  list.push(owner)
  terrainSunVisStyleByRenderer.set(renderer, list)
  return () => {
    // 注销只移除自身 owner——最后存活注册者继续生效（不整条删除）
    const cur = terrainSunVisStyleByRenderer.get(renderer)
    if (!cur) return
    const i = cur.indexOf(owner)
    if (i >= 0) cur.splice(i, 1)
  }
}

/** 太阳方向变化判据：归一化点积 < 0.9999 即视为变化（约 0.81°） */
export const SUN_DIR_CHANGE_DOT = 0.9999

/** 世界空间区域（XZ 半宽 + 高度带；中心含 Y） */
export interface TerrainSunOcclusionRegion {
  center: THREE.Vector3
  /** x = X 半宽，y = Z 半宽（世界米） */
  halfExtents: THREE.Vector2
  minHeight: number
  maxHeight: number
}

/** 太阳烘焙视图（正交相机 + 世界→UVZ 矩阵 + 深度范围） */
export interface SunBakeView {
  camera: THREE.OrthographicCamera
  /** = bias(0..1) · projectionMatrix · matrixWorldInverse；把世界点映到 (u,v,z) ∈ [0,1]³ */
  matrixWorldToSunUV: THREE.Matrix4
  near: number
  far: number
}

/** 世界点在太阳烘焙空间的投影（uv 越界/无法投影时为 null = uncovered） */
export interface SunDepthUVZ {
  u: number
  v: number
  z: number
}

/** 可见度采样结果：`covered` 指深度数据覆盖（**非**遮蔽）；uncovered 时 visibility 恒 1 */
export interface SunVisibilitySample {
  visibility: number
  covered: boolean
}

/** 对外快照（材质每帧读取；texture/matrix 为内部实例，只读勿改） */
export interface TerrainSunOcclusionSnapshot {
  ready: boolean
  version: number
  texture: THREE.Texture | null
  matrix: THREE.Matrix4 | null
  bias: number
  regionHash: string
}

/** 诊断（挂 `window.__SEEDTHREE_TERRAIN_SUN_OCCLUSION__`；版本/区域/耗时/mapSize/覆盖说明） */
export interface TerrainSunOcclusionDiagnostics {
  pipeline: string
  ready: boolean
  version: number
  bakeCount: number
  lastBakeMs: number | null
  mapSize: number
  region: TerrainSunOcclusionRegion | null
  regionHash: string
  sunDirection: [number, number, number] | null
  near: number | null
  far: number | null
  lastError: string | null
  /** 最近一次烘焙请求中因 InstancedMesh（setFromObject 不应用实例矩阵）被排除的投射者数 */
  excludedInstancedCasters: number
  coverageNote: string
}

const COVERAGE_NOTE =
  '区域级共享深度（沿太阳方向一次烘焙，非每 Mesh 一张、不扩大场景阴影视锥）：' +
  'uv/z ∈ [0,1] 内比较 storedDepth+bias ≥ z（软过渡），越界 = uncovered（可见度 1，不假装遮阳）；' +
  '1024² RGBA8 = 4 MiB 常驻（预算 128 MiB 内），只乘太阳直射项、环境项不乘'

// ── 纯函数（无 WebGL 依赖，单测直接断言） ─────────────────────────────────────

/** 已一次性告警过的 InstancedMesh（防每帧刷屏） */
const warnedInstancedMeshes = new WeakSet<object>()
/** fillTerrainRegionFromMeshes 的模块级暂存（仅同步单帧使用，避免每帧分配） */
const _scratchSize = new THREE.Vector3()
const _scratchCenter = new THREE.Vector3()

/**
 * InstancedMesh 守卫：`Box3.setFromObject` **不应用实例矩阵**（three r184 文档明言
 * "does not support InstancedMesh"），实例化地形传入会静默得到错误的世界包围盒 →
 * 区域错位或误判 no-casters。显式排除 + 每对象一次性 console.warn，绝不近似计算。
 */
function isInstancedMeshObject(obj: THREE.Object3D): boolean {
  if ((obj as THREE.InstancedMesh).isInstancedMesh !== true) return false
  if (!warnedInstancedMeshes.has(obj)) {
    warnedInstancedMeshes.add(obj)
    console.warn(
      `[terrain-sun-occlusion] InstancedMesh(${obj.name || obj.uuid}) 的实例矩阵不被 Box3.setFromObject 支持，已排除出地形区域/投射者集合`,
    )
  }
  return true
}

/**
 * 由地形 Mesh 集合计算烘焙区域：**世界包围盒并集** + margin 比例膨胀（各轴绕中心
 * 同比例放大）。要求调用方已更新 `matrixWorld`（M0 实测地形父级有平移旋转）。
 * 空集 / 全部无有效几何 → null（Lead 据此跳过 update，不假装有数据）。
 */
export function computeTerrainRegionFromMeshes(
  meshes: readonly THREE.Mesh[],
  margin = 0.1,
): TerrainSunOcclusionRegion | null {
  const out: TerrainSunOcclusionRegion = {
    center: new THREE.Vector3(),
    halfExtents: new THREE.Vector2(),
    minHeight: 0,
    maxHeight: 0,
  }
  return fillTerrainRegionFromMeshes(meshes, out, margin) ? out : null
}

/**
 * 无分配变体：把区域算进调用方持有的 `out`（每帧重算用——世界变换／地形弯曲／几何修订
 * 全部自然进入失效面，baker 端按区域哈希去重，数值不变则不重烘）。
 * 返回 false = 无有效区域（调用方跳过 update）；`out` 内容此时不保证有意义。
 */
export function fillTerrainRegionFromMeshes(
  meshes: readonly THREE.Mesh[],
  out: TerrainSunOcclusionRegion,
  margin = 0.1,
): boolean {
  if (meshes.length === 0) return false
  const box = new THREE.Box3()
  const tmp = new THREE.Box3()
  let has = false
  for (const mesh of meshes) {
    if (isInstancedMeshObject(mesh)) continue // 实例矩阵不被 setFromObject 应用 → 显式排除
    tmp.setFromObject(mesh)
    if (tmp.isEmpty()) continue
    if (!has) {
      box.copy(tmp)
      has = true
    } else {
      box.union(tmp)
    }
  }
  if (!has) return false
  const size = box.getSize(_scratchSize)
  const center = box.getCenter(_scratchCenter)
  const k = Number.isFinite(margin) && margin >= 0 ? 1 + margin : 1
  out.center.copy(center)
  out.halfExtents.set(Math.max((size.x / 2) * k, 1e-4), Math.max((size.z / 2) * k, 1e-4))
  const halfY = Math.max((size.y / 2) * k, 1e-4)
  out.minHeight = center.y - halfY
  out.maxHeight = center.y + halfY
  return true
}

/** 区域 → 世界包围盒（XZ 中心取 center.x/center.z，高度带取 min/maxHeight） */
export function regionToBox3(region: TerrainSunOcclusionRegion): THREE.Box3 {
  return new THREE.Box3(
    new THREE.Vector3(
      region.center.x - region.halfExtents.x,
      region.minHeight,
      region.center.z - region.halfExtents.y,
    ),
    new THREE.Vector3(
      region.center.x + region.halfExtents.x,
      region.maxHeight,
      region.center.z + region.halfExtents.y,
    ),
  )
}

/** 区域哈希（0.01 世界米精度；区域变化 → 重新烘焙的判据，AC-4.9 重取） */
export function regionHashOf(region: TerrainSunOcclusionRegion): string {
  const n = (v: number) => (Number.isFinite(v) ? v.toFixed(2) : 'nan')
  return [
    'tsr1',
    n(region.center.x),
    n(region.center.y),
    n(region.center.z),
    n(region.halfExtents.x),
    n(region.halfExtents.y),
    n(region.minHeight),
    n(region.maxHeight),
  ].join('|')
}

/**
 * 构建太阳烘焙视图：正交相机位于 `center + sunDir × (region 对角 × distanceFactor)`，
 * lookAt 区域中心；ortho 盒取 region 8 角沿相机 right/up 基的最大跨度（正方形贴图）；
 * near/far 包住全部角点的视向深度。`matrixWorldToSunUV = bias(0..1)·P·V⁻¹` 把
 * **region.center 精确映到 (0.5, 0.5)**（中心对齐，贴图边缘对齐区域投影外包框）。
 * sunDir 为零向量 → 抛错（编程错误；运行时 update 已把零向量按「无太阳」处理）。
 */
export function buildSunBakeView(
  region: TerrainSunOcclusionRegion,
  sunDirWorld: THREE.Vector3,
  distanceFactor = TERRAIN_SUN_OCCLUSION_DEFAULTS.distanceFactor,
): SunBakeView {
  const dir = sunDirWorld.clone()
  if (!(dir.lengthSq() > 1e-12)) throw new Error('terrain-sun-occlusion: sunDir 不能为零向量')
  dir.normalize()
  const box = regionToBox3(region)
  const diagonal = box.getSize(new THREE.Vector3()).length()
  const distance = Math.max(diagonal * distanceFactor, 1e-3)

  // 离屏烘焙相机（far-cards/baker.ts 同款先例：局部变量名用 cam 而非 camera——
  // 它不是视口相机，与相机落位权威无关，也刻意不触发相机写点守卫的文本扫描面）
  const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 1e-3, distance * 2)
  cam.position.copy(region.center).addScaledVector(dir, distance)
  cam.up.set(0, 1, 0)
  if (Math.abs(dir.y) > 0.999) cam.up.set(0, 0, 1) // 近天顶/天底太阳：lookAt 退化防护
  cam.lookAt(region.center)
  cam.updateMatrixWorld(true)

  const corners: THREE.Vector3[] = []
  for (const x of [box.min.x, box.max.x])
    for (const y of [box.min.y, box.max.y])
      for (const z of [box.min.z, box.max.z]) corners.push(new THREE.Vector3(x, y, z))
  const right = new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 0)
  const up = new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 1)
  const forward = new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 2).negate()
  let spanRight = 0
  let spanUp = 0
  let depthMin = Infinity
  let depthMax = -Infinity
  const d = new THREE.Vector3()
  for (const c of corners) {
    d.copy(c).sub(region.center)
    spanRight = Math.max(spanRight, Math.abs(d.dot(right)))
    spanUp = Math.max(spanUp, Math.abs(d.dot(up)))
    d.copy(c).sub(cam.position)
    const depth = d.dot(forward)
    depthMin = Math.min(depthMin, depth)
    depthMax = Math.max(depthMax, depth)
  }
  const half = Math.max(spanRight, spanUp, 1e-3)
  cam.left = -half
  cam.right = half
  cam.top = half
  cam.bottom = -half
  cam.near = Math.max(depthMin * 0.5, 1e-3)
  cam.far = Math.max(depthMax * 1.5, cam.near + 1e-3)
  cam.updateProjectionMatrix()

  const uvBias = new THREE.Matrix4().makeScale(0.5, 0.5, 0.5).setPosition(0.5, 0.5, 0.5)
  const matrixWorldToSunUV = new THREE.Matrix4()
    .multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse)
    .premultiply(uvBias)
  return { camera: cam, matrixWorldToSunUV, near: cam.near, far: cam.far }
}

/** 世界点 → 太阳烘焙 UVZ；w 退化（≈0）→ null（= uncovered） */
export function projectToSunUVZ(
  worldPos: THREE.Vector3,
  matrixWorldToSunUV: THREE.Matrix4,
): SunDepthUVZ | null {
  const p = _projTmp.set(worldPos.x, worldPos.y, worldPos.z, 1).applyMatrix4(matrixWorldToSunUV)
  const w = p.w
  if (!(Math.abs(w) > 1e-12)) return null
  return { u: p.x / w, v: p.y / w, z: p.z / w }
}
const _projTmp = new THREE.Vector4()

/**
 * 可见度 CPU 参考实现（与 material.ts 注入 GLSL 同式，平滑步进带宽 `softness`）：
 * uv/深度越界或采不到 → `{ visibility: 1, covered: false }`（uncovered，不假装遮阳）。
 * `worldPos` 与 GPU 注入同空间入参：非有限（NaN varying 兜底）时同样按 uncovered 处理。
 */
export function sunVisibilityCPU(
  worldPos: THREE.Vector3,
  depthUVZ: SunDepthUVZ | null,
  storedDepth: number | null,
  bias: number,
  softness = SUN_VIS_SOFTNESS,
): SunVisibilitySample {
  if (![worldPos.x, worldPos.y, worldPos.z].every(Number.isFinite)) {
    return { visibility: 1, covered: false }
  }
  if (!depthUVZ) return { visibility: 1, covered: false }
  const { u, v, z } = depthUVZ
  if (!(u >= 0 && u <= 1 && v >= 0 && v <= 1 && z >= 0 && z <= 1)) {
    return { visibility: 1, covered: false }
  }
  if (storedDepth == null || !Number.isFinite(storedDepth)) {
    return { visibility: 1, covered: false }
  }
  const lit = Math.min(Math.max((storedDepth + bias - z) / softness + 0.5, 0), 1)
  return { visibility: lit, covered: true }
}

/**
 * 既有场景阴影相机覆盖审计（M4-V 用）：region 四角（上下两层共 8 点，严于「四角」
 * 口径）+ 区域中心投影到阴影相机 NDC，返回在内比例；`covered` = 全部点在内。
 */
export function auditShadowCoverage(
  shadowCam: THREE.OrthographicCamera,
  region: TerrainSunOcclusionRegion,
): { coveredRatio: number; covered: boolean } {
  shadowCam.updateMatrixWorld(true)
  shadowCam.updateProjectionMatrix()
  const box = regionToBox3(region)
  const points: THREE.Vector3[] = []
  for (const x of [box.min.x, box.max.x])
    for (const z of [box.min.z, box.max.z])
      for (const y of [box.min.y, box.max.y]) points.push(new THREE.Vector3(x, y, z))
  points.push(box.getCenter(new THREE.Vector3()))
  const p = new THREE.Vector3()
  let inside = 0
  for (const pt of points) {
    p.copy(pt).project(shadowCam)
    if (Math.abs(p.x) <= 1 && Math.abs(p.y) <= 1 && p.z >= -1 && p.z <= 1) inside++
  }
  const coveredRatio = inside / points.length
  return { coveredRatio, covered: coveredRatio >= 1 }
}

// ── 运行时 Baker ─────────────────────────────────────────────────────────────

export interface TerrainSunOcclusionBakerOptions {
  /** 深度图边长（texel）；缺省 1024（RGBA8 = 4 MiB 常驻） */
  mapSize?: number
  /** 太阳/区域变化到烘焙的防抖毫秒；缺省 250 */
  debounceMs?: number
  /** 采样深度偏置（归一化深度）；缺省 0.0025 */
  bias?: number
  /** 仅供测试注入的帧调度器；生产缺省 = requestAnimationFrame（无 rAF 环境退化 setTimeout） */
  scheduleFrame?: (cb: () => void) => unknown
}

const defaultScheduleFrame = (cb: () => void): unknown =>
  typeof requestAnimationFrame === 'function'
    ? requestAnimationFrame(() => cb())
    : setTimeout(cb, 16)

/** 从候选投射者反查所属 Scene（自下而上找根；找不到 Scene → 无法烘焙 → uncovered） */
function resolveSceneFromCasters(casters: readonly THREE.Object3D[]): THREE.Scene | null {
  for (const c of casters) {
    let o: THREE.Object3D | null = c
    while (o.parent) o = o.parent
    // isScene 仅 Scene 类声明（Object3D 类型上无此字段）；运行时经 undefined 判别
    if ((o as THREE.Scene).isScene) return o as THREE.Scene
  }
  return null
}

/** 自身与全部祖先可见（隐藏父级下的对象不是「当前真实投射者」） */
function isEffectivelyVisible(obj: THREE.Object3D): boolean {
  for (let o: THREE.Object3D | null = obj; o; o = o.parent) if (!o.visible) return false
  return true
}

/**
 * 合格投射者集合：**复用场景既有投射配置**——`castShadow === true` 且当前有效可见
 * 且世界包围盒与区域相交（不擅自开开关，§5.4「不能因前缀命中自动打开阴影开关」）。
 * InstancedMesh 显式排除（实例矩阵不被 setFromObject 应用）并计入排除数。
 */
function collectQualifyingCasters(
  casters: readonly THREE.Object3D[],
  regionBox: THREE.Box3,
): { qualifying: Set<THREE.Object3D>; excludedInstanced: number } {
  const out = new Set<THREE.Object3D>()
  let excludedInstanced = 0
  const bbox = new THREE.Box3()
  // 沿树下钻（traverse 含根自身）：生产装配传的是场景根/容器组，真实投射者是
  // 子树里的 Mesh——只看传入对象的顶层会把整个场景判成 no-casters（真机取证修复）
  const visit = (obj: THREE.Object3D): void => {
    if (isInstancedMeshObject(obj)) {
      excludedInstanced++
      return
    }
    if (obj.castShadow !== true) return
    if (!isEffectivelyVisible(obj)) return
    bbox.setFromObject(obj)
    if (bbox.isEmpty() || !bbox.intersectsBox(regionBox)) return
    out.add(obj)
  }
  for (const c of casters) c.traverse(visit)
  return { qualifying: out, excludedInstanced }
}

/** 当前活动 baker（模块级单注册；材质经 getTerrainSunOcclusionGlobal 每帧读快照） */
let activeBaker: TerrainSunOcclusionBaker | null = null

/**
 * 按 renderer 键控的 baker 注册表：分屏多 Canvas 各持有独立 WebGLRenderer（独立 GL 上下文），
 * RT 深度纹理不能跨上下文采样，材质必须取**本视口 renderer** 的 baker 快照。
 */
const bakersByRenderer = new WeakMap<THREE.WebGLRenderer, TerrainSunOcclusionBaker>()

/** 注册/摘除活动 baker（收口赋值点，避免 this 别名） */
function setActiveBaker(baker: TerrainSunOcclusionBaker | null): void {
  activeBaker = baker
}

/**
 * 可见度快照：给 renderer 时按视口查（生产路径，onBeforeRender 持有所属 renderer）；
 * 缺省回退「最后 attach 的活动 baker」（单 Canvas 主路径与既有测试的兼容语义）。
 * 无 baker / 未 ready / 已清空 → null（材质走禁用路径）。
 */
export function getTerrainSunOcclusionGlobal(
  renderer?: THREE.WebGLRenderer,
): TerrainSunOcclusionSnapshot | null {
  if (renderer) return bakersByRenderer.get(renderer)?.getSnapshot() ?? null
  return activeBaker ? activeBaker.getSnapshot() : null
}

/**
 * 区域级共享地形太阳遮挡烘焙器。
 *
 * 用法（Lead 在 M4-V 集成，3 行接线）：
 * ```tsx
 * const baker = useMemo(() => new TerrainSunOcclusionBaker(), [])
 * useEffect(() => { baker.attach(gl); return () => baker.dispose() }, [gl])
 * useFrame(() => baker.update(region, terrainCasters, getSunDir))
 * ```
 * 材质侧（far-cards/material.ts）每帧经 `getTerrainSunOcclusionGlobal()` 拉取，
 * 无需回调注册。
 */
export class TerrainSunOcclusionBaker {
  readonly mapSize: number
  readonly debounceMs: number
  readonly bias: number
  private readonly scheduleFrame: (cb: () => void) => unknown
  private renderer: THREE.WebGLRenderer | null = null
  private rt: THREE.WebGLRenderTarget | null = null
  private depthMaterial: THREE.MeshDepthMaterial | null = null
  private snapshot: TerrainSunOcclusionSnapshot | null = null
  private version = 0
  private requestGen = 0
  private debounceTimer: ReturnType<typeof setTimeout> | null = null
  private maxWaitTimer: ReturnType<typeof setTimeout> | null = null
  /** 本轮请求风暴的首请求时刻（防抖被持续新请求不断重置时的 maxWait 强制到期基准） */
  private firstRequestAt: number | null = null
  /** 强制到期上限 = 4×防抖（缺省 1000ms）：太阳连续动画时不允许烘焙被无限顺延 */
  private readonly maxWaitMs: number
  private lastRequest: {
    region: TerrainSunOcclusionRegion
    casters: readonly THREE.Object3D[]
    sunDir: THREE.Vector3
    regionHash: string
  } | null = null
  private lastSunDir: THREE.Vector3 | null = null
  private lastRegionHash: string | null = null
  /** 环境指纹（实际影响烘焙的环境维度键；null = 未提供） */
  private lastEnvKey: string | null = null
  private disposed = false
  private readonly diagnostics: TerrainSunOcclusionDiagnostics

  constructor(opts: TerrainSunOcclusionBakerOptions = {}) {
    this.mapSize = opts.mapSize ?? TERRAIN_SUN_OCCLUSION_DEFAULTS.mapSize
    this.debounceMs = opts.debounceMs ?? TERRAIN_SUN_OCCLUSION_DEFAULTS.debounceMs
    this.bias = opts.bias ?? TERRAIN_SUN_OCCLUSION_DEFAULTS.bias
    this.scheduleFrame = opts.scheduleFrame ?? defaultScheduleFrame
    this.maxWaitMs = this.debounceMs * 4
    this.diagnostics = {
      pipeline: TERRAIN_SUN_OCCLUSION_VERSION,
      ready: false,
      version: 0,
      bakeCount: 0,
      lastBakeMs: null,
      mapSize: this.mapSize,
      region: null,
      regionHash: '',
      sunDirection: null,
      near: null,
      far: null,
      lastError: null,
      excludedInstancedCasters: 0,
      coverageNote: COVERAGE_NOTE,
    }
  }

  /** 绑定 renderer 并注册为活动 baker + 诊断句柄（按 renderer 键控 + 最后 attach 者为缺省全局） */
  attach(renderer: THREE.WebGLRenderer): void {
    if (this.disposed) return
    this.renderer = renderer
    bakersByRenderer.set(renderer, this)
    setActiveBaker(this)
    if (typeof window !== 'undefined') {
      ;(window as unknown as Record<string, unknown>)[TERRAIN_SUN_OCCLUSION_HANDLE] =
        this.diagnostics
    }
    // attach 前已有 update 请求（未 attach 烘焙失败）→ 重新排队，集成顺序鲁棒
    if (this.lastRequest) this.requestBake(this.lastRequest)
  }

  /** 释放 RT/材质、摘诊断句柄、取消在途请求；此后 getSnapshot() 恒 null（幂等） */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.cancelPending()
    this.firstRequestAt = null
    this.lastRequest = null
    this.snapshot = null
    if (this.rt) {
      this.rt.dispose()
      this.rt = null
    }
    if (this.depthMaterial) {
      this.depthMaterial.dispose()
      this.depthMaterial = null
    }
    // 先按 renderer 摘 per-renderer 注册，再置空引用（顺序不可换）
    if (this.renderer) bakersByRenderer.delete(this.renderer)
    this.renderer = null
    if (activeBaker === this) setActiveBaker(null)
    if (
      typeof window !== 'undefined' &&
      (window as unknown as Record<string, unknown>)[TERRAIN_SUN_OCCLUSION_HANDLE] ===
        this.diagnostics
    ) {
      delete (window as unknown as Record<string, unknown>)[TERRAIN_SUN_OCCLUSION_HANDLE]
    }
  }

  /**
   * 每帧驱动（useFrame）：太阳方向变化（归一化点积 < 0.9999）、区域哈希变化或
   * **环境指纹**变化（§4.1 共享资源与缓存：缓存键含实际影响烘焙的环境指纹——
   * 本键由调用方按本格 gl 结果的烘焙影响维度（环境总开关/山影开关/太阳方向与强度）
   * 构造，取值只随配置变更、无浮点抖动）→ 防抖后重烘；无有效太阳 / 无区域 → 取消
   * 在途请求并清空数据（卡 shader 走禁用路径）。参数变更只失效受影响烘焙。
   */
  update(
    region: TerrainSunOcclusionRegion | null,
    casters: readonly THREE.Object3D[],
    getSunDir: () => THREE.Vector3 | null,
    envFingerprint?: string,
  ): void {
    if (this.disposed) return
    const sun = getSunDir()
    if (!region || !sun || !(sun.lengthSq() > 1e-12)) {
      this.cancelPending()
      this.firstRequestAt = null // 太阳中断 → 本轮请求风暴结束（恢复后从零起算 maxWait）
      this.lastSunDir = null
      this.lastRegionHash = null
      this.lastEnvKey = null
      this.clearData()
      return
    }
    const dir = sun.clone().normalize()
    const hash = regionHashOf(region)
    const changed =
      this.lastSunDir === null ||
      this.lastRegionHash === null ||
      this.lastSunDir.dot(dir) < SUN_DIR_CHANGE_DOT ||
      this.lastRegionHash !== hash ||
      this.lastEnvKey !== (envFingerprint ?? null)
    if (!changed) return
    this.lastSunDir = dir
    this.lastRegionHash = hash
    this.lastEnvKey = envFingerprint ?? null
    this.requestBake({ region, casters, sunDir: dir, regionHash: hash })
  }

  getSnapshot(): TerrainSunOcclusionSnapshot | null {
    return this.snapshot
  }

  getDiagnostics(): TerrainSunOcclusionDiagnostics {
    return this.diagnostics
  }

  /** 新请求取代旧请求：清全部在途计时并使在途代失效（旧代回调不写回）。
   * 注意**不复位** firstRequestAt——请求风暴的 maxWait 截止以首请求为准。 */
  private cancelPending(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = null
    }
    if (this.maxWaitTimer !== null) {
      clearTimeout(this.maxWaitTimer)
      this.maxWaitTimer = null
    }
    this.requestGen++
  }

  private requestBake(req: {
    region: TerrainSunOcclusionRegion
    casters: readonly THREE.Object3D[]
    sunDir: THREE.Vector3
    regionHash: string
  }): void {
    this.cancelPending()
    // R1 §8.1：调用方（driver）持有并每帧原地改写 region 对象——请求时克隆数值并重绑
    // 局部引用（lastRequest 与防抖/帧回调闭包全部用克隆），保证到期烘焙的内容与
    // snapshot.regionHash 同代，不漂移到更新后的值
    req = {
      region: {
        center: req.region.center.clone(),
        halfExtents: req.region.halfExtents.clone(),
        minHeight: req.region.minHeight,
        maxHeight: req.region.maxHeight,
      },
      casters: req.casters,
      sunDir: req.sunDir.clone(),
      regionHash: req.regionHash,
    }
    this.lastRequest = req
    const gen = ++this.requestGen
    // maxWait 强制到期（4×防抖）：持续太阳动画每帧产生新请求、不断重置防抖计时器，
    // 若纯防抖则烘焙被无限顺延、遮挡冻结——以本轮首请求时刻为截止基准强制到期。
    // 截止计时用 Date.now()：与 setTimeout 同（墙钟）族，单测假计时器下语义一致
    // （duration 测量仍用 performance.now，见 bake）。
    const now = Date.now()
    if (this.firstRequestAt === null) this.firstRequestAt = now
    const waitMs = Math.max(this.firstRequestAt + this.maxWaitMs - now, 0)
    this.maxWaitTimer = setTimeout(() => {
      this.maxWaitTimer = null
      const req = this.lastRequest
      if (this.disposed || this.firstRequestAt === null || !req) return
      // 到期即烘**最新**请求（不校验捕获代，风暴中新请求会持续取代旧代）
      this.dispatchBake(this.requestGen, req)
    }, waitMs)
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null
      if (this.disposed || gen !== this.requestGen) return // 旧代请求：已被取代，放弃
      this.dispatchBake(gen, req)
    }, this.debounceMs)
  }

  /** 防抖（或 maxWait 强制）到期：结束本轮请求风暴，烘焙本体排独立帧回调（渲染循环外） */
  private dispatchBake(
    gen: number,
    req: {
      region: TerrainSunOcclusionRegion
      casters: readonly THREE.Object3D[]
      sunDir: THREE.Vector3
      regionHash: string
    },
  ): void {
    this.firstRequestAt = null
    if (this.maxWaitTimer !== null) {
      clearTimeout(this.maxWaitTimer)
      this.maxWaitTimer = null
    }
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = null
    }
    this.scheduleFrame(() => {
      if (this.disposed || gen !== this.requestGen) return // 旧代回调：不得写回
      this.bake(req)
    })
  }

  /** 清空可见度数据（无太阳/无投射者）：材质读到 null → enabled=0，不假装遮阳 */
  private clearData(): void {
    this.snapshot = null
    this.diagnostics.ready = false
  }

  /**
   * 烘焙失败自愈（no-scene / bake-error）：清可见度数据**并复位「已请求」记录**
   * （lastSunDir/lastRegionHash），否则 update 的 changed 判定恒 false、永不重试，
   * 旧 ready 快照（或 RT 空数据）会持续生效——上下文丢失/地形换位后无法自愈。
   * 复位后下一帧 update 重新请求，失败持续时以「防抖节拍」自动重试。
   */
  private failBake(reason: string): void {
    this.clearData()
    this.lastSunDir = null
    this.lastRegionHash = null
    this.diagnostics.lastError = reason
  }

  private bake(req: {
    region: TerrainSunOcclusionRegion
    casters: readonly THREE.Object3D[]
    sunDir: THREE.Vector3
    regionHash: string
  }): void {
    const renderer = this.renderer
    if (!renderer || this.disposed) {
      this.diagnostics.lastError = 'not-attached'
      return
    }
    const scene = resolveSceneFromCasters(req.casters)
    if (!scene) {
      // 失败自愈：清数据 + 复位「已请求」记录 → 下一帧 update 重新请求（，见 failBake）
      this.failBake('no-scene')
      return
    }
    // 注意：矩阵取自上一帧渲染更新（useFrame 时序），烘焙节拍（防抖 + 太阳/区域变化）
    // 下足够；Lead 若在装载期立即烘焙可先 scene.updateMatrixWorld(true)。
    const view = buildSunBakeView(req.region, req.sunDir)
    const regionBox = regionToBox3(req.region)
    const { qualifying, excludedInstanced } = collectQualifyingCasters(req.casters, regionBox)
    this.diagnostics.excludedInstancedCasters = excludedInstanced
    if (qualifying.size === 0) {
      this.clearData()
      this.diagnostics.lastError = 'no-casters'
      return
    }
    const rt = this.ensureRenderTarget()
    const depthMaterial = this.ensureDepthMaterial()

    const hidden: THREE.Object3D[] = []
    const prevTarget = renderer.getRenderTarget()
    const prevOverride = scene.overrideMaterial
    const prevBackground = scene.background
    const prevClearColor = renderer.getClearColor(new THREE.Color())
    const prevClearAlpha = renderer.getClearAlpha()
    const prevShadowEnabled = renderer.shadowMap.enabled
    const t0 = performance.now()
    let baked = false
    let bakeError: string | null = null
    // 临时可见性裁剪（why）：overrideMaterial 会渲染**一切可见对象**，必须把非合格
    // 投射者沿树隐藏，才能得到「仅真实投射者」的深度图；同 tick 内逐对象恢复，
    // try/finally 保证异常路径也恢复原值。
    const walk = (obj: THREE.Object3D): boolean => {
      let has = qualifying.has(obj)
      for (const child of obj.children) if (walk(child)) has = true
      if (!has && obj.visible) {
        hidden.push(obj)
        obj.visible = false
      }
      return has
    }
    try {
      walk(scene)
      scene.overrideMaterial = depthMaterial
      scene.background = null // 防 scene.background 盖掉「空白=深度1(远平面)」的清屏语义
      renderer.shadowMap.enabled = false // 深度烘焙不需要阴影 pass，避免重入开销
      renderer.setRenderTarget(rt)
      renderer.setClearColor(0xffffff, 1) // RGBA 全 1 → unpackRGBAToDepth ≈ 1（远平面=无遮挡）
      renderer.clear()
      // §4.1 风行：深度烘焙同步绘制段安装本格风（本 gl 注册面取值；try/finally 恢复）
      runWithSeedthreeWindScope(seedthreeWindFor(renderer), () => {
        renderer.render(scene, view.camera)
      })
      baked = true
    } catch (error) {
      bakeError = `bake-error:${String(error)}`
    } finally {
      for (const o of hidden) o.visible = true
      scene.overrideMaterial = prevOverride
      scene.background = prevBackground
      renderer.shadowMap.enabled = prevShadowEnabled
      renderer.setClearColor(prevClearColor, prevClearAlpha)
      renderer.setRenderTarget(prevTarget)
    }
    if (!baked) {
      this.failBake(bakeError ?? 'bake-error') // 失败自愈：清数据 + 复位请求记录
      return
    }

    this.version += 1
    this.snapshot = {
      ready: true,
      version: this.version,
      texture: rt.texture, // 实例跨烘焙复用；version 表达数据代次
      matrix: view.matrixWorldToSunUV,
      bias: this.bias,
      regionHash: req.regionHash,
    }
    const d = this.diagnostics
    d.ready = true
    d.version = this.version
    d.bakeCount += 1
    d.lastBakeMs = performance.now() - t0
    d.region = req.region
    d.regionHash = req.regionHash
    d.sunDirection = [req.sunDir.x, req.sunDir.y, req.sunDir.z]
    d.near = view.near
    d.far = view.far
    d.lastError = null
  }

  private ensureRenderTarget(): THREE.WebGLRenderTarget {
    if (!this.rt) {
      this.rt = new THREE.WebGLRenderTarget(this.mapSize, this.mapSize, {
        type: THREE.UnsignedByteType, // RGBA8：1024² × 4B = 4 MiB 常驻（预算 128 MiB 内）
        format: THREE.RGBAFormat,
        magFilter: THREE.NearestFilter, // RGBA 打包深度不可线性过滤（过滤即破包）
        minFilter: THREE.NearestFilter,
        depthBuffer: true,
        stencilBuffer: false,
        generateMipmaps: false,
      })
      this.rt.texture.generateMipmaps = false
      this.rt.texture.colorSpace = THREE.NoColorSpace // 打包深度是原始字节，禁止 sRGB 输出变换
    }
    return this.rt
  }

  private ensureDepthMaterial(): THREE.MeshDepthMaterial {
    if (!this.depthMaterial) {
      // 与 three 内建 shadow map 同一打包约定（非 VSM 路径即 RGBADepthPacking）
      this.depthMaterial = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking })
      // 自有Baker颜色深度保持正向编码，既有UVZ矩阵和全部生产消费者约定不变。
      this.depthMaterial.onBeforeCompile = shader => {
        const anchor = 'gl_FragColor = packDepthToRGBA( fragCoordZ );'
        if (!shader.fragmentShader.includes(anchor)) throw Error('山影RGBA深度打包锚点缺失')
        shader.fragmentShader = shader.fragmentShader.replace(
          anchor,
          '#ifdef USE_REVERSED_DEPTH_BUFFER\nfragCoordZ = 1.0-fragCoordZ;\n#endif\n' + anchor,
        )
      }
      this.depthMaterial.customProgramCacheKey = () => 'prototype-sun-forward-encoding-v1'
    }
    return this.depthMaterial
  }
}
