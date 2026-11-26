import type { BufferGeometry, InstancedMesh, Object3D, Material, Texture } from 'three'
type OwnedGpuBuffer = BufferGeometry | InstancedMesh
type OwnedGpuResource = OwnedGpuBuffer | Texture
const invalidating = new WeakSet<object>()
const invalidatedByEvent = new WeakMap<Event, Set<object>>()
const ownedModelBuffers = new WeakMap<Object3D, BufferGeometry[]>()
const privateMaterialTextures = new WeakMap<Material, Set<Texture>>()
const cacheTextures = new WeakMap<object, readonly Texture[]>()
const registeredCacheTextures = new WeakSet<Texture>()
/** 仅在缓存工厂入账时调用；清单须与该缓存最终析构的纹理清单完全一致。 */
export function registerOwnedCacheTextures(owner: object, textures: Iterable<Texture>) {
  const unique = [...new Set(textures)]
  unique.forEach(texture => registeredCacheTextures.add(texture))
  cacheTextures.set(owner, unique)
}
export const ownedCacheGpuTextures = (owner: object) => cacheTextures.get(owner) ?? []
/** 仅由纹理构造工厂登记私有资源，禁止把资产图集/预算纹理放入此表。 */
export function registerPrivateGpuTexture(material: Material, texture: Texture) {
  let textures = privateMaterialTextures.get(material)
  if (!textures) {
    textures = new Set()
    privateMaterialTextures.set(material, textures)
  }
  textures.add(texture)
}
/** 每个模型视图拥有自己的几何副本；材质/纹理引用及CPU顶点值保持原样。 */
export function cloneOwnedModelScene(source: Object3D) {
  const scene = source.clone(true),
    copies = new Map<BufferGeometry, BufferGeometry>()
  scene.traverse(object => {
    const mesh = object as InstancedMesh
    if (!mesh.geometry?.isBufferGeometry) return
    const original = mesh.geometry
    let copy = copies.get(original)
    if (!copy) {
      copy = original.clone()
      copies.set(original, copy)
    }
    mesh.geometry = copy
  })
  ownedModelBuffers.set(scene, [...copies.values()])
  return scene
}
export function ownedModelSceneBuffers(scene: Object3D) {
  const buffers = ownedModelBuffers.get(scene)
  if (!buffers) throw Error('该模型树不是本视图创建的几何副本，拒绝登记借用源')
  return buffers
}
/** 只供本仓资产最终销毁监听区分GPU失效；不拦截Three自身的dispose处理。 */
export const isGpuInvalidating = (resource: object) => invalidating.has(resource)
/** 调用者仅可传自身创建的组或源资产缓存条目，禁止传整个借用场景。 */
export function collectOwnedGroupBuffers(group: Object3D | null | undefined): OwnedGpuBuffer[] {
  const buffers = new Set<OwnedGpuBuffer>()
  group?.traverse(object => {
    const mesh = object as InstancedMesh
    if (mesh.geometry?.isBufferGeometry) buffers.add(mesh.geometry)
    if (mesh.isInstancedMesh) buffers.add(mesh)
  })
  return [...buffers]
}
/** 私有候选的所有者接缝：只接收该所有者明确持有的GPU缓冲对象。 */
export function bindOwnedGpuResources(
  canvas: EventTarget,
  collect: () => Iterable<OwnedGpuResource>,
) {
  let disposed = false
  const errors: unknown[] = []
  const onLost = (event: Event) => {
    event.preventDefault()
    // 资源清单由真正的资产所有者提供；不释放CPU数据、不撤挂、不改变共享引用。
    // 不接收任意Texture；只额外处理构造工厂明确登记的私有回退纹理。
    const unique = new Set(collect())
    let completed = invalidatedByEvent.get(event)
    if (!completed) {
      completed = new Set()
      invalidatedByEvent.set(event, completed)
    }
    for (const resource of unique) {
      if (
        !(resource as BufferGeometry).isBufferGeometry &&
        !(resource as InstancedMesh).isInstancedMesh &&
        !((resource as Texture).isTexture && registeredCacheTextures.has(resource as Texture))
      ) {
        errors.push(new Error('GPU 资源所有者收到了借用资源或不支持的资源'))
        continue
      }
      if (completed.has(resource)) continue
      invalidating.add(resource)
      try {
        resource.dispose()
        completed.add(resource)
      } catch (error) {
        errors.push(error)
      } finally {
        invalidating.delete(resource)
      }
      if ((resource as InstancedMesh).isInstancedMesh) {
        for (const material of [(resource as InstancedMesh).material].flat()) {
          for (const texture of privateMaterialTextures.get(material) ?? []) {
            if (completed.has(texture)) continue
            invalidating.add(texture)
            try {
              texture.dispose()
              completed.add(texture)
            } catch (error) {
              errors.push(error)
            } finally {
              invalidating.delete(texture)
            }
          }
        }
      }
    }
    if (errors.length) throw new AggregateError(errors, 'GPU 资源失效处理失败')
  }
  canvas.addEventListener('webglcontextlost', onLost)
  return () => {
    if (!disposed) {
      disposed = true
      canvas.removeEventListener('webglcontextlost', onLost)
    }
  }
}

/** 按 Canvas 绑定真实工厂或缓存所有者明确列举的资源。 */
export const bindGpuResourceOwner = (
  canvas: EventTarget,
  collect: () => Iterable<OwnedGpuResource>,
) => bindOwnedGpuResources(canvas, collect)
