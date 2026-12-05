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

const ktx2CapabilityExtensions = [
  'WEBGL_compressed_texture_astc',
  'EXT_texture_compression_bptc',
  'WEBGL_compressed_texture_etc',
  'WEBGL_compressed_texture_etc1',
  'WEBGL_compressed_texture_s3tc',
  'WEBGL_compressed_texture_pvrtc',
]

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

function canDetectRendererSupport(renderer) {
  return Boolean(renderer && typeof renderer.capabilities === 'object' && renderer.extensions?.has)
}

/** 返回渲染器的 GPU 压缩纹理格式能力签名，供跨面板共享缓存隔离不同压缩目标。 */
export function ktx2SupportSignature(renderer) {
  if (!canDetectRendererSupport(renderer)) return 'fallback'
  return ktx2CapabilityExtensions.map(name => (renderer.extensions.has(name) ? '1' : '0')).join('')
}

function borrowDracoLoader(path) {
  let record = dracoLoaders.get(path)
  if (!record) {
    const loader = new DRACOLoader()
    loader.setDecoderPath(path)
    loader.setDecoderConfig({ type: 'wasm' })
    record = { loader, activeUses: 0, pendingDispose: false }
    dracoLoaders.set(path, record)
  }
  record.activeUses++
  let released = false
  return {
    loader: record.loader,
    release({ failed = false } = {}) {
      if (released) return
      released = true
      record.activeUses = Math.max(0, record.activeUses - 1)
      if (failed && dracoLoaders.get(path) === record) {
        dracoLoaders.delete(path)
        record.pendingDispose = true
      }
      if (record.pendingDispose && record.activeUses === 0) {
        record.loader.dispose()
      }
    },
  }
}

function borrowKtx2Loader(renderer, path) {
  if (canDetectRendererSupport(renderer)) {
    let byPath = rendererKtx2Loaders.get(renderer)
    if (!byPath) {
      byPath = new Map()
      rendererKtx2Loaders.set(renderer, byPath)
    }
    let record = byPath.get(path)
    if (!record) {
      const loader = new KTX2Loader().setTranscoderPath(path).detectSupport(renderer)
      record = { loader, activeUses: 0, pendingDispose: false }
      byPath.set(path, record)
    }
    record.activeUses++
    let released = false
    return {
      loader: record.loader,
      release({ failed = false } = {}) {
        if (released) return
        released = true
        record.activeUses = Math.max(0, record.activeUses - 1)
        if (failed && byPath.get(path) === record) {
          byPath.delete(path)
          record.pendingDispose = true
        }
        if (record.pendingDispose && record.activeUses === 0) {
          record.loader.dispose()
        }
      },
    }
  }
  const loader = new KTX2Loader().setTranscoderPath(path)
  let released = false
  return {
    loader,
    release() {
      if (released) return
      released = true
      loader.dispose()
    },
  }
}

/** 按 GLB 实际声明的扩展按需挂载 Meshopt / Draco / KTX2 解码器，返回租约释放钩子（保护在途 Worker 不被提前终止）。 */
export async function configureGltfLoader(loader, extensions, options = {}) {
  const releasers = []
  if (extensions.has(MESHOPT_EXTENSION) || extensions.has(KHR_MESHOPT_EXTENSION)) {
    const decoder = options.meshoptDecoder ?? MeshoptDecoder
    if (decoder.ready) await decoder.ready
    loader.setMeshoptDecoder(decoder)
  }
  if (extensions.has(DRACO_EXTENSION)) {
    if (options.dracoLoader) {
      loader.setDRACOLoader(options.dracoLoader)
    } else {
      const leased = borrowDracoLoader(options.dracoDecoderPath ?? defaultDecoderUrl('./decoders/draco/'))
      loader.setDRACOLoader(leased.loader)
      releasers.push(leased.release)
    }
  }
  if (extensions.has(BASISU_EXTENSION)) {
    if (options.ktx2Loader) {
      loader.setKTX2Loader(options.ktx2Loader)
    } else {
      const path = options.ktx2TranscoderPath ?? defaultDecoderUrl('./decoders/basis/')
      const leased = borrowKtx2Loader(options.renderer, path)
      loader.setKTX2Loader(leased.loader)
      releasers.push(leased.release)
    }
  }
  return meta => {
    for (const release of releasers) release(meta)
  }
}

export function disposeRendererDecoders(renderer) {
  if (!renderer) return
  const byPath = rendererKtx2Loaders.get(renderer)
  if (!byPath) return
  rendererKtx2Loaders.delete(renderer)
  for (const record of byPath.values()) {
    record.pendingDispose = true
    // 若仍有共享面板正在使用该 Worker 池解码，待其在途解码结束后再销毁，避免悬空 Promise。
    if (record.activeUses === 0) record.loader.dispose()
  }
}

export function disposeDracoDecoders() {
  for (const [path, record] of dracoLoaders) {
    dracoLoaders.delete(path)
    record.pendingDispose = true
    if (record.activeUses === 0) record.loader.dispose()
  }
}
