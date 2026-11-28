import { Box3, BufferAttribute, BufferGeometry, EdgesGeometry, Group, LineBasicMaterial,
  LineSegments, MathUtils, Matrix4, Sphere, Vector3, WireframeGeometry } from 'three'

export function placementAt(mesh, index = 0) {
  const placements = mesh.userData.placements
  // glTF 自带的 GPU 实例共属一次摆放；正式场景合批的实例各有自己的摆放。
  return placements?.[placements.length === 1 ? 0 : index]
}

function posedGeometry(mesh) {
  const source = mesh.geometry
  if (!mesh.isSkinnedMesh && !mesh.morphTargetInfluences?.length) return source
  const count = source.attributes.position.count
  const positions = new Float32Array(count * 3)
  const point = new Vector3()
  for (let i = 0; i < count; i++) mesh.getVertexPosition(i, point).toArray(positions, i * 3)
  return new BufferGeometry().setIndex(source.index).setAttribute('position', new BufferAttribute(positions, 3))
}

function meshOutline(mesh) {
  const geometry = posedGeometry(mesh)
  if (!geometry.boundingBox) geometry.computeBoundingBox()
  let edges = new EdgesGeometry(geometry, 15)
  if (!edges.attributes.position.count) {
    // 全平滑曲面没有超过旧阈值的折边，仍给该摆放保留可辨认的线框。
    edges.dispose()
    edges = new WireframeGeometry(geometry)
  }
  if (geometry !== mesh.geometry) geometry.dispose()
  return { edges, box: geometry.boundingBox }
}

function bendBox(box, bend) {
  if (!bend) return box
  const { min, max } = box
  const nearX = bend.x - MathUtils.clamp(bend.x, min.x, max.x)
  const nearZ = bend.z - MathUtils.clamp(bend.z, min.z, max.z)
  const farX = Math.max(Math.abs(bend.x - min.x), Math.abs(bend.x - max.x))
  const farZ = Math.max(Math.abs(bend.z - min.z), Math.abs(bend.z - max.z))
  const result = box.clone()
  result.min.y -= (farX ** 2 + farZ ** 2) / (2 * bend.radius)
  result.max.y -= (nearX ** 2 + nearZ ** 2) / (2 * bend.radius)
  return result
}

export function createFormalOutline(model, placementIds, camera) {
  const requested = new Set(placementIds)
  const outlined = new Set()
  const drawn = new Set()
  const root = new Group()
  const material = new LineBasicMaterial({ color: 0x4fc3f7, transparent: true, depthTest: false,
    depthWrite: false, toneMapped: false, fog: false })
  const byGeometry = new Map()
  const meshes = []
  const instance = new Matrix4()
  let bent = false
  model.traverseVisible(mesh => {
    if (!mesh.isMesh || !mesh.geometry.attributes.position?.count ||
        !mesh.userData.placements?.some(place => requested.has(place.placementId))) return
    if (!(Array.isArray(mesh.material) ? mesh.material : [mesh.material]).some(item => item.visible)) return

    const key = mesh.isSkinnedMesh || mesh.morphTargetInfluences?.length ? mesh : mesh.geometry
    if (!byGeometry.has(key)) byGeometry.set(key, meshOutline(mesh))
    const { edges, box } = byGeometry.get(key)
    if (!edges.attributes.position.count || box.isEmpty()) return
    const count = mesh.isInstancedMesh ? mesh.count : 1
    for (let index = 0; index < count; index++) {
      const id = placementAt(mesh, index)?.placementId
      if (!requested.has(id)) continue
      const line = new LineSegments(edges, material)
      line.matrixAutoUpdate = false
      line.matrix.copy(mesh.matrixWorld)
      if (mesh.isInstancedMesh) {
        mesh.getMatrixAt(index, instance)
        line.matrix.multiply(instance)
      }
      const worldBox = box.clone().applyMatrix4(line.matrix)
      if (![...worldBox.min, ...worldBox.max].every(Number.isFinite)) continue
      line.renderOrder = 999
      line.onAfterRender = (renderer, scene, renderedCamera) => {
        if (renderedCamera === camera && renderer.getRenderTarget() === null) drawn.add(id)
      }
      meshes.push({ line, worldBox })
      root.add(line)
      outlined.add(id)
    }
  })

  return {
    root, material, drawn, placementIds: [...requested].filter(id => outlined.has(id)),
    bounds(bend) {
      const box = new Box3()
      for (const { worldBox } of meshes) box.union(bendBox(worldBox, bend))
      return box
    },
    beforeDraw(bend) {
      drawn.clear()
      if (bent === Boolean(bend)) return
      bent = Boolean(bend)
      // 地形着色器在世界坐标中弯曲网格；让线框的裁剪体也覆盖变形后的范围。
      const inverse = new Matrix4()
      for (const { line, worldBox } of meshes) {
        line.frustumCulled = !bent || line.matrix.determinant() !== 0
        line.boundingSphere = bent && line.frustumCulled ? bendBox(worldBox, bend)
          .applyMatrix4(inverse.copy(line.matrix).invert()).getBoundingSphere(new Sphere()) : undefined
      }
    },
    dispose() {
      root.removeFromParent()
      for (const { edges } of byGeometry.values()) edges.dispose()
      material.dispose()
    },
  }
}
