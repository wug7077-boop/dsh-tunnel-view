import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import * as THREE from 'three'

export async function loadPackedAtlas(file) {
  const manifest = JSON.parse(await readFile(file))
  const levels = []
  for (const [level, dimensions] of manifest.albedo.entries()) {
    const data = { width: dimensions.width, height: dimensions.height, unit: dimensions.width / 8 }
    assert.equal(data.unit, data.height / 4)
    for (const name of ['albedo', 'normalAo']) {
      const entry = manifest[name][level],
        bytes = await readFile(join(dirname(file), entry.file))
      assert.equal(entry.width, data.width)
      assert.equal(entry.height, data.height)
      assert.equal(entry.flipY, false)
      assert.equal(bytes.length, data.width * data.height * 4)
      assert.equal(createHash('sha256').update(bytes).digest('hex'), entry.sha256)
      data[name] = bytes
    }
    levels.push(data)
  }
  return levels
}

const clamp = (x, lo, hi) => Math.min(Math.max(x, lo), hi)
const norm = (v, m) => v.clone().applyMatrix3(m).normalize()
function captureViews(inverse, sight, right, up, screenRight) {
  const view = norm(sight, inverse),
    cvRight = norm(screenRight, inverse)
  const az =
    Math.hypot(view.x, view.z) > 1e-5 ? Math.atan2(view.x, view.z) : Math.atan2(-cvRight.z, cvRight.x)
  const col = ((az * 4) / Math.PI + 8) % 8
  const el = clamp((Math.asin(clamp(view.y, -1, 1)) * 180) / Math.PI, 0, 90) / 30
  const row = Math.min(2, Math.floor(el)),
    u = col - Math.floor(col),
    v = el - row
  const picks =
    u + v <= 1
      ? [
          [0, 0, 1 - u - v],
          [1, 0, u],
          [0, 1, v],
        ]
      : [
          [1, 0, 1 - v],
          [1, 1, u + v - 1],
          [0, 1, 1 - u],
        ]
  const localRight = norm(right, inverse),
    localUp = norm(up, inverse)
  return picks
    .filter((p) => p[2] > 0)
    .map(([dx, dy, weight]) => {
      const x = (Math.floor(col) + dx) % 8,
        y = row + dy,
        angle = (x * Math.PI) / 4
      const axis = new THREE.Vector3(Math.cos(angle), 0, -Math.sin(angle))
      const rotation = new THREE.Vector2(axis.dot(localRight), axis.dot(localUp))
      if (rotation.length() > 1e-5) rotation.normalize()
      else rotation.set(1, 0)
      return { x, y, weight, c: rotation.x, s: rotation.y }
    })
}

// Same cell-local half-texel clamp and bilinear taps as nearPackedAtlasUv / nearPackedBilinear.
function sampleViewMip(image, view, u, v, mipWeight, taps) {
  const unit = image.unit
  const x = clamp(u * unit - 0.5, 0, unit - 1),
    y = clamp(v * unit - 0.5, 0, unit - 1)
  const floorX = Math.floor(x),
    floorY = Math.floor(y),
    fx = x - floorX,
    fy = y - floorY
  let alpha = 0
  for (let dy = 0; dy <= 1; dy++)
    for (let dx = 0; dx <= 1; dx++) {
      const weight = mipWeight * (dx ? fx : 1 - fx) * (dy ? fy : 1 - fy)
      if (weight === 0) continue
      const xx = view.x * unit + Math.min(floorX + dx, unit - 1),
        yy = view.y * unit + Math.min(floorY + dy, unit - 1)
      const i = (yy * image.width + xx) * 4
      alpha += (weight * image.albedo[i + 3]) / 255
      taps.push([image.normalAo[i] * 256 + image.normalAo[i + 1], image.normalAo[i + 3]])
    }
  return alpha
}

const normals = []
for (let r = 0; r < 256; r++)
  for (let g = 0; g < 256; g++) {
    let x = r / 127.5 - 1,
      y = g / 127.5 - 1
    const z = 1 - Math.abs(x) - Math.abs(y),
      t = Math.max(-z, 0)
    x -= x < 0 ? -t : t
    y -= y < 0 ? -t : t
    normals.push(new THREE.Vector3(x, y, z).normalize())
  }

// One point per 8×8 pixels across every projected card. This measures before scene depth, MSAA
// and terrain occlusion. It counts mathematical branch opportunities, not retired GPU instructions.
export function packedSampleProbe(atlas, camera, width, height, sun, alphaCutoff) {
  const step = 8,
    tan = Math.tan((camera.fov * Math.PI) / 360)
  const screenRight = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 0)
  const screenUp = new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 1)
  const forward = camera.getWorldDirection(new THREE.Vector3())
  const rayAtCorner = forward
    .clone()
    .addScaledVector(screenRight, -tan * camera.aspect)
    .addScaledVector(screenUp, tan)
  const rayDX = screenRight.clone().multiplyScalar((2 * tan * camera.aspect) / width),
    rayDY = screenUp.clone().multiplyScalar((-2 * tan) / height)
  const result = {
    stride: step,
    alphaCutoff,
    cardSamples: 0,
    samplesPassingAlpha: 0,
    standardDirectCalls: 0,
    zeroIrradianceCalls: 0,
    backlitWithTransmission: 0,
    repeatedNormalCodes: 0,
    mipFloors: Array(atlas.length).fill(0),
  }
  function sampleCard(matrix, center, sight, right, up, fullWidth, fullHeight, clipped) {
    const inverse = new THREE.Matrix3().setFromMatrix4(matrix).invert()
    const sunInNormalBasis = sun.clone().applyMatrix3(inverse)
    const views = captureViews(inverse, sight, right, up, screenRight)
    const distance = camera.position.distanceTo(center)
    const affine = (axis) => [axis.dot(rayAtCorner), axis.dot(rayDX), axis.dot(rayDY)]
    const den = affine(sight),
      across = affine(right),
      vertical = affine(up)
    const value = (a, x, y) => a[0] + a[1] * x + a[2] * y
    function uv(x, y) {
      const t = -distance / value(den, x, y)
      return [0.5 + (t * value(across, x, y)) / fullWidth, 0.5 + (t * value(vertical, x, y)) / fullHeight]
    }
    const box = new THREE.Box2()
    for (const p of clipped)
      box.expandByPoint(new THREE.Vector2(((p.x / p.w + 1) * width) / 2, ((1 - p.y / p.w) * height) / 2))
    const startX = Math.max(0, Math.ceil((box.min.x - 0.5) / step)) * step
    const startY = Math.max(0, Math.ceil((box.min.y - 0.5) / step)) * step
    for (let y = startY; y + 0.5 < box.max.y; y += step)
      for (let x = startX; x + 0.5 < box.max.x; x += step) {
        const [u, v] = uv(x + 0.5, y + 0.5)
        if (u < 0 || u > 1 || v < 0 || v > 1) continue
        result.cardSamples++
        const du = uv(x + 1.5, y + 0.5),
          dv = uv(x + 0.5, y + 1.5)
        const footprint =
          Math.max(Math.hypot(du[0] - u, du[1] - v), Math.hypot(dv[0] - u, dv[1] - v)) * atlas[0].unit
        const lod = clamp(Math.log2(Math.max(footprint, 1e-6)), 0, atlas.length - 1)
        const l = Math.floor(lod),
          fraction = lod - l
        let coverage = 0
        const taps = []
        for (const view of views) {
          const s = (u - 0.5) * view.c + (v - 0.5) * view.s + 0.5,
            t = -(u - 0.5) * view.s + (v - 0.5) * view.c + 0.5
          if (s < 0 || s > 1 || t < 0 || t > 1) continue
          const start = taps.length
          let a = sampleViewMip(atlas[l], view, s, t, 1 - fraction, taps)
          if (fraction) a += sampleViewMip(atlas[l + 1], view, s, t, fraction, taps)
          coverage += a * view.weight
          if (a === 0) taps.length = start
        }
        if (coverage < alphaCutoff) continue
        result.samplesPassingAlpha++
        result.mipFloors[l]++
        result.standardDirectCalls += taps.length
        result.repeatedNormalCodes += taps.length - new Set(taps.map(([code]) => code)).size
        for (const [code, transmission] of taps) {
          if (normals[code].dot(sunInNormalBasis) <= 0) {
            result.zeroIrradianceCalls++
            if (transmission > 0) result.backlitWithTransmission++
          }
        }
      }
  }
  return { sampleCard, result }
}
