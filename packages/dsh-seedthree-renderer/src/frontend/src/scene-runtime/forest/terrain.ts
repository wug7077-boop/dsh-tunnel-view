/**
 * 地形高度采样（迁移自 testtree/src/world/terrain.js 的 createTerrainHeightSampler，TS 化）。
 * 把地形三角形投影到 XZ 网格，之后用重心坐标直接插值 Y——
 * 相比每次 Raycaster 遍历整张网格，高密度森林采样只检查当前格的少量三角形。
 * 孪生台 L0 的树/草/灌木贴地的统一高度来源。
 *
 * 空间索引结构：采用 TypedArray 开放寻址空间哈希表 + CSR 扁平连续数组（零 JS 对象/字符串键），
 * 相比 Map<string, Triangle[]> 在 30 万面以上大地形中大幅降低堆内存与 GC 停顿，
 * 构建与采样热路径均零临时对象分配。
 *
 * 实时采样语义：网格只登记三角形「顶点索引」，heightAt 调用时实时从
 * position attribute 读当前坐标再插值——而非构建时快照坐标。L0 地形弯曲（applyBend）
 * 直接改 geometry.position（needsUpdate → version++），快照版采样器会永远停留在旧表面，
 * 树/草/地被悬浮在弧面之上；实时版每次采样都返回「当前几何」的表面高度，弯曲应用、
 * 曲率调整、关闭恢复全部即时贴合（配合 Streamer 的 terrainVersion 重放，已放置实例同步更新）。
 * cell 归属按 X/Z 划分，弯曲只动 Y → 网格映射稳定，无需重建。
 *
 * 表面法线采样（SeedThree 岩石贴坡）：同样的网格做「表面点 + 法线」采样。
 * 水平面走重心插值（与 heightAt 一致），**退化三角形（XZ 投影面积≈0，即近垂直/垂直面）
 * 改走「点到三角形最近点」投影**——岩石需要贴附峭壁/护坡/隧道洞脸等近垂直几何，
 * 纯 XZ 插值在这些面上会丢失（denominator<epsilon 被跳过 → null → 石头沉底 y≈0）。
 */
import * as THREE from 'three'

/** 高度采样函数：返回 (x, z) 处地形高度；山体外/未命中返回 null */
export type HeightAt = (x: number, z: number) => number | null

/** 表面采样结果：世界表面点坐标 + 世界法线（y 分量 ≥0，朝上朝向；供岩石贴坡姿态对齐） */
export interface SurfaceSample {
  x: number
  y: number
  z: number
  nx: number
  ny: number
  nz: number
}

/**
 * 表面点 + 法线采样函数：返回 (x, z) 处最近的表面点（世界坐标）与该点法线；
 * 完全未命中（cell 无候选三角形，山体外）返回 null。
 */
export type SurfaceAt = (x: number, z: number) => SurfaceSample | null

/** 地形世界包围盒范围（X/Z 跨度，用于种树区域自适应推导） */
export interface TerrainExtent {
  minX: number
  maxX: number
  minZ: number
  maxZ: number
}

/**
 * 测量地形 mesh 的世界包围盒（X/Z 平面）：
 * 树只长在地形上（heightAt null 跳过），「种树区域边长 size」的物理正确值 = 地形范围。
 * ForestRenderer 在 config.size<=0（面板填 0 = 自适应）时用它推导 size，
 * 避免手动猜数导致远环外圈无地块（size/2 < farRadius 时环带空洞）。
 * @returns null = 无几何/无有效顶点（调用方回退 config.size）
 */
export function measureTerrainExtent(mesh: THREE.Mesh): TerrainExtent | null {
  mesh.updateWorldMatrix(true, false)
  const position = mesh.geometry.getAttribute('position')
  if (!position || position.count === 0) return null
  const v = new THREE.Vector3()
  let minX = Infinity
  let maxX = -Infinity
  let minZ = Infinity
  let maxZ = -Infinity
  for (const matrix of terrainWorldMatrices(mesh)) {
    for (let i = 0; i < position.count; i++) {
      v.fromBufferAttribute(position, i).applyMatrix4(matrix)
      if (v.x < minX) minX = v.x
      if (v.x > maxX) maxX = v.x
      if (v.z < minZ) minZ = v.z
      if (v.z > maxZ) maxZ = v.z
    }
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minZ)) return null
  return { minX, maxX, minZ, maxZ }
}

/** 由地形范围推导种树区域边长：取 X/Z 跨度较大者 × 余量系数（避免网格边界恰好切在树点上） */
export function adaptiveForestSize(extent: TerrainExtent, margin = 1.05): number {
  const spanX = extent.maxX - extent.minX
  const spanZ = extent.maxZ - extent.minZ
  const span = Math.max(spanX, spanZ)
  return Math.max(1, Math.ceil(span * margin))
}

/**
 * 高程过滤包装：只保留「高程严格大于 minAltitude」的表面高度，否则返回 null——
 * 与「山体外未命中（null）跳过」完全同语义，树/树图/草/灌木/岩石统一在该高程以上出现，
 * 无需各消费点单独判断。
 * @param minAltitude 最小高程（m）；缺省/undefined/null/非有限值 = 不限制（原样返回，零开销）
 */
export function filterHeightByAltitude(heightAt: HeightAt, minAltitude?: number | null): HeightAt {
  if (minAltitude === undefined || minAltitude === null || !Number.isFinite(minAltitude)) {
    return heightAt
  }
  return (x: number, z: number): number | null => {
    const y = heightAt(x, z)
    return y !== null && y > minAltitude ? y : null
  }
}

/**
 * 扁平紧凑三角形空间哈希网格（TypedArray 开放寻址 + CSR 连续索引）：
 * heightAt / surfaceAt 统一从它采样（构建一次，两者复用），全路径零 JS 对象与字符串键。
 */
/** 有符号 Int32 安全单元范围（留出 1 位余量，防止 cellX++ 溢出翻转） */
const MAX_SAFE_CELL = 0x3fffffff
const MIN_SAFE_CELL = -0x40000000
/** 开放寻址哈希表最大容量（2^28，规避有符号左移翻转） */
const MAX_HASH_CAP = 1 << 28
/** CSR 偏移上限（slotStart 为 Int32Array，合法下标 ≤ 2^31 - 1） */
const MAX_CSR_REFS = 0x7fffffff

interface TriangleGrid {
  mesh: THREE.Mesh
  cellSize: number
  invCellSize: number
  /** 局部网格原点（世界 XZ），确保大坐标平移（如跨越 2^31 单元）不触发 Int32 截断翻转 */
  originX: number
  originZ: number
  worldMatrix: THREE.Matrix4
  instanceVersion: number
  instanceCount: number
  /** 所有实例的 4×4 世界矩阵按列主序平铺（长度 = matricesCount × 16） */
  matrices: Float64Array
  /** 三角形顶点下标平铺（长度 = triangleCount × 3：[ia, ib, ic, ...]） */
  triVerts: Uint32Array
  /** 开放寻址哈希表掩码（capacity - 1，capacity 恒为 2 的幂） */
  tableMask: number
  slotX: Int32Array
  slotZ: Int32Array
  /** -1 表示空槽位；>= 0 表示该格在 entryTri 中的起始下标 */
  slotStart: Int32Array
  slotEnd: Uint32Array
  /** CSR 连续索引：存 triIndex * 3，直接寻址 triVerts */
  entryTri: Uint32Array
  /** 多实例时存 instanceIndex * 16，直接寻址 matrices；单实例时为 null */
  entryMatOffset: Uint32Array | null
}

export function terrainWorldMatrices(mesh: Pick<THREE.Mesh, 'matrixWorld'>): THREE.Matrix4[] {
  const instanced = mesh as THREE.InstancedMesh
  if (!instanced.isInstancedMesh) return [mesh.matrixWorld.clone()]
  const matrices: THREE.Matrix4[] = []
  for (let i = 0; i < instanced.count; i++) {
    const matrix = new THREE.Matrix4()
    instanced.getMatrixAt(i, matrix)
    matrices.push(matrix.premultiply(mesh.matrixWorld))
  }
  return matrices
}

/** 补员/摆放更新使 XZ 分格失效；采样函数保持身份，按需重建投影索引。 */
function currentTriangleGrid(t: TriangleGrid): TriangleGrid {
  const instanced = t.mesh as THREE.InstancedMesh
  const version = instanced.isInstancedMesh ? instanced.instanceMatrix.version : -1
  const count = instanced.isInstancedMesh ? instanced.count : 1
  if (
    version !== t.instanceVersion ||
    count !== t.instanceCount ||
    !t.worldMatrix.equals(t.mesh.matrixWorld)
  ) {
    Object.assign(t, buildTriangleGrid(t.mesh, t.cellSize))
  }
  return t
}

function nextPow2(n: number): number {
  let p = 1
  while (p < n && p < MAX_HASH_CAP) p *= 2
  return p
}

function hashCell(cx: number, cz: number, mask: number): number {
  return ((Math.imul(cx, 73856093) ^ Math.imul(cz, 19349663)) >>> 0) & mask
}

function lookupSlot(grid: TriangleGrid, cx: number, cz: number): number {
  const { tableMask, slotX, slotZ, slotStart } = grid
  let slot = hashCell(cx, cz, tableMask)
  while (true) {
    const start = slotStart[slot]
    if (start === -1) return -1
    if (slotX[slot] === cx && slotZ[slot] === cz) return slot
    slot = (slot + 1) & tableMask
  }
}

/** 将 position attribute 的顶点 i 按平铺列主序矩阵变换写入 out（语义等同 fromBufferAttribute + applyMatrix4）。 */
function readWorldVertex(
  position: THREE.BufferAttribute | THREE.InterleavedBufferAttribute,
  vertexIndex: number,
  matrices: Float64Array,
  matOffset: number,
  out: THREE.Vector3,
): void {
  const px = position.getX(vertexIndex)
  const py = position.getY(vertexIndex)
  const pz = position.getZ(vertexIndex)
  const w = 1 / (matrices[matOffset + 3] * px + matrices[matOffset + 7] * py + matrices[matOffset + 11] * pz + matrices[matOffset + 15])
  out.x = (matrices[matOffset] * px + matrices[matOffset + 4] * py + matrices[matOffset + 8] * pz + matrices[matOffset + 12]) * w
  out.y = (matrices[matOffset + 1] * px + matrices[matOffset + 5] * py + matrices[matOffset + 9] * pz + matrices[matOffset + 13]) * w
  out.z = (matrices[matOffset + 2] * px + matrices[matOffset + 6] * py + matrices[matOffset + 10] * pz + matrices[matOffset + 14]) * w
}

/**
 * 从地形 mesh 登记三角形到 XZ 投影网格（heightAt / surfaceAt 共享底层）。
 * 两遍紧凑 CSR 构建：
 *   Pass 1 — 按实例批量变换顶点 XZ（每个顶点只算一次），统计每个 cell 的三角形数；
 *   Prefix — 一次前缀和分配精确 CSR 区间；
 *   Pass 2 — 将 (triVertOffset, matOffset) 填入连续 TypedArray。
 */
function buildTriangleGrid(mesh: THREE.Mesh, cellSize: number): TriangleGrid {
  if (!(cellSize > 0)) throw new Error('terrain cellSize must be positive')
  mesh.updateWorldMatrix(true, false)
  const position = mesh.geometry.getAttribute('position')
  const index = mesh.geometry.index
  if (!position) throw new Error('terrain geometry has no position attribute')

  const instanced = mesh as THREE.InstancedMesh
  const worldMatrices = terrainWorldMatrices(mesh)
  const instCount = worldMatrices.length
  const triangleCount = Math.floor((index ? index.count : position.count) / 3)
  const invCellSize = 1 / cellSize

  const flatMatrices = new Float64Array(instCount * 16)
  for (let i = 0; i < instCount; i++) {
    flatMatrices.set(worldMatrices[i].elements, i * 16)
  }

  if (triangleCount === 0 || instCount === 0) {
    return {
      mesh,
      cellSize,
      invCellSize,
      originX: 0,
      originZ: 0,
      worldMatrix: mesh.matrixWorld.clone(),
      instanceVersion: instanced.isInstancedMesh ? instanced.instanceMatrix.version : -1,
      instanceCount: instanced.isInstancedMesh ? instanced.count : 1,
      matrices: flatMatrices,
      triVerts: new Uint32Array(0),
      tableMask: 0,
      slotX: new Int32Array(1),
      slotZ: new Int32Array(1),
      slotStart: new Int32Array(1).fill(-1),
      slotEnd: new Uint32Array(1),
      entryTri: new Uint32Array(0),
      entryMatOffset: null,
    }
  }

  // 顶点索引只读取一次，供 Pass 1/Pass 2 与后续实时采样共同复用。
  const triVerts = new Uint32Array(triangleCount * 3)
  if (index) {
    for (let k = 0; k < triVerts.length; k++) triVerts[k] = index.getX(k)
  } else {
    for (let k = 0; k < triVerts.length; k++) triVerts[k] = k
  }

  const totalTris = triangleCount * instCount
  const bounds = new Int32Array(totalTris * 4)
  const validTri = new Uint8Array(totalTris)

  const vertexCount = position.count
  const worldX = new Float64Array(vertexCount)
  const worldZ = new Float64Array(vertexCount)

  // 动态开放寻址计数表（负载因子严格 ≤ 0.5；slotCount === 0 表示空槽位）。
  let cap = nextPow2(Math.max(64, Math.min(totalTris, 16384)))
  let mask = cap - 1
  let slotX = new Int32Array(cap)
  let slotZ = new Int32Array(cap)
  let slotCount = new Uint32Array(cap)
  let occupied = 0
  let totalRefs = 0

  function growTable() {
    if (cap >= MAX_HASH_CAP) {
      throw new RangeError('terrain spatial hash capacity exceeded')
    }
    const nextCap = cap * 2
    const nextMask = nextCap - 1
    const nextX = new Int32Array(nextCap)
    const nextZ = new Int32Array(nextCap)
    const nextCount = new Uint32Array(nextCap)
    for (let s = 0; s < cap; s++) {
      const c = slotCount[s]
      if (c === 0) continue
      const cx = slotX[s]
      const cz = slotZ[s]
      let dst = hashCell(cx, cz, nextMask)
      while (nextCount[dst] !== 0) dst = (dst + 1) & nextMask
      nextX[dst] = cx
      nextZ[dst] = cz
      nextCount[dst] = c
    }
    cap = nextCap
    mask = nextMask
    slotX = nextX
    slotZ = nextZ
    slotCount = nextCount
  }

  let originX = 0
  let originZ = 0
  let hasOrigin = false

  // Pass 1：每个顶点按实例仅变换一次 XZ，并统计所有 cell 的三角形引用次数。
  for (let instIdx = 0; instIdx < instCount; instIdx++) {
    const mo = instIdx * 16
    const m0 = flatMatrices[mo], m4 = flatMatrices[mo + 4], m8 = flatMatrices[mo + 8], m12 = flatMatrices[mo + 12]
    const m2 = flatMatrices[mo + 2], m6 = flatMatrices[mo + 6], m10 = flatMatrices[mo + 10], m14 = flatMatrices[mo + 14]
    const m3 = flatMatrices[mo + 3], m7 = flatMatrices[mo + 7], m11 = flatMatrices[mo + 11], m15 = flatMatrices[mo + 15]
    const isAffine = m3 === 0 && m7 === 0 && m11 === 0 && m15 === 1

    if (isAffine) {
      for (let i = 0; i < vertexCount; i++) {
        const px = position.getX(i)
        const py = position.getY(i)
        const pz = position.getZ(i)
        const wx = m0 * px + m4 * py + m8 * pz + m12
        const wz = m2 * px + m6 * py + m10 * pz + m14
        worldX[i] = wx
        worldZ[i] = wz
        if (!hasOrigin && Number.isFinite(wx) && Number.isFinite(wz)) {
          originX = Math.floor(wx * invCellSize) * cellSize
          originZ = Math.floor(wz * invCellSize) * cellSize
          hasOrigin = true
        }
      }
    } else {
      for (let i = 0; i < vertexCount; i++) {
        const px = position.getX(i)
        const py = position.getY(i)
        const pz = position.getZ(i)
        const invW = 1 / (m3 * px + m7 * py + m11 * pz + m15)
        const wx = (m0 * px + m4 * py + m8 * pz + m12) * invW
        const wz = (m2 * px + m6 * py + m10 * pz + m14) * invW
        worldX[i] = wx
        worldZ[i] = wz
        if (!hasOrigin && Number.isFinite(wx) && Number.isFinite(wz)) {
          originX = Math.floor(wx * invCellSize) * cellSize
          originZ = Math.floor(wz * invCellSize) * cellSize
          hasOrigin = true
        }
      }
    }

    const triBase = instIdx * triangleCount
    for (let t = 0; t < triangleCount; t++) {
      const t3 = t * 3
      const ia = triVerts[t3]
      const ib = triVerts[t3 + 1]
      const ic = triVerts[t3 + 2]
      const ax = worldX[ia], bx = worldX[ib], cxv = worldX[ic]
      const az = worldZ[ia], bz = worldZ[ib], czv = worldZ[ic]

      const minX = ax < bx ? (ax < cxv ? ax : cxv) : (bx < cxv ? bx : cxv)
      const maxX = ax > bx ? (ax > cxv ? ax : cxv) : (bx > cxv ? bx : cxv)
      const minZ = az < bz ? (az < czv ? az : czv) : (bz < czv ? bz : czv)
      const maxZ = az > bz ? (az > czv ? az : czv) : (bz > czv ? bz : czv)

      const minCX = Math.floor((minX - originX) * invCellSize)
      const maxCX = Math.floor((maxX - originX) * invCellSize)
      const minCZ = Math.floor((minZ - originZ) * invCellSize)
      const maxCZ = Math.floor((maxZ - originZ) * invCellSize)
      if (
        !Number.isFinite(minCX) || !Number.isFinite(maxCX) || !Number.isFinite(minCZ) || !Number.isFinite(maxCZ) ||
        minCX < MIN_SAFE_CELL || maxCX > MAX_SAFE_CELL || minCZ < MIN_SAFE_CELL || maxCZ > MAX_SAFE_CELL
      ) {
        continue
      }
      const g = triBase + t
      const g4 = g * 4
      const minCXi = minCX | 0
      const maxCXi = maxCX | 0
      const minCZi = minCZ | 0
      const maxCZi = maxCZ | 0
      bounds[g4] = minCXi
      bounds[g4 + 1] = maxCXi
      bounds[g4 + 2] = minCZi
      bounds[g4 + 3] = maxCZi
      validTri[g] = 1

      for (let cellX = minCXi; cellX <= maxCXi; cellX++) {
        for (let cellZ = minCZi; cellZ <= maxCZi; cellZ++) {
          let slot = hashCell(cellX, cellZ, mask)
          while (true) {
            const count = slotCount[slot]
            if (count === 0) {
              slotX[slot] = cellX
              slotZ[slot] = cellZ
              slotCount[slot] = 1
              occupied++
              if (occupied * 2 >= cap) growTable()
              break
            }
            if (slotX[slot] === cellX && slotZ[slot] === cellZ) {
              slotCount[slot] = count + 1
              break
            }
            slot = (slot + 1) & mask
          }
          totalRefs++
          if (totalRefs > MAX_CSR_REFS) {
            throw new RangeError('terrain spatial CSR reference count exceeded Int32 limit')
          }
        }
      }
    }
  }

  // Prefix sum：构建 CSR 区间 [slotStart[s], slotEnd[s])。
  const slotStart = new Int32Array(cap).fill(-1)
  const slotEnd = new Uint32Array(cap)
  const writeCursor = new Uint32Array(cap)
  let offset = 0
  for (let s = 0; s < cap; s++) {
    const count = slotCount[s]
    if (count === 0) continue
    slotStart[s] = offset
    writeCursor[s] = offset
    offset += count
    slotEnd[s] = offset
  }

  // Pass 2：写入连续 CSR 索引表。
  const entryTri = new Uint32Array(totalRefs)
  const entryMatOffset = instCount > 1 ? new Uint32Array(totalRefs) : null
  for (let instIdx = 0; instIdx < instCount; instIdx++) {
    const triBase = instIdx * triangleCount
    const matOffset = instIdx * 16
    for (let t = 0; t < triangleCount; t++) {
      const g = triBase + t
      if (!validTri[g]) continue
      const g4 = g * 4
      const minCXi = bounds[g4]
      const maxCXi = bounds[g4 + 1]
      const minCZi = bounds[g4 + 2]
      const maxCZi = bounds[g4 + 3]
      const t3 = t * 3
      for (let cellX = minCXi; cellX <= maxCXi; cellX++) {
        for (let cellZ = minCZi; cellZ <= maxCZi; cellZ++) {
          let slot = hashCell(cellX, cellZ, mask)
          while (slotX[slot] !== cellX || slotZ[slot] !== cellZ || slotStart[slot] === -1) {
            slot = (slot + 1) & mask
          }
          const dst = writeCursor[slot]++
          entryTri[dst] = t3
          if (entryMatOffset) entryMatOffset[dst] = matOffset
        }
      }
    }
  }

  return {
    mesh,
    cellSize,
    invCellSize,
    originX,
    originZ,
    worldMatrix: mesh.matrixWorld.clone(),
    instanceVersion: instanced.isInstancedMesh ? instanced.instanceMatrix.version : -1,
    instanceCount: instanced.isInstancedMesh ? instanced.count : 1,
    matrices: flatMatrices,
    triVerts,
    tableMask: mask,
    slotX,
    slotZ,
    slotStart,
    slotEnd,
    entryTri,
    entryMatOffset,
  }
}

/** 同一覆盖面的高度与法线查询共享索引，在实例移动后也只重建一次。 */
export function createTerrainSamplers(mesh: THREE.Mesh, cellSize = 50, deform?: (p: THREE.Vector3) => void) {
  const grid = buildTriangleGrid(mesh, cellSize)
  return { heightAt: heightSampler(grid, deform), surfaceAt: surfaceSampler(grid, deform) }
}

/**
 * 从地形 mesh 构建高度采样函数
 * @param mesh 地形网格（世界矩阵就绪）
 * @param cellSize 投影网格边长（m），越小精度越高、构建越慢；默认 50
 */
export function createTerrainHeightSampler(mesh: THREE.Mesh, cellSize = 50, deform?: (p: THREE.Vector3) => void): HeightAt {
  return heightSampler(buildTriangleGrid(mesh, cellSize), deform)
}

function heightSampler(t: TriangleGrid, deform?: (p: THREE.Vector3) => void): HeightAt {
  const m = t.mesh

  // 采样期复用的世界坐标临时量（非重入热路径零分配；若 deform 回调重入则自动隔离）
  const sharedA = new THREE.Vector3()
  const sharedB = new THREE.Vector3()
  const sharedC = new THREE.Vector3()
  let activeCalls = 0

  return function heightAt(x: number, z: number): number | null {
    // TerrainBendGeometrySession 首次弯曲会将 mesh.geometry 换成写时复制副本；
    // 采样必须取当前 attribute，不能闭包持有弯曲前源 geometry 的 position。
    const position = m.geometry.getAttribute('position')
    if (!position) return null
    const grid = currentTriangleGrid(t)
    const rawCX = Math.floor((x - grid.originX) * grid.invCellSize)
    const rawCZ = Math.floor((z - grid.originZ) * grid.invCellSize)
    if (
      !Number.isFinite(rawCX) || !Number.isFinite(rawCZ) ||
      rawCX < MIN_SAFE_CELL || rawCX > MAX_SAFE_CELL ||
      rawCZ < MIN_SAFE_CELL || rawCZ > MAX_SAFE_CELL
    ) {
      return null
    }
    const slot = lookupSlot(grid, rawCX | 0, rawCZ | 0)
    if (slot === -1) return null

    const reentrant = activeCalls > 0
    const wa = reentrant ? new THREE.Vector3() : sharedA
    const wb = reentrant ? new THREE.Vector3() : sharedB
    const wc = reentrant ? new THREE.Vector3() : sharedC
    activeCalls++
    try {
      const start = grid.slotStart[slot]
      const end = grid.slotEnd[slot]
      const { triVerts, entryTri, entryMatOffset, matrices } = grid
      const epsilon = 1e-7
      let highest: number | null = null

      for (let p = start; p < end; p++) {
        const t3 = entryTri[p]
        const matOffset = entryMatOffset ? entryMatOffset[p] : 0
        readWorldVertex(position, triVerts[t3], matrices, matOffset, wa)
        readWorldVertex(position, triVerts[t3 + 1], matrices, matOffset, wb)
        readWorldVertex(position, triVerts[t3 + 2], matrices, matOffset, wc)
        if (deform) {
          deform(wa)
          deform(wb)
          deform(wc)
        }
        const ax = wa.x, ay = wa.y, az = wa.z
        const bx = wb.x, by = wb.y, bz = wb.z
        const cxv = wc.x, cy = wc.y, czv = wc.z
        const denominator = (bz - czv) * (ax - cxv) + (cxv - bx) * (az - czv)
        if (Math.abs(denominator) < epsilon) continue
        const weightA = ((bz - czv) * (x - cxv) + (cxv - bx) * (z - czv)) / denominator
        const weightB = ((czv - az) * (x - cxv) + (ax - cxv) * (z - czv)) / denominator
        const weightC = 1 - weightA - weightB
        if (weightA < -epsilon || weightB < -epsilon || weightC < -epsilon) continue
        const y = weightA * ay + weightB * by + weightC * cy
        if (highest === null || y > highest) highest = y
      }
      return highest
    } finally {
      activeCalls--
    }
  }
}

/** 三角形世界法线（右手叉积，规格化，y 分量恒 ≥0 —— 朝上朝向；供贴坡姿态对齐） */
function triangleNormal(
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  cx: number,
  cy: number,
  cz: number,
): { nx: number; ny: number; nz: number } | null {
  const e1x = bx - ax,
    e1y = by - ay,
    e1z = bz - az
  const e2x = cx - ax,
    e2y = cy - ay,
    e2z = cz - az
  let nx = e1y * e2z - e1z * e2y
  let ny = e1z * e2x - e1x * e2z
  let nz = e1x * e2y - e1y * e2x
  const len = Math.hypot(nx, ny, nz)
  if (len === 0) return null
  nx /= len
  ny /= len
  nz /= len
  if (ny < 0) {
    nx = -nx
    ny = -ny
    nz = -nz
  }
  return { nx, ny, nz }
}

/** 点到三角形最近点（Real-Time Collision Detection, Ericson ClosestPtPointTriangle；纯标量局部运算，零分配且天然可重入） */
function closestPointOnTriangleInto(
  p: THREE.Vector3,
  a: THREE.Vector3,
  b: THREE.Vector3,
  c: THREE.Vector3,
  out: THREE.Vector3,
): THREE.Vector3 {
  const abx = b.x - a.x, aby = b.y - a.y, abz = b.z - a.z
  const acx = c.x - a.x, acy = c.y - a.y, acz = c.z - a.z
  const apx = p.x - a.x, apy = p.y - a.y, apz = p.z - a.z
  const d1 = abx * apx + aby * apy + abz * apz
  const d2 = acx * apx + acy * apy + acz * apz
  if (d1 <= 0 && d2 <= 0) return out.copy(a)

  const bpx = p.x - b.x, bpy = p.y - b.y, bpz = p.z - b.z
  const d3 = abx * bpx + aby * bpy + abz * bpz
  const d4 = acx * bpx + acy * bpy + acz * bpz
  if (d3 >= 0 && d4 <= d3) return out.copy(b)

  const vc = d1 * d4 - d3 * d2
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const v = d1 / (d1 - d3)
    return out.set(a.x + abx * v, a.y + aby * v, a.z + abz * v)
  }

  const cpx = p.x - c.x, cpy = p.y - c.y, cpz = p.z - c.z
  const d5 = abx * cpx + aby * cpy + abz * cpz
  const d6 = acx * cpx + acy * cpy + acz * cpz
  if (d6 >= 0 && d5 <= d6) return out.copy(c)

  const vb = d5 * d2 - d1 * d6
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const w = d2 / (d2 - d6)
    return out.set(a.x + acx * w, a.y + acy * w, a.z + acz * w)
  }

  const va = d3 * d6 - d5 * d4
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const w = (d4 - d3) / (d4 - d3 + (d5 - d6))
    return out.set(b.x + (c.x - b.x) * w, b.y + (c.y - b.y) * w, b.z + (c.z - b.z) * w)
  }

  const denom = 1 / (va + vb + vc)
  const v = vb * denom
  const w = vc * denom
  return out.set(a.x + abx * v + acx * w, a.y + aby * v + acy * w, a.z + abz * v + acz * w)
}

/**
 * 从地形 mesh 构建「表面点 + 法线」采样函数。
 * 水平面走与 heightAt 相同的重心插值；**退化三角形（XZ 投影面积≈0，近垂直/垂直面）
 * 改走点到三角形最近点投影**——返回世界表面点 + 世界法线（y 分量 ≥0）。
 * @param mesh 地形网格（世界矩阵就绪）
 * @param cellSize 投影网格边长（m），越小精度越高、构建越慢；默认 50
 */
export function createTerrainSurfaceSampler(mesh: THREE.Mesh, cellSize = 50, deform?: (p: THREE.Vector3) => void): SurfaceAt {
  return surfaceSampler(buildTriangleGrid(mesh, cellSize), deform)
}

function surfaceSampler(t: TriangleGrid, deform?: (p: THREE.Vector3) => void): SurfaceAt {
  const m = t.mesh

  const sharedA = new THREE.Vector3()
  const sharedB = new THREE.Vector3()
  const sharedC = new THREE.Vector3()
  const sharedProbe = new THREE.Vector3()
  const sharedClosest = new THREE.Vector3()
  let activeCalls = 0

  return function surfaceAt(x: number, z: number): SurfaceSample | null {
    const position = m.geometry.getAttribute('position')
    if (!position) return null
    const grid = currentTriangleGrid(t)
    const rawCX = Math.floor((x - grid.originX) * grid.invCellSize)
    const rawCZ = Math.floor((z - grid.originZ) * grid.invCellSize)
    if (
      !Number.isFinite(rawCX) || !Number.isFinite(rawCZ) ||
      rawCX < MIN_SAFE_CELL || rawCX > MAX_SAFE_CELL ||
      rawCZ < MIN_SAFE_CELL || rawCZ > MAX_SAFE_CELL
    ) {
      return null
    }
    const slot = lookupSlot(grid, rawCX | 0, rawCZ | 0)
    if (slot === -1) return null

    const reentrant = activeCalls > 0
    const wa = reentrant ? new THREE.Vector3() : sharedA
    const wb = reentrant ? new THREE.Vector3() : sharedB
    const wc = reentrant ? new THREE.Vector3() : sharedC
    const probe = reentrant ? new THREE.Vector3() : sharedProbe
    const closest = reentrant ? new THREE.Vector3() : sharedClosest
    activeCalls++
    try {
      const start = grid.slotStart[slot]
      const end = grid.slotEnd[slot]
      const { triVerts, entryTri, entryMatOffset, matrices } = grid
      const epsilon = 1e-7

      // 1) 平面 pass：重心插值（水平/缓坡面）。同一 XZ 上有顶/底面时取最高
      //    表面，避免封闭地形的 y=0 底板因索引在前而被 SeedThree 当作地表。
      let highest: SurfaceSample | null = null
      for (let p = start; p < end; p++) {
        const t3 = entryTri[p]
        const matOffset = entryMatOffset ? entryMatOffset[p] : 0
        readWorldVertex(position, triVerts[t3], matrices, matOffset, wa)
        readWorldVertex(position, triVerts[t3 + 1], matrices, matOffset, wb)
        readWorldVertex(position, triVerts[t3 + 2], matrices, matOffset, wc)
        if (deform) {
          deform(wa)
          deform(wb)
          deform(wc)
        }
        const ax = wa.x, ay = wa.y, az = wa.z
        const bx = wb.x, by = wb.y, bz = wb.z
        const cxv = wc.x, cy = wc.y, czv = wc.z
        const denominator = (bz - czv) * (ax - cxv) + (cxv - bx) * (az - czv)
        if (Math.abs(denominator) < epsilon) continue
        const weightA = ((bz - czv) * (x - cxv) + (cxv - bx) * (z - czv)) / denominator
        const weightB = ((czv - az) * (x - cxv) + (ax - cxv) * (z - czv)) / denominator
        const weightC = 1 - weightA - weightB
        if (weightA < -epsilon || weightB < -epsilon || weightC < -epsilon) continue
        const y = weightA * ay + weightB * by + weightC * cy
        const n = triangleNormal(ax, ay, az, bx, by, bz, cxv, cy, czv)
        if (!n) continue
        if (highest === null || y > highest.y) {
          highest = { x, y, z, nx: n.nx, ny: n.ny, nz: n.nz }
        }
      }
      if (highest) return highest

      // 2) 最近点 pass：仅当平面 pass 全未命中（近垂直/垂直面，或落在三角形间隙）——
      //    先验证候选三角形存在有效法线再收紧 bestDist，防止近距离共线退化面压掉后续有效峭壁。
      let best: SurfaceSample | null = null
      let bestDist = Infinity
      for (let p = start; p < end; p++) {
        const t3 = entryTri[p]
        const matOffset = entryMatOffset ? entryMatOffset[p] : 0
        readWorldVertex(position, triVerts[t3], matrices, matOffset, wa)
        readWorldVertex(position, triVerts[t3 + 1], matrices, matOffset, wb)
        readWorldVertex(position, triVerts[t3 + 2], matrices, matOffset, wc)
        if (deform) {
          deform(wa)
          deform(wb)
          deform(wc)
        }
        const midY = (wa.y + wb.y + wc.y) / 3
        probe.set(x, midY, z)
        closestPointOnTriangleInto(probe, wa, wb, wc, closest)
        const d = probe.distanceToSquared(closest)
        if (d >= bestDist) continue
        const n = triangleNormal(wa.x, wa.y, wa.z, wb.x, wb.y, wb.z, wc.x, wc.y, wc.z)
        if (!n) continue
        bestDist = d
        best = { x: closest.x, y: closest.y, z: closest.z, nx: n.nx, ny: n.ny, nz: n.nz }
      }
      return best
    } finally {
      activeCalls--
    }
  }
}
