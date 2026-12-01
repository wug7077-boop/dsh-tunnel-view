import { compose, type Matrix } from '../glb-inspect.js'
import type { Vector } from './store.js'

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
