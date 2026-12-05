import { LoadingManager } from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { configureGltfLoader, ktx2SupportSignature, needsCompressedDecoders, readGlbExtensions } from './glb-decoders.js'
import { tagGltfPrimitiveIdentities } from './gltf-primitive-identity.js'
import { digestGlb } from './vegetation-preview-sha256.js'

const keyOf = primitive => [primitive.gltfNodeIndex, primitive.gltfMeshIndex, primitive.primitiveIndex].join('/')

function disposeModel(root) {
  const geometries = new Set(), materials = new Set(), textures = new Set(), images = new Set()
  root.traverse(object => {
    if (object.isInstancedMesh) object.dispose()
    if (object.geometry) geometries.add(object.geometry)
    for (const material of [object.material].flat()) if (material) materials.add(material)
    object.skeleton?.dispose()
  })
  for (const geometry of geometries) geometry.dispose()
  for (const material of materials) {
    for (const value of Object.values(material)) if (value?.isTexture) textures.add(value)
    material.dispose()
  }
  for (const texture of textures) {
    images.add(texture.source?.data)
    texture.dispose()
  }
  for (const image of images) image?.close?.()
}

async function parseGlb(buffer, signal, options) {
  const manager = new LoadingManager()
  manager.setURLModifier(url => {
    if (/^(blob:|data:)/.test(url)) return url
    throw Error('已发布的 GLB 包含外部资源，无法校验其内容。')
  })
  let onAbort
  const abortPromise = new Promise((_resolve, reject) => {
    onAbort = () => {
      manager.abort()
      reject(signal.reason ?? new DOMException('已取消', 'AbortError'))
    }
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  })
  const loader = new GLTFLoader(manager)
  const extensions = readGlbExtensions(buffer)
  let cleanup = () => {}
  let failed = false
  try {
    if (needsCompressedDecoders(extensions)) {
      cleanup = await configureGltfLoader(loader, extensions, options)
      signal.throwIfAborted()
    }
    return await Promise.race([loader.parseAsync(buffer, ''), abortPromise])
  } catch (error) {
    failed = !signal.aborted
    throw error
  } finally {
    cleanup({ failed })
    signal.removeEventListener('abort', onAbort)
  }
}

// A comparison loads and verifies the published asset once. Each WebGL scene borrows
// only its selected primitive. The last lease owns abort, image bitmaps and disposal.
export function createPreviewModelCache({
  fetchModel = (url, signal) => fetch(url, { signal, mode: 'same-origin', credentials: 'same-origin' }),
  digest = digestGlb, parseModel = parseGlb,
} = {}) {
  const entries = new Map()
  async function load(model, signal, options) {
    const response = await fetchModel(model.glbUrl, signal)
    signal.throwIfAborted()
    if (!response.ok) throw Error('读取已发布 GLB 失败（HTTP ' + response.status + '）。')
    const buffer = await response.arrayBuffer()
    signal.throwIfAborted()
    const hash = (await digest(buffer, signal)).toLowerCase()
    signal.throwIfAborted()
    if (hash !== model.sha256.toLowerCase()) throw Error('GLB SHA-256 与已发布版本不符。')
    const gltf = await parseModel(buffer, signal, options)
    try {
      signal.throwIfAborted()
      tagGltfPrimitiveIdentities(gltf)
      gltf.scene.updateMatrixWorld(true)
      const primitives = new Map()
      gltf.scene.traverse(object => {
        if (!object.isMesh || !object.userData.gltfPrimitive) return
        const key = keyOf(object.userData.gltfPrimitive)
        // Multiple occurrences of one identity cannot be silently disambiguated.
        primitives.set(key, primitives.has(key) ? null : object)
      })
      return {
        sha256: hash, bytes: buffer.byteLength,
        primitive(binding) {
          const key = keyOf(binding)
          const source = primitives.get(key)
          if (!source) throw Error(primitives.has(key) ? '目标 GLB primitive 不唯一。' : '目标 GLB primitive 不存在。')
          const mesh = source.clone(false)
          mesh.matrixAutoUpdate = false
          mesh.matrix.copy(source.matrixWorld)
          return mesh
        },
        dispose: () => disposeModel(gltf.scene),
      }
    } catch (error) { disposeModel(gltf.scene); throw error }
  }
  return function acquire(model, options) {
    const capSig = ktx2SupportSignature(options?.renderer)
    const key = JSON.stringify([model.assetSource ?? 'assets', model.modelId, model.versionId, model.glbUrl, model.sha256.toLowerCase(), capSig])
    let entry = entries.get(key)
    if (!entry) {
      const controller = new AbortController()
      entry = { controller, asset: null, count: 0 }
      entry.promise = load(model, controller.signal, options).then(asset => {
        if (controller.signal.aborted) { asset.dispose(); controller.signal.throwIfAborted() }
        entry.asset = asset
        return asset
      }).catch(error => {
        // 瞬态网络或解码失败立即逐出缓存项，确保后续重试能够重新拉取。
        if (entries.get(key) === entry) entries.delete(key)
        throw error
      })
      entries.set(key, entry)
    }
    entry.count++
    let released = false
    return { promise: entry.promise, release() {
      if (released) return
      released = true
      if (--entry.count) return
      if (entries.get(key) === entry) entries.delete(key)
      entry.controller.abort()
      entry.asset?.dispose()
    } }
  }
}
