import * as THREE from 'three'
import { NEUTRAL_SEEDTHREE_WIND, runWithSeedthreeWindScope } from '../wind-scope'
import {
  applyNearSourceCapturePass,
  isNearSourceDescriptor,
  isPackedNearSourceDescriptor,
  nearSourceTransmissionColor,
  nearSourceCaptureViews,
  nearSourceUvRect,
  NEAR_SOURCE_GRID,
  straightenCapturedNormalsCooperative,
} from './near-source'
import {
  buildNearSourceDataMipChain,
  buildNearSourceDataMipChainCooperative,
} from './near-source-data'
import {
  bakePostProcess,
  bakePostProcessCooperative,
  assembleUnitAtlas,
  assembleUnitAtlasCooperative,
  buildNormalAoUnitChain,
  type FarCardMipPayload,
  type PixelOptions,
} from './pixels'
import { estimateFarCardTextureBytes } from './quality'
import {
  captureViewToFarCardView,
  computeFarCardLayout,
  box3Like,
  FAR_CARD_VOLUME_CONSTANTS,
  FRAME_MARGIN,
  LOW_CHANNEL_LAYOUT_VERSION,
  LOW_DIRECTION_SET_VERSION,
  BALANCED_CHANNEL_LAYOUT_VERSION,
  BALANCED_DIRECTION_SET_VERSION,
  BALANCED_GRID,
  balancedAtlasUvRect,
  balancedViewDirections,
  type FarCardCaptureView,
} from './layout'
import {
  farCardCacheKey,
  FAR_CARD_CONTRACT_VERSIONS,
  type FarCardAsset,
  type FarCardBakeRequest,
  type FarCardView,
} from './types'

/**
 * 节能档烘焙（方案 §6.1 / §5.1 / §7.4 / §11 + 追加要求）。
 *
 * 三件事：
 * 1. **单例离屏烘焙上下文**（§7.4「最多一个临时 baker context」）：同一批烘焙复用同一个
 *    `WebGLRenderer`，串行互斥、空闲后 `WEBGL_lose_context` 置空单例。旧实现每次烘焙新建
 *    上下文（engine.ts 原实现），高频创建触发浏览器封锁（M0 已实测
 *    `A WebGL context could not be created`）。legacy 烘焙一并复用本上下文。
 * 2. **中性底色**：`AmbientLight(白, π)` 均匀照射（无方向光/无曝光/NoToneMapping），
 *    输出 ≈ 材质 albedo（不含烘焙光照），供运行时体积明暗做**一次**受光。
 * 3. **预烘焙遮蔽（AO）**：8 个固定半球方向深度图统计可见性（固定方向表 + 固定样本数，
 *    方案 §5.1），逐片元线性域预合成进底色（`ao-composited`），运行时**不得再次乘 AO**。
 */

// ── 1. 单例烘焙上下文（串行队列 + 空闲释放） ─────────────────────────────────

/** 烘焙渲染器最小接口（真实实现 = THREE.WebGLRenderer；单测注入假渲染器，无需 GPU） */
export interface BakeRendererLike {
  setSize(width: number, height: number): void
  setClearColor(color: number, alpha: number): void
  setRenderTarget(target: unknown | null): void
  render(scene: unknown, camera: unknown): void
  readRenderTargetPixels?(
    target: unknown,
    x: number,
    y: number,
    width: number,
    height: number,
    buffer: Uint8Array,
  ): void
  getContext(): { readPixels: (...args: unknown[]) => void; RGBA?: number; UNSIGNED_BYTE?: number }
  dispose(): void
  forceContextLoss(): void
  toneMapping: number
  toneMappingExposure: number
  outputColorSpace: string
}

export interface BakerDeps {
  /** 本格风快照（§4.1：离屏烘焙在同步绘制段安装本格风；缺省 = 零风） */
  wind?: { strength: number; speed: number }
  /** 渲染器工厂（默认 `new THREE.WebGLRenderer(...)`） */
  createRenderer?: () => BakeRendererLike
  /** 空闲释放调度器（默认 setTimeout；单测注入手动调度） */
  schedule?: (fn: () => void, ms: number) => () => void
  /** 空闲释放窗口（ms；缺省 2000——同一覆盖构建里的多次物种烘焙视为一批） */
  idleReleaseMs?: number
  /** 协作调度点；缺省让出到下一任务，单测可注入确定性调度／取消。 */
  yieldControl?: (signal: AbortSignal) => Promise<void>
}

export interface BakerStats {
  /** 构造过的离屏渲染器总数（同批烘焙应 ≤1） */
  rendererCreated: number
  /** 当前活动 baker 数（0 或 1；空闲释放后为 0） */
  activeBakers: number
  /** 当前在飞会话数 */
  inFlight: number
  /** 历史最大并发会话数（应为 1：串行互斥） */
  maxInFlight: number
  /** 完成/取消的烘焙会话数 */
  completedSessions: number
  abortedSessions: number
}

interface BakerState {
  renderer: BakeRendererLike | null
  inFlight: number
  maxInFlight: number
  rendererCreated: number
  completedSessions: number
  abortedSessions: number
  queue: Promise<unknown>
  cancelIdle: (() => void) | null
  nested: boolean
}

const DEFAULT_IDLE_RELEASE_MS = 2000

let state: BakerState = createState()

function createState(): BakerState {
  return {
    renderer: null,
    inFlight: 0,
    maxInFlight: 0,
    rendererCreated: 0,
    completedSessions: 0,
    abortedSessions: 0,
    queue: Promise.resolve(),
    cancelIdle: null,
    nested: false,
  }
}

export function bakerStats(): BakerStats {
  return {
    rendererCreated: state.rendererCreated,
    activeBakers: state.renderer ? 1 : 0,
    inFlight: state.inFlight,
    maxInFlight: state.maxInFlight,
    completedSessions: state.completedSessions,
    abortedSessions: state.abortedSessions,
  }
}

/** 测试/诊断：清空单例状态（先释放已持有上下文；仅供单测隔离用例） */
export function __resetBakerForTests(): void {
  state.cancelIdle?.()
  state = createState()
}

function defaultCreateRenderer(): BakeRendererLike {
  const canvas = document.createElement('canvas')
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: true,
    alpha: true,
    preserveDrawingBuffer: true,
  })
  // 中性底色捕获要求：无 tone mapping、无曝光，输出 sRGB（与 M1 像素管线读回约定一致）
  renderer.toneMapping = THREE.NoToneMapping
  renderer.toneMappingExposure = 1
  renderer.outputColorSpace = THREE.SRGBColorSpace
  return renderer as unknown as BakeRendererLike
}

function defaultSchedule(fn: () => void, ms: number): () => void {
  const id = setTimeout(fn, ms)
  return () => clearTimeout(id)
}

/**
 * 取得（复用）单例烘焙渲染器，并在会话内串行执行 `fn`。
 *
 * - 串行互斥：同一时刻在飞 ≤1（后续会话排队）；
 * - 懒创建：只有真的要用时才构造渲染器；`signal.aborted` 时**直接返回 null，不构造**；
 * - 空闲释放：最后一个会话结束后延迟 `idleReleaseMs` 释放（dispose + forceContextLoss +
 *   置空单例）；期间新会话到来则取消释放、继续复用 —— 这就是「同批 N 次烘焙构造 ≤1」；
 * - 同步进入回调时禁止重入；回调异步暂停后允许外部会话排队。
 *   回调应始终沿用借到的 renderer，异步恢复后也不得再申请自身会话（队列自锁）。
 */
export async function withBakeSession<T>(
  signal: AbortSignal | undefined,
  fn: (renderer: BakeRendererLike) => Promise<T>,
  deps: BakerDeps = {},
): Promise<T | null> {
  if (signal?.aborted) {
    state.abortedSessions++
    return null
  }
  if (state.nested) throw new Error('[seedthree] withBakeSession 不允许嵌套（会自锁）')

  const prev = state.queue
  let release!: () => void
  state.queue = new Promise<void>(resolve => {
    release = resolve
  })
  await prev
  state.nested = true
  try {
    if (signal?.aborted) {
      state.abortedSessions++
      return null
    }
    state.cancelIdle?.()
    state.cancelIdle = null
    if (!state.renderer) {
      state.renderer = (deps.createRenderer ?? defaultCreateRenderer)()
      state.rendererCreated++
    }
    state.inFlight++
    state.maxInFlight = Math.max(state.maxInFlight, state.inFlight)
    try {
      const pending = fn(state.renderer)
      // 这里只标记同步回调栈；把整段 await 都标成嵌套会拒绝分帧期间的合法外部请求。
      state.nested = false
      const out = await pending
      if (signal?.aborted) {
        state.abortedSessions++
        return null
      }
      state.completedSessions++
      return out
    } finally {
      state.inFlight--
    }
  } finally {
    state.nested = false
    release()
    scheduleIdleRelease(deps)
  }
}

function createNearBakeCheckpoint(
  signal: AbortSignal,
  deps: BakerDeps,
): (force?: boolean) => Promise<boolean> {
  let lastYield = performance.now()
  const yieldControl =
    deps.yieldControl ??
    (async (currentSignal: AbortSignal) => {
      await new Promise<void>(resolve => {
        let timer: ReturnType<typeof setTimeout> | undefined
        let finished = false
        const finish = () => {
          if (finished) return
          finished = true
          if (timer !== undefined) clearTimeout(timer)
          currentSignal.removeEventListener('abort', finish)
          resolve()
        }
        currentSignal.addEventListener('abort', finish, { once: true })
        if (currentSignal.aborted) {
          finish()
          return
        }
        const fallback = () => {
          if (!finished) timer = setTimeout(finish, 0)
        }
        // 同一份完整图集仍按4ms分片；延续任务不应在每次捕获后重新排到普通定时器队尾。
        // 支持检测保留旧浏览器路径，取消可立即结束等待，不依赖浏览器延续任务是否已返回。
        const scheduler = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler
        if (typeof scheduler?.yield === 'function') {
          try {
            void scheduler.yield().then(finish, fallback)
          } catch {
            fallback()
          }
        } else {
          fallback()
        }
      })
    })
  return async (force = false) => {
    if (signal.aborted) return false
    if (force || performance.now() - lastYield >= 4) {
      await yieldControl(signal)
      lastYield = performance.now()
    }
    return !signal.aborted
  }
}

function scheduleIdleRelease(deps: BakerDeps): void {
  if (state.inFlight > 0 || !state.renderer) return
  const schedule = deps.schedule ?? defaultSchedule
  const ms = deps.idleReleaseMs ?? DEFAULT_IDLE_RELEASE_MS
  state.cancelIdle = schedule(() => {
    state.cancelIdle = null
    releaseBakeContext()
  }, ms)
}

/** 释放单例烘焙上下文（空闲时调用；重复调用为 no-op） */
export function releaseBakeContext(): void {
  const renderer = state.renderer
  state.renderer = null
  state.cancelIdle?.()
  state.cancelIdle = null
  if (!renderer) return
  try {
    renderer.dispose()
  } finally {
    // three dispose 只释放 GPU 资源，不释放 WebGL context（旧实现注释同结论）
    renderer.forceContextLoss()
  }
}

// ── 2. 预烘焙遮蔽（AO）：8 方向深度图可见性统计 ────────────────

/**
 * 固定 8 个上半球方向（仰角 30°/60° × 方位 0/90/180/270）。
 * 固定方向表 + 固定样本数 ⇒ 结果确定性，不依赖随机种子。
 */
export const HEMISPHERE_AO_DIRECTIONS: ReadonlyArray<readonly [number, number, number]> = (() => {
  const out: Array<[number, number, number]> = []
  for (const el of [Math.PI / 6, Math.PI / 3]) {
    for (let a = 0; a < 4; a++) {
      const az = (a * Math.PI) / 2
      out.push([Math.cos(el) * Math.sin(az), Math.sin(el), Math.cos(el) * Math.cos(az)])
    }
  }
  return out
})()

/** 正交视角相机基（与 layout 的卡片视角同一约定：right = cross(forward, up)） */
export interface OrthoViewBasis {
  direction: [number, number, number]
  right: [number, number, number]
  up: [number, number, number]
  origin: [number, number, number]
  extent: number
  near: number
  far: number
}

export function buildOrthoViewBasis(
  direction: readonly [number, number, number],
  center: readonly [number, number, number],
  extent: number,
  opts: { near?: number; far?: number; distance?: number } = {},
): OrthoViewBasis {
  const len = Math.hypot(direction[0], direction[1], direction[2]) || 1
  const d: [number, number, number] = [direction[0] / len, direction[1] / len, direction[2] / len]
  const forward: [number, number, number] = [-d[0], -d[1], -d[2]]
  // right = normalize(cross(forward, worldUp))；forward 与 up 共线时（正俯视）换参考轴
  let upRef: [number, number, number] = [0, 1, 0]
  if (Math.abs(forward[0] * upRef[0] + forward[1] * upRef[1] + forward[2] * upRef[2]) > 0.999) {
    upRef = [0, 0, 1]
  }
  const cx = forward[1] * upRef[2] - forward[2] * upRef[1]
  const cy = forward[2] * upRef[0] - forward[0] * upRef[2]
  const cz = forward[0] * upRef[1] - forward[1] * upRef[0]
  const rl = Math.hypot(cx, cy, cz) || 1
  const right: [number, number, number] = [cx / rl, cy / rl, cz / rl]
  const up: [number, number, number] = [
    right[1] * forward[2] - right[2] * forward[1],
    right[2] * forward[0] - right[0] * forward[2],
    right[0] * forward[1] - right[1] * forward[0],
  ]
  const distance = opts.distance ?? extent * 2
  return {
    direction: d,
    right,
    up,
    origin: [center[0] + d[0] * distance, center[1] + d[1] * distance, center[2] + d[2] * distance],
    extent,
    near: opts.near ?? 0.1,
    far: opts.far ?? distance + extent * 2,
  }
}

/** 深度图（正交视角）：线性视深（米），长度 = width*height；空像素 = Infinity */
export interface AoDepthView extends OrthoViewBasis {
  width: number
  height: number
  depth: Float32Array
}

/**
 * RGBA 打包深度 → 归一化深度 [0,1]。
 * 公式 = three `packing.glsl.js` 的 `unpackRGBAToDepth`（dot(v, UnpackFactors4)），
 * 展开为字节运算：`d01 = r/256 + g/65536 + b/16777216 + a/4278190080`。
 */
export function unpackRgbaDepth01(
  rgba: Uint8Array,
  count: number,
  out?: Float32Array,
): Float32Array {
  const dst = out ?? new Float32Array(count)
  for (let i = 0; i < count; i++) {
    const o = i * 4
    dst[i] =
      rgba[o]! / 256 + rgba[o + 1]! / 65536 + rgba[o + 2]! / 16777216 + rgba[o + 3]! / 4278190080
  }
  return dst
}

/**
 * 正交相机：归一化深度 → 线性视深（米）。
 * three `orthographicDepthToViewZ(d, near, far) = d*(near-far) - near`（viewZ 为负），
 * 故视深 = -viewZ = near + d*(far-near)。
 */
export function orthoViewDepthFromDepth01(d01: number, near: number, far: number): number {
  return near + d01 * (far - near)
}

/** 打包深度字节 → 线性视深（米；空像素 = Infinity） */
export function decodeOrthoDepth(
  rgba: Uint8Array,
  width: number,
  height: number,
  near: number,
  far: number,
): Float32Array {
  const count = width * height
  const d01 = unpackRgbaDepth01(rgba, count)
  const out = new Float32Array(count)
  for (let i = 0; i < count; i++) {
    const d = d01[i]!
    // 深度写入被裁掉（无几何）时 RGBA 全 0 → 归一化深度 0 → 视深 = near，会误判遮挡；
    // 用「归一化深度 ≤ near 对应值」判定空像素：全 0 即空（树不存在该方向表面）。
    out[i] = d <= 1e-7 ? Infinity : orthoViewDepthFromDepth01(d, near, far)
  }
  return out
}

/**
 * 8 方向深度图可见性统计（方案 §5.1「离线/烘焙遮蔽采样」）：
 * 对每个表面采样点，把它投影进每个 AO 深度图，比较「该点视深」与「深度图存储视深」；
 * 存储值明显更近 ⇒ 该方向被遮挡。AO = 未被遮挡方向数 / 有效方向数。
 *
 * 这不是 UV 高度渐变：输入是真实渲染的深度图；无有效方向（点落在所有画幅外）时 AO = 1。
 */
export function computeBakedAo(
  points: ReadonlyArray<readonly [number, number, number]>,
  views: ReadonlyArray<AoDepthView>,
  opts: { bias?: number } = {},
): Float32Array {
  const out = new Float32Array(points.length)
  const bias = opts.bias ?? 0.02
  for (let p = 0; p < points.length; p++) {
    const point = points[p]!
    let unoccluded = 0
    let tested = 0
    for (const view of views) {
      const rx = point[0] - view.origin[0]
      const ry = point[1] - view.origin[1]
      const rz = point[2] - view.origin[2]
      const u = (rx * view.right[0] + ry * view.right[1] + rz * view.right[2]) / view.extent + 0.5
      const v = (rx * view.up[0] + ry * view.up[1] + rz * view.up[2]) / view.extent + 0.5
      if (u < 0 || u >= 1 || v < 0 || v >= 1) continue
      const viewDepth = -(rx * view.direction[0] + ry * view.direction[1] + rz * view.direction[2])
      if (viewDepth < view.near || viewDepth > view.far) continue
      const ix = Math.min(view.width - 1, Math.max(0, Math.floor(u * view.width)))
      const iy = Math.min(view.height - 1, Math.max(0, Math.floor(v * view.height)))
      const stored = view.depth[iy * view.width + ix]!
      tested++
      if (!(stored < viewDepth - bias)) unoccluded++
    }
    out[p] = tested === 0 ? 1 : unoccluded / tested
  }
  return out
}

/** AO 链：逐级 2×2 盒式平均（与像素链 `Math.ceil(w/2)` 同级口径） */
export function downsampleAo(
  ao: Float32Array,
  width: number,
  height: number,
): { data: Float32Array; width: number; height: number } {
  const w = Math.max(1, Math.ceil(width / 2))
  const h = Math.max(1, Math.ceil(height / 2))
  const out = new Float32Array(w * h)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let sum = 0
      let n = 0
      for (let dy = 0; dy < 2; dy++) {
        for (let dx = 0; dx < 2; dx++) {
          const sx = x * 2 + dx
          const sy = y * 2 + dy
          if (sx >= width || sy >= height) continue
          sum += ao[sy * width + sx]!
          n++
        }
      }
      out[y * w + x] = n > 0 ? sum / n : 1
    }
  }
  return { data: out, width: w, height: h }
}

/** 构建与像素 mip 链同级的 AO 链（level 0 = 原始 AO） */
export function buildAoChain(
  ao: Float32Array,
  width: number,
  height: number,
  levels: number,
): Array<{ data: Float32Array; width: number; height: number }> {
  const chain = [{ data: ao, width, height }]
  while (chain.length < levels) {
    const prev = chain[chain.length - 1]!
    if (prev.width === 1 && prev.height === 1) {
      chain.push(prev)
      continue
    }
    chain.push(downsampleAo(prev.data, prev.width, prev.height))
  }
  return chain
}

// 本地 sRGB 编解码（仅用于 AO 的**线性域**预合成；与 pixels.ts 同一标准公式，
// 不修改 pixels.ts 的作用域，故此处独立实现并在此注明来源）
const SRGB_DECODE = (() => {
  const lut = new Float32Array(256)
  for (let b = 0; b < 256; b++) {
    const v = b / 255
    lut[b] = v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)
  }
  return lut
})()
const SRGB_ENCODE_THRESHOLDS = (() => {
  // 与 pixels.ts 同式：以「字节中心值」预计算 255 个边界后二分，精确到 round 语义
  const t = new Float64Array(255)
  for (let b = 1; b < 256; b++) {
    const c = (b - 0.5) / 255
    t[b - 1] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
  }
  return t
})()

function linearToSrgbByte(v: number): number {
  if (v <= 0) return 0
  if (v >= 1) return 255
  let lo = 0
  let hi = 255
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (SRGB_ENCODE_THRESHOLDS[mid]! <= v) lo = mid + 1
    else hi = mid
  }
  return lo
}

/**
 * 把烘焙 AO 以**线性域**乘法预合成进 straight sRGB 底色（就地改写）。
 * 强度 `aoStrength`（§5.1 初始 0.35）：`albedo *= mix(1, AO, aoStrength)`。
 * 预合成后运行时**不得再次乘 AO**（descriptor.channelLayoutVersion = `rgba-ao-composited`）。
 */
export function compositeAoIntoAlbedo(
  rgba: Uint8Array,
  ao: Float32Array,
  aoStrength = FAR_CARD_VOLUME_CONSTANTS.aoStrength,
): Uint8Array {
  const count = Math.min(ao.length, Math.floor(rgba.length / 4))
  for (let i = 0; i < count; i++) {
    const a = ao[i]!
    if (a >= 0.999999) continue
    const factor = 1 + (a - 1) * aoStrength
    const o = i * 4
    for (let c = 0; c < 3; c++) {
      const lin = SRGB_DECODE[rgba[o + c]!]! * factor
      rgba[o + c] = linearToSrgbByte(lin)
    }
  }
  return rgba
}

// ── 3. 烘焙：中性底色 + 深度图 + AO 预合成 ──────────────────────────────────

export interface LowQualityBakeOptions {
  /** 近环等价捕获对象及其独立资源；旧路径不传。 */
  prepareSource?: (source: THREE.Object3D) => { source: THREE.Object3D; release: () => void }
  /** 材质降级（TSL/NodeMaterial → 标准 PBR；与 legacy 烘焙同一入口） */
  degrade?: (g: THREE.Object3D) => void
  /** 像素管线选项（透传 pixels.ts） */
  pixelOptions?: PixelOptions
  /** 深度 pass 的最小 alphaTest（源材质更严时取更严值；防透明叶片写深度） */
  depthAlphaTestFloor?: number
}

interface DepthPassEntry {
  mesh: THREE.Mesh
  original: THREE.Material | THREE.Material[]
  depth: THREE.MeshDepthMaterial
}

/** 把 exemplar 每个 mesh 的材质换成携带自身贴图/alphaTest 的深度材质（返回恢复函数） */
function applyDepthMaterials(root: THREE.Object3D, floor: number): () => void {
  const entries: DepthPassEntry[] = []
  root.traverse(obj => {
    const mesh = obj as THREE.Mesh
    if (!mesh.isMesh) return
    const src = mesh.material as THREE.Material & {
      map?: THREE.Texture | null
      alphaMap?: THREE.Texture | null
      alphaTest?: number
      side?: THREE.Side
    }
    const depth = new THREE.MeshDepthMaterial({
      depthPacking: THREE.RGBADepthPacking,
      map: src.map ?? null,
      alphaMap: src.alphaMap ?? null,
      alphaTest: Math.max(src.alphaTest ?? 0, floor),
      side: src.side ?? THREE.FrontSide,
    })
    entries.push({ mesh, original: mesh.material, depth })
    mesh.material = depth
  })
  return () => {
    for (const e of entries) {
      e.mesh.material = e.original
      e.depth.dispose()
    }
  }
}

function createOrthoCamera(basis: OrthoViewBasis): THREE.OrthographicCamera {
  const cam = new THREE.OrthographicCamera(
    -basis.extent / 2,
    basis.extent / 2,
    basis.extent / 2,
    -basis.extent / 2,
    basis.near,
    basis.far,
  )
  cam.position.set(basis.origin[0], basis.origin[1], basis.origin[2])
  cam.up.set(basis.up[0], basis.up[1], basis.up[2])
  cam.lookAt(
    basis.origin[0] - basis.direction[0] * basis.extent,
    basis.origin[1] - basis.direction[1] * basis.extent,
    basis.origin[2] - basis.direction[2] * basis.extent,
  )
  cam.updateProjectionMatrix()
  cam.updateMatrixWorld(true)
  return cam
}

/** 捕获视角（layout）→ 正交相机基（补上近远平面；画幅越大距离越远，far 按画幅放宽防裁） */
function viewBasis(view: FarCardCaptureView): OrthoViewBasis {
  return {
    direction: view.direction,
    right: view.right,
    up: view.up,
    origin: view.origin,
    extent: view.extent,
    near: 0.1,
    far: Math.max(view.extent * 4, 1),
  }
}

/**
 * R1 修复（审查 -seedthree-far-card-front-sun-black-review）：
 * 近环同源分支的**外置捕获相机基**。原 `viewBasis` 把画幅中心（`view.origin`=树包围盒
 * 中心）直接当相机位置、near=0.1 沿 -direction 看 ⇒ 朝观察者的半棵树在相机背后被近
 * 裁面排除，图集只采到背面冠体（太阳与观察同侧时背面法线 N·L<0 ⇒ 直射归零=黑剪影）。
 * 正交相机画幅不随距离缩放（three 文档），外置无需缩放补偿：相机移到
 * `origin + direction×2e`，包围盒半径 r≤(√3/2)e ⇒ 八角视深∈[2e−r, 2e+r]⊂[1.13e, 2.87e]，
 * near=0.1/far=4e 全包并留余量。**保留 view.right/up**（方位语义与图集布局锚定，不重建）；
 * `view.origin` 的画幅/显示锚点语义不变。canopy/最远环共用 bakeHemisphereAtlasUnits
 * 但不走本基（外观已被认可；审查口径：首修只落近环同源分支）。
 * 导出仅供测试断言八角视锥完整性（审查 R4 验收缺口）。
 */
export function captureViewBasis(view: FarCardCaptureView): OrthoViewBasis {
  const extent = Math.max(view.extent, 1e-3)
  const distance = extent * 2
  return {
    direction: view.direction,
    right: view.right,
    up: view.up,
    origin: [
      view.origin[0] + view.direction[0] * distance,
      view.origin[1] + view.direction[1] * distance,
      view.origin[2] + view.direction[2] * distance,
    ],
    extent,
    near: 0.1,
    far: extent * 4,
  }
}

/** 渲染一张深度图并解码为线性视深（GL 读回行序自底向上；v=0 ↔ 第 0 行，与投影一致）。
 *  §4.1 风行：同步绘制段安装本格风（try/finally 恢复前值）。 */
function captureDepthMap(
  renderer: BakeRendererLike,
  target: unknown,
  scene: THREE.Scene,
  basis: OrthoViewBasis,
  size: number,
  buffer: Uint8Array,
  wind: { strength: number; speed: number } = NEUTRAL_SEEDTHREE_WIND,
): AoDepthView {
  const cam = createOrthoCamera(basis)
  renderer.setRenderTarget(target)
  runWithSeedthreeWindScope(wind, () => {
    renderer.render(scene, cam)
  })
  renderer.setRenderTarget(null)
  renderer.readRenderTargetPixels?.(target, 0, 0, size, size, buffer)
  return {
    ...basis,
    width: size,
    height: size,
    depth: decodeOrthoDepth(buffer, size, size, basis.near, basis.far),
  }
}

/** 渲染一张中性底色（画布 readPixels，sRGB 编码域预乘 —— 与 M1 像素管线读回约定一致） */
function captureNeutralAlbedo(
  renderer: BakeRendererLike,
  scene: THREE.Scene,
  basis: OrthoViewBasis,
  size: number,
  buffer: Uint8Array,
  wind: { strength: number; speed: number } = NEUTRAL_SEEDTHREE_WIND,
): void {
  const cam = createOrthoCamera(basis)
  renderer.setRenderTarget(null)
  renderer.setSize(size, size)
  runWithSeedthreeWindScope(wind, () => {
    renderer.render(scene, cam)
  })
  const gl = renderer.getContext()
  gl.readPixels(0, 0, size, size, gl.RGBA ?? 0x1908, gl.UNSIGNED_BYTE ?? 0x1401, buffer)
}

/**
 * 烘焙节能档资产（方案 §6.1 / §7.2）：三方向中性底色 + 8 方向预烘焙遮蔽。
 * 返回 null = 取消/失败（调用方按 §7.4 回退；不制造假资产）。
 */
export async function bakeFarCardAsset(
  request: FarCardBakeRequest,
  opts: LowQualityBakeOptions = {},
  deps: BakerDeps = {},
): Promise<FarCardAsset | null> {
  const { descriptor, signal } = request
  if (descriptor.quality !== 'low') {
    // 均衡档（M4）走另一条捕获/图集链路；此处显式拒绝，不静默降级成低档
    return null
  }
  const size = Math.max(1, Math.round(descriptor.captureResolution))
  return withBakeSession(
    signal,
    async renderer => {
      const bakeWind = deps.wind ?? NEUTRAL_SEEDTHREE_WIND
      const src = request.source.clone(true)
      if (opts.degrade) opts.degrade(src)
      const box = new THREE.Box3().setFromObject(src)
      if (box.isEmpty()) return null
      const layout = computeFarCardLayout(box3Like(box))

      // 中性底色场景：均匀白 irradiance = π ⇒ 输出 ≈ albedo（无方向光/曝光/tonemap）
      const scene = new THREE.Scene()
      scene.add(new THREE.AmbientLight(0xffffff, Math.PI))
      scene.add(src)

      const albedoBuffer = new Uint8Array(size * size * 4)
      const depthBuffer = new Uint8Array(size * size * 4)
      const target = new THREE.WebGLRenderTarget(size, size, {
        depthBuffer: true,
        stencilBuffer: false,
        type: THREE.UnsignedByteType,
        format: THREE.RGBAFormat,
      })
      target.texture.colorSpace = THREE.NoColorSpace

      const aoExtent = Math.max(layout.canopyRadius * 2 * FRAME_MARGIN, 1e-3)
      const aoBasis = HEMISPHERE_AO_DIRECTIONS.map(d =>
        buildOrthoViewBasis(d, layout.canopyCenter, aoExtent, {
          distance: aoExtent * 2,
          near: 0.1,
          far: aoExtent * 4,
        }),
      )

      const textures: THREE.Texture[] = []
      const views: FarCardView[] = []
      let cpuBytes = 0
      let restoreDepth: (() => void) | null = null
      const cleanup = () => {
        for (const t of textures) t.dispose()
        textures.length = 0
      }
      try {
        // ① 先按**原材质**捕获全部方向的中性底色（深度 pass 会替换材质，顺序不可颠倒）
        const albedos: Uint8Array[] = []
        for (const view of layout.views) {
          if (signal.aborted) return null
          captureNeutralAlbedo(renderer, scene, viewBasis(view), size, albedoBuffer, bakeWind)
          albedos.push(new Uint8Array(albedoBuffer))
        }

        // ② 换成携带各自贴图/alphaTest 的深度材质，逐个视角捕获表面深度 + 8 方向遮蔽深度
        restoreDepth = applyDepthMaterials(src, opts.depthAlphaTestFloor ?? 0.5)
        for (let vi = 0; vi < layout.views.length; vi++) {
          if (signal.aborted) {
            cleanup()
            return null
          }
          const view = layout.views[vi]!
          const viewDepth = captureDepthMap(
            renderer,
            target,
            scene,
            viewBasis(view),
            size,
            depthBuffer,
            bakeWind,
          )
          const aoViews = aoBasis.map(basis =>
            captureDepthMap(renderer, target, scene, basis, size, depthBuffer, bakeWind),
          )
          if (signal.aborted) {
            cleanup()
            return null
          }
          const albedo = albedos[vi]!
          // 覆盖 texel → 树空间点（alpha 取读回缓冲的 alpha 通道）
          const points: Array<[number, number, number]> = []
          const pointIndex = new Int32Array(size * size).fill(-1)
          const alphaMin = Math.round(descriptor.alphaCutoff * 255)
          for (let i = 0; i < size * size; i++) {
            if (albedo[i * 4 + 3]! < alphaMin) continue
            const d = viewDepth.depth[i]!
            if (!Number.isFinite(d)) continue
            const x = i % size
            const y = (i - x) / size
            const u = (x + 0.5) / size - 0.5
            const v = (y + 0.5) / size - 0.5
            pointIndex[i] = points.length
            points.push([
              view.origin[0] +
                view.right[0] * u * view.extent +
                view.up[0] * v * view.extent -
                view.direction[0] * d,
              view.origin[1] +
                view.right[1] * u * view.extent +
                view.up[1] * v * view.extent -
                view.direction[1] * d,
              view.origin[2] +
                view.right[2] * u * view.extent +
                view.up[2] * v * view.extent -
                view.direction[2] * d,
            ])
          }
          const ao = computeBakedAo(points, aoViews, { bias: Math.max(0.01, aoExtent * 0.002) })
          const aoPerTexel = new Float32Array(size * size).fill(1)
          for (let i = 0; i < size * size; i++) {
            const pi = pointIndex[i]!
            if (pi >= 0) aoPerTexel[i] = ao[pi]!
          }
          // ③ 像素管线（M1：预乘→straight→扩张→手工 mip）后按级在线性域预合成 AO
          const payload = bakePostProcess(albedo, size, opts.pixelOptions)
          const aoChain = buildAoChain(aoPerTexel, size, size, payload.mipmaps.length)
          for (let i = 0; i < payload.mipmaps.length; i++) {
            compositeAoIntoAlbedo(payload.mipmaps[i]!.data, aoChain[i]!.data)
            cpuBytes += payload.mipmaps[i]!.data.byteLength
          }
          const tex = new THREE.DataTexture(payload.base, size, size)
          tex.mipmaps = payload.mipmaps.map(level => ({
            data: level.data,
            width: level.width,
            height: level.height,
          }))
          tex.needsUpdate = true
          tex.magFilter = THREE.LinearFilter
          tex.minFilter = THREE.LinearMipmapLinearFilter
          tex.generateMipmaps = false
          tex.colorSpace = THREE.SRGBColorSpace
          textures.push(tex)
          views.push(captureViewToFarCardView(view))
        }
        if (signal.aborted) {
          cleanup()
          return null
        }

        const asset: FarCardAsset = {
          key: farCardCacheKey(descriptor),
          descriptor,
          textures,
          views,
          // 树根在树对象空间的位置：本管线恒为原点（几何 translate 保证局部 y=0 ↔ 树根）
          pivot: new THREE.Vector3(0, 0, 0),
          bounds: box.clone(),
          estimatedGpuBytes: estimateFarCardTextureBytes(textures),
          estimatedCpuBytes: cpuBytes,
        }
        return asset
      } catch (e) {
        cleanup()
        console.error('[seedthree] 节能档烘焙失败:', e)
        return null
      } finally {
        restoreDepth?.()
        target.dispose()
        scene.remove(src)
      }
    },
    deps,
  )
}

/** 节能档 descriptor 的契约版本（directionSet / channelLayout 由本模块决定） */
export const LOW_QUALITY_CONTRACT = {
  directionSetVersion: LOW_DIRECTION_SET_VERSION,
  channelLayoutVersion: LOW_CHANNEL_LAYOUT_VERSION,
  defaultCaptureResolution: 256,
  pipelineVersion: FAR_CARD_CONTRACT_VERSIONS.pipeline,
} as const

// ── 均衡档：4×4 上半球 16 视图 → 双图集烘焙（方案 §4.4 / §6.2 / §11 ） ──

/** 均衡档 descriptor 契约版本（与 LOW_QUALITY_CONTRACT 同构） */
export const BALANCED_QUALITY_CONTRACT = {
  directionSetVersion: BALANCED_DIRECTION_SET_VERSION,
  channelLayoutVersion: BALANCED_CHANNEL_LAYOUT_VERSION,
  defaultCaptureResolution: 256,
  pipelineVersion: FAR_CARD_CONTRACT_VERSIONS.pipeline,
} as const

/**
 * 把方向表的方位/仰角网格转成 16 个 `FarCardCaptureView`（共享画幅与 pivot）。
 * 每个视图的相机基 = `buildOrthoViewBasis` 同式（right/up 与方向正交，
 * 避免 lookAt 的 up 共线翻转：85° 层 + 90° 由 layout 层固定基底处理）。
 * origin = 画幅中心（树冠中心），extent = frameSize。
 */
export function balancedCaptureViews(
  layout: ReturnType<typeof computeFarCardLayout>,
  centerXZ: readonly [number, number],
): FarCardCaptureView[] {
  const center: [number, number, number] = [centerXZ[0], layout.originY, centerXZ[1]]
  return balancedViewDirections().map(dir => {
    // forward = -dir；upRef=(0,1,0) 除非与 dir 近平行（85° 层不会，90° 不在方向表）
    const forward: [number, number, number] = [-dir[0], -dir[1], -dir[2]]
    let upRef: [number, number, number] = [0, 1, 0]
    const dotFU = forward[0] * upRef[0] + forward[1] * upRef[1] + forward[2] * upRef[2]
    if (Math.abs(dotFU) > 0.999) upRef = [0, 0, 1]
    const cx = forward[1] * upRef[2]! - forward[2]! * upRef[1]!
    const cy = forward[2]! * upRef[0]! - forward[0]! * upRef[2]!
    const cz = forward[0]! * upRef[1]! - forward[1]! * upRef[0]!
    const rl = Math.hypot(cx, cy, cz) || 1
    const right: [number, number, number] = [cx / rl, cy / rl, cz / rl]
    const up: [number, number, number] = [
      right[1]! * forward[2]! - right[2]! * forward[1]!,
      right[2]! * forward[0]! - right[0]! * forward[2]!,
      right[0]! * forward[1]! - right[1]! * forward[0]!,
    ]
    return {
      direction: dir,
      right,
      up,
      origin: center,
      extent: layout.frameSize,
      yaw: 0, // 单卡朝相机，无固定 yaw 卡（M4 由 shader 顶点阶段朝向）
    }
  })
}

/**
 * 均衡档图集纹理（4×4 单元）：把 16 个方向单元各自由 bakePostProcess/
 * buildNormalAoUnitChain 生成的**单元级手工 mip**组装成完整图集 mip 链。
 *
 * §4.4 禁令落实：不做「先拼图再自动 mipmap」——每个 level 的图集内容 = 各单元
 * 同级的独立下采样结果（assembleUnitAtlas 纯拷贝），法线/AO 通道走
 * buildNormalAoUnitChain（alpha 加权向量平均 + 归一化，NoColorSpace）。
 */
export function buildBalancedAtlasPayloads(
  albedoUnits: FarCardMipPayload[],
  normalAoUnits: FarCardMipPayload[],
): {
  albedoLevels: ReturnType<typeof assembleUnitAtlas>
  normalAoLevels: ReturnType<typeof assembleUnitAtlas>
} {
  const cols = BALANCED_GRID.azimuth
  const rows = BALANCED_GRID.elevation
  return {
    albedoLevels: assembleUnitAtlas(albedoUnits, { cols, rows }),
    normalAoLevels: assembleUnitAtlas(normalAoUnits, { cols, rows }),
  }
}

/**
 * 均衡档单视图烘焙的编排核心（对假渲染器可测）：
 * 对 16 个方向逐个捕获中性底色 + 视图深度，并采集 8 方向 AO 深度；
 * 每视图像素后处理产出 albedo 单元链 + 法线/AO 单元链。
 *
 * 本函数只依赖注入的 renderer 原语（与节能档同一假渲染器接口），
 * 供 `bakeBalancedFarCardAsset` 与单测复用；真实 GL 由旁路验证。
 */
export interface BalancedUnitBakeResult {
  albedoUnits: FarCardMipPayload[]
  normalAoUnits: FarCardMipPayload[]
  bounds?: THREE.Box3
  captureViews?: FarCardCaptureView[]
  leafTransmissionColor?: [number, number, number]
}

export async function bakeBalancedUnits(
  request: FarCardBakeRequest,
  opts: LowQualityBakeOptions = {},
  deps: BakerDeps = {},
): Promise<BalancedUnitBakeResult | null> {
  const { descriptor, signal } = request
  if (descriptor.quality !== 'balanced') return null
  const size = Math.max(1, Math.round(descriptor.captureResolution))
  return bakeHemisphereAtlasUnits(
    {
      source: request.source,
      signal,
      size,
      alphaCutoff: descriptor.alphaCutoff,
      // 均衡档方向集（4×4）；布局由降级后源包围盒推导（与原实现同式）
      captureNearNormals: isNearSourceDescriptor(descriptor),
      capturePackedData: isPackedNearSourceDescriptor(descriptor),
      externalizeViewOrigin: isNearSourceDescriptor(descriptor),
      buildViews: (layout, bounds) =>
        isNearSourceDescriptor(descriptor)
          ? nearSourceCaptureViews(
              new THREE.Vector3(layout.centerXZ[0], layout.originY, layout.centerXZ[1]),
              layout.frameSize,
              bounds,
            )
          : balancedCaptureViews(layout, layout.centerXZ),
    },
    opts,
    deps,
  )
}

/**
 * canopy 复用入口：上半球方向集单元烘焙核心（对假渲染器可测）。
 * 从 bakeBalancedUnits 主体抽出、按「方向集构造器」参数化——均衡档与更远环
 * （canopy 4×4/6×4）共用同一像素链（中性底色捕获、8 方向 AO 深度、深度重建
 * 法线、单元级手工 mip）；均衡档行为逐值不变（既有 baker 测试守护）。
 */
export async function bakeHemisphereAtlasUnits(
  input: {
    source: THREE.Object3D
    signal: AbortSignal
    size: number
    alphaCutoff: number
    buildViews: (
      layout: ReturnType<typeof computeFarCardLayout>,
      bounds: THREE.Box3,
    ) => FarCardCaptureView[]
    captureNearNormals?: boolean
    capturePackedData?: boolean
    /** R1：近环同源分支置 true → 捕获相机外置（captureViewBasis）；
     * 缺省 false = 原 viewBasis（中心基），canopy/最远环共用核心不走外置（外观已认可） */
    externalizeViewOrigin?: boolean
  },
  opts: LowQualityBakeOptions = {},
  deps: BakerDeps = {},
): Promise<BalancedUnitBakeResult | null> {
  const { signal } = input
  const size = Math.max(1, Math.round(input.size))
  return withBakeSession(
    signal,
    async renderer => {
      const bakeWind = deps.wind ?? NEUTRAL_SEEDTHREE_WIND
      const prepared = opts.prepareSource?.(input.source)
      const src = prepared?.source ?? input.source.clone(true)
      if (!prepared && opts.degrade) opts.degrade(src)
      const box = new THREE.Box3().setFromObject(src)
      if (box.isEmpty()) {
        prepared?.release()
        return null
      }
      const layout = computeFarCardLayout(box3Like(box))
      const views = input.buildViews(layout, box)
      const aoExtent = Math.max(layout.canopyRadius * 2 * FRAME_MARGIN, 1e-3)
      const aoBasis = HEMISPHERE_AO_DIRECTIONS.map(d =>
        buildOrthoViewBasis(d, layout.canopyCenter, aoExtent, {
          distance: aoExtent * 2,
          near: 0.1,
          far: aoExtent * 4,
        }),
      )
      const aoViews: AoDepthView[] = []

      const scene = new THREE.Scene()
      scene.add(new THREE.AmbientLight(0xffffff, Math.PI))
      scene.add(src)
      const albedoBuffer = new Uint8Array(size * size * 4)
      const depthBuffer = new Uint8Array(size * size * 4)
      const target = new THREE.WebGLRenderTarget(size, size, {
        depthBuffer: true,
        stencilBuffer: false,
        type: THREE.UnsignedByteType,
        format: THREE.RGBAFormat,
      })
      target.texture.colorSpace = THREE.NoColorSpace

      const albedoUnits: FarCardMipPayload[] = []
      const normalAoUnits: FarCardMipPayload[] = []
      let restoreDepth: (() => void) | null = null
      let restoreCapture: (() => void) | null = null
      const capturedNormals: Uint8Array[] = []
      const originalColorSpace = renderer.outputColorSpace
      const checkpoint = input.captureNearNormals ? createNearBakeCheckpoint(signal, deps) : null
      // R1：近环同源分支捕获相机外置；canopy/最远环保持原中心基
      const basisOf = input.externalizeViewOrigin ? captureViewBasis : viewBasis
      try {
        const leafTransmissionColor = input.capturePackedData
          ? nearSourceTransmissionColor(src)
          : undefined
        if (input.captureNearNormals) restoreCapture = applyNearSourceCapturePass(src, 'albedo')
        // ① 方向集中性底色；同源分支只取底色，不固化场景受光。
        for (const view of views) {
          if (signal.aborted) return null
          captureNeutralAlbedo(renderer, scene, basisOf(view), size, albedoBuffer, bakeWind)
          if (checkpoint && !(await checkpoint(true))) return null
          const processed = checkpoint
            ? await bakePostProcessCooperative(
                albedoBuffer,
                size,
                opts.pixelOptions ?? {},
                checkpoint,
              )
            : bakePostProcess(new Uint8Array(albedoBuffer), size, opts.pixelOptions)
          if (!processed) return null
          albedoUnits.push(processed)
          if (checkpoint && !(await checkpoint())) return null
        }
        restoreCapture?.()
        restoreCapture = null
        if (input.captureNearNormals) {
          restoreCapture = applyNearSourceCapturePass(
            src,
            input.capturePackedData ? 'data' : 'normal',
          )
          renderer.outputColorSpace = THREE.LinearSRGBColorSpace
          for (const view of views) {
            if (signal.aborted) return null
            captureNeutralAlbedo(renderer, scene, basisOf(view), size, albedoBuffer, bakeWind)
            if (checkpoint && !(await checkpoint(true))) return null
            const normals = await straightenCapturedNormalsCooperative(albedoBuffer, checkpoint!)
            if (!normals) return null
            capturedNormals.push(normals)
          }
          restoreCapture()
          restoreCapture = null
          renderer.outputColorSpace = originalColorSpace
        }
        // ② 深度 pass：8 个 AO 方向共享 + 各捕获视图的深度。
        restoreDepth = applyDepthMaterials(
          src,
          input.captureNearNormals ? 0 : (opts.depthAlphaTestFloor ?? 0.5),
        )
        for (const basis of aoBasis) {
          if (signal.aborted) return null
          aoViews.push(captureDepthMap(renderer, target, scene, basis, size, depthBuffer, bakeWind))
          if (checkpoint && !(await checkpoint(true))) return null
        }
        const viewDepths: AoDepthView[] = []
        for (const view of views) {
          if (signal.aborted) return null
          viewDepths.push(
            captureDepthMap(renderer, target, scene, basisOf(view), size, depthBuffer),
          )
          if (checkpoint && !(await checkpoint(true))) return null
        }
        // ③ 每视图：深度统计 AO；同源法线与透光来自独立捕获，旧分支仍深度重建法线。
        const albedo0 = albedoUnits[0]!
        for (let vi = 0; vi < views.length; vi++) {
          if (signal.aborted) return null
          const albedo = albedoUnits[vi]!
          const viewDepth = viewDepths[vi]!
          // coverage = albedo alpha（level0 逐级下采样作 AO/法线加权权重）
          const coverageBase = new Uint8Array(size * size)
          const base = albedo.base
          for (let i = 0; i < size * size; i++) {
            if (checkpoint && i % 4096 === 0 && !(await checkpoint())) return null
            coverageBase[i] = base[i * 4 + 3]!
          }
          // 覆盖 texel → 对象空间点（同低档重建），AO 用 8 方向共享深度
          const points: Array<[number, number, number]> = []
          const pointIndex = new Int32Array(size * size).fill(-1)
          const alphaMin = Math.round(input.alphaCutoff * 255)
          for (let i = 0; i < size * size; i++) {
            if (checkpoint && i % 4096 === 0 && !(await checkpoint())) return null
            if (coverageBase[i]! < alphaMin) continue
            const d = viewDepth.depth[i]!
            if (!Number.isFinite(d)) continue
            const x = i % size
            const y = (i - x) / size
            const u = (x + 0.5) / size - 0.5
            const v = (y + 0.5) / size - 0.5
            pointIndex[i] = points.length
            points.push([
              viewDepth.origin[0] +
                viewDepth.right[0] * u * viewDepth.extent +
                viewDepth.up[0] * v * viewDepth.extent -
                viewDepth.direction[0] * d,
              viewDepth.origin[1] +
                viewDepth.right[1] * u * viewDepth.extent +
                viewDepth.up[1] * v * viewDepth.extent -
                viewDepth.direction[1] * d,
              viewDepth.origin[2] +
                viewDepth.right[2] * u * viewDepth.extent +
                viewDepth.up[2] * v * viewDepth.extent -
                viewDepth.direction[2] * d,
            ])
          }
          let ao: Float32Array
          const aoOpts = { bias: Math.max(0.01, aoExtent * 0.002) }
          if (checkpoint) {
            ao = new Float32Array(points.length)
            for (let first = 0; first < points.length; first += 1024) {
              ao.set(computeBakedAo(points.slice(first, first + 1024), aoViews, aoOpts), first)
              if (!(await checkpoint())) return null
            }
          } else ao = computeBakedAo(points, aoViews, aoOpts)
          const nao = new Uint8Array(size * size * 4)
          // 法线／透光不能因深度裁切在 MSAA 边缘缺样而被抹零；缺 AO 样本按无遮挡。
          const captured = capturedNormals[vi]
          const normals = captured ? null : rebuildObjectSpaceNormal(viewDepth, size)
          for (let i = 0; i < size * size; i++) {
            if (checkpoint && i % 4096 === 0 && !(await checkpoint())) return null
            const o = i * 4
            const pi = pointIndex[i]!
            if (input.capturePackedData && coverageBase[i]! > 0) {
              nao[o] = captured![o]!
              nao[o + 1] = captured![o + 1]!
              nao[o + 2] = pi >= 0 ? Math.round(ao[pi]! * 255) : 255
              nao[o + 3] = captured![o + 2]!
            } else if (pi >= 0) {
              nao[o] = captured ? captured[o]! : normals![i * 3]!
              nao[o + 1] = captured ? captured[o + 1]! : normals![i * 3 + 1]!
              nao[o + 2] = captured ? captured[o + 2]! : normals![i * 3 + 2]!
              nao[o + 3] = Math.round(ao[pi]! * 255)
            }
          }
          const chain =
            input.capturePackedData && checkpoint
              ? await buildNearSourceDataMipChainCooperative(
                  nao,
                  coverageBase,
                  size,
                  size,
                  albedo0.mipmaps.length,
                  checkpoint,
                )
              : (input.capturePackedData ? buildNearSourceDataMipChain : buildNormalAoUnitChain)(
                  nao,
                  coverageBase,
                  size,
                  size,
                  albedo0.mipmaps.length,
                )
          if (!chain) return null
          normalAoUnits.push({
            width: size,
            height: size,
            base: chain[0]!.data,
            baseCoverage: 0,
            mipmaps: chain.map(l => ({
              data: l.data,
              width: l.width,
              height: l.height,
              coverage: 0,
              alphaScale: 1,
              clamped: false,
            })),
          })
          if (checkpoint && !(await checkpoint())) return null
        }
        return {
          albedoUnits,
          normalAoUnits,
          bounds: box.clone(),
          captureViews: views,
          leafTransmissionColor,
        }
      } catch (e) {
        console.error('[seedthree] 均衡档单元烘焙失败:', e)
        return null
      } finally {
        restoreDepth?.()
        restoreCapture?.()
        renderer.outputColorSpace = originalColorSpace
        target.dispose()
        scene.remove(src)
        prepared?.release()
      }
    },
    deps,
  )
}

/**
 * 均衡档资产组装入口：bakeBalancedUnits（GPU 会话内）→ 双图集 DataTexture。
 * 组装为纯数据操作（assembleUnitAtlas 纯拷贝 + DataTexture 构造），无需 GL，
 * 因此独立于 bakeBalancedUnits 的 withBakeSession；descriptor/取消语义与低档
 * 同一入口契约（quality='balanced' 时由 acquireFarCardBucketSource 调用）。
 */
export async function bakeBalancedFarCardAsset(
  request: FarCardBakeRequest,
  opts: LowQualityBakeOptions = {},
  deps: BakerDeps = {},
): Promise<FarCardAsset | null> {
  if (request.descriptor.quality !== 'balanced') return null
  const result = await bakeBalancedUnits(request, opts, deps)
  if (!result || request.signal.aborted) return null
  const { albedoUnits, normalAoUnits } = result
  const nearSource = isNearSourceDescriptor(request.descriptor)
  const grid = nearSource ? NEAR_SOURCE_GRID : BALANCED_GRID
  const cols = grid.azimuth
  const rows = grid.elevation
  const checkpoint = nearSource ? createNearBakeCheckpoint(request.signal, deps) : null
  // GPU 会话已释放：大图集纯 CPU 拼接仍需让出，取消时不要创建待上传纹理。
  if (checkpoint && !(await checkpoint(true))) return null
  const albedoAtlas = checkpoint
    ? await assembleUnitAtlasCooperative(albedoUnits, { cols, rows }, checkpoint)
    : assembleUnitAtlas(albedoUnits, { cols, rows })
  if (!albedoAtlas) return null
  const normalAoAtlas = checkpoint
    ? await assembleUnitAtlasCooperative(normalAoUnits, { cols, rows }, checkpoint)
    : assembleUnitAtlas(normalAoUnits, { cols, rows })
  if (!normalAoAtlas || request.signal.aborted) return null

  const toTexture = (
    payload: ReturnType<typeof assembleUnitAtlas>,
    colorSpace: THREE.ColorSpace,
  ): THREE.DataTexture => {
    // 与 legacy/低档同一手工 mip 契约：mipmaps 数组含 level 0（three 按索引逐级上传）
    const base = payload.levels[0]!
    const tex = new THREE.DataTexture(base.data, base.width, base.height)
    tex.mipmaps = payload.levels.map(l => ({
      data: l.data,
      width: l.width,
      height: l.height,
    }))
    tex.needsUpdate = true
    tex.magFilter = THREE.LinearFilter
    tex.minFilter = THREE.LinearMipmapLinearFilter
    tex.generateMipmaps = false
    tex.colorSpace = colorSpace
    return tex
  }
  const albedo = toTexture(albedoAtlas, THREE.SRGBColorSpace)
  const normalAo = toTexture(normalAoAtlas, THREE.NoColorSpace)
  if (isPackedNearSourceDescriptor(request.descriptor)) {
    // 编码不能由硬件直接插值；显示 shader 显式读取各 texel，先解码后滤波。
    normalAo.magFilter = THREE.NearestFilter
    normalAo.minFilter = THREE.NearestMipmapNearestFilter
  }
  if (request.signal.aborted) {
    albedo.dispose()
    normalAo.dispose()
    return null
  }

  // 视图元数据与图集单元一一对应（uvRect = 单元矩形）。
  const src = request.source
  const box = result.bounds ?? new THREE.Box3().setFromObject(src)
  const layout = computeFarCardLayout(box3Like(box))
  const center: [number, number, number] = [layout.centerXZ[0], layout.originY, layout.centerXZ[1]]
  const bases = result.captureViews ?? balancedCaptureViews(layout, layout.centerXZ)
  const views: FarCardView[] = bases.map((basis, vi) => {
    return {
      direction: [...basis.direction],
      right: [...basis.right],
      up: [...basis.up],
      origin: [...center],
      extent: [basis.extent, basis.extent],
      uvRect: nearSource ? nearSourceUvRect(vi) : balancedAtlasUvRect(vi),
    }
  })

  // 只统计最终资产持有的图集；单元 mip 及其更粗尾级已不再驻留。
  const cpuBytes =
    albedoAtlas.levels.reduce((sum, m) => sum + m.data.byteLength, 0) +
    normalAoAtlas.levels.reduce((sum, m) => sum + m.data.byteLength, 0)

  const asset: FarCardAsset = {
    key: farCardCacheKey(request.descriptor),
    descriptor: request.descriptor,
    textures: [albedo, normalAo],
    views,
    pivot: new THREE.Vector3(0, 0, 0),
    bounds: box.clone(),
    estimatedGpuBytes: estimateFarCardTextureBytes([albedo, normalAo]),
    estimatedCpuBytes: cpuBytes,
    leafTransmissionColor: result.leafTransmissionColor,
  }
  return asset
}

/**
 * 从视图深度重建对象空间法线（编码 RGB 字节，线性 NoColorSpace；
 * 每 texel 3 字节输出；空 texel = 0）。基于「深度图相邻 texel 的对象空间差分」。
 */
export function rebuildObjectSpaceNormal(view: AoDepthView, size: number): Uint8Array {
  const out = new Uint8Array(size * size * 3)
  const at = (x: number, y: number): [number, number, number] | null => {
    const d = view.depth[y * size + x]
    if (!Number.isFinite(d)) return null
    const u = (x + 0.5) / size - 0.5
    const v = (y + 0.5) / size - 0.5
    return [
      view.origin[0] +
        view.right[0] * u * view.extent +
        view.up[0] * v * view.extent -
        view.direction[0] * d,
      view.origin[1] +
        view.right[1] * u * view.extent +
        view.up[1] * v * view.extent -
        view.direction[1] * d,
      view.origin[2] +
        view.right[2] * u * view.extent +
        view.up[2] * v * view.extent -
        view.direction[2] * d,
    ]
  }
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const c = at(x, y)
      if (!c) continue
      const xm = at(Math.max(0, x - 1), y)
      const xp = at(Math.min(size - 1, x + 1), y)
      const ym = at(x, Math.max(0, y - 1))
      const yp = at(x, Math.min(size - 1, y + 1))
      const dx: [number, number, number] =
        xm && xp ? [xp[0] - xm[0], xp[1] - xm[1], xp[2] - xm[2]] : [0, 0, 0]
      const dy: [number, number, number] =
        ym && yp ? [yp[0] - ym[0], yp[1] - ym[1], yp[2] - ym[2]] : [0, 0, 0]
      const n: [number, number, number] = [
        dx[1] * dy[2] - dx[2] * dy[1],
        dx[2] * dy[0] - dx[0] * dy[2],
        dx[0] * dy[1] - dx[1] * dy[0],
      ]
      const len = Math.hypot(n[0], n[1], n[2])
      if (!(len > 1e-6)) continue
      const o = (y * size + x) * 3
      out[o] = Math.round(((n[0] / len) * 0.5 + 0.5) * 255)
      out[o + 1] = Math.round(((n[1] / len) * 0.5 + 0.5) * 255)
      out[o + 2] = Math.round(((n[2] / len) * 0.5 + 0.5) * 255)
    }
  }
  return out
}
