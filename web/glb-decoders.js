import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js'
import { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js'
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js'

const GLB_MAGIC = 0x46546c67
const GLB_JSON_CHUNK = 0x4e4f534a

export const MESHOPT_EXTENSION = 'EXT_meshopt_compression'
export const KHR_MESHOPT_EXTENSION = 'KHR_meshopt_compression'
export const DRACO_EXTENSION = 'KHR_draco_mesh_compression'
export const BASISU_EXTENSION = 'KHR_texture_basisu'

const dracoLoaders = new Map()
const rendererKtx2Loaders = new WeakMap()

function defaultDecoderUrl(relativePath) {
  return new URL(relativePath, import.meta.url).href
}

/** 读取 GLB 首个 JSON 块中声明的扩展名集合；非标准或空缓冲返回空集。 */
export function readGlbExtensions(buffer) {
  const extensions = new Set()
  if (!buffer) return extensions
  const bytes = ArrayBuffer.isView(buffer)
    ? new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
    : buffer instanceof ArrayBuffer ? new Uint8Array(buffer) : null
  if (!bytes || bytes.byteLength < 20) return extensions
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (view.getUint32(0, true) !== GLB_MAGIC || view.getUint32(4, true) !== 2) return extensions
  const jsonLength = view.getUint32(12, true)
  const chunkType = view.getUint32(16, true)
  if (chunkType !== GLB_JSON_CHUNK || jsonLength < 2 || 20 + jsonLength > bytes.byteLength) return extensions
  try {
    const doc = JSON.parse(new TextDecoder('utf-8').decode(bytes.subarray(20, 20 + jsonLength)))
    for (const field of ['extensionsUsed', 'extensionsRequired']) {
      if (!Array.isArray(doc?.[field])) continue
      for (const name of doc[field]) if (typeof name === 'string') extensions.add(name)
    }
  } catch {
    return extensions
  }
  return extensions
}

export function needsCompressedDecoders(extensions) {
  return extensions.has(MESHOPT_EXTENSION)
    || extensions.has(KHR_MESHOPT_EXTENSION)
    || extensions.has(DRACO_EXTENSION)
    || extensions.has(BASISU_EXTENSION)
}

function getDracoLoader(path) {
  let loader = dracoLoaders.get(path)
  if (!loader) {
    loader = new DRACOLoader()
    loader.setDecoderPath(path)
    loader.setDecoderConfig({ type: 'wasm' })
    dracoLoaders.set(path, loader)
  }
  return loader
}

function canDetectRendererSupport(renderer) {
  return Boolean(renderer && typeof renderer.capabilities === 'object' && renderer.extensions?.has)
}

function getKtx2Loader(renderer, path) {
  if (canDetectRendererSupport(renderer)) {
    let byPath = rendererKtx2Loaders.get(renderer)
    if (!byPath) {
      byPath = new Map()
      rendererKtx2Loaders.set(renderer, byPath)
    }
    let loader = byPath.get(path)
    if (!loader) {
      loader = new KTX2Loader().setTranscoderPath(path).detectSupport(renderer)
      byPath.set(path, loader)
    }
    return { loader, temporary: false }
  }
  return { loader: new KTX2Loader().setTranscoderPath(path), temporary: true }
}

/** 按 GLB 实际声明的扩展按需挂载 Meshopt / Draco / KTX2 解码器，返回临时解码器的释放钩子。 */
export async function configureGltfLoader(loader, extensions, options = {}) {
  const disposers = []
  if (extensions.has(MESHOPT_EXTENSION) || extensions.has(KHR_MESHOPT_EXTENSION)) {
    const decoder = options.meshoptDecoder ?? MeshoptDecoder
    if (decoder.ready) await decoder.ready
    loader.setMeshoptDecoder(decoder)
  }
  if (extensions.has(DRACO_EXTENSION)) {
    const draco = options.dracoLoader ?? getDracoLoader(options.dracoDecoderPath ?? defaultDecoderUrl('./decoders/draco/'))
    loader.setDRACOLoader(draco)
  }
  if (extensions.has(BASISU_EXTENSION)) {
    if (options.ktx2Loader) {
      loader.setKTX2Loader(options.ktx2Loader)
    } else {
      const path = options.ktx2TranscoderPath ?? defaultDecoderUrl('./decoders/basis/')
      const { loader: ktx2, temporary } = getKtx2Loader(options.renderer, path)
      loader.setKTX2Loader(ktx2)
      if (temporary) disposers.push(() => ktx2.dispose())
    }
  }
  return () => {
    for (const dispose of disposers) dispose()
  }
}

export function disposeRendererDecoders(renderer) {
  if (!renderer) return
  const byPath = rendererKtx2Loaders.get(renderer)
  if (!byPath) return
  rendererKtx2Loaders.delete(renderer)
  for (const loader of byPath.values()) loader.dispose()
}
