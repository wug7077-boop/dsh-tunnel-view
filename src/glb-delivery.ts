import { execFile as execFileCb } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, mkdtemp, open, readdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'
import { inspectGlbStream, type GlbMesh } from './glb-inspect.js'

const execFile = promisify(execFileCb)

const GLB_MAGIC = 0x46546c67
const GLB_JSON_CHUNK = 0x4e4f534a
const GLB_BIN_CHUNK = 0x004e4942
const CACHE_SCHEMA_VERSION = 3
// Basis Universal v2.5 WASM 编码器单张源图上限 12 Mpix，预留安全余量避免越界。
const WASM_KTX2_MAX_TEXELS = 11_500_000
const DEFAULT_PREVIEW_MAX_TEXTURE_SIZE = 512
const KTX2_MAGIC = Uint8Array.from([0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a])
const STALE_TEMP_MAX_AGE_MS = 10 * 60_000
const PUBLISH_LOCK_STALE_MS = 60_000
const PUBLISH_LOCK_TIMEOUT_MS = 5_000

export type GlbDeliveryVariant = 'original' | 'optimized' | 'preview' | 'pending'
export type GlbRequestedVariant = 'original' | 'optimized' | 'preview'
export type GlbKtx2Mode = 'auto' | 'etc1s' | 'uastc'

export interface GlbImageEncodeInput {
  bytes: Uint8Array
  mimeType: string
  isNormalMap: boolean
  isLinearData: boolean
  maxTextureSize: number
  ktx2Mode?: GlbKtx2Mode
  mode?: 'optimized' | 'preview'
  signal?: AbortSignal
}

export interface GlbImageEncodeResult {
  bytes: Uint8Array
  mimeType: 'image/ktx2' | 'image/webp'
  extension: 'KHR_texture_basisu' | 'EXT_texture_webp'
}

export type GlbImageEncoder = (input: GlbImageEncodeInput) => Promise<GlbImageEncodeResult | null>

export interface PreserveStructureOptions {
  minImageBytes?: number
  maxTextureSize?: number
  minSavingsRatio?: number
  minSavingsBytes?: number
  encodeImage?: GlbImageEncoder
  enableMeshopt?: boolean
  textureFormat?: 'auto' | 'ktx2' | 'webp'
  ktx2Mode?: GlbKtx2Mode
  webpQuality?: number
  mode?: 'optimized' | 'preview'
  signal?: AbortSignal
}

export interface TranscodeResult {
  status: 'optimized' | 'passthrough'
  reason?: string
  originalBytes: number
  variantBytes: number
  variantSha256?: string
  encodedImages: number
  geometryCompressed: boolean
}

export interface GlbDeliveryManagerOptions {
  cacheDir?: string
  ephemeral?: boolean
  enabled?: boolean
  enablePreview?: boolean
  previewMaxTextureSize?: number
  minSourceBytes?: number
  maxCacheBytes?: number
  maxConcurrent?: number
  transcodeOptions?: Omit<PreserveStructureOptions, 'signal'>
  transcode?: (inputFile: string, outputFile: string, signal: AbortSignal) => Promise<TranscodeResult>
  transcodePreview?: (inputFile: string, outputFile: string, signal: AbortSignal) => Promise<TranscodeResult>
  onEvent?: (event: { level: 'info' | 'warn'; event: string; message: string }) => void
}

export interface GlbDeliveryResolution {
  variant: GlbDeliveryVariant
  stream: Readable | null
  size: number
  sha256: string
  sourceSha256: string
  originalSize: number
  headers: Record<string, string>
}

interface VariantMeta {
  schemaVersion: number
  status: 'pending_full' | 'optimized' | 'passthrough'
  sourceSha256: string
  originalSize: number
  variantSha256?: string
  variantSize?: number
  encodedImages?: number
  geometryCompressed?: boolean
  previewStatus?: 'ready' | 'skipped'
  previewSha256?: string
  previewSize?: number
  reason?: string
  updatedAt: string
}

export interface ToolAvailability {
  bundledKtx2: boolean
  bundledSharp: boolean
  bundledMeshopt: boolean
  toktx: boolean
  cwebp: boolean
  ffmpegWebp: boolean
  pythonPillow: boolean
  gltfTransform: boolean
}

type WorkerTask =
  | {
    kind: 'ktx2'
    bytes: Uint8Array
    isNormalMap: boolean
    isLinearData: boolean
    maxTextureSize: number
    ktx2Mode: GlbKtx2Mode
  }
  | {
    kind: 'webp'
    bytes: Uint8Array
    isNormalMap: boolean
    maxTextureSize: number
    quality: number
  }
  | {
    kind: 'meshopt'
    bytes: Uint8Array
    quantize: boolean
  }

interface WorkerPayload {
  __dshGlbWorker: true
  task: WorkerTask
}

function dshHome() {
  return process.env.DSH_HOME ?? join(homedir(), '.local', 'state', 'dsh-tunnel-view')
}

function pad4(length: number) {
  return (length + 3) & ~3
}

function floorMultipleOf4(value: number) {
  return Math.max(4, value & ~3)
}

function computeTargetDimensions(
  width: number,
  height: number,
  maxDim: number,
  maxTexels?: number,
  align4 = false,
) {
  let w = width
  let h = height
  let resized = false
  if (maxDim > 0 && (w > maxDim || h > maxDim)) {
    const scale = maxDim / Math.max(w, h)
    w = Math.max(1, Math.round(w * scale))
    h = Math.max(1, Math.round(h * scale))
    resized = true
  }
  if (maxTexels && w * h > maxTexels) {
    const scale = Math.sqrt(maxTexels / (w * h))
    w = Math.max(4, Math.floor(w * scale))
    h = Math.max(4, Math.floor(h * scale))
    resized = true
  }
  if (align4 || (resized && maxTexels)) {
    const aw = floorMultipleOf4(w)
    const ah = floorMultipleOf4(h)
    if (aw !== w || ah !== h) {
      w = aw
      h = ah
      resized = true
    }
  }
  return { width: w, height: h, resized }
}

/** 严格比对两份 GLB 的网格与图元身份，确保派生压缩绝不破坏节点/图元索引或顶点数/面数。 */
export function verifyPreservedGlbStructure(
  source: GlbMesh[],
  derived: GlbMesh[],
): { ok: true } | { ok: false; reason: string } {
  if (source.length !== derived.length) {
    return { ok: false, reason: `网格数量变化（${source.length} -> ${derived.length}）` }
  }
  for (let i = 0; i < source.length; i++) {
    const a = source[i]
    const b = derived[i]
    if (a.glbNodePath !== b.glbNodePath || a.primitiveCount !== b.primitiveCount) {
      return { ok: false, reason: `网格 ${i} 路径或图元数量不一致（${a.glbNodePath} vs ${b.glbNodePath}）` }
    }
    for (let j = 0; j < a.primitives.length; j++) {
      const pa = a.primitives[j]
      const pb = b.primitives[j]
      if (
        pa.gltfNodeIndex !== pb.gltfNodeIndex ||
        pa.gltfMeshIndex !== pb.gltfMeshIndex ||
        pa.primitiveIndex !== pb.primitiveIndex ||
        pa.vertexCount !== pb.vertexCount ||
        pa.triangleCount !== pb.triangleCount
      ) {
        return {
          ok: false,
          reason: `图元身份或几何规模不一致（${a.glbNodePath}#${j}）`,
        }
      }
    }
  }
  return { ok: true }
}

async function executeWorkerTaskInProcess(task: WorkerTask): Promise<Uint8Array | null> {
  if (task.kind === 'webp') {
    const { default: sharp } = await import('sharp')
    const maxDim = Math.max(64, task.maxTextureSize)
    const out = await sharp(task.bytes, { limitInputPixels: 250_000_000 })
      .resize({ width: maxDim, height: maxDim, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: task.isNormalMap ? Math.max(90, task.quality) : task.quality, effort: 4 })
      .toBuffer()
    return new Uint8Array(out.buffer, out.byteOffset, out.byteLength)
  }

  if (task.kind === 'ktx2') {
    const [{ default: sharp }, { encodeToKTX2 }] = await Promise.all([
      import('sharp'),
      import('ktx2-encoder'),
    ])
    const image = sharp(task.bytes, { limitInputPixels: 250_000_000 })
    const meta = await image.metadata()
    if (!meta.width || !meta.height) return null
    // KHR_texture_basisu 要求宽高均为 4 的倍数；无论是否触发缩放均统一对齐。
    const target = computeTargetDimensions(meta.width, meta.height, Math.max(64, task.maxTextureSize), WASM_KTX2_MAX_TEXELS, true)
    let pipelineSharp = sharp(task.bytes, { limitInputPixels: 250_000_000 })
    if (target.resized) {
      pipelineSharp = pipelineSharp.resize(target.width, target.height, { fit: 'fill', kernel: 'lanczos3' })
    }
    const { data, info } = await pipelineSharp.ensureAlpha().raw().toBuffer({ resolveWithObject: true })
    if (info.width % 4 !== 0 || info.height % 4 !== 0) return null
    const rgba = new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    const isLinear = task.isNormalMap || task.isLinearData
    const useUastc = task.ktx2Mode === 'uastc' || (task.ktx2Mode === 'auto' && isLinear)
    const encoded = await encodeToKTX2(task.bytes, {
      isKTX2File: true,
      generateMipmap: true,
      enableDebug: false,
      isSetKTX2SRGBTransferFunc: !isLinear,
      isPerceptual: !isLinear,
      isNormalMap: task.isNormalMap,
      ...(useUastc
        ? {
          isUASTC: true,
          needSupercompression: true,
          uastcLDRQualityLevel: task.isNormalMap ? 1 : 0,
          enableRDO: false,
        }
        : {
          isUASTC: false,
          qualityLevel: 192,
          compressionLevel: 1,
        }),
      imageDecoder: async () => ({ width: info.width, height: info.height, data: rgba }),
    })
    return new Uint8Array(encoded.buffer, encoded.byteOffset, encoded.byteLength)
  }

  if (task.kind === 'meshopt') {
    const [{ NodeIO }, { ALL_EXTENSIONS, EXTMeshoptCompression }, { quantize }, { MeshoptEncoder }] = await Promise.all([
      import('@gltf-transform/core'),
      import('@gltf-transform/extensions'),
      import('@gltf-transform/functions'),
      import('meshoptimizer'),
    ])
    await MeshoptEncoder.ready
    const io = new NodeIO()
      .registerExtensions(ALL_EXTENSIONS)
      .registerDependencies({ 'meshopt.encoder': MeshoptEncoder })
    const doc = await io.readBinary(task.bytes)
    if (task.quantize) {
      await doc.transform(quantize({ quantizePosition: 14, quantizeNormal: 10, quantizeTexcoord: 12 }))
    }
    doc.createExtension(EXTMeshoptCompression)
      .setRequired(true)
      .setEncoderOptions({
        method: task.quantize
          ? EXTMeshoptCompression.EncoderMethod.QUANTIZE
          : EXTMeshoptCompression.EncoderMethod.FILTER,
      })
    const out = await io.writeBinary(doc)
    return new Uint8Array(out.buffer, out.byteOffset, out.byteLength)
  }

  return null
}

function runWorkerTaskIsolated(task: WorkerTask, signal?: AbortSignal, timeoutMs = 180_000): Promise<Uint8Array | null> {
  if (signal?.aborted) return Promise.reject(signal.reason)
  // 精确拷贝单任务载荷并通过 transferList 零克隆移交，避免 workerData 复制整份 GLB backing ArrayBuffer。
  const ownedBytes = task.bytes.slice()
  const isolatedTask: WorkerTask = { ...task, bytes: ownedBytes }
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), {
      execArgv: [],
      workerData: { __dshGlbWorker: true, task: isolatedTask } satisfies WorkerPayload,
      transferList: [ownedBytes.buffer],
      stdout: true,
      stderr: true,
    })
    let settled = false
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      fn()
    }
    const onAbort = () => {
      void worker.terminate()
      finish(() => reject(signal?.reason ?? new Error('任务已中止')))
    }
    const timer = setTimeout(() => {
      void worker.terminate()
      finish(() => resolve(null))
    }, timeoutMs)
    signal?.addEventListener('abort', onAbort, { once: true })
    worker.once('message', (msg: { ok: boolean; bytes?: Uint8Array | null }) => {
      void worker.terminate()
      finish(() => resolve(msg.ok && msg.bytes ? new Uint8Array(msg.bytes) : null))
    })
    worker.once('error', () => {
      void worker.terminate()
      finish(() => resolve(null))
    })
    worker.once('exit', () => {
      finish(() => resolve(null))
    })
  })
}

let cachedTools: Promise<ToolAvailability> | null = null

async function probeCommand(cmd: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFile(cmd, args, { timeout: 5000, maxBuffer: 2 * 1024 * 1024 })
    return stdout
  } catch {
    return null
  }
}

async function probeModule(specifier: string): Promise<boolean> {
  try {
    await import(specifier)
    return true
  } catch {
    return false
  }
}

export function detectSystemEncoders(): Promise<ToolAvailability> {
  cachedTools ??= (async () => {
    const [bundledSharp, bundledKtx2, bundledMeshopt, toktx, cwebp, ffmpegEncoders, pillow, gltfTransform] = await Promise.all([
      probeModule('sharp'),
      probeModule('ktx2-encoder'),
      Promise.all([
        probeModule('@gltf-transform/core'),
        probeModule('@gltf-transform/extensions'),
        probeModule('@gltf-transform/functions'),
        probeModule('meshoptimizer'),
      ]).then(flags => flags.every(Boolean)),
      probeCommand('toktx', ['--version']),
      probeCommand('cwebp', ['-version']),
      probeCommand('ffmpeg', ['-hide_banner', '-encoders']),
      probeCommand('python3', ['-c', 'from PIL import features; print("OK" if features.check("webp") else "")']),
      probeCommand('gltf-transform', ['--version']),
    ])
    return {
      bundledKtx2: bundledKtx2 && bundledSharp,
      bundledSharp,
      bundledMeshopt,
      toktx: toktx !== null,
      cwebp: cwebp !== null,
      ffmpegWebp: Boolean(ffmpegEncoders && /\blibwebp\b/.test(ffmpegEncoders)),
      pythonPillow: Boolean(pillow && pillow.trim() === 'OK'),
      gltfTransform: gltfTransform !== null,
    }
  })()
  return cachedTools
}

async function encodeWithToktx(input: GlbImageEncodeInput, workDir: string): Promise<GlbImageEncodeResult | null> {
  const src = join(workDir, `img-${randomUUID()}.png`)
  const dst = join(workDir, `img-${randomUUID()}.ktx2`)
  try {
    // 统一在进入 toktx 前执行 maxTextureSize 与 4 像素对齐预处理，满足 KHR_texture_basisu 约束。
    const { default: sharp } = await import('sharp')
    const meta = await sharp(input.bytes, { limitInputPixels: 250_000_000 }).metadata()
    if (!meta.width || !meta.height) return null
    const target = computeTargetDimensions(meta.width, meta.height, Math.max(64, input.maxTextureSize), undefined, true)
    let prep = sharp(input.bytes, { limitInputPixels: 250_000_000 })
    if (target.resized) {
      prep = prep.resize(target.width, target.height, { fit: 'fill', kernel: 'lanczos3' })
    }
    const pngBuf = await prep.png().toBuffer()
    await writeFile(src, pngBuf)

    const isLinear = input.isLinearData || input.isNormalMap
    const ktx2Mode = input.ktx2Mode ?? 'auto'
    const useUastc = ktx2Mode === 'uastc' || (ktx2Mode === 'auto' && isLinear)
    const args = [
      '--t2',
      ...(useUastc
        ? ['--encode', 'uastc', '--uastc_quality', input.isNormalMap ? '3' : '2', '--zcmp', '12']
        : ['--encode', 'etc1s', '--qlevel', '192', '--clevel', '1']),
      '--genmipmap',
      ...(isLinear ? ['--assign_oetf', 'linear'] : ['--assign_oetf', 'srgb']),
      ...(input.isNormalMap ? ['--normal_mode'] : []),
      dst, src,
    ]
    await execFile('toktx', args, { signal: input.signal, timeout: 120_000 })
    const out = await readFile(dst)
    return { bytes: new Uint8Array(out.buffer, out.byteOffset, out.byteLength), mimeType: 'image/ktx2', extension: 'KHR_texture_basisu' }
  } catch (error) {
    if (input.signal?.aborted) throw error
    return null
  } finally {
    await Promise.allSettled([rm(src, { force: true }), rm(dst, { force: true })])
  }
}

async function encodeWithBundledKtx2(input: GlbImageEncodeInput): Promise<GlbImageEncodeResult | null> {
  try {
    const bytes = await runWorkerTaskIsolated({
      kind: 'ktx2',
      bytes: input.bytes,
      isNormalMap: input.isNormalMap,
      isLinearData: input.isLinearData,
      maxTextureSize: input.maxTextureSize,
      ktx2Mode: input.ktx2Mode ?? 'auto',
    }, input.signal, 180_000)
    if (!bytes?.byteLength) return null
    return { bytes, mimeType: 'image/ktx2', extension: 'KHR_texture_basisu' }
  } catch (error) {
    if (input.signal?.aborted) throw error
    return null
  }
}

async function encodeWithBundledSharpWebp(input: GlbImageEncodeInput, quality: number): Promise<GlbImageEncodeResult | null> {
  try {
    const bytes = await runWorkerTaskIsolated({
      kind: 'webp',
      bytes: input.bytes,
      isNormalMap: input.isNormalMap,
      maxTextureSize: input.maxTextureSize,
      quality,
    }, input.signal, 120_000)
    if (!bytes?.byteLength) return null
    return { bytes, mimeType: 'image/webp', extension: 'EXT_texture_webp' }
  } catch (error) {
    if (input.signal?.aborted) throw error
    return null
  }
}

async function encodeWithFfmpegWebp(input: GlbImageEncodeInput, workDir: string, quality: number): Promise<GlbImageEncodeResult | null> {
  const ext = input.mimeType === 'image/jpeg' ? '.jpg' : '.png'
  const src = join(workDir, `img-${randomUUID()}${ext}`)
  const dst = join(workDir, `img-${randomUUID()}.webp`)
  await writeFile(src, input.bytes)
  try {
    const maxDim = Math.max(64, input.maxTextureSize)
    const scaleFilter = `scale='min(${maxDim},iw)':'min(${maxDim},ih)':force_original_aspect_ratio=decrease`
    const q = String(input.isNormalMap ? Math.max(90, quality) : quality)
    const args = [
      '-hide_banner', '-loglevel', 'error', '-y', '-i', src,
      '-vf', scaleFilter,
      '-c:v', 'libwebp',
      ...(input.isNormalMap ? ['-lossless', '0'] : []),
      '-quality', q,
      '-compression_level', '4',
      dst,
    ]
    await execFile('ffmpeg', args, { signal: input.signal, timeout: 120_000 })
    const out = await readFile(dst)
    return { bytes: new Uint8Array(out.buffer, out.byteOffset, out.byteLength), mimeType: 'image/webp', extension: 'EXT_texture_webp' }
  } catch {
    return null
  } finally {
    await Promise.allSettled([rm(src, { force: true }), rm(dst, { force: true })])
  }
}

async function encodeWithPillowWebp(input: GlbImageEncodeInput, workDir: string, quality: number): Promise<GlbImageEncodeResult | null> {
  const ext = input.mimeType === 'image/jpeg' ? '.jpg' : '.png'
  const src = join(workDir, `img-${randomUUID()}${ext}`)
  const dst = join(workDir, `img-${randomUUID()}.webp`)
  await writeFile(src, input.bytes)
  try {
    const q = input.isNormalMap ? Math.max(90, quality) : quality
    const maxDim = Math.max(64, input.maxTextureSize)
    const script = [
      'import sys',
      'from PIL import Image',
      'src, dst, max_dim, quality = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4])',
      'Image.MAX_IMAGE_PIXELS = 250_000_000',
      'with Image.open(src) as im:',
      '    if im.width > max_dim or im.height > max_dim:',
      '        im.thumbnail((max_dim, max_dim), Image.Resampling.LANCZOS)',
      '    im.save(dst, format="WEBP", quality=quality, method=4)',
    ].join('\n')
    await execFile('python3', ['-c', script, src, dst, String(maxDim), String(q)], {
      signal: input.signal,
      timeout: 120_000,
    })
    const out = await readFile(dst)
    return { bytes: new Uint8Array(out.buffer, out.byteOffset, out.byteLength), mimeType: 'image/webp', extension: 'EXT_texture_webp' }
  } catch {
    return null
  } finally {
    await Promise.allSettled([rm(src, { force: true }), rm(dst, { force: true })])
  }
}

function createSystemImageEncoder(
  tools: ToolAvailability,
  workDir: string,
  options: { textureFormat: 'auto' | 'ktx2' | 'webp'; webpQuality: number },
): GlbImageEncoder | null {
  const preferKtx2 = options.textureFormat === 'ktx2' || options.textureFormat === 'auto'
  const hasKtx2 = preferKtx2 && (tools.toktx || tools.bundledKtx2)
  const hasWebp = tools.bundledSharp || tools.ffmpegWebp || tools.pythonPillow
  if (!hasKtx2 && !hasWebp) return null

  return async input => {
    if (preferKtx2) {
      if (tools.toktx) {
        const res = await encodeWithToktx(input, workDir)
        if (res) return res
      }
      if (tools.bundledKtx2) {
        const res = await encodeWithBundledKtx2(input)
        if (res) return res
      }
      if (options.textureFormat === 'ktx2') return null
    }
    if (tools.bundledSharp) {
      const res = await encodeWithBundledSharpWebp(input, options.webpQuality)
      if (res) return res
    }
    if (tools.ffmpegWebp) {
      const res = await encodeWithFfmpegWebp(input, workDir, options.webpQuality)
      if (res) return res
    }
    if (tools.pythonPillow) {
      return encodeWithPillowWebp(input, workDir, options.webpQuality)
    }
    return null
  }
}

const SRGB_EXTENSION_SLOTS: Readonly<Record<string, readonly string[]>> = {
  KHR_materials_sheen: ['sheenColorTexture'],
  KHR_materials_specular: ['specularColorTexture'],
  KHR_materials_pbrSpecularGlossiness: ['diffuseTexture', 'specularGlossinessTexture'],
  KHR_materials_diffuse_transmission: ['diffuseTransmissionColorTexture'],
}

const NORMAL_EXTENSION_SLOTS: Readonly<Record<string, readonly string[]>> = {
  KHR_materials_clearcoat: ['clearcoatNormalTexture'],
}

const LINEAR_EXTENSION_SLOTS: Readonly<Record<string, readonly string[]>> = {
  KHR_materials_clearcoat: ['clearcoatTexture', 'clearcoatRoughnessTexture'],
  KHR_materials_sheen: ['sheenRoughnessTexture'],
  KHR_materials_transmission: ['transmissionTexture'],
  KHR_materials_volume: ['thicknessTexture'],
  KHR_materials_specular: ['specularTexture'],
  KHR_materials_iridescence: ['iridescenceTexture', 'iridescenceThicknessTexture'],
  KHR_materials_anisotropy: ['anisotropyTexture'],
  KHR_materials_diffuse_transmission: ['diffuseTransmissionTexture'],
}

function collectImageRoles(doc: Record<string, unknown>) {
  const textures = Array.isArray(doc.textures) ? doc.textures as Record<string, unknown>[] : []
  const materials = Array.isArray(doc.materials) ? doc.materials as Record<string, unknown>[] : []
  const srgbImages = new Set<number>()
  const normalImages = new Set<number>()
  const linearImages = new Set<number>()
  const conflictImages = new Set<number>()
  const imageIndexOfTexture = (textureIndex: unknown): number | null => {
    if (typeof textureIndex !== 'number') return null
    const tex = textures[textureIndex]
    if (!tex) return null
    if (typeof tex.source === 'number') return tex.source
    const ext = tex.extensions as Record<string, Record<string, unknown>> | undefined
    const alt = ext?.EXT_texture_webp?.source ?? ext?.KHR_texture_basisu?.source
    return typeof alt === 'number' ? alt : null
  }
  const markSlot = (slot: unknown, kind: 'srgb' | 'normal' | 'linear' | 'unknown') => {
    const idx = imageIndexOfTexture((slot as Record<string, unknown> | undefined)?.index)
    if (idx === null) return
    if (kind === 'srgb') srgbImages.add(idx)
    else if (kind === 'normal') { normalImages.add(idx); linearImages.add(idx) }
    else if (kind === 'linear') linearImages.add(idx)
    else conflictImages.add(idx)
  }
  for (const mat of materials) {
    const pbr = mat?.pbrMetallicRoughness as Record<string, unknown> | undefined
    markSlot(pbr?.baseColorTexture, 'srgb')
    markSlot(mat?.emissiveTexture, 'srgb')
    markSlot(mat?.normalTexture, 'normal')
    markSlot(pbr?.metallicRoughnessTexture, 'linear')
    markSlot(mat?.occlusionTexture, 'linear')

    const matExts = mat?.extensions as Record<string, Record<string, unknown>> | undefined
    if (!matExts || typeof matExts !== 'object') continue
    for (const [extName, extData] of Object.entries(matExts)) {
      if (!extData || typeof extData !== 'object') continue
      const knownSrgb = SRGB_EXTENSION_SLOTS[extName] ?? []
      const knownNormal = NORMAL_EXTENSION_SLOTS[extName] ?? []
      const knownLinear = LINEAR_EXTENSION_SLOTS[extName] ?? []
      for (const [key, value] of Object.entries(extData)) {
        if (!value || typeof value !== 'object' || typeof (value as Record<string, unknown>).index !== 'number') continue
        if (knownSrgb.includes(key)) markSlot(value, 'srgb')
        else if (knownNormal.includes(key)) markSlot(value, 'normal')
        else if (knownLinear.includes(key)) markSlot(value, 'linear')
        else markSlot(value, 'unknown')
      }
    }
  }
  // 同一张图片同时作为 sRGB 色彩贴图和线性/法线数据贴图时存在 DFD 色彩角色冲突，保持原件不写单一色域的 KTX2。
  for (const idx of srgbImages) {
    if (linearImages.has(idx) || normalImages.has(idx)) conflictImages.add(idx)
  }
  return { normalImages, linearImages, conflictImages }
}

function isKtx2Aligned4(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 28) return false
  for (let i = 0; i < KTX2_MAGIC.length; i++) {
    if (bytes[i] !== KTX2_MAGIC[i]) return false
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const width = view.getUint32(20, true)
  const height = view.getUint32(24, true)
  return width >= 4 && height >= 4 && width % 4 === 0 && height % 4 === 0
}

function isFallbackMeshoptBuffer(bufferDef: Record<string, unknown> | undefined): boolean {
  const exts = bufferDef?.extensions as Record<string, Record<string, unknown>> | undefined
  return exts?.EXT_meshopt_compression?.fallback === true || exts?.KHR_meshopt_compression?.fallback === true
}

function getMeshoptBufferViewExt(bv: Record<string, unknown> | undefined): Record<string, unknown> | null {
  const exts = bv?.extensions as Record<string, Record<string, unknown>> | undefined
  if (!exts) return null
  const ext = exts.EXT_meshopt_compression ?? exts.KHR_meshopt_compression
  return ext && typeof ext === 'object' ? ext : null
}

/**
 * 发布前二进制与真实解码校验：
 * - 验证 GLB 块头、bufferView 与 EXT/KHR_meshopt_compression 偏移越界；
 * - 验证 KTX2 贴图满足 KHR_texture_basisu 的 4 像素对齐约束；
 * - 对含 Meshopt 的派生件调用真实 MeshoptDecoder 解码所有压缩段，阻断任何损坏载荷进入缓存。
 */
async function validateGlbBinaryIntegrity(raw: Buffer): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (raw.byteLength < 20 || raw.readUInt32LE(0) !== GLB_MAGIC || raw.readUInt32LE(4) !== 2) {
    return { ok: false, reason: 'GLB 头无效' }
  }
  if (raw.readUInt32LE(8) !== raw.byteLength) {
    return { ok: false, reason: 'GLB 总长度与文件头不一致' }
  }
  const jsonLength = raw.readUInt32LE(12)
  if (raw.readUInt32LE(16) !== GLB_JSON_CHUNK || 20 + jsonLength > raw.byteLength) {
    return { ok: false, reason: 'GLB JSON 块无效' }
  }
  let doc: Record<string, unknown>
  try {
    doc = JSON.parse(raw.subarray(20, 20 + jsonLength).toString('utf8')) as Record<string, unknown>
  } catch {
    return { ok: false, reason: 'GLB JSON 无法解析' }
  }

  const binHeaderOffset = 20 + jsonLength
  let binSlice: Buffer = Buffer.alloc(0)
  if (binHeaderOffset < raw.byteLength) {
    if (binHeaderOffset + 8 > raw.byteLength || raw.readUInt32LE(binHeaderOffset + 4) !== GLB_BIN_CHUNK) {
      return { ok: false, reason: 'GLB BIN 块头无效' }
    }
    const binLength = raw.readUInt32LE(binHeaderOffset)
    if (binHeaderOffset + 8 + binLength > raw.byteLength) {
      return { ok: false, reason: 'GLB BIN 块截断' }
    }
    binSlice = raw.subarray(binHeaderOffset + 8, binHeaderOffset + 8 + binLength)
  }

  const buffers = Array.isArray(doc.buffers) ? doc.buffers as Record<string, unknown>[] : []
  const bufferViews = Array.isArray(doc.bufferViews) ? doc.bufferViews as Record<string, unknown>[] : []
  const images = Array.isArray(doc.images) ? doc.images as Record<string, unknown>[] : []

  if (buffers[0] && typeof buffers[0].uri !== 'string' && !isFallbackMeshoptBuffer(buffers[0])) {
    const declared = Number(buffers[0].byteLength ?? 0)
    if (!Number.isFinite(declared) || declared < 0 || declared > binSlice.byteLength) {
      return { ok: false, reason: 'GLB buffers[0].byteLength 超出 BIN 块' }
    }
  }

  const meshoptJobs: Array<{
    byteOffset: number
    byteLength: number
    byteStride: number
    count: number
    mode: string
    filter: string
    expectedLength: number
  }> = []

  for (let i = 0; i < bufferViews.length; i++) {
    const bv = bufferViews[i]
    const meshoptExt = getMeshoptBufferViewExt(bv)
    if (meshoptExt) {
      const extBuf = Number(meshoptExt.buffer ?? 0)
      const extOff = Number(meshoptExt.byteOffset ?? 0)
      const extLen = Number(meshoptExt.byteLength ?? 0)
      const count = Number(meshoptExt.count ?? 0)
      const stride = Number(meshoptExt.byteStride ?? 0)
      const mode = typeof meshoptExt.mode === 'string' ? meshoptExt.mode : ''
      const filter = typeof meshoptExt.filter === 'string' ? meshoptExt.filter : 'NONE'
      const expectedLength = Number(bv.byteLength ?? 0)
      if (
        extBuf !== 0 ||
        !Number.isInteger(extOff) || extOff < 0 ||
        !Number.isInteger(extLen) || extLen <= 0 ||
        extOff + extLen > binSlice.byteLength ||
        !Number.isInteger(count) || count <= 0 ||
        !Number.isInteger(stride) || stride <= 0 ||
        count * stride > expectedLength
      ) {
        return { ok: false, reason: `Meshopt bufferView[${i}] 范围或步长无效` }
      }
      meshoptJobs.push({ byteOffset: extOff, byteLength: extLen, byteStride: stride, count, mode, filter, expectedLength })
      continue
    }
    const bufIdx = Number(bv.buffer ?? 0)
    if (bufIdx === 0 && !isFallbackMeshoptBuffer(buffers[0])) {
      const off = Number(bv.byteOffset ?? 0)
      const len = Number(bv.byteLength ?? 0)
      if (!Number.isInteger(off) || off < 0 || !Number.isInteger(len) || len < 0 || off + len > binSlice.byteLength) {
        return { ok: false, reason: `bufferView[${i}] 越界` }
      }
    }
  }

  for (let i = 0; i < images.length; i++) {
    const img = images[i]
    if (img?.mimeType !== 'image/ktx2') continue
    const bvIndex = img.bufferView
    if (typeof bvIndex !== 'number' || !bufferViews[bvIndex]) return { ok: false, reason: `KTX2 image[${i}] 缺少 bufferView` }
    const bv = bufferViews[bvIndex]
    const off = Number(bv.byteOffset ?? 0)
    const len = Number(bv.byteLength ?? 0)
    if (off < 0 || len < 28 || off + len > binSlice.byteLength) return { ok: false, reason: `KTX2 image[${i}] 越界` }
    if (!isKtx2Aligned4(binSlice.subarray(off, off + len))) {
      return { ok: false, reason: `KTX2 image[${i}] 魔数无效或尺寸非 4 像素对齐` }
    }
  }

  if (meshoptJobs.length) {
    try {
      const { MeshoptDecoder } = await import('meshoptimizer')
      await MeshoptDecoder.ready
      for (let i = 0; i < meshoptJobs.length; i++) {
        const job = meshoptJobs[i]
        const target = new Uint8Array(job.count * job.byteStride)
        const src = binSlice.subarray(job.byteOffset, job.byteOffset + job.byteLength)
        MeshoptDecoder.decodeGltfBuffer(
          target,
          job.count,
          job.byteStride,
          src,
          job.mode as 'ATTRIBUTES' | 'TRIANGLES' | 'INDICES',
          job.filter as 'NONE' | 'OCTAHEDRAL' | 'QUATERNION' | 'EXPONENTIAL',
        )
      }
    } catch (error) {
      return { ok: false, reason: `Meshopt 解码校验失败：${error instanceof Error ? error.message : String(error)}` }
    }
  }

  return { ok: true }
}

function addExtension(doc: Record<string, unknown>, name: string) {
  for (const field of ['extensionsUsed', 'extensionsRequired'] as const) {
    const current = Array.isArray(doc[field]) ? [...(doc[field] as string[])] : []
    if (!current.includes(name)) current.push(name)
    doc[field] = current
  }
}

function sha256File(filePath: string): Promise<{ sha256: string; size: number }> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256')
    let size = 0
    const stream = createReadStream(filePath)
    stream.on('data', chunk => {
      size += chunk.length
      hash.update(chunk)
    })
    stream.on('error', reject)
    stream.on('end', () => resolve({ sha256: hash.digest('hex'), size }))
  })
}

function readGlbExtensionsUsed(raw: Buffer): string[] {
  if (raw.byteLength < 20 || raw.readUInt32LE(0) !== GLB_MAGIC || raw.readUInt32LE(4) !== 2) return []
  const jsonLength = raw.readUInt32LE(12)
  if (raw.readUInt32LE(16) !== GLB_JSON_CHUNK || 20 + jsonLength > raw.byteLength) return []
  try {
    const doc = JSON.parse(raw.subarray(20, 20 + jsonLength).toString('utf8')) as Record<string, unknown>
    return Array.isArray(doc.extensionsUsed) ? doc.extensionsUsed.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

async function rewriteGlbImagesInPlace(
  raw: Buffer,
  encodeImage: GlbImageEncoder,
  options: { minImageBytes: number; maxTextureSize: number; mode: 'optimized' | 'preview'; ktx2Mode: GlbKtx2Mode; signal?: AbortSignal },
): Promise<{ buffer: Buffer; encodedImages: number }> {
  if (raw.byteLength < 20) throw new Error('GLB 长度不足。')
  if (raw.readUInt32LE(0) !== GLB_MAGIC || raw.readUInt32LE(4) !== 2) throw new Error('无效的 GLB 魔数或版本。')
  const jsonLength = raw.readUInt32LE(12)
  if (raw.readUInt32LE(16) !== GLB_JSON_CHUNK || 20 + jsonLength > raw.byteLength) throw new Error('无效的 GLB JSON 块。')
  const doc = JSON.parse(raw.subarray(20, 20 + jsonLength).toString('utf8')) as Record<string, unknown>

  const binHeaderOffset = 20 + jsonLength
  let binSlice: Buffer = Buffer.alloc(0)
  if (binHeaderOffset + 8 <= raw.byteLength && raw.readUInt32LE(binHeaderOffset + 4) === GLB_BIN_CHUNK) {
    const binLength = raw.readUInt32LE(binHeaderOffset)
    binSlice = raw.subarray(binHeaderOffset + 8, Math.min(raw.byteLength, binHeaderOffset + 8 + binLength))
  }

  const buffers = Array.isArray(doc.buffers) ? doc.buffers as Record<string, unknown>[] : []
  const images = Array.isArray(doc.images) ? doc.images as Record<string, unknown>[] : []
  const bufferViews = Array.isArray(doc.bufferViews) ? doc.bufferViews as Record<string, unknown>[] : []
  const textures = Array.isArray(doc.textures) ? doc.textures as Record<string, unknown>[] : []
  const accessors = Array.isArray(doc.accessors) ? doc.accessors as Record<string, unknown>[] : []
  const meshes = Array.isArray(doc.meshes) ? doc.meshes as Record<string, unknown>[] : []
  if (!images.length || !bufferViews.length || !buffers.length) return { buffer: raw, encodedImages: 0 }

  // 仅支持单 BIN 块（buffers[0]）或「BIN 块 + EXT/KHR_meshopt_compression fallback 虚拟缓冲」布局；
  // 其它多缓冲或未知缓冲扩展保守跳过重打包，防止损坏原件。
  if (typeof buffers[0]?.uri === 'string' || isFallbackMeshoptBuffer(buffers[0])) {
    return { buffer: raw, encodedImages: 0 }
  }
  for (let b = 1; b < buffers.length; b++) {
    if (!isFallbackMeshoptBuffer(buffers[b])) return { buffer: raw, encodedImages: 0 }
  }

  // 统计哪些 bufferView 被几何/非图片/压缩数据引用，避免改写共享 bufferView。
  const nonImageViews = new Set<number>()
  for (let i = 0; i < bufferViews.length; i++) {
    const bv = bufferViews[i]
    const bvExts = bv?.extensions as Record<string, unknown> | undefined
    if (bvExts && typeof bvExts === 'object') {
      for (const extKey of Object.keys(bvExts)) {
        if (extKey !== 'EXT_meshopt_compression' && extKey !== 'KHR_meshopt_compression') {
          return { buffer: raw, encodedImages: 0 }
        }
      }
    }
    const meshoptExt = getMeshoptBufferViewExt(bv)
    if (meshoptExt) {
      nonImageViews.add(i)
      const extBuf = Number(meshoptExt.buffer ?? 0)
      const extOff = Number(meshoptExt.byteOffset ?? 0)
      const extLen = Number(meshoptExt.byteLength ?? 0)
      if (extBuf !== 0 || extOff < 0 || extLen <= 0 || extOff + extLen > binSlice.byteLength) {
        return { buffer: raw, encodedImages: 0 }
      }
      continue
    }
    const bufIdx = Number(bv?.buffer ?? 0)
    if (bufIdx !== 0) {
      if (!isFallbackMeshoptBuffer(buffers[bufIdx])) return { buffer: raw, encodedImages: 0 }
      nonImageViews.add(i)
    }
  }
  for (const accessor of accessors) {
    if (typeof accessor?.bufferView === 'number') nonImageViews.add(accessor.bufferView)
    const sparse = accessor?.sparse as Record<string, Record<string, unknown>> | undefined
    if (typeof sparse?.indices?.bufferView === 'number') nonImageViews.add(sparse.indices.bufferView)
    if (typeof sparse?.values?.bufferView === 'number') nonImageViews.add(sparse.values.bufferView)
  }
  for (const mesh of meshes) {
    for (const primitive of (mesh?.primitives as Record<string, unknown>[] | undefined) ?? []) {
      const draco = (primitive?.extensions as Record<string, Record<string, unknown>> | undefined)?.KHR_draco_mesh_compression
      if (typeof draco?.bufferView === 'number') nonImageViews.add(draco.bufferView)
    }
  }
  const imageViewRefs = new Map<number, number>()
  for (const img of images) {
    if (typeof img?.bufferView === 'number') {
      imageViewRefs.set(img.bufferView, (imageViewRefs.get(img.bufferView) ?? 0) + 1)
    }
  }

  const { normalImages, linearImages, conflictImages } = collectImageRoles(doc)
  const replacements = new Map<number, Uint8Array>()
  const encodedImageExtensions = new Map<number, 'KHR_texture_basisu' | 'EXT_texture_webp'>()

  for (let i = 0; i < images.length; i++) {
    options.signal?.throwIfAborted()
    const img = images[i]
    const mimeType = typeof img?.mimeType === 'string' ? img.mimeType : ''
    if (mimeType !== 'image/png' && mimeType !== 'image/jpeg' && mimeType !== 'image/webp') continue
    if (mimeType === 'image/webp' && options.mode !== 'preview') continue
    const bvIndex = img?.bufferView
    if (typeof bvIndex !== 'number' || !bufferViews[bvIndex]) continue
    if (nonImageViews.has(bvIndex) || (imageViewRefs.get(bvIndex) ?? 0) !== 1) continue

    const bv = bufferViews[bvIndex]
    const offset = Number(bv.byteOffset ?? 0)
    const length = Number(bv.byteLength ?? 0)
    if (length < options.minImageBytes || offset < 0 || offset + length > binSlice.byteLength) continue

    const sourceBytes = new Uint8Array(binSlice.buffer, binSlice.byteOffset + offset, length)
    const encoded = await encodeImage({
      bytes: sourceBytes,
      mimeType,
      isNormalMap: normalImages.has(i),
      isLinearData: linearImages.has(i),
      maxTextureSize: options.maxTextureSize,
      ktx2Mode: options.ktx2Mode,
      mode: options.mode,
      signal: options.signal,
    })
    if (!encoded || encoded.bytes.byteLength >= length * 0.95) continue
    // 同图同时扮演 sRGB 与线性/未知扩展角色时，禁止写成单一 DFD 传输函数的 KTX2，保留原件避免色彩/数据解码错误。
    if (encoded.extension === 'KHR_texture_basisu' && conflictImages.has(i)) continue
    if (encoded.mimeType === 'image/ktx2' && !isKtx2Aligned4(encoded.bytes)) continue
    replacements.set(bvIndex, encoded.bytes)
    img.mimeType = encoded.mimeType
    encodedImageExtensions.set(i, encoded.extension)
  }

  if (!replacements.size) return { buffer: raw, encodedImages: 0 }

  // 仅为成功转码的图片更新纹理扩展声明，完全不动节点、网格、材质与访问器下标。
  for (const tex of textures) {
    const extObj = tex?.extensions as Record<string, Record<string, unknown>> | undefined
    const sourceIdx = typeof tex?.source === 'number'
      ? tex.source
      : typeof extObj?.EXT_texture_webp?.source === 'number'
        ? extObj.EXT_texture_webp.source
        : null
    if (sourceIdx === null) continue
    const extName = encodedImageExtensions.get(sourceIdx)
    if (!extName) continue
    const extensions = { ...extObj }
    if (extName === 'KHR_texture_basisu') delete extensions.EXT_texture_webp
    extensions[extName] = { source: sourceIdx }
    tex.extensions = extensions
    delete tex.source
    addExtension(doc, extName)
  }

  const chunks: Buffer[] = []
  let cursor = 0
  for (let i = 0; i < bufferViews.length; i++) {
    const bv = bufferViews[i]
    const meshoptExt = getMeshoptBufferViewExt(bv)
    if (meshoptExt) {
      // 保留并重定位 EXT/KHR_meshopt_compression 在 BIN 块中的压缩字节段，不动虚拟 fallback 偏移与解压长度。
      const oldOffset = Number(meshoptExt.byteOffset ?? 0)
      const oldLength = Number(meshoptExt.byteLength ?? 0)
      const slice = binSlice.subarray(oldOffset, oldOffset + oldLength)
      const paddedOffset = pad4(cursor)
      if (paddedOffset > cursor) chunks.push(Buffer.alloc(paddedOffset - cursor))
      meshoptExt.byteOffset = paddedOffset
      chunks.push(slice)
      cursor = paddedOffset + slice.byteLength
      continue
    }
    if (Number(bv.buffer ?? 0) !== 0) {
      // 仅指向虚拟 fallback buffer 且无压缩载荷的视图不占 BIN 空间，保持原样。
      continue
    }
    const replacement = replacements.get(i)
    let slice: Buffer
    if (replacement) {
      slice = Buffer.from(replacement.buffer, replacement.byteOffset, replacement.byteLength)
      delete bv.byteStride
    } else {
      const oldOffset = Number(bv.byteOffset ?? 0)
      const oldLength = Number(bv.byteLength ?? 0)
      slice = binSlice.subarray(oldOffset, oldOffset + oldLength)
    }
    const paddedOffset = pad4(cursor)
    if (paddedOffset > cursor) chunks.push(Buffer.alloc(paddedOffset - cursor))
    bv.byteOffset = paddedOffset
    bv.byteLength = slice.byteLength
    chunks.push(slice)
    cursor = paddedOffset + slice.byteLength
  }
  const paddedBinLength = pad4(cursor)
  if (paddedBinLength > cursor) chunks.push(Buffer.alloc(paddedBinLength - cursor))
  const newBin = Buffer.concat(chunks, paddedBinLength)

  if (buffers[0] && typeof buffers[0] === 'object') {
    buffers[0].byteLength = newBin.byteLength
  }

  const jsonBytes = Buffer.from(JSON.stringify(doc), 'utf8')
  const paddedJsonLength = pad4(jsonBytes.byteLength)
  const jsonPad = Buffer.alloc(paddedJsonLength - jsonBytes.byteLength, 0x20)

  const totalLength = 20 + paddedJsonLength + 8 + newBin.byteLength
  const header = Buffer.alloc(20)
  header.write('glTF', 0, 'ascii')
  header.writeUInt32LE(2, 4)
  header.writeUInt32LE(totalLength, 8)
  header.writeUInt32LE(paddedJsonLength, 12)
  header.writeUInt32LE(GLB_JSON_CHUNK, 16)

  const binHeader = Buffer.alloc(8)
  binHeader.writeUInt32LE(newBin.byteLength, 0)
  binHeader.writeUInt32LE(GLB_BIN_CHUNK, 4)

  return {
    buffer: Buffer.concat([header, jsonBytes, jsonPad, binHeader, newBin], totalLength),
    encodedImages: replacements.size,
  }
}

async function compressMeshoptPreservingStructure(
  stageBuffer: Buffer,
  stageFile: string,
  sourceMeshes: GlbMesh[],
  tools: ToolAvailability | null,
  workDir: string,
  signal?: AbortSignal,
): Promise<{ file: string; bytes: number } | null> {
  const existingExts = readGlbExtensionsUsed(stageBuffer)
  if (
    existingExts.includes('EXT_meshopt_compression') ||
    existingExts.includes('KHR_meshopt_compression') ||
    existingExts.includes('KHR_draco_mesh_compression')
  ) {
    return null
  }

  if (tools?.bundledMeshopt) {
    // 先尝试 quantize + EXTMeshoptCompression(QUANTIZE)，若共享网格触发节点包裹导致结构差异，再回退无量化 FILTER。
    for (const useQuantize of [true, false]) {
      signal?.throwIfAborted()
      try {
        const outBytes = await runWorkerTaskIsolated({
          kind: 'meshopt',
          bytes: new Uint8Array(stageBuffer.buffer, stageBuffer.byteOffset, stageBuffer.byteLength),
          quantize: useQuantize,
        }, signal, 180_000)
        if (!outBytes || outBytes.byteLength >= stageBuffer.byteLength) continue
        const candidate = join(workDir, useQuantize ? 'meshopt-q.glb' : 'meshopt-f.glb')
        await writeFile(candidate, outBytes)
        const inspected = await inspectGlbStream(createReadStream(candidate), outBytes.byteLength)
        const check = verifyPreservedGlbStructure(sourceMeshes, inspected.meshes)
        if (check.ok) return { file: candidate, bytes: outBytes.byteLength }
      } catch (error) {
        if (signal?.aborted) throw error
      }
    }
  }

  if (tools?.gltfTransform) {
    const meshoptFile = join(workDir, 'meshopt-cli.glb')
    try {
      await execFile('gltf-transform', ['meshopt', stageFile, meshoptFile], {
        signal,
        timeout: 180_000,
      })
      const meshoptStat = await stat(meshoptFile)
      if (meshoptStat.size < stageBuffer.byteLength) {
        const meshoptInspect = await inspectGlbStream(createReadStream(meshoptFile), meshoptStat.size)
        const check = verifyPreservedGlbStructure(sourceMeshes, meshoptInspect.meshes)
        if (check.ok) return { file: meshoptFile, bytes: meshoptStat.size }
      }
    } catch (error) {
      if (signal?.aborted) throw error
    }
  }

  return null
}

/**
 * 保结构 GLB 派生压缩：
 * 1. 内置随包部署的 KTX2（WASM BasisU）/ WebP（sharp）贴图编码 + Meshopt（@gltf-transform + meshoptimizer）几何压缩，
 *    无需额外系统部署；宿主机已装原生 toktx / gltf-transform 时自动优先提速；
 * 2. 强制用 inspectGlbStream 校验全部 (gltfNodeIndex, gltfMeshIndex, primitiveIndex, vertexCount, triangleCount) 与原件完全一致；
 * 3. 体积未达到节省阈值或校验不通过时返回 passthrough，绝不破坏业务绑定。
 */
export async function transcodeGlbPreservingStructure(
  inputFile: string,
  outputFile: string,
  options: PreserveStructureOptions = {},
): Promise<TranscodeResult> {
  const mode = options.mode ?? 'optimized'
  const minImageBytes = options.minImageBytes ?? (mode === 'preview' ? 16 * 1024 : 64 * 1024)
  const maxTextureSize = options.maxTextureSize ?? (mode === 'preview' ? DEFAULT_PREVIEW_MAX_TEXTURE_SIZE : 4096)
  const minSavingsRatio = options.minSavingsRatio ?? 0.05
  const minSavingsBytes = options.minSavingsBytes ?? 16 * 1024
  const textureFormat = options.textureFormat ?? (mode === 'preview' ? 'webp' : 'auto')
  const ktx2Mode: GlbKtx2Mode = options.ktx2Mode ?? 'auto'
  const webpQuality = options.webpQuality ?? (mode === 'preview' ? 76 : 85)

  const sourceStat = await stat(inputFile)
  const originalBytes = sourceStat.size
  const sourceInspect = await inspectGlbStream(createReadStream(inputFile), originalBytes)

  const workDir = await mkdtemp(join(tmpdir(), 'dsh-glb-opt-'))
  try {
    const tools = await detectSystemEncoders()
    const encoder = options.encodeImage ?? createSystemImageEncoder(tools, workDir, { textureFormat, webpQuality })
    const raw = await readFile(inputFile)

    let currentBuffer: Buffer = raw
    let encodedImages = 0
    if (encoder) {
      const rewritten = await rewriteGlbImagesInPlace(raw, encoder, {
        minImageBytes,
        maxTextureSize,
        mode,
        ktx2Mode,
        signal: options.signal,
      })
      currentBuffer = rewritten.buffer
      encodedImages = rewritten.encodedImages
    }

    const stageFile = join(workDir, 'stage.glb')
    await writeFile(stageFile, currentBuffer)
    let candidateFile = stageFile
    let geometryCompressed = false

    const allowMeshopt = options.enableMeshopt !== false && (tools.bundledMeshopt || tools.gltfTransform)
    if (allowMeshopt && originalBytes >= 16 * 1024) {
      const meshoptRes = await compressMeshoptPreservingStructure(
        currentBuffer,
        stageFile,
        sourceInspect.meshes,
        tools,
        workDir,
        options.signal,
      )
      if (meshoptRes) {
        candidateFile = meshoptRes.file
        geometryCompressed = true
      }
    }

    if (!encodedImages && !geometryCompressed) {
      return { status: 'passthrough', reason: '无可用压缩项或已是紧凑资源', originalBytes, variantBytes: originalBytes, encodedImages: 0, geometryCompressed: false }
    }

    const candidateStat = await stat(candidateFile)
    const saved = originalBytes - candidateStat.size
    if (saved < minSavingsBytes || saved / originalBytes < minSavingsRatio) {
      return { status: 'passthrough', reason: '压缩收益低于阈值', originalBytes, variantBytes: candidateStat.size, encodedImages, geometryCompressed }
    }

    const derivedInspect = await inspectGlbStream(createReadStream(candidateFile), candidateStat.size)
    const structure = verifyPreservedGlbStructure(sourceInspect.meshes, derivedInspect.meshes)
    if (!structure.ok) {
      return { status: 'passthrough', reason: '结构校验未通过：' + structure.reason, originalBytes, variantBytes: originalBytes, encodedImages: 0, geometryCompressed: false }
    }

    const candidateBytes = await readFile(candidateFile)
    const binaryCheck = await validateGlbBinaryIntegrity(candidateBytes)
    if (!binaryCheck.ok) {
      return { status: 'passthrough', reason: '二进制校验未通过：' + binaryCheck.reason, originalBytes, variantBytes: originalBytes, encodedImages: 0, geometryCompressed: false }
    }

    options.signal?.throwIfAborted()
    await mkdir(join(outputFile, '..'), { recursive: true })
    const tempOut = outputFile + '.' + randomUUID() + '.tmp'
    try {
      await pipeline(createReadStream(candidateFile), createWriteStream(tempOut, { flags: 'wx', mode: 0o600 }), { signal: options.signal })
      const { sha256: variantSha256, size: variantBytes } = await sha256File(tempOut)
      options.signal?.throwIfAborted()
      await rename(tempOut, outputFile)
      return {
        status: 'optimized',
        originalBytes,
        variantBytes,
        variantSha256,
        encodedImages,
        geometryCompressed,
      }
    } catch (error) {
      await rm(tempOut, { force: true }).catch(() => {})
      throw error
    }
  } finally {
    await rm(workDir, { recursive: true, force: true })
  }
}

async function cleanupStaleTempFiles(dir: string) {
  try {
    const cutoff = Date.now() - STALE_TEMP_MAX_AGE_MS
    const names = await readdir(dir)
    for (const name of names) {
      if (!name.endsWith('.tmp') && !name.startsWith('.src-') && !name.startsWith('.lock-')) continue
      const full = join(dir, name)
      const info = await stat(full).catch(() => null)
      if (info?.isFile() && info.mtimeMs < cutoff) {
        await rm(full, { force: true }).catch(() => {})
      }
    }
  } catch {
    // 清理残余临时文件失败不影响主流程。
  }
}

async function withPublishLock<T>(dir: string, key: string, signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
  const lockPath = join(dir, `.lock-${key}`)
  const deadline = Date.now() + PUBLISH_LOCK_TIMEOUT_MS
  let acquired = false
  while (!acquired) {
    signal.throwIfAborted()
    try {
      const fh = await open(lockPath, 'wx', 0o600)
      await fh.close()
      acquired = true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      const info = await stat(lockPath).catch(() => null)
      if (info && Date.now() - info.mtimeMs > PUBLISH_LOCK_STALE_MS) {
        await rm(lockPath, { force: true }).catch(() => {})
        continue
      }
      if (Date.now() >= deadline) break
      await new Promise(resolve => setTimeout(resolve, 25))
    }
  }
  try {
    return await fn()
  } finally {
    if (acquired) await rm(lockPath, { force: true }).catch(() => {})
  }
}

async function copyAndHashStream(
  source: Readable,
  destPath: string,
  signal: AbortSignal,
): Promise<{ sha256: string; size: number }> {
  const hash = createHash('sha256')
  let size = 0
  const out = createWriteStream(destPath, { flags: 'wx', mode: 0o600 })
  const onData = (chunk: Buffer | Uint8Array) => {
    size += chunk.byteLength
    hash.update(chunk)
  }
  source.on('data', onData)
  try {
    await pipeline(source, out, { signal })
    return { sha256: hash.digest('hex'), size }
  } catch (error) {
    source.destroy()
    await rm(destPath, { force: true }).catch(() => {})
    throw error
  } finally {
    source.off('data', onData)
  }
}

export function createGlbDeliveryManager(options: GlbDeliveryManagerOptions = {}) {
  const enabled = options.enabled ?? process.env.DSH_GLB_OPTIMIZE !== '0'
  const enablePreview = options.enablePreview ?? true
  const previewMaxTextureSize = options.previewMaxTextureSize ?? DEFAULT_PREVIEW_MAX_TEXTURE_SIZE
  const minSourceBytes = options.minSourceBytes ?? 256 * 1024
  const maxCacheBytes = options.maxCacheBytes ?? 2 * 1024 ** 3
  const maxConcurrent = Math.max(1, options.maxConcurrent ?? 1)
  const ephemeral = Boolean(options.ephemeral)
  const stopping = new AbortController()

  let dirPromise: Promise<string> | null = null
  const inFlight = new Map<string, Promise<void>>()
  const queue: Array<{ run: () => Promise<void>; cancel: () => void }> = []
  let active = 0

  function ensureDir(): Promise<string> {
    if (!dirPromise) {
      dirPromise = (async () => {
        if (ephemeral && !options.cacheDir) return mkdtemp(join(tmpdir(), 'dsh-glb-variants-'))
        const dir = options.cacheDir ?? join(dshHome(), 'data', 'glb-variants')
        await mkdir(dir, { recursive: true })
        await cleanupStaleTempFiles(dir)
        return dir
      })().catch(error => {
        // 初始化失败时清除缓存 Promise，允许后续瞬态故障恢复后重试。
        dirPromise = null
        throw error
      })
    }
    return dirPromise
  }

  function paths(dir: string, sha256: string) {
    const safe = sha256.toLowerCase()
    return {
      glb: join(dir, safe + '.glb'),
      previewGlb: join(dir, safe + '.preview.glb'),
      meta: join(dir, safe + '.meta.json'),
    }
  }

  async function readMeta(dir: string, sha256: string): Promise<VariantMeta | null> {
    try {
      const parsed = JSON.parse(await readFile(paths(dir, sha256).meta, 'utf8')) as VariantMeta
      if (parsed?.schemaVersion !== CACHE_SCHEMA_VERSION || parsed.sourceSha256 !== sha256.toLowerCase()) return null
      return parsed
    } catch {
      return null
    }
  }

  async function writeMeta(dir: string, sha256: string, meta: VariantMeta) {
    const target = paths(dir, sha256).meta
    const tmp = target + '.' + randomUUID() + '.tmp'
    try {
      await writeFile(tmp, JSON.stringify(meta), 'utf8')
      await rename(tmp, target)
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => {})
      throw error
    }
  }

  async function isHealthyFile(filePath: string, expectedSize: number | undefined): Promise<boolean> {
    if (!expectedSize || expectedSize <= 0) return false
    const info = await stat(filePath).catch(() => null)
    return Boolean(info?.isFile() && info.size === expectedSize)
  }

  async function isMetaHealthy(dir: string, key: string, meta: VariantMeta): Promise<boolean> {
    const target = paths(dir, key)
    if (meta.status === 'pending_full') return false
    if (meta.status === 'optimized') {
      if (!meta.variantSha256 || !(await isHealthyFile(target.glb, meta.variantSize))) return false
    }
    if (meta.previewStatus === 'ready') {
      if (!meta.previewSha256 || !(await isHealthyFile(target.previewGlb, meta.previewSize))) return false
    }
    return true
  }

  async function invalidateCorruptEntry(dir: string, key: string) {
    const target = paths(dir, key)
    await Promise.allSettled([
      rm(target.meta, { force: true }),
      rm(target.glb, { force: true }),
      rm(target.previewGlb, { force: true }),
    ])
  }

  async function evictIfNeeded(dir: string, keepSha256: string) {
    try {
      const files = await readdir(dir)
      const grouped = new Map<string, { sha: string; size: number; mtimeMs: number; files: string[] }>()
      let total = 0
      for (const name of files) {
        let sha: string | null = null
        if (name.endsWith('.preview.glb')) sha = name.slice(0, -'.preview.glb'.length)
        else if (name.endsWith('.glb')) sha = name.slice(0, -4)
        else continue
        if (!/^[0-9a-f]{64}$/.test(sha)) continue
        const info = await stat(join(dir, name)).catch(() => null)
        if (!info?.isFile()) continue
        const entry = grouped.get(sha) ?? { sha, size: 0, mtimeMs: 0, files: [] }
        entry.size += info.size
        entry.mtimeMs = Math.max(entry.mtimeMs, info.mtimeMs)
        entry.files.push(name)
        grouped.set(sha, entry)
        total += info.size
      }
      if (total <= maxCacheBytes) return
      const entries = [...grouped.values()].sort((a, b) => a.mtimeMs - b.mtimeMs)
      for (const entry of entries) {
        if (total <= maxCacheBytes) break
        if (entry.sha === keepSha256.toLowerCase()) continue
        for (const name of entry.files) await rm(join(dir, name), { force: true })
        await rm(join(dir, entry.sha + '.meta.json'), { force: true })
        total -= entry.size
      }
    } catch {
      // 缓存淘汰异常不影响业务主流程。
    }
  }

  function pump() {
    while (active < maxConcurrent && queue.length && !stopping.signal.aborted) {
      const item = queue.shift()!
      active++
      void Promise.resolve()
        .then(() => item.run())
        .catch(() => {})
        .finally(() => {
          active--
          pump()
        })
    }
  }

  function runTranscode(
    sha256: string,
    size: number,
    openOriginal: () => Promise<Readable>,
    opts: { force?: boolean } = {},
  ): Promise<void> {
    const key = sha256.toLowerCase()
    const existing = inFlight.get(key)
    if (existing) return existing
    if (stopping.signal.aborted) return Promise.resolve()
    const job = new Promise<void>(resolve => {
      const execute = async () => {
        if (stopping.signal.aborted) return
        let dir: string | null = null
        let sourceTmp: string | null = null
        let target: ReturnType<typeof paths> | null = null
        try {
          dir = await ensureDir()
          target = paths(dir, key)
          const current = await readMeta(dir, key)
          if (current && !opts.force) {
            if (await isMetaHealthy(dir, key, current)) return
            if (current.status !== 'pending_full') {
              await invalidateCorruptEntry(dir, key)
            }
          }
          sourceTmp = join(dir, `.src-${key}-${randomUUID()}.glb`)
          const stream = await openOriginal()
          if (stopping.signal.aborted) {
            stream.destroy()
            return
          }
          const copied = await copyAndHashStream(stream, sourceTmp, stopping.signal)
          if (copied.size !== size || copied.sha256 !== key) {
            throw new Error(`源资产摘要校验不匹配（期望 ${key.slice(0, 8)}/${size}B，实际 ${copied.sha256.slice(0, 8)}/${copied.size}B）`)
          }

          // 1) 优先生成极轻量的 LOD0 预览变体（512px WebP + Meshopt，百毫秒级完成），尽快服务冷启动首帧。
          let previewReady: { sha256: string; bytes: number } | null = null
          const previewStage = join(dir, `.preview-${key}-${randomUUID()}.glb.tmp`)
          const shouldBuildPreview = enablePreview && (!options.transcode || Boolean(options.transcodePreview))
          if (shouldBuildPreview && !stopping.signal.aborted) {
            try {
              const previewResult = options.transcodePreview
                ? await options.transcodePreview(sourceTmp, previewStage, stopping.signal)
                : await transcodeGlbPreservingStructure(sourceTmp, previewStage, {
                  ...options.transcodeOptions,
                  mode: 'preview',
                  textureFormat: options.transcodeOptions?.encodeImage ? options.transcodeOptions.textureFormat : 'webp',
                  maxTextureSize: Math.min(previewMaxTextureSize, options.transcodeOptions?.maxTextureSize ?? previewMaxTextureSize),
                  signal: stopping.signal,
                })
              if (!stopping.signal.aborted && previewResult.status === 'optimized' && previewResult.variantSha256 && previewResult.encodedImages > 0) {
                previewReady = { sha256: previewResult.variantSha256, bytes: previewResult.variantBytes }
                await withPublishLock(dir, key, stopping.signal, async () => {
                  await rename(previewStage, target!.previewGlb)
                  await writeMeta(dir!, key, {
                    schemaVersion: CACHE_SCHEMA_VERSION,
                    status: 'pending_full',
                    sourceSha256: key,
                    originalSize: size,
                    previewStatus: 'ready',
                    previewSha256: previewReady!.sha256,
                    previewSize: previewReady!.bytes,
                    updatedAt: new Date().toISOString(),
                  })
                  await evictIfNeeded(dir!, key)
                })
              } else {
                await rm(previewStage, { force: true }).catch(() => {})
              }
            } catch {
              await rm(previewStage, { force: true }).catch(() => {})
            }
          }

          // 2) 生成全分辨率保结构优化变体（KTX2 + Meshopt）。
          const fullStage = join(dir, `.full-${key}-${randomUUID()}.glb.tmp`)
          let result: TranscodeResult
          try {
            result = options.transcode
              ? await options.transcode(sourceTmp, fullStage, stopping.signal)
              : await transcodeGlbPreservingStructure(sourceTmp, fullStage, {
                ...options.transcodeOptions,
                mode: 'optimized',
                signal: stopping.signal,
              })
          } catch (error) {
            await rm(fullStage, { force: true }).catch(() => {})
            throw error
          }
          if (stopping.signal.aborted) {
            await rm(fullStage, { force: true }).catch(() => {})
            return
          }
          await withPublishLock(dir, key, stopping.signal, async () => {
            if (result.status === 'optimized' && result.variantSha256) {
              // 若预览版并不显著小于全清优化版（至少小 15%），省略预览以避免前端多一次请求。
              const keepPreview = Boolean(previewReady && previewReady.bytes < result.variantBytes * 0.85)
              if (!keepPreview) {
                await rm(target!.previewGlb, { force: true }).catch(() => {})
                previewReady = null
              }
              await rename(fullStage, target!.glb)
              await writeMeta(dir!, key, {
                schemaVersion: CACHE_SCHEMA_VERSION,
                status: 'optimized',
                sourceSha256: key,
                originalSize: size,
                variantSha256: result.variantSha256,
                variantSize: result.variantBytes,
                encodedImages: result.encodedImages,
                geometryCompressed: result.geometryCompressed,
                previewStatus: keepPreview ? 'ready' : 'skipped',
                ...(previewReady ? { previewSha256: previewReady.sha256, previewSize: previewReady.bytes } : {}),
                updatedAt: new Date().toISOString(),
              })
              await evictIfNeeded(dir!, key)
              options.onEvent?.({
                level: 'info',
                event: 'glb.optimize',
                message: `GLB 派生压缩完成（${key.slice(0, 8)}）：${size} -> ${result.variantBytes} B`
                  + (previewReady ? `（LOD0 预览 ${previewReady.bytes} B）` : ''),
              })
            } else {
              await rm(fullStage, { force: true }).catch(() => {})
              await rm(target!.glb, { force: true }).catch(() => {})
              const keepPreview = Boolean(previewReady && previewReady.bytes < size * 0.85)
              if (!keepPreview) {
                await rm(target!.previewGlb, { force: true }).catch(() => {})
                previewReady = null
              }
              await writeMeta(dir!, key, {
                schemaVersion: CACHE_SCHEMA_VERSION,
                status: 'passthrough',
                sourceSha256: key,
                originalSize: size,
                previewStatus: keepPreview ? 'ready' : 'skipped',
                ...(previewReady ? { previewSha256: previewReady.sha256, previewSize: previewReady.bytes } : {}),
                reason: result.reason,
                updatedAt: new Date().toISOString(),
              })
              // 统一所有发布路径的磁盘配额核算与淘汰（含仅保留预览的 passthrough 分支）。
              await evictIfNeeded(dir!, key)
            }
          })
        } catch (error) {
          if (target) {
            await rm(target.glb, { force: true }).catch(() => {})
            await rm(target.previewGlb, { force: true }).catch(() => {})
          }
          if (!stopping.signal.aborted) {
            options.onEvent?.({
              level: 'warn',
              event: 'glb.optimize.failed',
              message: `GLB 派生压缩失败（${key.slice(0, 8)}），回退原件：${error instanceof Error ? error.message : String(error)}`,
            })
          }
        } finally {
          if (sourceTmp) await rm(sourceTmp, { force: true }).catch(() => {})
        }
      }
      queue.push({
        run: () => execute().finally(resolve),
        cancel: () => resolve(),
      })
      pump()
    }).finally(() => {
      if (inFlight.get(key) === job) inFlight.delete(key)
    })
    inFlight.set(key, job)
    return job
  }

  return {
    enabled,
    async warm({ sha256, size, openOriginal }: { sha256: string; size: number; openOriginal: () => Promise<Readable> }) {
      if (!enabled || stopping.signal.aborted || size < minSourceBytes || !/^[0-9a-f]{64}$/i.test(sha256)) return
      await runTranscode(sha256, size, openOriginal)
    },
    async resolveForDelivery({
      sha256,
      size,
      openOriginal,
      wantOptimized,
      requestedVariant,
      metadataOnly = false,
    }: {
      sha256: string
      size: number
      openOriginal: () => Promise<Readable>
      wantOptimized?: boolean
      requestedVariant?: GlbRequestedVariant
      metadataOnly?: boolean
    }): Promise<GlbDeliveryResolution> {
      const requested: GlbRequestedVariant = requestedVariant ?? (wantOptimized ? 'optimized' : 'original')
      const sourceSha256 = sha256.toLowerCase()
      const baseHeaders = (variant: GlbDeliveryVariant): Record<string, string> => ({
        'x-glb-variant': variant,
        'x-glb-source-sha256': sourceSha256,
        'x-glb-original-bytes': String(size),
        'x-glb-policy-version': String(CACHE_SCHEMA_VERSION),
      })
      const openOrNull = () => (metadataOnly ? Promise.resolve(null) : openOriginal())
      if (requested === 'original' || !enabled || stopping.signal.aborted || size < minSourceBytes || !/^[0-9a-f]{64}$/i.test(sourceSha256)) {
        return {
          variant: 'original',
          stream: await openOrNull(),
          size,
          sha256,
          sourceSha256,
          originalSize: size,
          headers: requested !== 'original' ? baseHeaders('original') : { 'x-glb-source-sha256': sourceSha256 },
        }
      }
      let dir: string
      try {
        dir = await ensureDir()
      } catch (error) {
        options.onEvent?.({
          level: 'warn',
          event: 'glb.cache.unavailable',
          message: `GLB 派生缓存目录不可用，回退原件：${error instanceof Error ? error.message : String(error)}`,
        })
        return {
          variant: 'original',
          stream: await openOrNull(),
          size,
          sha256,
          sourceSha256,
          originalSize: size,
          headers: baseHeaders('original'),
        }
      }
      const meta = await readMeta(dir, sourceSha256)
      let needsRebuild = false

      // 优先响应 LOD0 预览请求（若预览可用）；若预览已跳过且全清版已就绪，则直接返回全清版减少一次往返。
      if (requested === 'preview' && meta?.previewStatus === 'ready' && meta.previewSha256 && meta.previewSize) {
        const target = paths(dir, sourceSha256).previewGlb
        try {
          const info = await stat(target)
          if (info.isFile() && info.size === meta.previewSize) {
            const fullHealthy = meta.status === 'optimized'
              ? await isHealthyFile(paths(dir, sourceSha256).glb, meta.variantSize)
              : false
            const stream = metadataOnly ? null : (await open(target, 'r')).createReadStream()
            const now = new Date()
            void utimes(target, now, now).catch(() => {})
            if (meta.status === 'pending_full' || (meta.status === 'optimized' && !fullHealthy)) {
              if (meta.status === 'optimized' && !fullHealthy) {
                await rm(paths(dir, sourceSha256).meta, { force: true }).catch(() => {})
              }
              void runTranscode(sourceSha256, size, openOriginal, { force: !fullHealthy && meta.status === 'optimized' })
            }
            return {
              variant: 'preview',
              stream,
              size: meta.previewSize,
              sha256: meta.previewSha256,
              sourceSha256,
              originalSize: size,
              headers: {
                ...baseHeaders('preview'),
                'x-glb-variant-sha256': meta.previewSha256,
                'x-glb-full-ready': fullHealthy ? '1' : '0',
                'x-glb-full-status': fullHealthy ? 'optimized' : meta.status === 'passthrough' ? 'passthrough' : 'pending',
              },
            }
          }
          needsRebuild = true
        } catch {
          needsRebuild = true
        }
      }

      if (meta?.status === 'optimized' && meta.variantSha256 && meta.variantSize) {
        const target = paths(dir, sourceSha256).glb
        try {
          const info = await stat(target)
          if (info.isFile() && info.size === meta.variantSize) {
            const stream = metadataOnly ? null : (await open(target, 'r')).createReadStream()
            const now = new Date()
            void utimes(target, now, now).catch(() => {})
            return {
              variant: 'optimized',
              stream,
              size: meta.variantSize,
              sha256: meta.variantSha256,
              sourceSha256,
              originalSize: size,
              headers: {
                ...baseHeaders('optimized'),
                'x-glb-variant-sha256': meta.variantSha256,
              },
            }
          }
          needsRebuild = true
        } catch {
          needsRebuild = true
        }
      }
      if (needsRebuild) {
        // 派生文件与元数据失配时原子失效旧元数据并重建，不再卡死在 pending。
        await invalidateCorruptEntry(dir, sourceSha256)
      } else if (meta?.status === 'passthrough') {
        return {
          variant: 'original',
          stream: await openOrNull(),
          size,
          sha256,
          sourceSha256,
          originalSize: size,
          headers: baseHeaders('original'),
        }
      }
      // 存量资源首次按优化/预览通道访问或失配自愈：本次零阻塞直出原件，后台异步触发去重保结构转码。
      void runTranscode(sourceSha256, size, openOriginal, { force: needsRebuild })
      return {
        variant: 'pending',
        stream: await openOrNull(),
        size,
        sha256,
        sourceSha256,
        originalSize: size,
        headers: baseHeaders('pending'),
      }
    },
    async waitForIdle() {
      while (inFlight.size) {
        await Promise.allSettled([...inFlight.values()])
      }
    },
    async close() {
      stopping.abort()
      const cancelled = queue.splice(0, queue.length)
      for (const item of cancelled) item.cancel()
      await Promise.allSettled([...inFlight.values()])
      if (ephemeral && !options.cacheDir && dirPromise) {
        const dir = await dirPromise.catch(() => null)
        if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {})
      }
    },
  }
}

export type GlbDeliveryManager = ReturnType<typeof createGlbDeliveryManager>

if (!isMainThread && workerData && typeof workerData === 'object' && (workerData as Record<string, unknown>).__dshGlbWorker === true) {
  const payload = workerData as WorkerPayload
  executeWorkerTaskInProcess(payload.task)
    .then(bytes => {
      if (bytes) {
        const copy = bytes.slice()
        parentPort?.postMessage({ ok: true, bytes: copy }, [copy.buffer])
      } else {
        parentPort?.postMessage({ ok: false, bytes: null })
      }
    })
    .catch(() => {
      parentPort?.postMessage({ ok: false, bytes: null })
    })
}
