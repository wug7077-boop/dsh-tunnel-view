/**
 * 屏幕尺寸 LOD 策略（方案 §9 / §11 ）。
 *
 * 与 `streamer.assignTreeTiers`（近/中环按相机到树根的三维距离分层；远环隐藏与前向扇面仍按水平距离）并列的第二套度量：**树卡投影到屏幕
 * 上的尺寸**。本模块不改变距离策略分支的接线（该分支自身语义见上）；只有配置显式选择 `lodMetric='screen'` 时由调用方
 * （SeedThreeRenderer → SeedthreeStreamer）走本模块。本模块是**纯策略**，不承担场景显示
 * 权威（层级 → 可见性/桶的落地仍由流送器与既有 `updateFarCardRows` 完成）。
 *
 * 口径：
 * - 阈值统一 **CSS 像素**：视口尺寸用逻辑像素（`clientWidth/clientHeight`），
 *   **不再乘 devicePixelRatio**（DPR 只影响后备缓冲，不改屏幕 CSS 尺寸）；
 * - 透视：`worldHeight * viewportCssHeight / (2 * positiveViewDepth * tan(vFov/2))`；
 *   正交：`worldHeight * viewportCssHeight / ((top - bottom) / zoom)`；
 *   两条公式是设计解释 —— **实际分档投影保守包围盒**（8 角 → NDC → CSS 像素，
 *   取 `max(高, 宽)`），宽冠不会被按树高低估；
 * - 大宽冠 / 近裁面 / behind-camera：包围球整体在近裁面之后 ⇒ 不可见（0 px，不升档）；
 *   与近裁面相交（含相机在包围体内）⇒ 保守最大（∞ px，优先升档）；
 * - 滞回：中几何升入 96 / 降回 72，近几何升入 192 / 降回 160（**实验起点**，可覆盖）；
 * - `farRadius` 与距离模式同语义：0 = 不限，>0 = 超距隐藏（tier 3，与屏幕尺寸无关）；
 * - 只对**候选集合**排序（按屏幕收益降序），非候选树零排序成本；
 * - 零矩阵行（既有池行隐藏语义）**保持隐藏**，不被屏幕策略重新升档。
 */
import * as THREE from 'three'

/** 视口 CSS 尺寸（逻辑像素；DPR 不重复乘入） */
export interface ScreenLodViewportCss {
  widthCss: number
  heightCss: number
}

/**
 * 投影/视口上下文（纯数据，可脱相机单测）：阈值与尺寸一律 CSS 像素。
 */
export interface ScreenLodCamera {
  /** 视矩阵（世界 → 视空间，列主序 16 元素 = `camera.matrixWorld` 的逆） */
  viewMatrix: ArrayLike<number>
  /** 投影矩阵（列主序 16 元素） */
  projectionMatrix: ArrayLike<number>
  /** 视口 CSS 宽（逻辑像素） */
  viewportWidthCss: number
  /** 视口 CSS 高（逻辑像素） */
  viewportHeightCss: number
  /** 近裁面距离（正数，世界单位） */
  near: number
  /** 透视有效垂直 FOV（弧度，已含 zoom 折算）；正交相机为 null */
  verticalFovRad: number | null
  /** 正交可见世界高度 `(top - bottom) / zoom`；透视相机为 null */
  orthoVisibleHeight: number | null
}

/**
 * 相机最小契约（`THREE.PerspectiveCamera` / `THREE.OrthographicCamera` 均满足）：
 * 只声明本模块用到的字段，便于测试注入纯数据；`near` 在 `THREE.Camera` 基类上不存在，
 * 故不用 `Pick<THREE.Camera, …>`。
 */
export interface ScreenLodCameraLike {
  /** 相机世界矩阵（调用方保证已更新：R3F 每帧 `updateMatrixWorld`） */
  matrixWorld: THREE.Matrix4
  /** 投影矩阵（正交/透视同构） */
  projectionMatrix: THREE.Matrix4
  /** 近裁面距离（正数，世界单位） */
  near: number
  isPerspectiveCamera?: boolean
  isOrthographicCamera?: boolean
  /** 透视垂直 FOV（**度**，three 口径） */
  fov?: number
  /** 缩放：three 以 `top = near·tan(fov/2)/zoom`（透视）/ `(top-bottom)/zoom`（正交）折算 */
  zoom?: number
  /** 正交上边界 */
  top?: number
  /** 正交下边界 */
  bottom?: number
  /** 视矩阵（`matrixWorld` 缺省时的后备） */
  matrixWorldInverse?: THREE.Matrix4
}

/** 首轮实验阈值（CSS px；§9「阈值为实验起点」） */
export interface ScreenLodThresholds {
  /** 中几何升入（远卡 → 中环高模） */
  midEnterPx: number
  /** 中几何降回（中环 → 远卡） */
  midExitPx: number
  /** 近几何升入（中环 → 近环 LOD0） */
  nearEnterPx: number
  /** 近几何降回（近环 → 中环） */
  nearExitPx: number
}

export const SCREEN_LOD_THRESHOLDS: ScreenLodThresholds = {
  midEnterPx: 96,
  midExitPx: 72,
  nearEnterPx: 192,
  nearExitPx: 160,
}

/** 与 streamer `NEAR_MID_CONE_COS` 同值（生产由调用方显式传入，避免第二权威） */
const DEFAULT_NEAR_MID_CONE_COS = Math.cos((75 * Math.PI) / 180)

const DEG2RAD = Math.PI / 180

/**
 * 相机 → 投影上下文：
 * - 有效垂直 FOV 含 `zoom` 折算（three `PerspectiveCamera` 的 `top = near·tan(fov/2)/zoom`）；
 * - 正交可见高度 = `(top - bottom) / zoom`；
 * - 视矩阵取 `matrixWorld` 的逆（调用方保证相机矩阵已更新——R3F 每帧 `updateMatrixWorld`），
 *   缺 `matrixWorld` 时退回相机自身的 `matrixWorldInverse`。
 * - **只接收 CSS 尺寸**：调用方传 `clientWidth/clientHeight`（逻辑像素），不传 DPR 后备缓冲尺寸。
 */
export function screenLodCameraFrom(
  camera: ScreenLodCameraLike,
  viewport: ScreenLodViewportCss,
): ScreenLodCamera {
  const zoom = camera.zoom && camera.zoom > 0 ? camera.zoom : 1
  const view = new THREE.Matrix4()
  if (camera.matrixWorld?.elements) view.copy(camera.matrixWorld).invert()
  else if (camera.matrixWorldInverse?.elements) view.copy(camera.matrixWorldInverse)
  let verticalFovRad: number | null = null
  let orthoVisibleHeight: number | null = null
  if (camera.isOrthographicCamera) {
    const top = camera.top ?? 1
    const bottom = camera.bottom ?? -1
    orthoVisibleHeight = (top - bottom) / zoom
  } else {
    verticalFovRad = 2 * Math.atan(Math.tan(((camera.fov ?? 60) * DEG2RAD) / 2) / zoom)
  }
  return {
    viewMatrix: view.elements,
    projectionMatrix: camera.projectionMatrix.elements,
    viewportWidthCss: Math.max(viewport.widthCss, 0),
    viewportHeightCss: Math.max(viewport.heightCss, 0),
    near: Math.max(camera.near, 1e-4),
    verticalFovRad,
    orthoVisibleHeight,
  }
}

/** §9 透视近似高度（CSS px）；深度非正/退化 → ∞（交给保守路径） */
export function perspectiveHeightCssPx(
  worldHeight: number,
  viewDepth: number,
  camera: ScreenLodCamera,
): number {
  const fov = camera.verticalFovRad
  if (fov === null) return Number.POSITIVE_INFINITY
  const tanHalf = Math.tan(fov / 2)
  if (!(viewDepth > 0) || !(tanHalf > 0)) return Number.POSITIVE_INFINITY
  return (worldHeight * camera.viewportHeightCss) / (2 * viewDepth * tanHalf)
}

/** §9 正交近似高度（CSS px）；可见高度退化 → ∞ */
export function orthographicHeightCssPx(worldHeight: number, camera: ScreenLodCamera): number {
  const visible = camera.orthoVisibleHeight
  if (visible === null || !(visible > 0)) return Number.POSITIVE_INFINITY
  return (worldHeight * camera.viewportHeightCss) / visible
}

/** 保守屏幕尺寸（CSS px） */
export interface ScreenLodSizeCssPx {
  /** 投影高度（§9 公式口径） */
  height: number
  /** 投影宽度 */
  width: number
  /** 分档用尺寸 = max(height, width)：宽冠不被按树高低估 */
  size: number
}

const INVISIBLE_SIZE: ScreenLodSizeCssPx = { height: 0, width: 0, size: 0 }
const CONSERVATIVE_MAX_SIZE: ScreenLodSizeCssPx = {
  height: Number.POSITIVE_INFINITY,
  width: Number.POSITIVE_INFINITY,
  size: Number.POSITIVE_INFINITY,
}

/**
 * 隐藏行判定：`updateFarCardRows` 的隐藏语义 = `makeScale(0,0,0)`（3×3 基向量全 0，
 * 保留右下角 1）→ 卡片退化为零尺寸。此类行保持隐藏，不被屏幕策略重新升档。
 */
function isZeroScaleMatrix(el: ArrayLike<number>): boolean {
  return (
    el[0]! === 0 &&
    el[1]! === 0 &&
    el[2]! === 0 &&
    el[4]! === 0 &&
    el[5]! === 0 &&
    el[6]! === 0 &&
    el[8]! === 0 &&
    el[9]! === 0 &&
    el[10]! === 0
  )
}

/**
 * 保守投影尺寸（§9「实际实现优先投影保守包围球或包围盒」）：
 * 卡片局部盒 = `x/z ∈ ±w/2`、`y ∈ [0, h]`（覆盖画幅中心偏移：树根在盒底）→ 槽位矩阵
 * 变换 8 角 → 世界 AABB（含旋转/缩放）→ 逐角投影到 NDC → CSS 像素。
 * 用世界 AABB 而非单个树高：宽冠、斜置槽位、非等比缩放都不会被低估。
 */
export function projectTreeSizeCssPx(
  slot: THREE.Matrix4,
  size: { w: number; h: number },
  camera: ScreenLodCamera,
): ScreenLodSizeCssPx {
  const w = Math.abs(size.w)
  const h = Math.abs(size.h)
  const hx = w / 2
  const hz = w / 2
  // 局部盒 8 角 → 世界 AABB
  let minX = Infinity
  let minY = Infinity
  let minZ = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  let maxZ = -Infinity
  const p = new THREE.Vector3()
  for (let c = 0; c < 8; c++) {
    p.set(c & 1 ? hx : -hx, c & 2 ? h : 0, c & 4 ? hz : -hz).applyMatrix4(slot)
    if (p.x < minX) minX = p.x
    if (p.x > maxX) maxX = p.x
    if (p.y < minY) minY = p.y
    if (p.y > maxY) maxY = p.y
    if (p.z < minZ) minZ = p.z
    if (p.z > maxZ) maxZ = p.z
  }
  const cx = (minX + maxX) / 2
  const cy = (minY + maxY) / 2
  const cz = (minZ + maxZ) / 2
  const rx = (maxX - minX) / 2
  const ry = (maxY - minY) / 2
  const rz = (maxZ - minZ) / 2
  const radius = Math.hypot(rx, ry, rz)
  const v = camera.viewMatrix
  const near = camera.near
  const centerDepth = -(v[2]! * cx + v[6]! * cy + v[10]! * cz + v[14]!)
  // 包围球整体在近裁面之后 ⇒ 不可见：不参与升档（也不被 GPU 侧重新构造出来）
  if (centerDepth + radius <= near) return INVISIBLE_SIZE
  const pm = camera.projectionMatrix
  const halfW = camera.viewportWidthCss / 2
  const halfH = camera.viewportHeightCss / 2
  let minPx = Infinity
  let maxPx = -Infinity
  let minPy = Infinity
  let maxPy = -Infinity
  for (let c = 0; c < 8; c++) {
    const wx = c & 1 ? minX + rx * 2 : minX
    const wy = c & 2 ? minY + ry * 2 : minY
    const wz = c & 4 ? minZ + rz * 2 : minZ
    const vx = v[0]! * wx + v[4]! * wy + v[8]! * wz + v[12]!
    const vy = v[1]! * wx + v[5]! * wy + v[9]! * wz + v[13]!
    const vz = v[2]! * wx + v[6]! * wy + v[10]! * wz + v[14]!
    // 与近裁面相交（含相机在包围体内）⇒ 保守最大，优先升档
    if (vz > -near) return CONSERVATIVE_MAX_SIZE
    const clipX = pm[0]! * vx + pm[4]! * vy + pm[8]! * vz + pm[12]!
    const clipY = pm[1]! * vx + pm[5]! * vy + pm[9]! * vz + pm[13]!
    const clipW = pm[3]! * vx + pm[7]! * vy + pm[11]! * vz + pm[15]!
    if (!(Math.abs(clipW) > 1e-9)) return CONSERVATIVE_MAX_SIZE
    const px = (clipX / clipW) * halfW
    const py = (clipY / clipW) * halfH
    if (!Number.isFinite(px) || !Number.isFinite(py)) return CONSERVATIVE_MAX_SIZE
    if (px < minPx) minPx = px
    if (px > maxPx) maxPx = px
    if (py < minPy) minPy = py
    if (py > maxPy) maxPy = py
  }
  const width = Math.max(maxPx - minPx, 0)
  const height = Math.max(maxPy - minPy, 0)
  return { height, width, size: Math.max(height, width) }
}

/**
 * 投影/视口签名（§9：FOV、zoom、投影矩阵、视口尺寸任一变化都要触发重算，
 * 即使相机没有移动 2 米）。**不含相机位置/朝向**——位移与转向由流送器既有的
 * 2m / 10° 节流负责，混入视矩阵会让每帧微小抖动都触发全量重分层。
 */
export function screenLodViewSignature(camera: ScreenLodCamera): string {
  const p = camera.projectionMatrix
  let out = `${camera.viewportWidthCss.toFixed(3)}x${camera.viewportHeightCss.toFixed(3)}`
  out += `|n=${camera.near.toFixed(6)}`
  out += `|vfov=${camera.verticalFovRad === null ? 'ortho' : camera.verticalFovRad.toFixed(8)}`
  out += `|oh=${camera.orthoVisibleHeight === null ? '-' : camera.orthoVisibleHeight.toFixed(8)}`
  for (let i = 0; i < 16; i++) out += `|${p[i]!.toFixed(8)}`
  return out
}

/** 投影/视口变化触发器（流送器节流判定的第三类触发源，与位移/转向并列） */
export class ScreenLodViewTracker {
  private signature: string | null = null

  /** 自上次调用以来投影/视口是否变化（首帧 = true） */
  changed(camera: ScreenLodCamera): boolean {
    const signature = screenLodViewSignature(camera)
    const changed = this.signature !== signature
    this.signature = signature
    return changed
  }

  reset(): void {
    this.signature = null
  }
}

/** 分档输入（投影上下文 + 远卡画幅） */
export interface ScreenLodInput {
  camera: ScreenLodCamera
  /** 远卡画幅（世界米）；每棵树同画幅，逐树缩放由槽位矩阵承载 */
  cardSize: { w: number; h: number }
}

/** 屏幕尺寸分档选项（对齐 streamer `TreeTierOptions` 语义） */
export interface ScreenTreeTierOptions {
  /** 远环范围（m）：0 = 不限；>0 = 超出隐藏（tier 3，与屏幕尺寸无关） */
  farRadius: number
  nearCap?: number
  midCap?: number
  /** 相机水平前向；提供时近/中环候选仍限前方扇面（对齐距离模式的视野加载语义） */
  nearMidForward?: { x: number; z: number }
  /** 前向扇面余弦阈值（缺省 = cos75°，与 streamer NEAR_MID_CONE_COS 同值） */
  nearMidConeCos?: number
  /** 上一帧分层（滞回；缺省/null = 冷启动按升入阈值） */
  previous?: Uint8Array | null
  /** 阈值覆盖（实验起点，缺省 `SCREEN_LOD_THRESHOLDS`） */
  thresholds?: Partial<ScreenLodThresholds>
}

/**
 * 屏幕尺寸分层（纯函数）：返回与 `assignTreeTiers` 同域的 Uint8Array
 * （0 = 近 / 1 = 中 / 2 = 远卡 / 3 = 隐藏），可直接喂既有池行更新
 * （`visible = tier === 2`）与块桶重建，零新增可见性属性。
 */
export function assignScreenTreeTiers(
  slots: THREE.Matrix4[],
  cam: { x: number; z: number },
  input: ScreenLodInput,
  opts: ScreenTreeTierOptions,
): Uint8Array {
  const th: ScreenLodThresholds = { ...SCREEN_LOD_THRESHOLDS, ...opts.thresholds }
  const nearCap = opts.nearCap ?? 48
  const midCap = opts.midCap ?? 144
  const coneCos = opts.nearMidConeCos ?? DEFAULT_NEAR_MID_CONE_COS
  const prev = opts.previous ?? null
  const tiers = new Uint8Array(slots.length).fill(2)
  const rawForward = opts.nearMidForward
  const forwardLength = rawForward ? Math.hypot(rawForward.x, rawForward.z) : 0
  const forward =
    rawForward && forwardLength > 1e-6
      ? { x: rawForward.x / forwardLength, z: rawForward.z / forwardLength }
      : null
  // 候选集：滞回下界之上的树 + 上一帧已在近/中环的树（滞回带内继续参与竞争）
  const cands: Array<{ i: number; px: number }> = []
  for (let i = 0; i < slots.length; i++) {
    const el = slots[i]!.elements
    // 零缩放行（= 既有池行隐藏语义）不得被屏幕策略重新升档为可见
    if (isZeroScaleMatrix(el)) {
      tiers[i] = 3
      continue
    }
    const dx = el[12]! - cam.x
    const dz = el[14]! - cam.z
    const d = Math.hypot(dx, dz)
    if (opts.farRadius > 0 && d >= opts.farRadius) {
      tiers[i] = 3
      continue
    }
    const inForwardCone = !forward || d < 1e-6 || (dx * forward.x + dz * forward.z) / d >= coneCos
    if (!inForwardCone) continue
    const prevTier = prev ? prev[i]! : 2
    const wasNearMid = prevTier === 0 || prevTier === 1
    const px = projectTreeSizeCssPx(slots[i]!, input.cardSize, input.camera).size
    if (!wasNearMid && px < th.midExitPx) continue
    cands.push({ i, px })
  }
  // 只对候选集合排序（§9：避免每帧全量排序），按屏幕收益降序——大投影先拿几何预算
  cands.sort((a, b) => b.px - a.px)
  let nearLeft = nearCap
  let midLeft = midCap
  for (const c of cands) {
    const prevTier = prev ? prev[c.i]! : 2
    const nearOk = prevTier === 0 ? c.px >= th.nearExitPx : c.px >= th.nearEnterPx
    if (nearOk && nearLeft > 0) {
      tiers[c.i] = 0
      nearLeft--
      continue
    }
    const midOk = prevTier === 1 ? c.px >= th.midExitPx : c.px >= th.midEnterPx
    if (midOk && midLeft > 0) {
      tiers[c.i] = 1
      midLeft--
    }
  }
  return tiers
}
