import * as THREE from 'three'

/** 首次启动优先看得见的近处地形；距离取世界包围盒，避免大 Mesh 中心误判。 */
export function prioritizeSeedthreeBindings<T extends { mesh: THREE.Mesh }>(
  bindings: T[],
  camera: THREE.Camera,
): T[] {
  const eye = camera.isCamera ? camera.getWorldPosition(new THREE.Vector3()) : camera.position
  const frustum = camera.isCamera
    ? new THREE.Frustum().setFromProjectionMatrix(
        new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
        camera.coordinateSystem, camera.reversedDepth,
      )
    : null
  const ranked = bindings.map(binding => {
    const bounds = new THREE.Box3().setFromObject(binding.mesh)
    return {
      binding,
      visible: frustum ? frustum.intersectsBox(bounds) : true,
      distance: bounds.distanceToPoint(eye),
    }
  })
  ranked.sort(
    (a, b) =>
      Number(b.visible) - Number(a.visible) ||
      a.distance - b.distance ||
      a.binding.mesh.uuid.localeCompare(b.binding.mesh.uuid),
  )
  return ranked.map(entry => entry.binding)
}
