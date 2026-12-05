import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readdir, readFile, stat } from 'node:fs/promises'
import { basename, dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const GLB_MAGIC = 0x46546c67
const GLB_JSON_CHUNK = 0x4e4f534a
const GLB_BIN_CHUNK = 0x004e4942

function parsePngDimensions(bytes) {
  if (bytes.byteLength < 24) return null
  if (bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return { width: view.getUint32(16, false), height: view.getUint32(20, false) }
}

function parseJpegDimensions(bytes) {
  if (bytes.byteLength < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null
  let offset = 2
  while (offset + 9 < bytes.byteLength) {
    if (bytes[offset] !== 0xff) { offset++; continue }
    const marker = bytes[offset + 1]
    if (marker === 0xd9 || marker === 0xda) break
    const length = (bytes[offset + 2] << 8) | bytes[offset + 3]
    if (length < 2) break
    if ((marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7)
      || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf)) {
      const height = (bytes[offset + 5] << 8) | bytes[offset + 6]
      const width = (bytes[offset + 7] << 8) | bytes[offset + 8]
      return { width, height }
    }
    offset += 2 + length
  }
  return null
}

function parseKtx2Dimensions(bytes) {
  // KTX2 identifier (12B) + vkFormat(4) + typeSize(4) + pixelWidth(4) + pixelHeight(4)
  if (bytes.byteLength < 28) return null
  const magic = [0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a]
  for (let i = 0; i < magic.length; i++) if (bytes[i] !== magic[i]) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return { width: view.getUint32(20, true), height: view.getUint32(24, true) }
}

function parseWebpDimensions(bytes) {
  if (bytes.byteLength < 30) return null
  const ascii = (start, len) => String.fromCharCode(...bytes.subarray(start, start + len))
  if (ascii(0, 4) !== 'RIFF' || ascii(8, 4) !== 'WEBP') return null
  const chunk = ascii(12, 4)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (chunk === 'VP8X') {
    const width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16))
    const height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16))
    return { width, height }
  }
  if (chunk === 'VP8 ' && bytes.byteLength >= 30) {
    return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff }
  }
  if (chunk === 'VP8L' && bytes.byteLength >= 25) {
    const bits = view.getUint32(21, true)
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }
  }
  return null
}

function imageDimensions(bytes, mimeType) {
  if (mimeType === 'image/png') return parsePngDimensions(bytes)
  if (mimeType === 'image/jpeg') return parseJpegDimensions(bytes)
  if (mimeType === 'image/ktx2') return parseKtx2Dimensions(bytes)
  if (mimeType === 'image/webp') return parseWebpDimensions(bytes)
  return parsePngDimensions(bytes) ?? parseJpegDimensions(bytes) ?? parseKtx2Dimensions(bytes) ?? parseWebpDimensions(bytes)
}

function estimateVramBytes(dimensions, mimeType) {
  if (!dimensions) return 0
  const pixels = dimensions.width * dimensions.height
  // 含 Mipmap 约 1.333x；KTX2 GPU 压缩态（BC7/ASTC/ETC2）按 ~1 字节/像素估，未压缩 RGBA8 按 4 字节/像素估。
  const bytesPerPixel = mimeType === 'image/ktx2' ? 1 : 4
  return Math.round(pixels * bytesPerPixel * 1.333)
}

/** 纯离线解析 GLB 缓冲，拆分几何/贴图体积占比、GPU 显存估算与已用扩展。 */
export function analyzeGlbBuffer(input) {
  const bytes = ArrayBuffer.isView(input)
    ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
    : new Uint8Array(input)
  if (bytes.byteLength < 20) throw new Error('无效 GLB：文件长度不足 20 字节。')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (view.getUint32(0, true) !== GLB_MAGIC || view.getUint32(4, true) !== 2) {
    throw new Error('无效 GLB：文件头不是 glTF 2.0 二进制格式。')
  }
  const totalBytes = view.getUint32(8, true)
  const jsonLength = view.getUint32(12, true)
  if (view.getUint32(16, true) !== GLB_JSON_CHUNK || 20 + jsonLength > bytes.byteLength) {
    throw new Error('无效 GLB：缺少完整的 JSON 块。')
  }
  const doc = JSON.parse(new TextDecoder('utf-8').decode(bytes.subarray(20, 20 + jsonLength)))
  let binOffset = 20 + jsonLength
  let binLength = 0
  let binSlice = new Uint8Array(0)
  if (binOffset + 8 <= bytes.byteLength && view.getUint32(binOffset + 4, true) === GLB_BIN_CHUNK) {
    binLength = view.getUint32(binOffset, true)
    binOffset += 8
    binSlice = bytes.subarray(binOffset, Math.min(bytes.byteLength, binOffset + binLength))
  }

  const bufferViews = Array.isArray(doc.bufferViews) ? doc.bufferViews : []
  const accessors = Array.isArray(doc.accessors) ? doc.accessors : []
  const images = Array.isArray(doc.images) ? doc.images : []
  const meshes = Array.isArray(doc.meshes) ? doc.meshes : []
  const extensionsUsed = Array.isArray(doc.extensionsUsed) ? [...doc.extensionsUsed] : []

  const geometryViews = new Set()
  const imageViews = new Set()
  for (const accessor of accessors) {
    if (typeof accessor?.bufferView === 'number') geometryViews.add(accessor.bufferView)
    if (typeof accessor?.sparse?.indices?.bufferView === 'number') geometryViews.add(accessor.sparse.indices.bufferView)
    if (typeof accessor?.sparse?.values?.bufferView === 'number') geometryViews.add(accessor.sparse.values.bufferView)
  }
  for (const mesh of meshes) {
    for (const primitive of mesh?.primitives ?? []) {
      const draco = primitive?.extensions?.KHR_draco_mesh_compression
      if (typeof draco?.bufferView === 'number') geometryViews.add(draco.bufferView)
    }
  }

  const imageDetails = images.map((img, index) => {
    const bvIndex = img?.bufferView
    const mimeType = typeof img?.mimeType === 'string' ? img.mimeType : 'unknown'
    let byteLength = 0
    let dimensions = null
    if (typeof bvIndex === 'number' && bufferViews[bvIndex]) {
      imageViews.add(bvIndex)
      const bv = bufferViews[bvIndex]
      const offset = Number(bv.byteOffset ?? 0)
      byteLength = Number(bv.byteLength ?? 0)
      if (offset >= 0 && offset + byteLength <= binSlice.byteLength) {
        dimensions = imageDimensions(binSlice.subarray(offset, offset + byteLength), mimeType)
      }
    }
    return {
      index,
      name: img?.name || `image_${index}`,
      mimeType,
      bytes: byteLength,
      width: dimensions?.width ?? null,
      height: dimensions?.height ?? null,
      estimatedVramBytes: estimateVramBytes(dimensions, mimeType),
    }
  })

  let geometryBytes = 0
  let imageBytes = 0
  let otherBinaryBytes = 0
  bufferViews.forEach((bv, index) => {
    const ext = bv?.extensions?.EXT_meshopt_compression
    const len = Number(ext?.byteLength ?? bv?.byteLength ?? 0)
    if (imageViews.has(index)) imageBytes += len
    else if (geometryViews.has(index)) geometryBytes += len
    else otherBinaryBytes += len
  })

  let totalVertices = 0
  let totalTriangles = 0
  const meshDetails = meshes.map((mesh, index) => {
    let vertices = 0
    let triangles = 0
    for (const primitive of mesh?.primitives ?? []) {
      const pos = typeof primitive?.attributes?.POSITION === 'number' ? accessors[primitive.attributes.POSITION] : null
      const idx = typeof primitive?.indices === 'number' ? accessors[primitive.indices] : null
      const vCount = Number(pos?.count ?? 0)
      const eCount = Number(idx?.count ?? vCount)
      const mode = typeof primitive?.mode === 'number' ? primitive.mode : 4
      const tCount = mode === 4 ? Math.floor(eCount / 3) : mode === 5 || mode === 6 ? Math.max(0, eCount - 2) : 0
      vertices += vCount
      triangles += tCount
    }
    totalVertices += vertices
    totalTriangles += triangles
    return { index, name: mesh?.name || `mesh_${index}`, vertices, triangles }
  })

  const estimatedTextureVramBytes = imageDetails.reduce((sum, img) => sum + img.estimatedVramBytes, 0)
  const recommendations = []
  if (!extensionsUsed.includes('EXT_meshopt_compression') && !extensionsUsed.includes('KHR_draco_mesh_compression') && geometryBytes > 256 * 1024) {
    recommendations.push('几何未压缩：建议使用 --geometry meshopt（首帧解码快，适合大地形）压缩顶点与索引。')
  }
  if (imageDetails.some(img => img.mimeType !== 'image/ktx2' && img.bytes > 256 * 1024)) {
    recommendations.push('存在未 GPU 压缩的大贴图：建议使用 --textures ktx2（UASTC/ETC1S）同步降低传输体积与显存峰值。')
  }
  if (meshDetails.some(mesh => mesh.triangles > 100_000)) {
    recommendations.push('存在超过 10 万面的单体 Mesh：建议离线空间分块或按距减面以启用视锥剔除。')
  }

  return {
    totalBytes: Math.max(totalBytes, bytes.byteLength),
    jsonBytes: jsonLength,
    binaryBytes: binLength,
    geometryBytes,
    imageBytes,
    otherBinaryBytes,
    meshCount: meshes.length,
    totalVertices,
    totalTriangles,
    imageCount: images.length,
    estimatedTextureVramBytes,
    extensionsUsed,
    topMeshes: [...meshDetails].sort((a, b) => b.triangles - a.triangles).slice(0, 10),
    topImages: [...imageDetails].sort((a, b) => b.bytes - a.bytes).slice(0, 10),
    recommendations,
  }
}

function mb(bytes) {
  return (bytes / (1024 * 1024)).toFixed(2) + ' MB'
}

function pct(part, total) {
  return total > 0 ? ((part / total) * 100).toFixed(1) + '%' : '0.0%'
}

function printReport(label, report) {
  console.log(`\n=== ${label} ===`)
  console.log(`总体积: ${mb(report.totalBytes)} (${report.totalBytes.toLocaleString()} B)`)
  console.log(`  几何缓冲: ${mb(report.geometryBytes)} (${pct(report.geometryBytes, report.totalBytes)})`)
  console.log(`  内嵌贴图: ${mb(report.imageBytes)} (${pct(report.imageBytes, report.totalBytes)}) · 估算显存(含Mip): ${mb(report.estimatedTextureVramBytes)}`)
  console.log(`  JSON 目录: ${mb(report.jsonBytes)} · 其他缓冲: ${mb(report.otherBinaryBytes)}`)
  console.log(`网格: ${report.meshCount} 个 · 顶点 ${report.totalVertices.toLocaleString()} · 三角面 ${report.totalTriangles.toLocaleString()}`)
  console.log(`已用扩展: ${report.extensionsUsed.length ? report.extensionsUsed.join(', ') : '(无压缩扩展)'}`)
  if (report.topImages.length) {
    console.log('最大贴图:')
    for (const img of report.topImages.slice(0, 5)) {
      const dim = img.width && img.height ? `${img.width}x${img.height}` : '未知尺寸'
      console.log(`  - ${img.name} [${img.mimeType}, ${dim}]: 文件 ${mb(img.bytes)}, 估算显存 ${mb(img.estimatedVramBytes)}`)
    }
  }
  if (report.topMeshes.length) {
    console.log('最大网格:')
    for (const m of report.topMeshes.slice(0, 5)) {
      console.log(`  - ${m.name}: ${m.vertices.toLocaleString()} 顶点 / ${m.triangles.toLocaleString()} 面`)
    }
  }
  if (report.recommendations.length) {
    console.log('优化建议:')
    for (const item of report.recommendations) console.log(`  * ${item}`)
  }
}

function parseArgs(argv) {
  const opts = {
    input: null,
    output: null,
    inspectOnly: false,
    fullOptimize: false,
    warmDir: null,
    cacheDir: null,
    geometry: 'meshopt',
    textures: 'ktx2',
    ktx2Mode: 'uastc',
    textureSize: 4096,
    simplify: null,
    dryRun: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--inspect') opts.inspectOnly = true
    else if (arg === '--full-optimize') opts.fullOptimize = true
    else if (arg === '--warm-dir') opts.warmDir = argv[++i]
    else if (arg === '--cache-dir') opts.cacheDir = argv[++i]
    else if (arg === '--dry-run') opts.dryRun = true
    else if (arg === '--out' || arg === '-o') opts.output = argv[++i]
    else if (arg === '--geometry') opts.geometry = argv[++i]
    else if (arg === '--textures') opts.textures = argv[++i]
    else if (arg === '--ktx2-mode') opts.ktx2Mode = argv[++i]
    else if (arg === '--texture-size') opts.textureSize = Number(argv[++i])
    else if (arg === '--simplify') opts.simplify = Number(argv[++i])
    else if (arg === '--help' || arg === '-h') return null
    else if (!arg.startsWith('-') && !opts.input) opts.input = arg
    else throw new Error('未知参数：' + arg)
  }
  return opts
}

function hasCommand(name) {
  const result = spawnSync('which', [name], { stdio: 'ignore' })
  return result.status === 0
}

export function resolveStrictTranscodeOptions(opts) {
  if (opts.geometry === 'draco') {
    throw new Error('严格保结构模式不支持 --geometry draco（会破坏节点/图元结构）；请改用 --geometry meshopt|none 或显式加 --full-optimize。')
  }
  if (opts.geometry !== 'meshopt' && opts.geometry !== 'none') {
    throw new Error('不支持的 --geometry 模式：' + opts.geometry)
  }
  if (opts.textures !== 'ktx2' && opts.textures !== 'webp' && opts.textures !== 'none') {
    throw new Error('不支持的 --textures 模式：' + opts.textures)
  }
  if (opts.ktx2Mode !== 'uastc' && opts.ktx2Mode !== 'etc1s') {
    throw new Error('不支持的 --ktx2-mode 模式：' + opts.ktx2Mode)
  }
  if (Number.isFinite(opts.simplify) && opts.simplify > 0 && opts.simplify < 1) {
    throw new Error('--simplify 仅在 --full-optimize 模式下可用，严格保结构模式禁止简化网格。')
  }
  return {
    maxTextureSize: opts.textureSize,
    enableMeshopt: opts.geometry === 'meshopt',
    ktx2Mode: opts.ktx2Mode,
    ...(opts.textures === 'none'
      ? { encodeImage: async () => null }
      : { textureFormat: opts.textures }),
  }
}

export function buildGltfTransformArgs(input, output, opts) {
  const args = ['optimize', input, output]
  if (opts.geometry === 'meshopt') args.push('--compress', 'meshopt')
  else if (opts.geometry === 'draco') args.push('--compress', 'draco')
  else if (opts.geometry === 'none') args.push('--compress', 'false')
  else throw new Error('不支持的 --geometry 模式：' + opts.geometry)

  if (opts.textures === 'ktx2') {
    args.push('--texture-compress', opts.ktx2Mode === 'etc1s' ? 'etc1s' : 'uastc')
  } else if (opts.textures === 'webp') {
    args.push('--texture-compress', 'webp')
  } else if (opts.textures === 'none') {
    args.push('--texture-compress', 'false')
  } else {
    throw new Error('不支持的 --textures 模式：' + opts.textures)
  }
  if (Number.isFinite(opts.textureSize) && opts.textureSize > 0) {
    args.push('--texture-size', String(opts.textureSize))
  }
  if (Number.isFinite(opts.simplify) && opts.simplify > 0 && opts.simplify < 1) {
    args.push('--simplify', 'true', '--simplify-ratio', String(opts.simplify))
  } else {
    args.push('--simplify', 'false')
  }
  return args
}

async function sha256OfFile(filePath) {
  const hash = createHash('sha256')
  let size = 0
  for await (const chunk of createReadStream(filePath)) {
    size += chunk.length
    hash.update(chunk)
  }
  return { sha256: hash.digest('hex'), size }
}

async function main(argv) {
  const opts = parseArgs(argv)
  if (!opts || (!opts.input && !opts.warmDir)) {
    console.log(`用法:
  node scripts/tools/optimize-glb.mjs <input.glb> --inspect
  node scripts/tools/optimize-glb.mjs <input.glb> --out <output.glb> [选项]
  node scripts/tools/optimize-glb.mjs --warm-dir <assets-dir> [--cache-dir <dir>]

选项:
  --inspect                      仅分析 GLB 几何/贴图体积构成与显存估算
  --out, -o <file>               输出压缩后的 GLB 路径（默认 <name>.optimized.glb）
                                 默认使用严格保结构模式（不动节点与图元索引，兼容植被绑定）
  --warm-dir <dir>               批量扫描存量 GLB 目录并预热服务端派生压缩缓存
  --cache-dir <dir>              配合 --warm-dir 指定派生缓存输出目录（默认 $DSH_HOME/data/glb-variants）
  --full-optimize                显式启用 gltf-transform optimize（可能重排节点/合并网格，仅用于未绑植被模型）
  --geometry meshopt|draco|none  几何压缩方式（默认 meshopt）
  --textures ktx2|webp|none      贴图压缩方式（--full-optimize 模式下使用，默认 ktx2）
  --ktx2-mode uastc|etc1s        KTX2 编码模式（默认 uastc）
  --texture-size <px>            限制贴图最大边长（默认 4096）
  --simplify <0..1>              仅 --full-optimize 下生效：网格简化比例
  --dry-run                      仅打印将要执行的优化命令`)
    process.exitCode = opts ? 1 : 0
    return
  }

  if (opts.warmDir) {
    const { createGlbDeliveryManager } = await import('../../dist/glb-delivery.js')
    const sourceDir = resolve(opts.warmDir)
    const manager = createGlbDeliveryManager({
      cacheDir: opts.cacheDir ? resolve(opts.cacheDir) : undefined,
      transcodeOptions: { maxTextureSize: opts.textureSize },
      onEvent: event => console.log(`[${event.level}] ${event.message}`),
    })
    try {
      const entries = await readdir(sourceDir, { withFileTypes: true })
      const files = entries.filter(e => e.isFile() && /\.glb$/i.test(e.name)).map(e => join(sourceDir, e.name))
      console.log(`扫描到 ${files.length} 份 GLB，开始保结构派生预热...`)
      for (const file of files) {
        const { sha256, size } = await sha256OfFile(file)
        await manager.warm({ sha256, size, openOriginal: async () => createReadStream(file) })
      }
      console.log('存量派生缓存预热完成。')
    } finally {
      await manager.close()
    }
    return
  }

  const input = resolve(opts.input)
  await stat(input)
  const before = analyzeGlbBuffer(await readFile(input))
  printReport('优化前体检: ' + basename(input), before)
  if (opts.inspectOnly) return

  const output = resolve(opts.output ?? join(dirname(input), basename(input, extname(input)) + '.optimized.glb'))
  if (!opts.fullOptimize) {
    let strictOptions
    try {
      strictOptions = resolveStrictTranscodeOptions(opts)
    } catch (error) {
      console.error('参数错误:', error instanceof Error ? error.message : String(error))
      process.exitCode = 1
      return
    }
    const { transcodeGlbPreservingStructure } = await import('../../dist/glb-delivery.js')
    console.log('\n执行严格保结构压缩（内置 KTX2/WebP + Meshopt，不动节点/图元索引，兼容植被绑定）...')
    if (opts.dryRun) {
      console.log('严格模式参数:', JSON.stringify({
        geometry: opts.geometry,
        textures: opts.textures,
        ktx2Mode: opts.ktx2Mode,
        textureSize: opts.textureSize,
      }))
      return
    }
    const result = await transcodeGlbPreservingStructure(input, output, strictOptions)
    if (result.status !== 'optimized') {
      console.log('未生成更小的保结构派生文件：' + (result.reason ?? '已是紧凑格式'))
      return
    }
    const after = analyzeGlbBuffer(await readFile(output))
    printReport('优化后体检: ' + basename(output), after)
    console.log(`\n压缩结果: ${mb(before.totalBytes)} -> ${mb(after.totalBytes)} (缩减 ${pct(before.totalBytes - after.totalBytes, before.totalBytes)})`)
    console.log(`贴图显存估算: ${mb(before.estimatedTextureVramBytes)} -> ${mb(after.estimatedTextureVramBytes)}`)
    return
  }

  const args = buildGltfTransformArgs(input, output, opts)
  const cli = hasCommand('gltf-transform') ? ['gltf-transform', args] : ['npx', ['--yes', '@gltf-transform/cli', ...args]]

  if (opts.textures === 'ktx2' && !hasCommand('ktx') && !hasCommand('toktx')) {
    console.warn('\n提示: 当前 PATH 未检测到 ktx / toktx（KTX-Software），--textures ktx2 需要先安装 KTX-Software，或改用 --textures webp。')
  }
  console.log('\n执行命令:', cli[0], cli[1].join(' '))
  if (opts.dryRun) return

  const run = spawnSync(cli[0], cli[1], { stdio: 'inherit' })
  if (run.status !== 0) {
    process.exitCode = run.status ?? 1
    return
  }
  const after = analyzeGlbBuffer(await readFile(output))
  printReport('优化后体检: ' + basename(output), after)
  console.log(`\n压缩结果: ${mb(before.totalBytes)} -> ${mb(after.totalBytes)} (缩减 ${pct(before.totalBytes - after.totalBytes, before.totalBytes)})`)
  console.log(`贴图显存估算: ${mb(before.estimatedTextureVramBytes)} -> ${mb(after.estimatedTextureVramBytes)}`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2))
}
