/**
 * 地形高度采样（迁移自 testtree/src/world/terrain.js 的 createTerrainHeightSampler，TS 化）。
 * 把地形三角形投影到 XZ 网格，之后用重心坐标直接插值 Y——
 * 相比每次 Raycaster 遍历整张网格，高密度森林采样只检查当前格的少量三角形。
 * 孪生台 L0 的树/草/灌木贴地的统一高度来源。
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

interface Triangle {
  /** 三个顶点的 position attribute 索引（实时读几何，不快照坐标） */
  ia: number
  ib: number
  ic: number
  /** 当前已安装实例的世界矩阵（普通 Mesh 只有一份）。 */
  matrix: THREE.Matrix4
}

/** 共享三角形网格：heightAt / surfaceAt 统一从它采样（构建一次，两者复用） */
interface TriangleGrid {
  mesh: THREE.Mesh
  cellSize: number
  grid: Map<string, Triangle[]>
  worldMatrix: THREE.Matrix4
  instanceVersion: number
  instanceCount: number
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

/** 投影网格 cell 键（heightAt / surfaceAt 共用） */
function cellKey(cellX: number, cellZ: number): string {
  return `${cellX},${cellZ}`
}

/**
 * 从地形 mesh 登记三角形到 XZ 投影网格（heightAt / surfaceAt 共享底层）。
 * cell 归属按顶点 X/Z 划分（弯曲只动 Y → 映射稳定）。
 */
function buildTriangleGrid(mesh: THREE.Mesh, cellSize: number): TriangleGrid {
  if (!(cellSize > 0)) throw new Error('terrain cellSize must be positive')
  mesh.updateWorldMatrix(true, false)
  const position = mesh.geometry.getAttribute('position')
  const index = mesh.geometry.index
  if (!position) throw new Error('terrain geometry has no position attribute')

  const triangleCount = index ? index.count / 3 : position.count / 3
  const grid = new Map<string, Triangle[]>()
  const v = new THREE.Vector3()
  // 顶点世界坐标（仅用于划分 cell：X/Z 在弯曲下不变，几何后续只动 Y 不影响归属）
  const worldVertex = (i: number, matrix: THREE.Matrix4): { x: number; z: number } => {
    v.fromBufferAttribute(position, i).applyMatrix4(matrix)
    return { x: v.x, z: v.z }
  }

  for (const matrix of terrainWorldMatrices(mesh)) {
    for (let triangleIndex = 0; triangleIndex < triangleCount; triangleIndex++) {
      const vertexOffset = triangleIndex * 3
      const ia = index ? index.getX(vertexOffset) : vertexOffset
      const ib = index ? index.getX(vertexOffset + 1) : vertexOffset + 1
      const ic = index ? index.getX(vertexOffset + 2) : vertexOffset + 2
      const a = worldVertex(ia, matrix)
      const b = worldVertex(ib, matrix)
      const c = worldVertex(ic, matrix)

      const minCellX = Math.floor(Math.min(a.x, b.x, c.x) / cellSize)
      const maxCellX = Math.floor(Math.max(a.x, b.x, c.x) / cellSize)
      const minCellZ = Math.floor(Math.min(a.z, b.z, c.z) / cellSize)
      const maxCellZ = Math.floor(Math.max(a.z, b.z, c.z) / cellSize)
      for (let cellX = minCellX; cellX <= maxCellX; cellX++) {
        for (let cellZ = minCellZ; cellZ <= maxCellZ; cellZ++) {
          const key = cellKey(cellX, cellZ)
          if (!grid.has(key)) grid.set(key, [])
          grid.get(key)!.push({ ia, ib, ic, matrix })
        }
      }
    }
  }

  const instanced = mesh as THREE.InstancedMesh
  return {
    mesh,
    cellSize,
    grid,
    worldMatrix: mesh.matrixWorld.clone(),
    instanceVersion: instanced.isInstancedMesh ? instanced.instanceMatrix.version : -1,
    instanceCount: instanced.isInstancedMesh ? instanced.count : 1,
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
  const { cellSize: cs, mesh: m } = t

  // 采样期复用的世界坐标临时量（heightAt 热路径：实时读 position + 矩阵变换）
  const wa = new THREE.Vector3()
  const wb = new THREE.Vector3()
  const wc = new THREE.Vector3()

  return function heightAt(x: number, z: number): number | null {
    // TerrainBendGeometrySession 首次弯曲会将 mesh.geometry 换成写时复制副本；
    // 采样必须取当前 attribute，不能闭包持有弯曲前源 geometry 的 position。
    const position = m.geometry.getAttribute('position')
    if (!position) return null
    const candidates = currentTriangleGrid(t).grid.get(
      cellKey(Math.floor(x / cs), Math.floor(z / cs)),
    )
    if (!candidates) return null
    const epsilon = 1e-7
    let highest: number | null = null

    for (const triangle of candidates) {
      wa.fromBufferAttribute(position, triangle.ia).applyMatrix4(triangle.matrix)
      wb.fromBufferAttribute(position, triangle.ib).applyMatrix4(triangle.matrix)
      wc.fromBufferAttribute(position, triangle.ic).applyMatrix4(triangle.matrix)
      deform?.(wa)
      deform?.(wb)
      deform?.(wc)
      const ax = wa.x
      const ay = wa.y
      const az = wa.z
      const bx = wb.x
      const by = wb.y
      const bz = wb.z
      const cx = wc.x
      const cy = wc.y
      const cz = wc.z
      const denominator = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz)
      if (Math.abs(denominator) < epsilon) continue
      const weightA = ((bz - cz) * (x - cx) + (cx - bx) * (z - cz)) / denominator
      const weightB = ((cz - az) * (x - cx) + (ax - cx) * (z - cz)) / denominator
      const weightC = 1 - weightA - weightB
      if (weightA < -epsilon || weightB < -epsilon || weightC < -epsilon) continue
      const y = weightA * ay + weightB * by + weightC * cy
      if (highest === null || y > highest) highest = y
    }
    return highest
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

/** 点到三角形最近点（Real-Time Collision Detection, Ericson ClosestPtPointTriangle） */
function closestPointOnTriangle(
  p: THREE.Vector3,
  a: THREE.Vector3,
  b: THREE.Vector3,
  c: THREE.Vector3,
): THREE.Vector3 {
  const ab = b.clone().sub(a)
  const ac = c.clone().sub(a)
  const ap = p.clone().sub(a)
  const d1 = ab.dot(ap)
  const d2 = ac.dot(ap)
  if (d1 <= 0 && d2 <= 0) return a.clone()

  const bp = p.clone().sub(b)
  const d3 = ab.dot(bp)
  const d4 = ac.dot(bp)
  if (d3 >= 0 && d4 <= d3) return b.clone()

  const vc = d1 * d4 - d3 * d2
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const v = d1 / (d1 - d3)
    return a.clone().addScaledVector(ab, v)
  }

  const cp = p.clone().sub(c)
  const d5 = ab.dot(cp)
  const d6 = ac.dot(cp)
  if (d6 >= 0 && d5 <= d6) return c.clone()

  const vb = d5 * d2 - d1 * d6
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const w = d2 / (d2 - d6)
    return a.clone().addScaledVector(ac, w)
  }

  const va = d3 * d6 - d5 * d4
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const w = (d4 - d3) / (d4 - d3 + (d5 - d6))
    return b.clone().addScaledVector(c.clone().sub(b), w)
  }

  const denom = 1 / (va + vb + vc)
  const v = vb * denom
  const w = vc * denom
  return a.clone().addScaledVector(ab, v).addScaledVector(ac, w)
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
  const { cellSize: cs, mesh: m } = t

  const wa = new THREE.Vector3()
  const wb = new THREE.Vector3()
  const wc = new THREE.Vector3()
  const probe = new THREE.Vector3()

  return function surfaceAt(x: number, z: number): SurfaceSample | null {
    const position = m.geometry.getAttribute('position')
    if (!position) return null
    const candidates = currentTriangleGrid(t).grid.get(
      cellKey(Math.floor(x / cs), Math.floor(z / cs)),
    )
    if (!candidates) return null
    const epsilon = 1e-7

    // 1) 平面 pass：重心插值（水平/缓坡面）。同一 XZ 上有顶/底面时取最高
    //    表面，避免封闭地形的 y=0 底板因索引在前而被 SeedThree 当作地表。
    let highest: SurfaceSample | null = null
    for (const triangle of candidates) {
      wa.fromBufferAttribute(position, triangle.ia).applyMatrix4(triangle.matrix)
      wb.fromBufferAttribute(position, triangle.ib).applyMatrix4(triangle.matrix)
      wc.fromBufferAttribute(position, triangle.ic).applyMatrix4(triangle.matrix)
      deform?.(wa)
      deform?.(wb)
      deform?.(wc)
      const ax = wa.x,
        ay = wa.y,
        az = wa.z
      const bx = wb.x,
        by = wb.y,
        bz = wb.z
      const cx = wc.x,
        cy = wc.y,
        cz = wc.z
      const denominator = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz)
      if (Math.abs(denominator) < epsilon) continue
      const weightA = ((bz - cz) * (x - cx) + (cx - bx) * (z - cz)) / denominator
      const weightB = ((cz - az) * (x - cx) + (ax - cx) * (z - cz)) / denominator
      const weightC = 1 - weightA - weightB
      if (weightA < -epsilon || weightB < -epsilon || weightC < -epsilon) continue
      const y = weightA * ay + weightB * by + weightC * cy
      const n = triangleNormal(ax, ay, az, bx, by, bz, cx, cy, cz)
      if (!n) continue
      if (highest === null || y > highest.y) {
        highest = { x, y, z, nx: n.nx, ny: n.ny, nz: n.nz }
      }
    }
    if (highest) return highest

    // 2) 最近点 pass：仅当平面 pass 全未命中（近垂直/垂直面，或落在三角形间隙）——
    //    对候选三角形求 (x, midY, z) 的最近表面点 + 法线，取距离最近者。
    let best: SurfaceSample | null = null
    let bestDist = Infinity
    for (const triangle of candidates) {
      wa.fromBufferAttribute(position, triangle.ia).applyMatrix4(triangle.matrix)
      wb.fromBufferAttribute(position, triangle.ib).applyMatrix4(triangle.matrix)
      wc.fromBufferAttribute(position, triangle.ic).applyMatrix4(triangle.matrix)
      deform?.(wa)
      deform?.(wb)
      deform?.(wc)
      const midY = (wa.y + wb.y + wc.y) / 3
      probe.set(x, midY, z)
      const closest = closestPointOnTriangle(probe, wa, wb, wc)
      const d = probe.distanceToSquared(closest)
      if (d < bestDist) {
        bestDist = d
        const n = triangleNormal(wa.x, wa.y, wa.z, wb.x, wb.y, wb.z, wc.x, wc.y, wc.z)
        if (!n) continue
        best = { x: closest.x, y: closest.y, z: closest.z, nx: n.nx, ny: n.ny, nz: n.nz }
      }
    }
    return best
  }
}
