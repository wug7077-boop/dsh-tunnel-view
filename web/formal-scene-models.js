import { Box3, Euler, Group, InstancedMesh, Matrix4, Quaternion, Vector3 } from 'three'
import { clone } from 'three/addons/utils/SkeletonUtils.js'

const axes = { x: [1, 0, 0], nx: [-1, 0, 0], y: [0, 1, 0], ny: [0, -1, 0], z: [0, 0, 1], nz: [0, 0, -1] }
const axis = value => String(value).replace('+', '').replace('-', 'n').toLowerCase()
function placementMatrix(place) {
  const { transform } = place
  const scale = transform.scale ?? 1
  const upAxis = axis(transform.upAxis)
  const forwardAxis = axis(transform.forwardAxis)
  const basis = new Matrix4()
  if (upAxis !== 'y' || forwardAxis !== 'z' || scale !== 1) {
    const up = new Vector3().fromArray(axes[upAxis] ?? axes.y)
    const forward = new Vector3().fromArray(axes[forwardAxis] ?? axes.z)
    const right = new Vector3().crossVectors(forward, up).normalize()
    const corrected = new Vector3().crossVectors(right, forward).normalize()
    basis.makeBasis(right, corrected, forward.negate()).scale(new Vector3(scale, scale, scale))
  }
  const position = new Vector3().fromArray(place.position)
  if (!place.placementId && transform.offset) position.add(new Vector3().fromArray(transform.offset))
  return new Matrix4().compose(position, new Quaternion().setFromEuler(new Euler(...place.rotation)),
    new Vector3(1, 1, 1)).multiply(basis)
}

function grouped(values) {
  const groups = new Map()
  for (const value of values) {
    if (!groups.has(value.assetKey)) groups.set(value.assetKey, [])
    groups.get(value.assetKey).push(value)
  }
  return [...groups.entries()]
}

function mountAsset(parent, parsed, items) {
  const asset = new Group()
  parsed.updateMatrixWorld(true)
  const meshes = []
  parsed.traverse(node => { if (node.isMesh) meshes.push(node) })
  if (!meshes.length) throw new Error('模型没有可绘制网格。')
  const canInstance = items.length > 1 && meshes.every(mesh => !mesh.isSkinnedMesh
    && !mesh.isInstancedMesh && !mesh.morphTargetInfluences?.length)
  const targetMatrices = items.map(placementMatrix)
  if (canInstance) {
    for (const source of meshes) {
      const mesh = new InstancedMesh(source.geometry, source.material, items.length)
      mesh.name = source.name
      mesh.userData.placements = items
      for (let i = 0; i < items.length; i++) {
        mesh.setMatrixAt(i, new Matrix4().multiplyMatrices(targetMatrices[i], source.matrixWorld))
      }
      mesh.instanceMatrix.needsUpdate = true
      mesh.computeBoundingSphere()
      asset.add(mesh)
    }
  } else {
    for (let i = 0; i < items.length; i++) {
      const group = new Group()
      group.matrixAutoUpdate = false
      group.matrix.copy(targetMatrices[i])
      const copy = i === items.length - 1 ? parsed : clone(parsed)
      copy.traverse(mesh => { if (mesh.isMesh) mesh.userData.placements = [items[i]] })
      group.add(copy)
      asset.add(group)
    }
  }
  parent.add(asset)
  asset.updateWorldMatrix(true, true)
  return asset
}

export async function loadFormalModels(parent, entries, load, signal, release) {
  const assets = grouped(entries)
  const focusBounds = new Box3()
  let count = 0
  let terrainMeshes = 0
  let cursor = 0
  const failures = []
  const workers = Array.from({ length: Math.min(4, assets.length) }, async () => {
    while (!signal.aborted && cursor < assets.length) {
      const [key, items] = assets[cursor++]
      let parsed
      try {
        parsed = await load(key, signal)
        signal.throwIfAborted()
        const asset = mountAsset(parent, parsed, items)
        if (!items.some(row => row.terrainPattern)) {
          focusBounds.union(new Box3().setFromObject(asset))
        }
        asset.traverse(mesh => {
          const prefix = items[0].terrainPattern
          if (mesh.isMesh && prefix && mesh.name.startsWith(prefix)) {
            mesh.userData.formalTerrain = true
            terrainMeshes++
          }
        })
        count += items.length
      } catch (error) {
        if (parsed) release(parsed)
        if (!signal.aborted) failures.push({ modelId: items[0].modelId, name: items[0].name, message: error.message })
      }
    }
  })
  await Promise.all(workers)
  signal.throwIfAborted()
  return { count, focusBounds, failures, terrainMeshes }
}
