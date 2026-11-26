/**
 * 泊松圆盘采样（迁移自 testtree/src/trees/poisson.js，TS 化）。
 * 矩形区域内生成最小间距的随机点，避免「格子感」。
 */

export interface PoissonPoint {
  x: number
  z: number
}

/**
 * 泊松圆盘采样
 * @param width 区域宽（X 方向）
 * @param depth 区域深（Z 方向）
 * @param minDist 最小间距（点对距离 < minDist 会被拒绝）
 * @param rng 确定性随机源（默认 Math.random）
 * @param maxDist 最大扩展步长（候选点距源点的随机上界；缺省 = 2×minDist，即
 *   minDist×(1+rng) 的原行为——显式密度区间 [minDist, maxDist] 用）
 */
export function poissonDiscSampler(
  width: number,
  depth: number,
  minDist: number,
  rng: () => number = Math.random,
  maxDist?: number,
): PoissonPoint[] {
  const stepMax = maxDist ?? minDist * 2
  const cellSize = minDist / Math.SQRT2
  const cols = Math.max(1, Math.ceil(width / cellSize))
  const rows = Math.max(1, Math.ceil(depth / cellSize))
  const grid = new Array(cols * rows).fill(-1)
  const points: Array<[number, number]> = [] // [x, z]
  const active: number[] = [] // 待扩展点索引

  const cellOf = (x: number, z: number) =>
    Math.floor(x / cellSize) + Math.floor(z / cellSize) * cols

  // 随机起点
  points.push([rng() * width, rng() * depth])
  active.push(0)
  grid[cellOf(points[0][0], points[0][1])] = 0

  while (active.length > 0) {
    const ai = Math.floor(rng() * active.length)
    const pi = active[ai]
    const [px, pz] = points[pi]
    let found = false

    // 环绕当前点最多尝试 30 次；步长 ∈ [minDist, maxDist]（密度区间）
    for (let k = 0; k < 30; k++) {
      const angle = rng() * Math.PI * 2
      const radius = minDist + rng() * (stepMax - minDist)
      const nx = px + Math.cos(angle) * radius
      const nz = pz + Math.sin(angle) * radius
      if (nx < 0 || nx >= width || nz < 0 || nz >= depth) continue

      const ci = cellOf(nx, nz)
      const gx = Math.floor(nx / cellSize)
      const gz = Math.floor(nz / cellSize)
      let tooClose = false
      // 检查 5×5 邻域：cellSize = minDist/√2 时，距离 < minDist 的
      // 两点 cell 坐标差最大可为 2（3×3 检查会漏检，无法保证最小间距）
      for (let dz = -2; dz <= 2 && !tooClose; dz++) {
        for (let dx = -2; dx <= 2 && !tooClose; dx++) {
          const gxn = gx + dx
          const gzn = gz + dz
          if (gxn < 0 || gxn >= cols || gzn < 0 || gzn >= rows) continue
          const neighborIdx = grid[gxn + gzn * cols]
          if (neighborIdx < 0) continue
          const n = points[neighborIdx]
          const dxs = nx - n[0]
          const dzs = nz - n[1]
          if (dxs * dxs + dzs * dzs < minDist * minDist) tooClose = true
        }
      }
      if (!tooClose) {
        points.push([nx, nz])
        active.push(points.length - 1)
        grid[ci] = points.length - 1
        found = true
        break
      }
    }
    if (!found) active.splice(ai, 1)
  }

  return points.map(([x, z]) => ({ x, z }))
}
