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
