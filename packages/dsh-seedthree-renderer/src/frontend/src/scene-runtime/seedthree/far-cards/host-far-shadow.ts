import * as THREE from 'three'

/**
 * 宿主共享远景阴影快照（由正式视口 `createFormalSceneShadows.getFarShadowSnapshot()` 发布）：
 * - 直接复用宿主已烘焙的 2×2 WebGL2 硬件 PCF 深度图集（大场景为 Slot 3 静态远影，小场景为 Slot 0 单级影），
 *   零额外深度渲染遍、零额外显存占用；
 * - 兼容 `reversedDepthBuffer: true` 与 `logarithmicDepthBuffer`（标准深度），由 `depthBias` 符号与纹理
 *   `compareFunction` 保持自洽；
 * - 未发布、关闭阴影、关闭接收或上下文丢失时自动回退至同渲染器 1×1 compare-enabled 兜底纹理，
 *   确保 `sampler2DShadow` 永不绑定 null 或非法非比较纹理（杜绝 `GL_INVALID_OPERATION 1282`）。
 */
export interface HostFarShadowSnapshot {
  ready: boolean
  texture: THREE.Texture | null
  fallbackTexture?: THREE.Texture | null
  matrix: THREE.Matrix4 | readonly number[] | null
  tileOffset?: readonly [number, number]
  tileScale?: number
  tileSize?: number
  depthBias?: number
  normalBias?: number
  radiusTexels?: number
  edgeFade?: number
  strength?: number
  reversedDepth?: boolean
  sunDirection?: readonly [number, number, number]
  version?: number
}

export interface HostFarShadowUniforms {
  uHostFarShadowAtlas: { value: THREE.Texture }
  uHostFarShadowMatrix: { value: THREE.Matrix4 }
  /** x: enabled(0|1), y: depthBias(含方向符号), z: strength(0..1), w: edgeFade */
  uHostFarShadowParams: { value: THREE.Vector4 }
  /** x: tileOffsetX, y: tileOffsetY, z: tileScale, w: tileSize */
  uHostFarShadowTile: { value: THREE.Vector4 }
  /** x: radiusTexels, y: normalBias(世界空间沿太阳方向抬升), z: 0, w: 0 */
  uHostFarShadowFilter: { value: THREE.Vector4 }
  /** 归一化太阳方向（世界空间，指向太阳） */
  uHostFarShadowSunDir: { value: THREE.Vector3 }
}

interface NormalizedHostFarShadow {
  texture: THREE.Texture
  fallbackTexture: THREE.Texture | null
  matrix: THREE.Matrix4
  tileOffset: [number, number]
  tileScale: number
  tileSize: number
  depthBias: number
  normalBias: number
  radiusTexels: number
  edgeFade: number
  strength: number
  reversedDepth: boolean
  sunDirection: [number, number, number]
  version: number
}

interface RendererFarShadowHistory {
  epoch: number
  inLoss: boolean
  textureEpoch: WeakMap<THREE.Texture, number>
  staleTextures: WeakSet<THREE.Texture>
  disposedTextures: WeakSet<THREE.Texture>
}

interface RendererFarShadowState {
  snapshot: NormalizedHostFarShadow | null
  snapshotTextureDisposeHandler: (() => void) | null
  hostFallback: THREE.Texture | null
  hostFallbackDisposeHandler: (() => void) | null
  ownedFallback: THREE.DepthTexture | null
  ownedFallbackReversed: boolean
  ownedFallbackGl: unknown
  contextLost: boolean
  contextLostTarget: EventTarget | null
  contextLostHandler: (() => void) | null
  contextRestoredHandler: (() => void) | null
  disposeTarget: THREE.WebGLRenderer | null
  originalDispose: (() => void) | null
  disposeWasOwn: boolean
}

const HOST_FAR_SHADOW_UNIFORM_KEYS = [
  'uHostFarShadowAtlas',
  'uHostFarShadowMatrix',
  'uHostFarShadowParams',
  'uHostFarShadowTile',
  'uHostFarShadowFilter',
  'uHostFarShadowSunDir',
] as const

const VALID_COMPARE_FUNCTIONS = new Set<number>([
  THREE.NeverCompare,
  THREE.LessCompare,
  THREE.EqualCompare,
  THREE.LessEqualCompare,
  THREE.GreaterCompare,
  THREE.NotEqualCompare,
  THREE.GreaterEqualCompare,
  THREE.AlwaysCompare,
])

const stateByRenderer = new WeakMap<object, RendererFarShadowState>()
const historyByRenderer = new WeakMap<object, RendererFarShadowHistory>()
let neutralFallback: THREE.DepthTexture | null = null

function ensureHistory(renderer: object): RendererFarShadowHistory {
  let history = historyByRenderer.get(renderer)
  if (!history) {
    history = {
      epoch: 0,
      inLoss: false,
      textureEpoch: new WeakMap<THREE.Texture, number>(),
      staleTextures: new WeakSet<THREE.Texture>(),
      disposedTextures: new WeakSet<THREE.Texture>(),
    }
    historyByRenderer.set(renderer, history)
  }
  return history
}

function hasGlContextLostProbe(renderer?: THREE.WebGLRenderer | null): boolean {
  const gl = renderer && typeof renderer.getContext === 'function' ? renderer.getContext() : null
  return Boolean(gl && typeof gl.isContextLost === 'function')
}

function markContextLost(history: RendererFarShadowHistory): void {
  if (!history.inLoss) {
    history.inLoss = true
    history.epoch++
  }
}

function syncContextRestored(renderer: THREE.WebGLRenderer | null | undefined, history: RendererFarShadowHistory): void {
  if (history.inLoss && hasGlContextLostProbe(renderer) && !isRendererContextLost(renderer)) {
    history.inLoss = false
  }
}

function isTextureUsable(history: RendererFarShadowHistory | undefined, texture: THREE.Texture | null | undefined): boolean {
  if (!texture) return false
  if (!history) return true
  if (history.staleTextures.has(texture) || history.disposedTextures.has(texture)) return false
  const seenEpoch = history.textureEpoch.get(texture)
  if (seenEpoch !== undefined && seenEpoch !== history.epoch) return false
  return true
}

function recordTextureEpoch(history: RendererFarShadowHistory, texture: THREE.Texture | null | undefined): void {
  if (!texture) return
  if (!history.textureEpoch.has(texture)) {
    history.textureEpoch.set(texture, history.epoch)
  }
}

function isValidCompareDepthTexture(texture: unknown): texture is THREE.DepthTexture {
  const candidate = texture as { isDepthTexture?: boolean; compareFunction?: unknown } | null | undefined
  return Boolean(
    candidate
    && candidate.isDepthTexture === true
    && typeof candidate.compareFunction === 'number'
    && VALID_COMPARE_FUNCTIONS.has(candidate.compareFunction),
  )
}

function compareMatchesDepthConvention(compareFunction: number, reversedDepth: boolean): boolean {
  if (reversedDepth) {
    return compareFunction === THREE.GreaterEqualCompare || compareFunction === THREE.GreaterCompare
  }
  return compareFunction === THREE.LessEqualCompare || compareFunction === THREE.LessCompare
}

function isRendererContextLost(renderer?: THREE.WebGLRenderer | null): boolean {
  const gl = renderer && typeof renderer.getContext === 'function' ? renderer.getContext() : null
  return Boolean(gl && typeof gl.isContextLost === 'function' && gl.isContextLost())
}

function createCompareFallbackTexture(reversedDepth: boolean): THREE.DepthTexture {
  const tex = new THREE.DepthTexture(1, 1, THREE.UnsignedIntType)
  tex.name = 'SeedthreeHostFarShadowFallback'
  tex.format = THREE.DepthFormat
  tex.minFilter = THREE.LinearFilter
  tex.magFilter = THREE.LinearFilter
  tex.generateMipmaps = false
  tex.compareFunction = reversedDepth ? THREE.GreaterEqualCompare : THREE.LessEqualCompare
  tex.needsUpdate = true
  return tex
}

function getNeutralCompareFallback(): THREE.DepthTexture {
  if (!neutralFallback) neutralFallback = createCompareFallbackTexture(false)
  return neutralFallback
}

function releaseOwnedFallback(state: RendererFarShadowState): void {
  if (state.ownedFallback) {
    state.ownedFallback.dispose()
    state.ownedFallback = null
  }
  state.ownedFallbackGl = null
}

function setHostFallback(
  state: RendererFarShadowState,
  history: RendererFarShadowHistory,
  next: THREE.Texture | null,
): void {
  if (state.hostFallback === next) return
  if (state.hostFallback && state.hostFallbackDisposeHandler) {
    state.hostFallback.removeEventListener('dispose', state.hostFallbackDisposeHandler)
  }
  state.hostFallback = next
  state.hostFallbackDisposeHandler = null
  if (next && typeof next.addEventListener === 'function') {
    const onDispose = () => {
      next.removeEventListener('dispose', onDispose)
      history.disposedTextures.add(next)
      if (state.hostFallback === next) {
        state.hostFallback = null
        state.hostFallbackDisposeHandler = null
      }
    }
    next.addEventListener('dispose', onDispose)
    state.hostFallbackDisposeHandler = onDispose
  }
}

function setActiveSnapshot(
  state: RendererFarShadowState,
  history: RendererFarShadowHistory,
  next: NormalizedHostFarShadow | null,
): void {
  const prevTex = state.snapshot?.texture ?? null
  const nextTex = next?.texture ?? null
  if (prevTex !== nextTex) {
    if (prevTex && state.snapshotTextureDisposeHandler) {
      prevTex.removeEventListener('dispose', state.snapshotTextureDisposeHandler)
      state.snapshotTextureDisposeHandler = null
    }
    if (nextTex && typeof nextTex.addEventListener === 'function') {
      const onDispose = () => {
        nextTex.removeEventListener('dispose', onDispose)
        history.disposedTextures.add(nextTex)
        if (state.snapshot?.texture === nextTex) {
          state.snapshot = null
          state.snapshotTextureDisposeHandler = null
        }
      }
      nextTex.addEventListener('dispose', onDispose)
      state.snapshotTextureDisposeHandler = onDispose
    }
  }
  state.snapshot = next
}

function detachContextLost(state: RendererFarShadowState): void {
  if (state.contextLostTarget) {
    if (state.contextLostHandler) {
      state.contextLostTarget.removeEventListener('webglcontextlost', state.contextLostHandler)
    }
    if (state.contextRestoredHandler) {
      state.contextLostTarget.removeEventListener('webglcontextrestored', state.contextRestoredHandler)
    }
  }
  state.contextLostTarget = null
  state.contextLostHandler = null
  state.contextRestoredHandler = null
}

function detachDisposeHook(state: RendererFarShadowState): void {
  if (state.disposeTarget && state.originalDispose) {
    if (state.disposeWasOwn) state.disposeTarget.dispose = state.originalDispose
    else delete (state.disposeTarget as { dispose?: () => void }).dispose
  }
  state.disposeTarget = null
  state.originalDispose = null
  state.disposeWasOwn = false
}

function cleanupState(renderer: object, state: RendererFarShadowState): void {
  const history = ensureHistory(renderer)
  setActiveSnapshot(state, history, null)
  setHostFallback(state, history, null)
  releaseOwnedFallback(state)
  detachContextLost(state)
  detachDisposeHook(state)
  stateByRenderer.delete(renderer)
}

function ensureState(renderer: object): RendererFarShadowState {
  let state = stateByRenderer.get(renderer)
  if (!state) {
    state = {
      snapshot: null,
      snapshotTextureDisposeHandler: null,
      hostFallback: null,
      hostFallbackDisposeHandler: null,
      ownedFallback: null,
      ownedFallbackReversed: false,
      ownedFallbackGl: null,
      contextLost: false,
      contextLostTarget: null,
      contextLostHandler: null,
      contextRestoredHandler: null,
      disposeTarget: null,
      originalDispose: null,
      disposeWasOwn: false,
    }
    stateByRenderer.set(renderer, state)
  }
  return state
}

function bindRendererLifecycle(renderer: THREE.WebGLRenderer, state: RendererFarShadowState): void {
  const dom = (renderer as { domElement?: EventTarget | null }).domElement ?? null
  if (dom && typeof dom.addEventListener === 'function' && state.contextLostTarget !== dom) {
    detachContextLost(state)
    const onLost = () => {
      const history = ensureHistory(renderer)
      markContextLost(history)
      state.contextLost = true
      if (state.snapshot?.texture) history.staleTextures.add(state.snapshot.texture)
      if (state.hostFallback) history.staleTextures.add(state.hostFallback)
      setActiveSnapshot(state, history, null)
      setHostFallback(state, history, null)
      releaseOwnedFallback(state)
    }
    const onRestored = () => {
      const history = ensureHistory(renderer)
      state.contextLost = false
      history.inLoss = false
    }
    dom.addEventListener('webglcontextlost', onLost)
    dom.addEventListener('webglcontextrestored', onRestored)
    state.contextLostTarget = dom
    state.contextLostHandler = onLost
    state.contextRestoredHandler = onRestored
  }

  // 独立/冷启动渲染器即使从未调用 setHostFarShadow(..., { dispose: true })，在 renderer.dispose() 时也自动释放 1×1 兜底纹理与事件监听。
  if (!state.disposeTarget && typeof renderer.dispose === 'function') {
    const disposeWasOwn = Object.prototype.hasOwnProperty.call(renderer, 'dispose')
    const originalDispose = renderer.dispose
    state.disposeTarget = renderer
    state.originalDispose = originalDispose
    state.disposeWasOwn = disposeWasOwn
    renderer.dispose = function (this: THREE.WebGLRenderer) {
      cleanupState(renderer, state)
      return originalDispose.call(this)
    }
  }
}

function getCompareFallbackForRenderer(renderer?: THREE.WebGLRenderer | null): THREE.Texture {
  if (!renderer) return getNeutralCompareFallback()
  const state = ensureState(renderer)
  bindRendererLifecycle(renderer, state)

  const gl = typeof renderer.getContext === 'function' ? renderer.getContext() : null
  const isLost = Boolean(state.contextLost || (gl && typeof gl.isContextLost === 'function' && gl.isContextLost()))
  if (isLost) {
    releaseOwnedFallback(state)
    return getNeutralCompareFallback()
  }

  const reversed = Boolean(renderer.capabilities?.reversedDepthBuffer)
  const history = historyByRenderer.get(renderer)
  if (
    state.hostFallback
    && isTextureUsable(history, state.hostFallback)
    && isValidCompareDepthTexture(state.hostFallback)
    && compareMatchesDepthConvention(state.hostFallback.compareFunction as number, reversed)
  ) {
    // 宿主已提供合法的兜底深度纹理后，立即释放冷启动期间私有分配的 1×1 纹理避免冗余驻留。
    if (state.ownedFallback) releaseOwnedFallback(state)
    return state.hostFallback
  }

  if (!state.ownedFallback || state.ownedFallbackReversed !== reversed || (gl && state.ownedFallbackGl !== gl)) {
    releaseOwnedFallback(state)
    state.ownedFallback = createCompareFallbackTexture(reversed)
    state.ownedFallbackReversed = reversed
    state.ownedFallbackGl = gl
  }
  return state.ownedFallback
}

function copyMatrix(source: THREE.Matrix4 | readonly number[]): THREE.Matrix4 | null {
  if (Array.isArray(source)) {
    if (source.length !== 16 || !source.every(Number.isFinite)) return null
    return new THREE.Matrix4().fromArray(source)
  }
  const elements = (source as THREE.Matrix4)?.elements
  if (!elements || elements.length !== 16) return null
  for (let i = 0; i < 16; i++) {
    if (!Number.isFinite(elements[i])) return null
  }
  return new THREE.Matrix4().fromArray(elements)
}

function normalizeSnapshot(
  snapshot: HostFarShadowSnapshot | null | undefined,
  renderer?: THREE.WebGLRenderer | null,
  history?: RendererFarShadowHistory,
): NormalizedHostFarShadow | null {
  if (!snapshot || !snapshot.ready || !snapshot.matrix) return null
  if (!isValidCompareDepthTexture(snapshot.texture)) return null
  if (!isTextureUsable(history, snapshot.texture)) return null

  const rendererReversed = renderer?.capabilities?.reversedDepthBuffer
  const reversedDepth = snapshot.reversedDepth !== undefined
    ? Boolean(snapshot.reversedDepth)
    : Boolean(rendererReversed)
  // 校验纹理比较函数枚举与深度方向一致，防止矛盾的 reversedDepth / compareFunction 组合产生反相或 GL_INVALID_OPERATION。
  if (!compareMatchesDepthConvention(snapshot.texture.compareFunction as number, reversedDepth)) return null
  if (rendererReversed !== undefined && Boolean(rendererReversed) !== reversedDepth) return null

  const defaultBias = reversedDepth ? 0.0002 : -0.0002
  const depthBias = Number.isFinite(snapshot.depthBias) ? snapshot.depthBias! : defaultBias
  if (depthBias !== 0 && (reversedDepth ? depthBias < 0 : depthBias > 0)) return null

  const strength = Number.isFinite(snapshot.strength) ? Math.max(0, Math.min(1, snapshot.strength!)) : 1
  if (!(strength > 0)) return null
  const matrix = copyMatrix(snapshot.matrix)
  if (!matrix) return null

  const tileScale = Number.isFinite(snapshot.tileScale) && snapshot.tileScale! > 0 ? snapshot.tileScale! : 0.5
  const tileSize = Number.isFinite(snapshot.tileSize) && snapshot.tileSize! >= 1 ? snapshot.tileSize! : 2048
  const ox = Number.isFinite(snapshot.tileOffset?.[0]) ? snapshot.tileOffset![0] : 0.5
  const oy = Number.isFinite(snapshot.tileOffset?.[1]) ? snapshot.tileOffset![1] : 0.5
  const normalBias = Number.isFinite(snapshot.normalBias) && snapshot.normalBias! >= 0 ? snapshot.normalBias! : 0
  const radiusTexels = Number.isFinite(snapshot.radiusTexels)
    ? Math.max(0.5, Math.min(3.5, snapshot.radiusTexels!))
    : 1.4
  const edgeFade = Number.isFinite(snapshot.edgeFade) ? Math.max(1e-4, Math.min(0.25, snapshot.edgeFade!)) : 0.06

  let sx = 0
  let sy = 1
  let sz = 0
  if (snapshot.sunDirection && snapshot.sunDirection.length === 3) {
    const [dx, dy, dz] = snapshot.sunDirection
    const len = Math.hypot(dx, dy, dz)
    if (Number.isFinite(len) && len > 1e-6) {
      sx = dx / len
      sy = dy / len
      sz = dz / len
    }
  }

  const validFallback = isValidCompareDepthTexture(snapshot.fallbackTexture)
    && isTextureUsable(history, snapshot.fallbackTexture)
    && compareMatchesDepthConvention(snapshot.fallbackTexture.compareFunction as number, reversedDepth)
    ? snapshot.fallbackTexture
    : null

  return {
    texture: snapshot.texture,
    fallbackTexture: validFallback,
    matrix,
    tileOffset: [ox, oy],
    tileScale,
    tileSize,
    depthBias,
    normalBias,
    radiusTexels,
    edgeFade,
    strength,
    reversedDepth,
    sunDirection: [sx, sy, sz],
    version: Number.isFinite(snapshot.version) ? snapshot.version! : 0,
  }
}

function isActiveSnapshotValid(
  snap: NormalizedHostFarShadow | null | undefined,
  renderer: THREE.WebGLRenderer | null | undefined,
  history: RendererFarShadowHistory | undefined,
): snap is NormalizedHostFarShadow {
  if (!snap) return false
  if (!isTextureUsable(history, snap.texture)) return false
  if (!isValidCompareDepthTexture(snap.texture)) return false
  if (!compareMatchesDepthConvention(snap.texture.compareFunction as number, snap.reversedDepth)) return false
  const rendererReversed = renderer?.capabilities?.reversedDepthBuffer
  if (rendererReversed !== undefined && Boolean(rendererReversed) !== snap.reversedDepth) return false
  return true
}

/**
 * 按视口 `renderer` 发布或清除宿主共享远景阴影快照（与 `setSeedthreeMountainFog` 同构隔离）：
 * - 传入有效快照时，本视口全部远卡与外环树卡下一帧起直接采样同一张硬件 PCF 深度图集；
 * - 传入 `null`/`undefined` 或未就绪快照时关闭采样；传 `{ dispose: true }` 时一并释放兜底纹理与监听；
 * - 上下文丢失期间拒绝任何迟到的旧快照写入，恢复后必须由宿主重烘新图集再发布。
 */
export function setHostFarShadow(
  renderer: THREE.WebGLRenderer | null | undefined,
  snapshot?: HostFarShadowSnapshot | null,
  options: { dispose?: boolean } = {},
): void {
  if (!renderer) return
  const history = ensureHistory(renderer)
  syncContextRestored(renderer, history)

  if (options.dispose && !snapshot) {
    const existing = stateByRenderer.get(renderer)
    if (existing) {
      if (existing.contextLost || isRendererContextLost(renderer)) {
        markContextLost(history)
        if (existing.snapshot?.texture) history.staleTextures.add(existing.snapshot.texture)
        if (existing.hostFallback) history.staleTextures.add(existing.hostFallback)
        if (!hasGlContextLostProbe(renderer)) history.inLoss = false
      }
      cleanupState(renderer, existing)
    } else if (isRendererContextLost(renderer)) {
      markContextLost(history)
    }
    return
  }

  const state = ensureState(renderer)
  bindRendererLifecycle(renderer, state)

  // 上下文丢失期间拒绝接纳任何快照，防止恢复首帧在宿主重新烘焙前误绑旧图集。
  if (state.contextLost || isRendererContextLost(renderer)) {
    markContextLost(history)
    if (snapshot?.texture) history.staleTextures.add(snapshot.texture)
    if (snapshot?.fallbackTexture) history.staleTextures.add(snapshot.fallbackTexture)
    setActiveSnapshot(state, history, null)
    setHostFallback(state, history, null)
    releaseOwnedFallback(state)
    return
  }

  // 记录本上下文代次见过的所有纹理实例，即使随后切 OFF 或在失焦时先 dispose，恢复后也绝不复绑旧代纹理。
  if (snapshot?.texture) recordTextureEpoch(history, snapshot.texture)
  if (snapshot?.fallbackTexture) recordTextureEpoch(history, snapshot.fallbackTexture)

  const rendererReversed = renderer.capabilities?.reversedDepthBuffer
  const reversed = rendererReversed !== undefined
    ? Boolean(rendererReversed)
    : Boolean(snapshot?.reversedDepth)
  if (
    snapshot
    && isValidCompareDepthTexture(snapshot.fallbackTexture)
    && isTextureUsable(history, snapshot.fallbackTexture)
    && compareMatchesDepthConvention(snapshot.fallbackTexture.compareFunction as number, reversed)
  ) {
    setHostFallback(state, history, snapshot.fallbackTexture)
    releaseOwnedFallback(state)
  }
  setActiveSnapshot(state, history, normalizeSnapshot(snapshot, renderer, history))
}

/** 只读读取本视口当前生效的宿主远景阴影快照（供单测与诊断使用）。 */
export function getHostFarShadow(renderer?: THREE.WebGLRenderer | null): NormalizedHostFarShadow | null {
  if (!renderer) return null
  const state = stateByRenderer.get(renderer)
  if (!state || state.contextLost || isRendererContextLost(renderer)) return null
  const history = historyByRenderer.get(renderer)
  if (!isActiveSnapshotValid(state.snapshot, renderer, history)) return null
  return state.snapshot
}

/** 创建树卡材质持有的宿主远景阴影 uniform 集（默认关闭并绑定合法 1×1 compare 兜底纹理）。 */
export function createHostFarShadowUniforms(): HostFarShadowUniforms {
  return {
    uHostFarShadowAtlas: { value: getNeutralCompareFallback() },
    uHostFarShadowMatrix: { value: new THREE.Matrix4() },
    uHostFarShadowParams: { value: new THREE.Vector4(0, 0, 1, 0.06) },
    uHostFarShadowTile: { value: new THREE.Vector4(0.5, 0.5, 0.5, 2048) },
    uHostFarShadowFilter: { value: new THREE.Vector4(1.4, 0, 0, 0) },
    uHostFarShadowSunDir: { value: new THREE.Vector3(0, 1, 0) },
  }
}

/**
 * 纯无副作用 uniform 同步（可在 `onBeforeCompile` 与 `onBeforeRender` 内安全调用，绝不修改 GL/FBO 状态）：
 * - 有活跃宿主远影快照时绑定图集深度纹理与矩阵/偏置/象限参数并返回 `true`；
 * - 否则关闭采样并确保 `uHostFarShadowAtlas` 始终指向有效 compare-enabled 1×1 深度纹理。
 */
export function refreshHostFarShadowUniforms(
  uniforms: HostFarShadowUniforms,
  renderer?: THREE.WebGLRenderer | null,
): boolean {
  const state = renderer ? stateByRenderer.get(renderer) : undefined
  const history = renderer ? historyByRenderer.get(renderer) : undefined
  if (renderer && history) syncContextRestored(renderer, history)
  const lost = Boolean(state?.contextLost || isRendererContextLost(renderer))
  const snap = !lost ? state?.snapshot ?? null : null
  if (!isActiveSnapshotValid(snap, renderer, history)) {
    uniforms.uHostFarShadowAtlas.value = getCompareFallbackForRenderer(renderer)
    uniforms.uHostFarShadowParams.value.x = 0
    return false
  }
  uniforms.uHostFarShadowAtlas.value = snap.texture
  uniforms.uHostFarShadowMatrix.value.copy(snap.matrix)
  uniforms.uHostFarShadowParams.value.set(1, snap.depthBias, snap.strength, snap.edgeFade)
  uniforms.uHostFarShadowTile.value.set(snap.tileOffset[0], snap.tileOffset[1], snap.tileScale, snap.tileSize)
  uniforms.uHostFarShadowFilter.value.set(snap.radiusTexels, snap.normalBias, 0, 0)
  uniforms.uHostFarShadowSunDir.value.set(snap.sunDirection[0], snap.sunDirection[1], snap.sunDirection[2])
  return true
}

/** 从深度材质克隆 uniform 时剥离宿主远影采样器，防止阴影深度通道与图集 FBO 形成反馈回路。 */
export function stripHostFarShadowUniforms<T extends Record<string, unknown>>(uniforms: T): T {
  const out = { ...uniforms }
  for (const key of HOST_FAR_SHADOW_UNIFORM_KEYS) {
    delete out[key]
  }
  return out
}

/**
 * 共享硬件 PCF 远景山影 GLSL（WebGL2 / GLSL ES 3.00）：
 * - 沿太阳方向做 `normalBias` 抬升，避免贴坡树根在受光面自阴影发黑；
 * - 7-tap 旋转 Vogel Disk 硬件 PCF，严格夹紧在象限 `[pad, 1-pad]` 内杜绝跨象限渗色；
 * - 越界区域返回 1.0，边界内平滑淡出并尊重材质可读性下限 `shadowFloor` 与宿主 `strength`。
 */
export const HOST_FAR_SHADOW_PARS = /* glsl */ `
uniform sampler2DShadow uHostFarShadowAtlas;
uniform mat4 uHostFarShadowMatrix;
uniform vec4 uHostFarShadowParams;
uniform vec4 uHostFarShadowTile;
uniform vec4 uHostFarShadowFilter;
uniform vec3 uHostFarShadowSunDir;

float hostFarShadowIGN( vec2 pos ) {
  return fract( 52.9829189 * fract( dot( pos, vec2( 0.06711056, 0.00583715 ) ) ) );
}

vec2 hostFarShadowVogel( int idx, float phi ) {
  const float goldenAngle = 2.399963229728653;
  float r = sqrt( ( float( idx ) + 0.5 ) / 7.0 );
  float theta = float( idx ) * goldenAngle + phi;
  return vec2( cos( theta ), sin( theta ) ) * r;
}

float hostFarShadowVisibility( vec3 worldPos, float shadowFloor ) {
  if ( uHostFarShadowParams.x < 0.5 || uHostFarShadowParams.z <= 0.0 ) return 1.0;
  vec3 samplePos = worldPos + uHostFarShadowSunDir * uHostFarShadowFilter.y;
  vec4 sc = uHostFarShadowMatrix * vec4( samplePos, 1.0 );
  if ( abs( sc.w ) < 1e-6 ) return 1.0;
  vec3 coord = sc.xyz / sc.w;
  float tileSize = max( uHostFarShadowTile.w, 1.0 );
  float radiusTexels = uHostFarShadowFilter.x;
  float margin = ( radiusTexels + 1.5 ) / tileSize;
  if ( coord.x < margin || coord.x > 1.0 - margin || coord.y < margin || coord.y > 1.0 - margin || coord.z < 0.0 || coord.z > 1.0 ) {
    return 1.0;
  }
  float border = min( min( coord.x, 1.0 - coord.x ), min( coord.y, 1.0 - coord.y ) );
  float fadeWidth = max( uHostFarShadowParams.w, 1e-4 );
  float edgeFade = smoothstep( margin, margin + fadeWidth, border );

  float invTile = 1.0 / tileSize;
  float radiusUV = radiusTexels * invTile;
  float pad = 0.5 * invTile;
  float compareZ = clamp( coord.z + uHostFarShadowParams.y, 0.0, 1.0 );
  float phi = hostFarShadowIGN( gl_FragCoord.xy ) * 6.28318530718;

  float lit = 0.0;
  for ( int k = 0; k < 7; k ++ ) {
    vec2 localUV = clamp( coord.xy + hostFarShadowVogel( k, phi ) * radiusUV, vec2( pad ), vec2( 1.0 - pad ) );
    vec2 atlasUV = uHostFarShadowTile.xy + localUV * uHostFarShadowTile.z;
    lit += texture( uHostFarShadowAtlas, vec3( atlasUV, compareZ ) );
  }
  lit /= 7.0;
  float floored = max( clamp( shadowFloor, 0.0, 1.0 ), lit );
  float faded = mix( 1.0, floored, edgeFade );
  return mix( 1.0, faded, clamp( uHostFarShadowParams.z, 0.0, 1.0 ) );
}
`
