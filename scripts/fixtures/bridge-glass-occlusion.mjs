import * as THREE from 'three'
import { clipPolygon } from './bridge-clip.mjs'

// Four independent sample points in a pixel. The device's MSAA positions and alpha-tested
// leaves are deliberately outside the CPU result. Opaque blockers alone prove occlusion.
const samples = [
  [0.375, 0.125],
  [0.875, 0.375],
  [0.125, 0.625],
  [0.625, 0.875],
]
const planes = ['x', 'y', 'z']
function outcode(point) {
  let code = 0
  for (let i = 0; i < planes.length; i++) {
    const value = point[planes[i]]
    if (value < -point.w) code |= 1 << (2 * i)
    if (value > point.w) code |= 2 << (2 * i)
  }
  return code
}

function nearestInTriangle(a, b, c, side, flipped, width, height, update) {
  const project = (p) => [((p.x / p.w + 1) * width) / 2, ((1 - p.y / p.w) * height) / 2, 1 / p.w]
  const [x0, y0, d0] = project(a)
  const [x1, y1, d1] = project(b)
  const [x2, y2, d2] = project(c)
  const signedArea = (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0)
  if (!signedArea) return
  const frontFacing = signedArea < 0 !== flipped
  if ((side === THREE.FrontSide && !frontFacing) || (side === THREE.BackSide && frontFacing)) return
  const firstX = Math.max(0, Math.floor(Math.min(x0, x1, x2)))
  const lastX = Math.min(width, Math.ceil(Math.max(x0, x1, x2)))
  const firstY = Math.max(0, Math.floor(Math.min(y0, y1, y2)))
  const lastY = Math.min(height, Math.ceil(Math.max(y0, y1, y2)))
  for (let y = firstY; y < lastY; y++) {
    for (let x = firstX; x < lastX; x++) {
      for (const [index, [offsetX, offsetY]] of samples.entries()) {
        const dx = x + offsetX - x0,
          dy = y + offsetY - y0
        const u = (dx * (y2 - y0) - dy * (x2 - x0)) / signedArea
        const v = ((x1 - x0) * dy - (y1 - y0) * dx) / signedArea
        if (u < 0 || v < 0 || u + v > 1) continue
        update((y * width + x) * samples.length + index, d0 + (d1 - d0) * u + (d2 - d0) * v)
      }
    }
  }
}

// Perspective-projected depth order is monotonic in 1/w, including the formal logarithmic depth.
// Use a cropped camera only for this CPU test; the pixels project to the same full-frame locations.
export function traceBridgeGlass(scene, camera, width, height, bounds) {
  if (!bounds) return null
  const [min, max] = bounds
  const left = Math.max(0, Math.floor(min[0])),
    top = Math.max(0, Math.floor(min[1]))
  const w = Math.min(width, Math.ceil(max[0])) - left,
    h = Math.min(height, Math.ceil(max[1])) - top
  const subcamera = camera.clone()
  subcamera.setViewOffset(width, height, left, top, w, h)
  const viewProjection = new THREE.Matrix4().multiplyMatrices(
    subcamera.projectionMatrix,
    camera.matrixWorldInverse,
  )
  const frustum = new THREE.Frustum().setFromProjectionMatrix(viewProjection)
  const glass = new Float64Array(w * h * samples.length),
    solid = new Float64Array(glass.length)
  const occluder = Array(solid.length)
  const world = new THREE.Matrix4(),
    clip = new THREE.Matrix4(),
    sphere = new THREE.Sphere()
  const pos = new THREE.Vector3()
  for (const asset of scene.children) {
    asset.traverseVisible((mesh) => {
      if (!mesh.isMesh || !frustum.intersectsObject(mesh)) return
      const geometry = mesh.geometry,
        position = geometry.attributes.position
      const materialList = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
      const groups = Array.isArray(mesh.material)
        ? geometry.groups
        : [{ start: 0, count: geometry.index?.count ?? position.count, materialIndex: 0 }]
      const drawGroups = groups.filter(({ materialIndex }) => {
        const material = materialList[materialIndex]
        return (
          material?.visible &&
          (material.transmission || (material.depthWrite && !material.transparent && !material.alphaTest))
        )
      })
      if (!drawGroups.length) return
      if (!geometry.boundingSphere) geometry.computeBoundingSphere()
      const blocker = `${asset.userData.assetKey}/${mesh.name}`
      const flipped = mesh.matrixWorld.determinant() < 0
      for (let instance = 0; instance < (mesh.isInstancedMesh ? mesh.count : 1); instance++) {
        if (mesh.isInstancedMesh) {
          mesh.getMatrixAt(instance, world)
          world.premultiply(mesh.matrixWorld)
        } else world.copy(mesh.matrixWorld)
        if (!frustum.intersectsSphere(sphere.copy(geometry.boundingSphere).applyMatrix4(world))) continue
        clip.multiplyMatrices(viewProjection, world)
        const vertices = Array.from({ length: position.count }, (_, i) => {
          pos.fromBufferAttribute(position, i)
          return new THREE.Vector4(pos.x, pos.y, pos.z, 1).applyMatrix4(clip)
        })
        const codes = Uint8Array.from(vertices, outcode)
        for (const { start, count, materialIndex } of drawGroups) {
          const material = materialList[materialIndex]
          const update = material.transmission
            ? (s, d) => {
                glass[s] = Math.max(glass[s], d)
              }
            : (s, d) => {
                if (d > solid[s]) {
                  solid[s] = d
                  occluder[s] = blocker
                }
              }
          for (let i = start; i < start + count; i += 3) {
            const a = geometry.index ? geometry.index.getX(i) : i
            const b = geometry.index ? geometry.index.getX(i + 1) : i + 1
            const c = geometry.index ? geometry.index.getX(i + 2) : i + 2
            if (codes[a] & codes[b] & codes[c]) continue
            const triangle = [vertices[a], vertices[b], vertices[c]]
            const polygon = codes[a] | codes[b] | codes[c] ? clipPolygon(triangle) : triangle
            for (let j = 1; j + 1 < polygon.length; j++) {
              nearestInTriangle(polygon[0], polygon[j], polygon[j + 1], material.side, flipped, w, h, update)
            }
          }
        }
      }
    })
  }
  const coveredPixels = new Set(),
    unoccludedPixels = new Set(),
    blockers = new Map()
  let glassSamples = 0,
    unoccludedSamples = 0,
    coplanarSamples = 0
  let minBlockerGap = Infinity,
    maxBlockerGap = -Infinity
  for (let i = 0; i < glass.length; i++) {
    if (!glass[i]) continue
    glassSamples++
    const pixel = Math.floor(i / samples.length)
    coveredPixels.add(pixel)
    const gapMetres = 1 / glass[i] - 1 / solid[i]
    if (Math.abs(gapMetres) <= 0.01) coplanarSamples++
    else if (gapMetres < 0) {
      unoccludedSamples++
      unoccludedPixels.add(pixel)
    } else {
      blockers.set(occluder[i], (blockers.get(occluder[i]) ?? 0) + 1)
      minBlockerGap = Math.min(minBlockerGap, gapMetres)
      maxBlockerGap = Math.max(maxBlockerGap, gapMetres)
    }
  }
  return {
    crop: [left, top, w, h],
    samplesPerPixel: samples,
    glassSamples,
    coveredPixels: coveredPixels.size,
    unoccludedSamples,
    unoccludedPixels: unoccludedPixels.size,
    coplanarWithin1cm: coplanarSamples,
    blockerDepthGapMetres: blockers.size ? [minBlockerGap, maxBlockerGap] : null,
    opaqueBlockers: Object.fromEntries([...blockers].sort((a, b) => b[1] - a[1])),
  }
}
