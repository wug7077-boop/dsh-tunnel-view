import { Matrix4, OrthographicCamera, Sphere, Vector3 } from 'three'

const _dir = new Vector3()
const _right = new Vector3()
const _up = new Vector3()
const _center = new Vector3()
const _size = new Vector3()
const _lightOrientation = new Matrix4()
const _lightOrientationInverse = new Matrix4()
const _projScreen = new Matrix4()
const _worldCorner = new Vector3()
const _camPos = new Vector3()
const _camTarget = new Vector3()
const _frustumCorners = Array.from({ length: 8 }, () => new Vector3())

const _biasStandard = new Matrix4().set(
  0.5, 0, 0, 0.5,
  0, 0.5, 0, 0.5,
  0, 0, 0.5, 0.5,
  0, 0, 0, 1,
)

const _biasReversed = new Matrix4().set(
  0.5, 0, 0, 0.5,
  0, 0.5, 0, 0.5,
  0, 0, 1, 0,
  0, 0, 0, 1,
)

/**
 * 2×2 Shadow Atlas 槽位布局（归一化 UV 偏移与缩放）：
 * - Slot 0..2：动态 Stable CSM 级联（近、中、远）
 * - Slot 3：全域静态 Far Shadow（全线地形与大型主结构）
 */
export const ATLAS_SLOTS = Object.freeze([
  Object.freeze({ col: 0, row: 0, offsetX: 0, offsetY: 0, scale: 0.5 }),
  Object.freeze({ col: 1, row: 0, offsetX: 0.5, offsetY: 0, scale: 0.5 }),
  Object.freeze({ col: 0, row: 1, offsetX: 0, offsetY: 0.5, scale: 0.5 }),
  Object.freeze({ col: 1, row: 1, offsetX: 0.5, offsetY: 0.5, scale: 0.5 }),
])

/** 级联模式阈值与默认策略常量（按场景包围盒自动推导，无场景 ID 硬编码）。 */
export const CASCADE_DEFAULTS = Object.freeze({
  largeSceneSpan: 320,
  cascadeCount: 3,
  csmNear: 0.5,
  csmMinFar: 600,
  csmMaxFar: 1800,
  csmSpanRatio: 0.35,
  splitLambda: 0.72,
  blendFraction: 0.12,
  farMarginRatio: 0.06,
  minDepthExtent: 10,
  casterMinRadii: Object.freeze([0, 0.25, 1.5, 4.0]),
})

/**
 * Practical Split Scheme（对数分割与均匀分割线性插值）。
 * 返回长度为 `count` 的世界视距分割点数组（递增，末项等于 `far`）。
 */
export function computePracticalSplits(count, near, far, lambda = CASCADE_DEFAULTS.splitLambda) {
  const safeNear = Math.max(near, 0.05)
  const safeFar = Math.max(far, safeNear + 1)
  if (count <= 1) return [safeFar]
  const splits = []
  const ratio = safeFar / safeNear
  const range = safeFar - safeNear
  for (let i = 1; i < count; i++) {
    const p = i / count
    const logSplit = safeNear * Math.pow(ratio, p)
    const uniformSplit = safeNear + range * p
    splits.push(uniformSplit + (logSplit - uniformSplit) * lambda)
  }
  splits.push(safeFar)
  return splits
}

/**
 * 依据当前加载的全域包围盒自动决定阴影档位：
 * - 小包围盒单体/构件场景：退化为 1 级紧密贴合包围盒阴影，不启用远景静态层；
 * - 大面积分段/全线地形场景：启用 3 级动态 CSM + 1 级全域静态 Far Shadow。
 */
export function resolveShadowStrategy(worldBounds, shadowConfig, options = {}) {
  const defaults = { ...CASCADE_DEFAULTS, ...options }
  if (!worldBounds || worldBounds.isEmpty()) {
    return {
      mode: 'single',
      cascadeCount: 1,
      csmNear: defaults.csmNear,
      csmFar: defaults.csmMinFar,
      splits: [defaults.csmMinFar],
      farEnabled: false,
      worldSpan: 0,
    }
  }
  const worldSpan = worldBounds.getSize(_size).length()
  const isLarge = Number.isFinite(worldSpan) && worldSpan > defaults.largeSceneSpan
  if (!isLarge) {
    const singleFar = Math.max(worldSpan * 2, 100)
    return {
      mode: 'single',
      cascadeCount: 1,
      csmNear: defaults.csmNear,
      csmFar: singleFar,
      splits: [singleFar],
      farEnabled: false,
      worldSpan,
    }
  }
  const configuredSpan = shadowConfig
    ? Math.max(
        Math.abs((shadowConfig.right ?? 200) - (shadowConfig.left ?? -200)),
        Math.abs((shadowConfig.top ?? 200) - (shadowConfig.bottom ?? -200)),
      )
    : 400
  const targetFar = Math.min(
    defaults.csmMaxFar,
    Math.max(defaults.csmMinFar, worldSpan * defaults.csmSpanRatio, configuredSpan * 2),
  )
  const splits = computePracticalSplits(defaults.cascadeCount, defaults.csmNear, targetFar, defaults.splitLambda)
  return {
    mode: 'csm',
    cascadeCount: defaults.cascadeCount,
    csmNear: defaults.csmNear,
    csmFar: targetFar,
    splits,
    farEnabled: true,
    worldSpan,
  }
}

/**
 * 构建与太阳方向对齐的连续右手正交光源基底矩阵（+Z 指向太阳，-Z 为光线传播方向）。
 * 采用基于 Y 轴的 Duff 无分支正交基，在整片日照上半球（y ∈ [0, 1]）内 C∞ 连续，
 * 杜绝近天顶太阳方向下的 90° 轴跳变。
 */
export function buildLightBasis(sunDirection, orientation = new Matrix4(), inverse = new Matrix4()) {
  _dir.copy(sunDirection)
  if (_dir.lengthSq() < 1e-12) _dir.set(0.3, 0.85, 0.42)
  _dir.normalize()

  const dx = _dir.x
  const dy = _dir.y
  const dz = _dir.z
  const s = dy >= 0 ? 1 : -1
  const a = -1 / (s + dy)
  const b = dx * dz * a

  // 右手系：right × up = _dir（即局部 +Z 指向太阳）
  _right.set(1 + s * dx * dx * a, -s * dx, b).normalize()
  _up.crossVectors(_dir, _right).normalize()
  _right.crossVectors(_up, _dir).normalize()

  orientation.makeBasis(_right, _up, _dir)
  inverse.copy(orientation).invert()
  return { orientation, inverse, right: _right.clone(), up: _up.clone(), direction: _dir.clone() }
}

/**
 * 计算透视相机子视锥 `[sliceNear, sliceFar]` 在世界空间的外接球。
 * 使用外接球而非紧密 AABB，保证相机旋转时正交盒尺寸恒定（杜绝旋转闪烁）。
 */
export function computeFrustumSliceBoundingSphere(camera, sliceNear, sliceFar, target = new Sphere()) {
  camera.updateMatrixWorld()
  const fovRad = (camera.fov * Math.PI) / 180
  const tanHalfY = Math.tan(fovRad * 0.5)
  const tanHalfX = tanHalfY * Math.max(camera.aspect || 1, 1e-4)

  const nearH = sliceNear * tanHalfY
  const nearW = sliceNear * tanHalfX
  const farH = sliceFar * tanHalfY
  const farW = sliceFar * tanHalfX

  _frustumCorners[0].set(-nearW, -nearH, -sliceNear)
  _frustumCorners[1].set(nearW, -nearH, -sliceNear)
  _frustumCorners[2].set(nearW, nearH, -sliceNear)
  _frustumCorners[3].set(-nearW, nearH, -sliceNear)
  _frustumCorners[4].set(-farW, -farH, -sliceFar)
  _frustumCorners[5].set(farW, -farH, -sliceFar)
  _frustumCorners[6].set(farW, farH, -sliceFar)
  _frustumCorners[7].set(-farW, farH, -sliceFar)

  const sliceLen = sliceFar - sliceNear
  const farDiagSq = farW * farW + farH * farH
  const nearDiagSq = nearW * nearW + nearH * nearH
  let localZ
  let radius
  if (farDiagSq - nearDiagSq >= sliceLen * sliceLen) {
    localZ = -sliceFar
    radius = Math.sqrt(farDiagSq)
  } else {
    const midZ = 0.5 * (sliceNear + sliceFar)
    const offset = (farDiagSq - nearDiagSq) / (2 * sliceLen)
    localZ = -(midZ + offset)
    const dz = sliceFar + localZ
    radius = Math.sqrt(dz * dz + farDiagSq)
  }
  _center.set(0, 0, localZ)
  for (let i = 0; i < 8; i++) {
    const d = _frustumCorners[i].distanceTo(_center)
    if (d > radius) radius = d
  }
  target.center.copy(_center).applyMatrix4(camera.matrixWorld)
  target.radius = radius
  return target
}

/** 计算给定级联索引的子视锥深度切片 `[sliceNear, sliceFar]`，为后续级联保留完整混合重叠带。 */
export function computeCascadeSliceRange(cascadeIndex, csmNear, splits, blendFraction = CASCADE_DEFAULTS.blendFraction) {
  const sliceFar = splits[cascadeIndex]
  if (cascadeIndex <= 0) return { sliceNear: csmNear, sliceFar }
  const prevSplit = splits[cascadeIndex - 1]
  // 前移到上一级联混合带起点之前 4%，确保窄视口边角与 PCF 滤波/normalBias 均稳定落在入场级联内
  const sliceNear = Math.max(csmNear, prevSplit * (1 - blendFraction) * 0.96)
  return { sliceNear, sliceFar }
}

/**
 * 计算任意 Box3 的 8 个角点在光源空间中的包围范围 `[minX, maxX, minY, maxY, minZ, maxZ]`。
 */
export function projectBoxToLightSpace(box, lightInverseMatrix) {
  let minX = Infinity, maxX = -Infinity
  let minY = Infinity, maxY = -Infinity
  let minZ = Infinity, maxZ = -Infinity
  const { min, max } = box
  for (let i = 0; i < 8; i++) {
    _worldCorner.set(
      i & 1 ? max.x : min.x,
      i & 2 ? max.y : min.y,
      i & 4 ? max.z : min.z,
    ).applyMatrix4(lightInverseMatrix)
    if (_worldCorner.x < minX) minX = _worldCorner.x
    if (_worldCorner.x > maxX) maxX = _worldCorner.x
    if (_worldCorner.y < minY) minY = _worldCorner.y
    if (_worldCorner.y > maxY) maxY = _worldCorner.y
    if (_worldCorner.z < minZ) minZ = _worldCorner.z
    if (_worldCorner.z > maxZ) maxZ = _worldCorner.z
  }
  return { minX, maxX, minY, maxY, minZ, maxZ }
}

/**
 * 构建世界坐标 → 局部阴影 UVZ ([0,1]³) 的投影矩阵，完整兼容正向深度与反向深度。
 */
export function computeLightUVZMatrix(shadowCamera, reversedDepth, out = new Matrix4()) {
  shadowCamera._reversedDepth = Boolean(reversedDepth)
  shadowCamera.updateMatrixWorld(true)
  shadowCamera.updateProjectionMatrix()
  _projScreen.multiplyMatrices(shadowCamera.projectionMatrix, shadowCamera.matrixWorldInverse)
  const bias = reversedDepth ? _biasReversed : _biasStandard
  return out.multiplyMatrices(bias, _projScreen)
}

/**
 * 为单个动态 CSM 级联配置正交相机并做光源空间纹素对齐（Texel Snapping）。
 * - XY 范围：由子视锥外接球直径加滤波与偏置安全余量决定，旋转恒定；
 * - 中心与 Z 区间按离散步长量化，保证缓存命中判断与最终投影矩阵完全一致；
 * - Z 上风向扩展覆盖 `worldBounds`，确保高大山体对山谷/桥面的长影不被 near 截断。
 */
export function fitCascadeCamera({
  shadowCamera,
  sphere,
  sunDirection,
  tileSize,
  worldBounds,
  reversedDepth,
  matrixOut = new Matrix4(),
}) {
  const basis = buildLightBasis(sunDirection, _lightOrientation, _lightOrientationInverse)

  // 外接球直径增加 5% 安全余量，覆盖 PCF 滤波边界、normalBias 与纹素量化偏移
  const diameter = Math.max(sphere.radius * 2 * 1.05, 1)
  const halfExtent = diameter * 0.5
  const texelSize = diameter / Math.max(tileSize, 1)

  _center.copy(sphere.center).applyMatrix4(_lightOrientationInverse)
  const snappedX = Math.floor(_center.x / texelSize) * texelSize
  const snappedY = Math.floor(_center.y / texelSize) * texelSize

  // 光源空间 +Z 指向太阳，-Z 为视向：相机放在 maxZ 上风处看向 minZ 下风处
  let lightMaxZ = _center.z + halfExtent
  let lightMinZ = _center.z - halfExtent
  if (worldBounds && !worldBounds.isEmpty()) {
    const sceneLight = projectBoxToLightSpace(worldBounds, _lightOrientationInverse)
    lightMaxZ = Math.max(lightMaxZ, sceneLight.maxZ)
    lightMinZ = Math.min(lightMinZ, Math.max(sceneLight.minZ, _center.z - halfExtent * 3))
  }
  const zStep = Math.max(texelSize * 2, 0.25)
  const zMargin = Math.max((lightMaxZ - lightMinZ) * 0.05, 5)
  const quantizedMaxZ = Math.ceil((lightMaxZ + zMargin) / zStep) * zStep
  const quantizedMinZ = Math.floor((lightMinZ - zMargin) / zStep) * zStep
  const depthSpan = Math.max(quantizedMaxZ - quantizedMinZ, CASCADE_DEFAULTS.minDepthExtent)
  const near = Math.max(zMargin * 0.25, 0.5)
  const far = depthSpan + near

  _camPos.set(snappedX, snappedY, quantizedMaxZ).applyMatrix4(_lightOrientation)
  _camTarget.set(snappedX, snappedY, quantizedMinZ).applyMatrix4(_lightOrientation)

  shadowCamera.left = -halfExtent
  shadowCamera.right = halfExtent
  shadowCamera.top = halfExtent
  shadowCamera.bottom = -halfExtent
  shadowCamera.near = near
  shadowCamera.far = far
  shadowCamera.position.copy(_camPos)
  shadowCamera.up.copy(basis.up)
  shadowCamera.lookAt(_camTarget)

  const matrix = computeLightUVZMatrix(shadowCamera, reversedDepth, matrixOut)
  return {
    matrix,
    texelSize,
    halfExtent,
    near,
    far,
    depthSpan: far - near,
    snappedCenterLight: [snappedX, snappedY, quantizedMaxZ],
    quantizedZRange: [quantizedMinZ, quantizedMaxZ],
  }
}

/**
 * 为全域静态 Far Shadow（或小场景单级紧密阴影）按完整 `worldBounds` 拟合正交相机。
 * 相机完全只由 `worldBounds` 与 `sunDirection` 决定，不随主相机移动，天然零闪烁且支持静态缓存。
 */
export function fitBoundsCamera({
  shadowCamera,
  worldBounds,
  sunDirection,
  tileSize,
  reversedDepth,
  marginRatio = CASCADE_DEFAULTS.farMarginRatio,
  matrixOut = new Matrix4(),
}) {
  const basis = buildLightBasis(sunDirection, _lightOrientation, _lightOrientationInverse)
  const lightBox = projectBoxToLightSpace(worldBounds, _lightOrientationInverse)
  const spanX = Math.max(lightBox.maxX - lightBox.minX, 1)
  const spanY = Math.max(lightBox.maxY - lightBox.minY, 1)
  const spanZ = Math.max(lightBox.maxZ - lightBox.minZ, 1)
  const halfExtent = Math.max(spanX, spanY) * 0.5 * (1 + marginRatio)
  const texelSize = (halfExtent * 2) / Math.max(tileSize, 1)

  const cx = Math.floor(((lightBox.minX + lightBox.maxX) * 0.5) / texelSize) * texelSize
  const cy = Math.floor(((lightBox.minY + lightBox.maxY) * 0.5) / texelSize) * texelSize
  const zPad = Math.max(spanZ * 0.08, 4)
  const camLightZ = lightBox.maxZ + zPad
  const depthSpan = Math.max(camLightZ - (lightBox.minZ - zPad), CASCADE_DEFAULTS.minDepthExtent)
  const near = Math.max(zPad * 0.25, 0.5)
  const far = depthSpan + near

  _camPos.set(cx, cy, camLightZ).applyMatrix4(_lightOrientation)
  _camTarget.set(cx, cy, lightBox.minZ).applyMatrix4(_lightOrientation)

  shadowCamera.left = -halfExtent
  shadowCamera.right = halfExtent
  shadowCamera.top = halfExtent
  shadowCamera.bottom = -halfExtent
  shadowCamera.near = near
  shadowCamera.far = far
  shadowCamera.position.copy(_camPos)
  shadowCamera.up.copy(basis.up)
  shadowCamera.lookAt(_camTarget)

  const matrix = computeLightUVZMatrix(shadowCamera, reversedDepth, matrixOut)
  return {
    matrix,
    texelSize,
    halfExtent,
    near,
    far,
    depthSpan: far - near,
  }
}

/**
 * 按当前级联的纹素尺寸和深度跨度计算自适应 depthBias 与 normalBias：
 * - `normalBias` 与 `texelSize` 成正比并设世界空间上限，避免远景大范围下过度漂移；
 * - `depthBias` 按世界空间偏移上限换算到归一化深度，并随 `reversedDepth` 翻转符号，
 *   防止超大深度跨度下出现数米级等效深度偏置。
 */
export function computeCascadeBias({
  texelSize,
  depthSpan,
  baseBias = -0.0005,
  baseNormalBias = 0.05,
  reversedDepth = false,
  isFar = false,
}) {
  const safeDepthSpan = Math.max(depthSpan, 1)
  const maxNormal = isFar ? 4.5 : 2.0
  const normalScale = isFar ? 1.1 : 1.45
  const minNormal = Math.min(Math.abs(baseNormalBias), texelSize * 2)
  const normalBias = Math.min(maxNormal, Math.max(texelSize * normalScale, minNormal, 0.015))

  // 先在世界空间计算并封顶 depthBias，再换算到归一化深度，防止 20km～150km 跨度下归一化下限反向突破世界空间上限
  const worldBiasCap = isFar ? Math.min(texelSize * 0.45, 2.0) : Math.min(texelSize * 0.35, 0.5)
  const depth24MinWorld = safeDepthSpan * (2 / 16777215)
  const worldBiasFromPreset = Math.abs(baseBias) * 0.25 * Math.min(safeDepthSpan, 1200)
  const worldBias = Math.min(
    worldBiasCap,
    Math.max(texelSize * 0.12, worldBiasFromPreset, depth24MinWorld, 0.005),
  )
  const normalizedMagnitude = Math.min(worldBias / safeDepthSpan, isFar ? 0.0012 : 0.001)
  const signedBias = reversedDepth ? normalizedMagnitude : -normalizedMagnitude
  return { depthBias: signedBias, normalBias }
}

/** 生成用于判断静态 Far Shadow 是否需要重烘的紧凑指纹（太阳方向 + 区域边界）。 */
export function computeFarCacheKey(worldBounds, sunDirection) {
  if (!worldBounds || worldBounds.isEmpty() || !sunDirection) return ''
  const q = (v, step) => Math.round(v / step)
  const { min, max } = worldBounds
  return [
    q(min.x, 0.5), q(min.y, 0.5), q(min.z, 0.5),
    q(max.x, 0.5), q(max.y, 0.5), q(max.z, 0.5),
    q(sunDirection.x, 0.002), q(sunDirection.y, 0.002), q(sunDirection.z, 0.002),
  ].join('|')
}

export function createShadowCamera() {
  return new OrthographicCamera(-1, 1, 1, -1, 0.5, 100)
}
