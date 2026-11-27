import { asRecord } from '../domain-error.js'
import type { Vector } from './store.js'

export type Matrix = number[]
export type Bounds = { min: Vector; max: Vector }
export const identity: Matrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]

export function nodeMatrix(node: Record<string, unknown>): Matrix {
  if (numericArray(node.matrix, 16)) return node.matrix
  const [tx, ty, tz] = numericArray(node.translation, 3) ? node.translation : [0, 0, 0]
  const [x, y, z, w] = numericArray(node.rotation, 4) ? node.rotation : [0, 0, 0, 1]
  const [sx, sy, sz] = numericArray(node.scale, 3) ? node.scale : [1, 1, 1]
  return [
    (1 - 2 * (y*y + z*z))*sx, 2*(x*y + z*w)*sx, 2*(x*z - y*w)*sx, 0,
    2*(x*y - z*w)*sy, (1 - 2*(x*x + z*z))*sy, 2*(y*z + x*w)*sy, 0,
    2*(x*z + y*w)*sz, 2*(y*z - x*w)*sz, (1 - 2*(x*x + y*y))*sz, 0,
    tx, ty, tz, 1,
  ]
}

export function compose(a: Matrix, b: Matrix): Matrix {
  return b.map((_, index) => {
    const row = index % 4
    const col = index - row
    return a[row] * b[col] + a[row + 4] * b[col + 1] + a[row + 8] * b[col + 2] + a[row + 12] * b[col + 3]
  })
}

function numericArray(value: unknown, length: number): value is number[] {
  return Array.isArray(value) && value.length === length && value.every(Number.isFinite)
}

export function extend(target: Bounds, input: Bounds) {
  for (let axis = 0; axis < 3; axis++) {
    target.min[axis] = Math.min(target.min[axis], input.min[axis])
    target.max[axis] = Math.max(target.max[axis], input.max[axis])
  }
}
export const emptyBounds = (): Bounds => ({ min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] })
export const hasBounds = (box: Bounds) => box.min.every(Number.isFinite) && box.max.every(Number.isFinite)

export function meshBounds(primitives: unknown[], accessors: unknown[], matrix: Matrix) {
  const bounds = emptyBounds()
  for (const item of primitives) {
    const index = asRecord(asRecord(item).attributes).POSITION
    if (typeof index !== 'number') continue
    const { min, max } = asRecord(accessors[index])
    if (!numericArray(min, 3) || !numericArray(max, 3)) continue
    for (const x of [min[0], max[0]]) for (const y of [min[1], max[1]]) for (const z of [min[2], max[2]]) {
      const point = [0, 1, 2].map(row => x*matrix[row] + y*matrix[row+4] + z*matrix[row+8] + matrix[row+12]) as Vector
      extend(bounds, { min: point, max: point })
    }
  }
  return hasBounds(bounds) ? bounds : undefined
}


function eulerBasis([x, y, z]: Vector): Matrix {
  const [a, c, e] = [x, y, z].map(Math.cos)
  const [b, d, f] = [x, y, z].map(Math.sin)
  return [c * e, a * f + b * e * d, b * f - a * e * d, 0,
    -c * f, a * e - b * f * d, b * e + a * f * d, 0,
    d, -b * c, a * c, 0, 0, 0, 0, 1]
}

export function fromSpace(origin: Vector, orientation: Vector, offset: Vector, rotation: Vector) {
  const basis = eulerBasis(orientation)
  const position = origin.map((value, row) =>
    value + offset[0] * basis[row] + offset[1] * basis[row + 4] + offset[2] * basis[row + 8]) as Vector
  const combined = compose(basis, eulerBasis(rotation))
  const y = Math.asin(Math.max(-1, Math.min(1, combined[8])))
  const result: Vector = Math.abs(combined[8]) < 0.9999999
    ? [Math.atan2(-combined[9], combined[10]), y, Math.atan2(-combined[4], combined[0])]
    : [Math.atan2(combined[6], combined[5]), y, 0]
  return { position, rotation: result }
}
