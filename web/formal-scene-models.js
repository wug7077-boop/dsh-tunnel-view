import { Box3, Euler, Group, InstancedMesh, Matrix4, Quaternion, Vector3 } from 'three'
import { clone } from 'three/addons/utils/SkeletonUtils.js'
import { gltfPrimitiveOf } from './gltf-primitive-identity.js'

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

function needsVersionRoot(row) {
  return row.vegetationBound === true || row.assetSource === 'terrain'
}

function grouped(values) {
  const groups = new Map()
  for (const value of values) {
    // 普通实例按文件复用，拾取身份随摆放保留。绑定根同时承载具体版本和网格角色。
    const key = JSON.stringify(needsVersionRoot(value)
      ? [value.assetSource, value.assetKey, value.modelId, value.versionId, value.meshPattern, value.vegetationBound === true]
      : [value.assetKey])
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(value)
  }
  return [...groups.values()]
}

function mountAsset(parent, parsed, items) {
  const asset = new Group()
  const first = items[0]
  asset.userData.assetKey = first.assetKey
  if (needsVersionRoot(first)) {
    asset.userData.modelId = first.modelId
    asset.userData.versionId = first.versionId
    if (first.assetSource === 'terrain') asset.userData.assetSource = 'terrain'
    if (first.vegetationBound === true) asset.userData.vegetationBound = true
  }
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
      const primitive = gltfPrimitiveOf(source.userData)
      if (primitive !== undefined) {
        mesh.userData.gltfPrimitive = primitive
      }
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
      copy.traverse(mesh => {
        if (!mesh.isMesh) return
        const primitive = gltfPrimitiveOf(mesh.userData)
        if (primitive !== undefined) {
          mesh.userData.gltfPrimitive = primitive
        }
        delete mesh.userData.seedthreePrimitive
        mesh.userData.placements = [items[i]]
      })
      group.add(copy)
      asset.add(group)
    }
  }
  parent.add(asset)
  asset.updateWorldMatrix(true, true)
  return asset
}

function loadPriority(items) {
  const first = items[0]
  if (first.assetSource === 'terrain') return 0
  if (first.vegetationBound === true && items.some(row => row.vegetationEnabled === true)) return 1
  return 2
}

export async function loadFormalModels(parent, entries, load, signal, release, onMounted, terrainExtension) {
  const assets = grouped(entries).sort((a, b) => loadPriority(a) - loadPriority(b))
  const report = { count: 0, loadedBounds: new Box3(), focusBounds: new Box3(), failures: [], terrainMeshes: 0 }
  let cursor = 0

  async function mountNext() {
    signal.throwIfAborted()
    const items = assets[cursor++]
    const key = items[0].assetKey
    let parsed
    let asset
    try {
      parsed = await load(key, signal)
      signal.throwIfAborted()
      asset = mountAsset(parent, parsed, items)
    } catch (error) {
      if (parsed) release(parsed)
      signal.throwIfAborted()
      report.failures.push({ modelId: items[0].modelId, name: items[0].name, message: error.message })
      return false
    }
    let terrainMeshes = 0
    const isTerrainAsset = items[0].assetSource === 'terrain'
    if (isTerrainAsset) {
      terrainExtension?.attach(asset)
      asset.traverse(mesh => {
        if (mesh.isMesh && (!items[0].meshPattern || mesh.name.startsWith(items[0].meshPattern))) {
          mesh.userData.formalTerrain = true
          terrainMeshes++
        }
      })
    } else if (terrainExtension) {
      for (const child of asset.children) {
        if (child.isInstancedMesh) {
          terrainExtension.bendInstanced(child)
        } else {
          // 普通网格随摆放根整体移动；GLB 自带的实例按各自原世界位置补足位移。
          const inheritedY = terrainExtension.bendObject(child)
          child.traverse(mesh => {
            if (mesh.isInstancedMesh) terrainExtension.bendInstanced(mesh, inheritedY)
          })
        }
      }
    }
    const bounds = new Box3().setFromObject(asset)
    report.loadedBounds.union(bounds)
    if (!isTerrainAsset) report.focusBounds.union(bounds)
    report.count += items.length
    report.terrainMeshes += terrainMeshes
    return onMounted(asset, report, terrainMeshes)
  }

  while (cursor < assets.length) {
    if (await mountNext()) break
  }
  async function drain() {
    while (cursor < assets.length) await mountNext()
  }
  await Promise.all(Array.from({ length: Math.min(4, assets.length - cursor) }, drain))
  signal.throwIfAborted()
  return report
}
