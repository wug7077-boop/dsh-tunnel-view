/**
 * Stable GLTF primitive identity shared by scene hosts and renderers.
 */
export function tagGltfPrimitiveIdentities(gltf) {
  const { associations } = gltf.parser
  gltf.scene.traverse(object => {
    if (!object.isMesh) return
    const primitive = associations.get(object)
    if (primitive?.meshes == null || primitive.primitives == null) return
    let node = object
    while (node && associations.get(node)?.nodes == null) node = node.parent
    if (!node) return
    const identity = {
      gltfNodeIndex: associations.get(node).nodes,
      gltfMeshIndex: primitive.meshes,
      primitiveIndex: primitive.primitives,
    }
    object.userData.gltfPrimitive = identity
  })
}

export function gltfPrimitiveOf(userData) {
  return userData?.gltfPrimitive ?? userData?.seedthreePrimitive
}

// GLTFLoader sanitizes node names. Match catalog paths before names reach the Three scene.
export function tagGltfMeshPaths(gltf) {
  const { json, associations } = gltf.parser ?? {}
  if (!json?.scenes) return
  const paths = new Map()
  function walk(indices, prefix) {
    const used = new Map()
    for (const index of indices) {
      const node = json.nodes[index]
      const name = (node.name?.trim() ? node.name : '节点 ' + index).replaceAll('~', '~0').replaceAll('/', '~1').replaceAll('#', '~2')
      const count = used.get(name) ?? 0
      used.set(name, count + 1)
      const path = prefix + name + (count ? '#' + count : '')
      paths.set(index, path)
      walk(node.children ?? [], path + '/')
    }
  }
  walk(json.scenes[json.scene ?? 0].nodes ?? [], '')
  gltf.scene.traverse(mesh => {
    if (!mesh.isMesh) return
    let node = mesh
    while (node && associations.get(node)?.nodes == null) node = node.parent
    if (node) mesh.userData.meshPath = paths.get(associations.get(node).nodes)
  })
}
