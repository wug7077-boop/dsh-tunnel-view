import type { Mesh, Object3D } from 'three'

interface GltfPrimitive {
  gltfNodeIndex: number
  gltfMeshIndex: number
  primitiveIndex: number
}
interface BindingRow extends GltfPrimitive {
  meshNodeId: number
  presetId: string | null
}
interface BindingInput {
  modelId: number
  versionId: number
  meshes: BindingRow[]
  presets: Array<{ id: string; config: unknown }>
}

/** Run before cloning/instancing the loaded asset. A multi-primitive mesh has its node index on the parent. */
export function tagSeedthreePrimitives(gltf: { scene: Object3D; parser: {
  associations: { get(object: Object3D): { nodes?: number; meshes?: number; primitives?: number } | undefined }
} }) {
  const { associations } = gltf.parser
  gltf.scene.traverse(obj => {
    if (!(obj as Mesh).isMesh) return
    const primitive = associations.get(obj)
    if (primitive?.meshes == null || primitive.primitives == null) return
    let node: Object3D | null = obj
    while (node && associations.get(node)?.nodes == null) node = node.parent
    if (node) {
      const identity = {
        gltfNodeIndex: associations.get(node)!.nodes!, gltfMeshIndex: primitive.meshes, primitiveIndex: primitive.primitives,
      }
      obj.userData.gltfPrimitive = identity
      // Legacy browser callers still read this field; new hosts use gltfPrimitive only.
      obj.userData.seedthreePrimitive = identity
    }
  })
}

/** Call on one mounted version only. A cloned primitive may have several physical hosts. */
export function resolveSeedthreeBindings(root: Object3D, input: BindingInput, asset: { modelId: number; versionId: number }) {
  const bindings: Array<{ mesh: Mesh; meshNodeId: number; presetId: string; config: unknown }> = []
  const diagnostics: string[] = []
  if (input.modelId !== asset.modelId || input.versionId !== asset.versionId)
    return { bindings, diagnostics: ['Vegetation model/version mismatch'] }
  const keyOf = (p: GltfPrimitive) => [p.gltfNodeIndex, p.gltfMeshIndex, p.primitiveIndex].join('/')
  const hosts = new Map<string, Mesh[]>()
  root.traverse(obj => {
    const identity = obj.userData.gltfPrimitive ?? obj.userData.seedthreePrimitive
    if (!(obj as Mesh).isMesh || !identity) return
    const key = keyOf(identity)
    if (!hosts.has(key)) hosts.set(key, [])
    hosts.get(key)!.push(obj as Mesh)
  })
  const presets = new Map(input.presets.map(p => [p.id, p.config]))
  const seen = new Set<string>()
  const ambiguous = new Set<string>()
  for (const row of input.meshes) {
    const key = keyOf(row)
    if (seen.has(key)) ambiguous.add(key)
    seen.add(key)
  }
  for (const key of ambiguous) diagnostics.push('Duplicate primitive binding: ' + key)
  for (const row of input.meshes) {
    if (!row.presetId) continue
    const key = keyOf(row)
    if (ambiguous.has(key)) continue
    const meshes = hosts.get(key)
    if (!meshes) diagnostics.push('Bound primitive missing: ' + key)
    else if (!presets.has(row.presetId)) diagnostics.push('Preset missing: ' + row.presetId)
    else for (const mesh of meshes) bindings.push({ mesh, meshNodeId: row.meshNodeId, presetId: row.presetId, config: presets.get(row.presetId) })
  }
  return { bindings, diagnostics }
}
