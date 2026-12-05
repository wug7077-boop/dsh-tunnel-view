import * as THREE from 'three'

/**
 * 远卡双遍覆盖率接缝（专项方案 `docs/归档/plans/-seedthree-far-card-white-edge-fix-plan.md` §3.1 / §3.2）。
 *
 * **背景**：`ALPHA_TO_COVERAGE` 分支用贴图 alpha 生成 MSAA 覆盖率，同时把该 alpha 写进覆盖样本。
 * 不透明材质不定义 `OPAQUE`，覆盖样本因此写 `A=a`，resolve 后 `A=c*a+(1-c)`；浏览器按预乘与 CSS
 * 背景再次合成时多出 `c*(1-a)*P` 的增亮 ⇒ 视角变化时闪烁的白线（A 阶段 GPU 实测：单遍
 * 5,830–6,443 个非不透明像素、最低 175；双遍 0，见 `.tmp/seedthree-far-card/A-red-results.json`）。
 *
 * **解法**：把「覆盖率生成」与「颜色/画布 Alpha 写入」拆成两个 draw——
 * 1. 预写遍：同几何/同变换，`alphaToCoverage=true` + `colorWrite=false` + 写逐样本深度（`LessEqualDepth`）；
 * 2. 颜色遍（由 three 在钩子返回后照常执行）：`alphaToCoverage=false` + `depthFunc=EqualDepth` +
 *    `depthWrite=false`，此时 three 生成 `OPAQUE` ⇒ 覆盖样本 `A=1`，未覆盖样本仍透明。
 *
 * **接缝**：对象级 `onBeforeRender` + 钩子内 `renderer.renderBufferDirect(...)`。
 * r184 实测：`renderBufferDirect` 函数体（`three.module.js` L17116–17274）内不含 `onBeforeRender`/
 * `renderObject(`；体内两处 `.render(` 是局部 `bufferRenderer`（底层 `gl.drawArrays`）⇒ **不递归**。
 * GPU 实测：钩子内 draw 使 `hookCalls:drawCalls = 1:1`、无重入（`.tmp/seedthree-far-card/B-seam-probe.json`）。
 *
 * **r184 时序陷阱**：`object.onBeforeRender` 在 `renderObject` 中先于
 * `object.modelViewMatrix.multiplyMatrices(camera.matrixWorldInverse, object.matrixWorld)`（L18060）执行，
 * 而 uniform 直接消费该矩阵（L18700-18701）⇒ 钩子内读到的是**上一帧**的值，相机转动时两遍深度不等。
 * 故预写前必须按 L18060-18061 同式自行对齐（three 随后重算一次，幂等）。
 *
 * **材质克隆陷阱**：`Material.copy`（`three.core.js` L21293-21371）**不复制** `onBeforeCompile`/
 * `defines`/`customProgramCacheKey`，且 `userData` 走 JSON 往返（函数丢失、`Vector3` 降级为普通对象）。
 * 均衡档的顶点 billboard 与图集加权 alpha 全靠注入 ⇒ 预写材质**不得** clone、也不得用裸 MeshBasic，
 * 必须显式携带同一注入面（见 `createPrepassMaterial`）。
 */

/** 认定「有 MSAA」的最小样本数；置 1 表示无 MSAA，走单遍硬 alphaTest 回退 */
const MSAA_MIN_SAMPLES = 2

/** 渲染器最小结构面（真实 `THREE.WebGLRenderer` 满足；单测用 mock 亦满足） */
interface WebGLRendererLike {
  renderBufferDirect(
    camera: THREE.Camera,
    scene: THREE.Scene,
    geometry: THREE.BufferGeometry,
    material: THREE.Material,
    object: THREE.Object3D,
    group: THREE.Group | null,
  ): void
  getRenderTarget?(): unknown
  getContext?(): { SAMPLES?: number; getParameter?(pname: number): unknown } | null
  capabilities?: { maxSamples?: number; reversedDepthBuffer?: boolean }
}

/** 颜色材质的「原状态」快照（首个子材质注册时采集，恢复时写回） */
interface SavedMaterialState {
  alphaToCoverage: boolean
  depthFunc: THREE.DepthModes
  depthWrite: boolean
}

/** 双遍模式：覆盖样本 Alpha=1；none：未接管；single-hard：无 MSAA 的单遍硬 alphaTest 回退 */
type CoverageMode = 'none' | 'two-pass' | 'single-hard'

/** 每个颜色材质一份（跨 mesh 共享，故为模块级 WeakMap + 引用计数） */
interface MaterialCoverageState {
  refCount: number
  saved: SavedMaterialState | null
  mode: CoverageMode
  depthFunc: THREE.DepthModes | null
}

interface PrepassEntry {
  material: THREE.MeshBasicMaterial | THREE.MeshLambertMaterial | THREE.MeshStandardMaterial
  /** map/alphaMap 存在性与 alphaTest 的符号，用于判断是否需要触发重编译 */
  signature: string
}

interface MeshCoverageState {
  previousHook: THREE.Object3D['onBeforeRender']
  materials: Set<THREE.Material>
  prepassOf: Map<THREE.Material, PrepassEntry>
  uninstall: () => void
}

const meshStates = new WeakMap<THREE.Object3D, MeshCoverageState>()
const materialStates = new WeakMap<THREE.Material, MaterialCoverageState>()
/** 样本数缓存：同一渲染器 + 同一渲染目标复用，避免每棵树同步读 GPU 状态 */
const samplesCache = new WeakMap<object, { target: unknown; samples: number }>()
/** 已挂过上下文恢复监听的渲染器（每个渲染器只挂一次，避免监听器泄漏） */
const restoreWatched = new WeakSet<object>()

function toMaterialList(material: THREE.Material | THREE.Material[]): THREE.Material[] {
  return Array.isArray(material) ? material.filter(Boolean) : material ? [material] : []
}

/**
 * 解析当前目标的样本数（§3.2「必须区分默认 framebuffer 与 render target」）：
 * render target 的 `samples` 优先；默认 framebuffer 读 `gl.SAMPLES`；均不可得则回退 `capabilities.maxSamples`。
 * 结果按 `(renderer, 当前 render target)` 缓存；**WebGL 上下文恢复后失效**（新上下文可能报告不同样本数）。
 */
function resolveSamples(renderer: WebGLRendererLike): number {
  const target = renderer.getRenderTarget?.() ?? null
  const cached = samplesCache.get(renderer as object)
  if (cached && cached.target === target) return cached.samples

  // 上下文恢复会换掉底层 GL 状态 ⇒ 缓存必须作废；只挂一次监听器
  const canvas = (renderer as { domElement?: { addEventListener?: unknown } }).domElement
  if (
    !restoreWatched.has(renderer as object) &&
    canvas &&
    typeof canvas.addEventListener === 'function'
  ) {
    restoreWatched.add(renderer as object)
    canvas.addEventListener('webglcontextrestored', () => {
      samplesCache.delete(renderer as object)
    })
  }

  let samples = 1
  const targetSamples = (target as { samples?: number } | null)?.samples
  if (typeof targetSamples === 'number') {
    samples = targetSamples
  } else {
    const gl = renderer.getContext?.() ?? null
    const raw =
      gl && typeof gl.getParameter === 'function' && typeof gl.SAMPLES === 'number'
        ? gl.getParameter(gl.SAMPLES)
        : undefined
    if (typeof raw === 'number') samples = raw
    else if (typeof renderer.capabilities?.maxSamples === 'number')
      samples = renderer.capabilities.maxSamples
  }
  samplesCache.set(renderer as object, { target, samples })
  return samples
}

/**
 * 创建预写材质。
 * 关键：镜像颜色材质的**注入面与采样参数**——`clone`/`copy` 不带走 `onBeforeCompile`/`defines`/
 * `customProgramCacheKey`（r184 `Material.copy` 实测），均衡档会因此丢失顶点 billboard 与图集 alpha 采样。
 */
type CardColorMaterial =
  THREE.MeshBasicMaterial | THREE.MeshLambertMaterial | THREE.MeshStandardMaterial

function createPrepassMaterial(colorMaterial: CardColorMaterial): PrepassEntry {
  // 最远环使用 Lambert 的正式影图链；预写遍须同型，否则注入的阴影 uniform 不齐。
  const prepass = (colorMaterial as THREE.MeshStandardMaterial).isMeshStandardMaterial
    ? new THREE.MeshStandardMaterial()
    : (colorMaterial as THREE.MeshLambertMaterial).isMeshLambertMaterial
      ? new THREE.MeshLambertMaterial()
      : new THREE.MeshBasicMaterial()

  if (colorMaterial.defines) prepass.defines = { ...colorMaterial.defines }
  if (Object.prototype.hasOwnProperty.call(colorMaterial, 'onBeforeCompile')) {
    prepass.onBeforeCompile = colorMaterial.onBeforeCompile
  }
  if (Object.prototype.hasOwnProperty.call(colorMaterial, 'customProgramCacheKey')) {
    prepass.customProgramCacheKey = colorMaterial.customProgramCacheKey
  }

  // 近源卡的预写只消费图集 alpha。保留相同顶点、裁切、log-depth 和 alpha 链，
  // 在受光前返回，避免逐采样 BRDF 在 colorWrite=false 的遍中再算一次。
  if (colorMaterial.userData.nearSource === true) {
    prepass.onBeforeCompile = (shader, renderer) => {
      colorMaterial.onBeforeCompile(shader, renderer)
      const anchor = '#include <alphahash_fragment>'
      if (!shader.fragmentShader.includes(anchor)) throw new Error('近源卡预写 alpha 锚点缺失')
      shader.fragmentShader = shader.fragmentShader.replace(
        anchor,
        `${anchor}\ngl_FragColor=vec4(0.0,0.0,0.0,diffuseColor.a);return;`,
      )
    }
    prepass.customProgramCacheKey = () =>
      `${colorMaterial.customProgramCacheKey()}|coverage-alpha-only`
  }

  // §3.1 预写遍属性
  prepass.color = colorMaterial.color
  prepass.alphaToCoverage = true
  prepass.colorWrite = false
  prepass.transparent = false
  prepass.blending = THREE.NormalBlending
  prepass.depthTest = true
  prepass.depthWrite = true
  prepass.depthFunc = THREE.LessEqualDepth
  prepass.toneMapped = colorMaterial.toneMapped
  prepass.userData.formalShadowHandled = true

  const entry: PrepassEntry = { material: prepass, signature: '' }
  syncPrepassMaterial(entry, colorMaterial)
  return entry
}

/**
 * 每次 draw 同步采样/裁切/深度偏移参数（§3.1 / §3.2「几何、UV、裁切和顶点深度必须一致」）。
 *
 * - `map`/`alphaMap` 直接引用**同一 Texture 实例** ⇒ UV 变换（offset/repeat/rotation/matrix）天然一致；
 * - `clippingPlanes`/`clipIntersection`/`clipShadows` 必须同步：裁切会 `discard` 片元、直接改变
 *   「哪些片元写逐样本深度」，两遍不等价则掩码失真；
 * - log-depth 不需要在这里同步：它由渲染器能力（`capabilities.logarithmicDepthBuffer`）决定，
 *   两遍同为 `MeshBasicMaterial` 且同一渲染器 ⇒ three 生成的 `logdepthbuf_*` 链路天然一致；
 * - `polygonOffset*` 必须**镜像既有值**：legacy 顶卡在 `engine.ts` L2963-2969 主动设了
 *   `polygonOffset(-1,-1)`，预写不同步则第二遍 `EqualDepth` 必不成立、顶卡整体不绘制。
 *   （§3.2 禁止的是「用 polygonOffset 补 EqualDepth 误差」，不是禁止镜像既有偏移。）
 */
function syncPrepassMaterial(entry: PrepassEntry, colorMaterial: CardColorMaterial): void {
  const prepass = entry.material
  prepass.map = colorMaterial.map
  prepass.alphaMap = colorMaterial.alphaMap
  prepass.alphaTest = colorMaterial.alphaTest
  prepass.side = colorMaterial.side
  prepass.opacity = colorMaterial.opacity
  prepass.fog = colorMaterial.fog
  prepass.vertexColors = colorMaterial.vertexColors
  prepass.clippingPlanes = colorMaterial.clippingPlanes
  prepass.clipIntersection = colorMaterial.clipIntersection
  prepass.clipShadows = colorMaterial.clipShadows
  prepass.polygonOffset = colorMaterial.polygonOffset
  prepass.polygonOffsetFactor = colorMaterial.polygonOffsetFactor
  prepass.polygonOffsetUnits = colorMaterial.polygonOffsetUnits

  // map/alphaMap 的有无与 alphaTest 是否生效会改变 program（USE_MAP/USE_ALPHAMAP/ALPHATEST），
  // 这类变化必须显式触发重编译；纯数值同步不触发。
  // 同产物完整/裁剪对照改变 shader 形态，两遍必须同时换程序。
  const sourceProgram = colorMaterial.userData.nearSource
    ? colorMaterial.customProgramCacheKey()
    : ''
  const signature = `${prepass.map ? 1 : 0}|${prepass.alphaMap ? 1 : 0}|${prepass.alphaTest > 0 ? 1 : 0}|${sourceProgram}`
  if (signature !== entry.signature) {
    entry.signature = signature
    prepass.needsUpdate = true
  }
}

function acquireMaterial(material: THREE.Material): MaterialCoverageState {
  let state = materialStates.get(material)
  if (!state) {
    state = { refCount: 0, saved: null, mode: 'none', depthFunc: null }
    materialStates.set(material, state)
  }
  if (!state.saved) {
    const m = material as THREE.MeshBasicMaterial
    state.saved = {
      alphaToCoverage: m.alphaToCoverage,
      depthFunc: m.depthFunc,
      depthWrite: m.depthWrite,
    }
  }
  state.refCount++
  return state
}

function releaseMaterial(material: THREE.Material): void {
  const state = materialStates.get(material)
  if (!state) return
  state.refCount--
  if (state.refCount > 0) return
  restoreMaterial(material, state)
  materialStates.delete(material)
}

function restoreMaterial(material: THREE.Material, state: MaterialCoverageState): void {
  if (state.mode === 'none' || !state.saved) {
    state.mode = 'none'
    return
  }
  const m = material as THREE.MeshBasicMaterial
  m.alphaToCoverage = state.saved.alphaToCoverage
  m.depthFunc = state.saved.depthFunc
  m.depthWrite = state.saved.depthWrite
  m.needsUpdate = true
  state.mode = 'none'
  state.depthFunc = null
}

/**
 * 切换颜色材质的单遍/双遍语义（每个材质仅在模式变化时写一次，避免每帧重编译）。
 * `alphaToCoverage` 在 r184 是**普通属性**（不自动 bump `version`），故必须显式 `needsUpdate`。
 */
function applyCoverageMode(
  state: MaterialCoverageState,
  material: THREE.Material,
  mode: CoverageMode,
  renderer?: WebGLRendererLike,
): void {
  if (mode === 'none' || !state.saved) {
    restoreMaterial(material, state)
    return
  }
  // 同一材质可能跨 log/普通深度与反向深度 Canvas 共享；缓存键必须包含实际深度比较语义。
  const depthFunc =
    mode === 'two-pass'
      ? renderer?.capabilities?.reversedDepthBuffer === true
        ? THREE.NotEqualDepth
        : THREE.EqualDepth
      : state.saved.depthFunc
  if (state.mode === mode && state.depthFunc === depthFunc) return
  const m = material as THREE.MeshBasicMaterial
  m.alphaToCoverage = false
  if (mode === 'two-pass') {
    m.depthFunc = depthFunc
    m.depthWrite = false
  } else {
    // 单遍硬 alphaTest 回退：保持原深度语义，只关掉 A2C（该模式只保证不产生错误 Alpha）
    m.depthFunc = state.saved.depthFunc
    m.depthWrite = state.saved.depthWrite
  }
  m.needsUpdate = true
  state.mode = mode
  state.depthFunc = depthFunc
}

/**
 * 安装远卡双遍覆盖率接缝。
 *
 * @param mesh 实际绘制的远卡对象（`InstancedMesh` 亦为 `Mesh` 子类）；其 `material` 视为该对象的
 *   「颜色材质」——顶卡那种 `clone()` 出来的独立材质、以及 legacy 交叉卡那种被多桶共享的模板材质
 *   都会被登记（前者靠对象身份、后者靠引用计数），因此**不依赖「全局只有一个颜色材质」的假设**。
 * @returns 幂等卸载函数：恢复注册前的对象 hook 与颜色材质属性，**不 dispose 共享贴图/几何/材质**。
 */
export function installFarCardCoveragePass(mesh: THREE.Mesh): () => void {
  const existing = meshStates.get(mesh)
  if (existing) return existing.uninstall

  const previousHook = mesh.onBeforeRender
  const materials = toMaterialList(mesh.material)
  const materialSet = new Set(materials)
  const prepassOf = new Map<THREE.Material, PrepassEntry>()
  const materialCoverage = new Map<THREE.Material, MaterialCoverageState>()

  for (const material of materials) materialCoverage.set(material, acquireMaterial(material))

  let disposed = false

  const coverageHook: THREE.Object3D['onBeforeRender'] = function (
    this: THREE.Object3D,
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    camera: THREE.Camera,
    geometry: THREE.BufferGeometry,
    material: THREE.Material,
    group: THREE.Group,
  ): void {
    // 原 hook 必须保留（体积光照 uniform 更新等在它里面）
    previousHook.call(this, renderer, scene, camera, geometry, material, group)

    // 仅当传入的实际材质就是本对象登记的颜色材质时预写；shadow/depth/overrideMaterial 等 pass
    // 会传入别的材质（或 clone），在此自然跳过，不污染阴影与选择渲染。
    if (disposed || !materialSet.has(material)) return
    const rendererLike = renderer as unknown as WebGLRendererLike
    if (typeof rendererLike.renderBufferDirect !== 'function') return

    const state = materialCoverage.get(material)
    if (!state) return

    // r184 时序对齐（renderObject L18060-18061）：钩子内该矩阵尚是上一帧的值，
    // 不对齐则相机转动时两遍深度不等 ⇒ EqualDepth 掉片闪烁。
    const target = this as THREE.Mesh
    if (target.modelViewMatrix && camera.matrixWorldInverse && target.matrixWorld) {
      target.modelViewMatrix.multiplyMatrices(camera.matrixWorldInverse, target.matrixWorld)
      target.normalMatrix.getNormalMatrix(target.modelViewMatrix)
    }

    if (resolveSamples(rendererLike) < MSAA_MIN_SAMPLES) {
      // §3.2 非 MSAA 回退：不预写，单遍硬 alphaTest（只关 A2C，保持原深度语义）
      applyCoverageMode(state, material, 'single-hard')
      return
    }

    // 动态 uniform 同步（F2）：`renderer.renderBufferDirect` **不会**触发 `material.onBeforeRender`
    //   （three 只在 renderObject L18063 调它，而那时预写已经发生）。远卡材质的逐帧 uniform
    //   （太阳跟随等）若停在上一帧，预写遍的着色/顶点深度就可能与颜色遍不一致。
    //   这里显式先跑一次颜色材质的 onBeforeRender，使预写读到的 uniform 与紧接着的颜色遍同帧；
    //   three 随后会再调一次（幂等：当前三档实现都是「读 scene 写 uniform」的纯函数式更新）。
    const colorMaterial = material as CardColorMaterial
    const materialHook = colorMaterial.onBeforeRender
    if (typeof materialHook === 'function') {
      ;(materialHook as (...args: unknown[]) => void).call(
        colorMaterial,
        renderer,
        scene,
        camera,
        geometry,
        this,
        group,
      )
    }

    let entry = prepassOf.get(material)
    if (!entry) {
      entry = createPrepassMaterial(colorMaterial)
      prepassOf.set(material, entry)
    }
    syncPrepassMaterial(entry, colorMaterial)

    // 预写遍：同对象/几何/group/camera/scene，仅换材质与状态；不 clear、不换目标、不递归
    rendererLike.renderBufferDirect(camera, scene, geometry, entry.material, target, group)

    // 随后 three 用颜色材质照常 draw：改为 EqualDepth 回放逐样本掩码，OPAQUE 使覆盖样本 A=1
    applyCoverageMode(state, material, 'two-pass', rendererLike)
  }

  mesh.onBeforeRender = coverageHook

  const uninstall = (): void => {
    if (disposed) return
    disposed = true
    if (mesh.onBeforeRender === coverageHook) mesh.onBeforeRender = previousHook
    // 只释放本接缝新增的预写材质；贴图/几何/颜色材质由调用方与资产缓存持有
    for (const entry of prepassOf.values()) entry.material.dispose()
    prepassOf.clear()
    // 每个已登记材质恰好释放一次引用（含从未绘制过、因而没有预写材质的材质）
    for (const material of materialCoverage.keys()) releaseMaterial(material)
    materialCoverage.clear()
    materialSet.clear()
    meshStates.delete(mesh)
  }

  meshStates.set(mesh, { previousHook, materials: materialSet, prepassOf, uninstall })
  return uninstall
}
