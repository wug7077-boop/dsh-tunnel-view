import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerHooks } from 'node:module'
import test, { after } from 'node:test'
import { setImmediate as flush, setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { Box3, BoxGeometry, Group, Mesh, MeshPhysicalMaterial, MeshStandardMaterial, Scene, ShaderLib, Texture, Vector3 } from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import * as terrainPlugin from 'dsh-tunnel-view/terrain'
import { terrainApiPath } from 'dsh-tunnel-view/terrain-contract'
import { inspectGlbStream } from '../dist/glb-inspect.js'
import { createGlbDeliveryManager, detectSystemEncoders, transcodeGlbPreservingStructure, verifyPreservedGlbStructure } from '../dist/glb-delivery.js'
import rendererPlugin from '../packages/dsh-seedthree-renderer/dist/index.js'
import { registerLegacyVegetationRoutes } from '../dist/vegetation-renderer.js'
import { openTerrainStore } from '../dist/terrain-store.js'
import { registerAdminPages } from '../dist/admin-pages.js'
import { registerVegetationAdminPages } from '../dist/vegetation-admin-pages.js'
import { createTerrainViewportExtension } from '../dist/web/terrain/viewport-extension.js'
import { upgradeAssetTextures } from '../dist/web/scene-viewport.js'
import { createFormalShadowShaderPatcher, createFormalShadowUniforms } from '../web/shadows/shadow-shader.js'
import { createPreviewModelCache } from '../web/vegetation-preview-model.js'
import { disposeModel } from '../web/viewport-core.js'
import { analyzeGlbBuffer, buildGltfTransformArgs, resolveStrictTranscodeOptions } from '../scripts/tools/optimize-glb.mjs'
import { minimalGlb } from '../e2e/harness/seed-minimal.mjs'
import {
  BASISU_EXTENSION,
  DRACO_EXTENSION,
  KHR_MESHOPT_EXTENSION,
  MESHOPT_EXTENSION,
  configureGltfLoader,
  disposeDracoDecoders,
  disposeRendererDecoders,
  needsCompressedDecoders,
  readGlbExtensions,
} from '../web/glb-decoders.js'
import { createBufferLoader, resolveDownloadUrl } from '../web/formal-scene-downloads.js'
import { createSceneFog } from '../web/scene-fog.js'
import { createSceneShadows } from '../web/scene-shadows.js'

function patchGlbJson(mutate) {
  const bytes = minimalGlb()
  const bin = bytes.subarray(20 + bytes.readUInt32LE(12))
  const doc = JSON.parse(bytes.toString('utf8', 20, bytes.length - bin.length))
  mutate(doc)
  const json = Buffer.from(JSON.stringify(doc))
  const padded = Math.ceil(json.length / 4) * 4
  const header = Buffer.from(bytes.subarray(0, 20))
  header.writeUInt32LE(20 + padded + bin.length, 8)
  header.writeUInt32LE(padded, 12)
  return Buffer.concat([header, json, Buffer.alloc(padded - json.length, 0x20), bin])
}

function buildGlbWithPng(width, height) {
  const base = minimalGlb()
  const oldJsonLen = base.readUInt32LE(12)
  const doc = JSON.parse(base.toString('utf8', 20, 20 + oldJsonLen))
  const oldBinHeader = 20 + oldJsonLen
  const oldBinLen = base.readUInt32LE(oldBinHeader)
  const oldBin = base.subarray(oldBinHeader + 8, oldBinHeader + 8 + oldBinLen)

  // 最小合法 PNG 头（含 IHDR 宽高）用于体检工具识别像素尺寸与显存估算。
  const png = Buffer.alloc(64)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0)
  png.writeUInt32BE(13, 8)
  png.write('IHDR', 12, 'ascii')
  png.writeUInt32BE(width, 16)
  png.writeUInt32BE(height, 20)

  const newBinOffset = Math.ceil(oldBin.length / 4) * 4
  const newBin = Buffer.concat([oldBin, Buffer.alloc(newBinOffset - oldBin.length), png])
  const paddedBin = Math.ceil(newBin.length / 4) * 4
  const finalBin = Buffer.concat([newBin, Buffer.alloc(paddedBin - newBin.length)])

  doc.buffers[0].byteLength = finalBin.length
  const imgBvIndex = doc.bufferViews.length
  doc.bufferViews.push({ buffer: 0, byteOffset: newBinOffset, byteLength: png.length })
  doc.images = [{ name: 'Wutong_Sat', mimeType: 'image/png', bufferView: imgBvIndex }]

  const json = Buffer.from(JSON.stringify(doc))
  const paddedJson = Math.ceil(json.length / 4) * 4
  const header = Buffer.alloc(20)
  header.write('glTF', 0, 'ascii')
  header.writeUInt32LE(2, 4)
  header.writeUInt32LE(20 + paddedJson + 8 + finalBin.length, 8)
  header.writeUInt32LE(paddedJson, 12)
  header.writeUInt32LE(0x4e4f534a, 16)
  const binChunkHeader = Buffer.alloc(8)
  binChunkHeader.writeUInt32LE(finalBin.length, 0)
  binChunkHeader.writeUInt32LE(0x004e4942, 4)
  return Buffer.concat([header, json, Buffer.alloc(paddedJson - json.length, 0x20), binChunkHeader, finalBin])
}

function createMemoryCacheStorage() {
  const store = new Map()
  return {
    store,
    async match(key) {
      const url = typeof key === 'string' ? key : key.url
      const entry = store.get(url)
      return entry ? new Response(entry.bytes.slice(), { headers: entry.headers }) : undefined
    },
    async put(key, response) {
      const url = typeof key === 'string' ? key : key.url
      const bytes = new Uint8Array(await response.arrayBuffer())
      store.set(url, { bytes, headers: new Headers(response.headers) })
    },
    async keys() {
      return [...store.keys()].map(url => ({ url }))
    },
    async delete(key) {
      const url = typeof key === 'string' ? key : key.url
      return store.delete(url)
    },
  }
}

test('GLB 扩展扫描精准识别压缩扩展并按需挂载 Meshopt/Draco/KTX2 解码器与释放', async () => {
  assert.equal(readGlbExtensions(new ArrayBuffer(0)).size, 0)
  assert.equal(needsCompressedDecoders(readGlbExtensions(minimalGlb())), false)

  const compressed = patchGlbJson(doc => {
    doc.extensionsUsed = [MESHOPT_EXTENSION, DRACO_EXTENSION, BASISU_EXTENSION]
  })
  const extensions = readGlbExtensions(compressed)
  assert.equal(needsCompressedDecoders(extensions), true)
  assert.ok(extensions.has(MESHOPT_EXTENSION))
  assert.ok(extensions.has(DRACO_EXTENSION))
  assert.ok(extensions.has(BASISU_EXTENSION))

  const attached = {}
  const fakeLoader = {
    setMeshoptDecoder(decoder) { attached.meshopt = decoder },
    setDRACOLoader(draco) { attached.draco = draco },
    setKTX2Loader(ktx2) { attached.ktx2 = ktx2 },
  }
  const fakeDraco = { id: 'draco' }
  const fakeKtx2 = { id: 'ktx2' }
  const dispose = await configureGltfLoader(fakeLoader, extensions, { dracoLoader: fakeDraco, ktx2Loader: fakeKtx2 })
  assert.equal(typeof attached.meshopt?.decodeGltfBuffer, 'function')
  assert.equal(attached.draco, fakeDraco)
  assert.equal(attached.ktx2, fakeKtx2)
  dispose()

  // 验证临时 KTX2Loader（无 renderer 时）在 cleanup 回调中释放，不泄露 worker。
  let ktx2Assigned = null
  const disposeTemp = await configureGltfLoader(
    { setKTX2Loader(ktx2) { ktx2Assigned = ktx2 } },
    new Set([BASISU_EXTENSION]),
    { ktx2TranscoderPath: '/decoders/basis/' },
  )
  assert.ok(ktx2Assigned)
  let tempDisposed = 0
  ktx2Assigned.dispose = () => { tempDisposed++ }
  disposeTemp()
  assert.equal(tempDisposed, 1)

  // 验证绑定 renderer 的 KTX2Loader 可按 renderer 复用并在 disposeRendererDecoders 时释放。
  const renderer = {
    capabilities: { isWebGL2: true },
    extensions: { has: () => false },
  }
  const assigned = []
  const cleanup1 = await configureGltfLoader(
    { setKTX2Loader(ktx2) { assigned.push(ktx2) } },
    new Set([BASISU_EXTENSION]),
    { renderer, ktx2TranscoderPath: '/decoders/basis/' },
  )
  const cleanup2 = await configureGltfLoader(
    { setKTX2Loader(ktx2) { assigned.push(ktx2) } },
    new Set([BASISU_EXTENSION]),
    { renderer, ktx2TranscoderPath: '/decoders/basis/' },
  )
  assert.equal(assigned.length, 2)
  assert.strictEqual(assigned[0], assigned[1])
  let sharedDisposed = 0
  assigned[0].dispose = () => { sharedDisposed++ }
  cleanup1()
  cleanup2()
  assert.equal(sharedDisposed, 0)
  disposeRendererDecoders(renderer)
  assert.equal(sharedDisposed, 1)
})

test('inspectGlbStream 正确还原 KHR_mesh_quantization 归一化量化顶点的包围盒', async () => {
  const quantized = patchGlbJson(doc => {
    doc.extensionsUsed = ['KHR_mesh_quantization']
    doc.nodes[0].scale = [10, 20, 30]
    const pos = doc.accessors[doc.meshes[0].primitives[0].attributes.POSITION]
    pos.componentType = 5122 // SHORT
    pos.normalized = true
    pos.min = [-32767, 0, -16384]
    pos.max = [32767, 32767, 16384]
  })
  const result = await inspectGlbStream([quantized], quantized.length)
  const box = result.meshes[0].boundingBox
  assert.ok(Math.abs(box.min[0] - -10) < 1e-3)
  assert.ok(Math.abs(box.max[0] - 10) < 1e-3)
  assert.ok(Math.abs(box.min[1] - 0) < 1e-3)
  assert.ok(Math.abs(box.max[1] - 20) < 1e-3)
  assert.ok(Math.abs(box.min[2] - -15) < 1e-2)
  assert.ok(Math.abs(box.max[2] - 15) < 1e-2)
})

test('正式、验证、插件管理与植被预览路由均托管离线 Basis/Draco 解码器及正确 WASM 类型', async t => {
  const ctx = new Context()
  const routes = new Map()
  ctx.provide('webServer', {
    register(route) {
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
  })
  t.after(() => ctx.fiber.dispose())

  await registerAdminPages(ctx, 'formal')
  await registerAdminPages(ctx, 'verification')
  await registerAdminPages(ctx, 'pluginManager')
  const vegFiber = ctx.plugin({ name: 'test-veg-decoders', apply: registerVegetationAdminPages })
  await vegFiber.await()

  const built = new URL('../dist/web/', import.meta.url)
  for (const prefix of [
    '/twin/formal-scene/assets/',
    '/twin/scene-verification/assets/',
    '/twin/plugins/assets/',
    '/twin/vegetation-config/',
  ]) {
    for (const [rel, expectedType] of [
      ['decoders/basis/basis_transcoder.js', 'application/javascript; charset=utf-8'],
      ['decoders/basis/basis_transcoder.wasm', 'application/wasm'],
      ['decoders/draco/draco_wasm_wrapper.js', 'application/javascript; charset=utf-8'],
      ['decoders/draco/draco_decoder.wasm', 'application/wasm'],
    ]) {
      const route = routes.get(prefix + rel)
      assert.ok(route, '缺少解码器路由：' + prefix + rel)
      const res = await route.resource(new Request('http://localhost' + prefix + rel))
      assert.equal(res.status, 200)
      assert.equal(res.headers.get('content-type'), expectedType)
      const body = new Uint8Array(await res.arrayBuffer())
      const disk = new Uint8Array(await readFile(new URL(rel, built)))
      assert.equal(body.byteLength, disk.byteLength)
      if (rel.endsWith('.wasm')) {
        assert.deepEqual([...body.subarray(0, 4)], [0x00, 0x61, 0x73, 0x6d], 'WASM 魔数有效')
      }
    }
  }
})

test('下载缓冲按 SHA-256 命中持久化缓存、校验损坏并按配额淘汰，且支持受控并发预取', async t => {
  const cache = createMemoryCacheStorage()
  const bytesA = new Uint8Array([65, 1, 2, 3])
  const bytesB = new Uint8Array([66, 1, 2, 3])
  const bytesC = new Uint8Array([67, 1, 2, 3])
  const keyA = createHash('sha256').update(bytesA).digest('hex')
  const keyB = createHash('sha256').update(bytesB).digest('hex')
  const keyC = createHash('sha256').update(bytesC).digest('hex')
  const payloadByTag = { A: bytesA, B: bytesB, C: bytesC }
  const fetched = []
  let fetchHandler = async url => {
    fetched.push(url)
    const tag = url.slice(-1)
    const payload = payloadByTag[tag] ?? bytesB
    return new Response(payload)
  }
  t.mock.method(globalThis, 'fetch', (...args) => fetchHandler(...args))

  const scene1 = new AbortController()
  const loader1 = createBufferLoader(
    {
      [keyA]: { url: '/glb/A', bytes: 4 },
      [keyB]: { url: '/glb/B', bytes: 4 },
      [keyC]: { url: '/glb/C', bytes: 4 },
    },
    scene1.signal,
    { cache, maxCacheEntries: 2, maxCacheTotalBytes: 8, preferOptimized: false },
  )
  const bufA = await loader1.loadBuffer(keyA, scene1.signal)
  assert.equal(bufA.byteLength, 4)
  await flush()
  assert.equal(cache.store.size, 1)

  // 二次打开页面（新建 loader）：keyA 直接命中持久缓存，零网络请求。
  const scene2 = new AbortController()
  const loader2 = createBufferLoader(
    {
      [keyA]: { url: '/glb/A', bytes: 4 },
      [keyB]: { url: '/glb/B', bytes: 4 },
      [keyC]: { url: '/glb/C', bytes: 4 },
    },
    scene2.signal,
    { cache, maxCacheEntries: 2, maxCacheTotalBytes: 8, preferOptimized: false },
  )
  const cachedA = await loader2.loadBuffer(keyA, scene2.signal)
  assert.deepEqual([...new Uint8Array(cachedA)], [...new Uint8Array(bufA)])
  assert.deepEqual(fetched, ['/glb/A'])

  // 触发配额淘汰：写入 B 与 C 后，总条目不超过上限 2。
  await loader2.loadBuffer(keyB, scene2.signal)
  await flush()
  await loader2.loadBuffer(keyC, scene2.signal)
  await flush()
  assert.ok(cache.store.size <= 2)

  // 字节数不匹配时自动丢弃损坏缓存并回落重新下载。
  const brokenUrl = [...cache.store.keys()][0]
  cache.store.set(brokenUrl, { bytes: new Uint8Array([9]), headers: new Headers({ 'x-byte-length': '1', 'x-cached-at': '9999999999999' }) })
  const brokenKey = brokenUrl.split('/').pop()
  const brokenTag = brokenKey === keyA ? 'A' : brokenKey === keyB ? 'B' : 'C'
  const beforeFetches = fetched.length
  const repaired = await createBufferLoader(
    { [brokenKey]: { url: '/glb/' + brokenTag, bytes: 4 } },
    new AbortController().signal,
    { cache, preferOptimized: false },
  ).loadBuffer(brokenKey, new AbortController().signal)
  assert.equal(repaired.byteLength, 4)
  assert.equal(fetched.length, beforeFetches + 1)

  // 验证 prefetch 与 loadBuffer 共享在途下载，且 clear() 立即中止未完成的预取。
  const resolvers = new Map()
  const prefetchedUrls = []
  fetchHandler = (url, { signal }) => {
    prefetchedUrls.push(url)
    return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      resolvers.set(url, () => resolve(new Response(new Uint8Array([7, 8]))))
    })
  }
  const scene3 = new AbortController()
  const loader3 = createBufferLoader(
    { m1: { url: '/m1' }, m2: { url: '/m2' }, m3: { url: '/m3' } },
    scene3.signal,
    { cache: false },
  )
  const prefetchDone = loader3.prefetch(['m1', 'm2', 'm3'], { concurrency: 2 })
  await flush()
  assert.deepEqual(prefetchedUrls, ['/m1', '/m2'], '预取遵守 concurrency=2，不抢占全部连接')
  const consumer = loader3.loadBuffer('m1', scene3.signal)
  assert.deepEqual(prefetchedUrls, ['/m1', '/m2'], '主加载复用在途预取，不重复发请求')
  resolvers.get('/m1')()
  assert.deepEqual([...new Uint8Array(await consumer)], [7, 8])
  loader3.clear()
  await prefetchDone
})

test('地形阴影策略允许禁用 castShadow 并保留接收阴影，地形弯曲着色器消除逐顶点矩阵求逆', () => {
  const shadows = createSceneShadows({ shadowMap: {} }, new Scene())
  const terrainMesh = new Mesh(new BoxGeometry(), new MeshStandardMaterial())
  const buildingMesh = new Mesh(new BoxGeometry(), new MeshStandardMaterial())
  shadows.configure({ canvasEnabled: true, castEnabled: true, modelReceiveShadow: true, modelShadowStrength: 0.6 }, true, new Box3(new Vector3(), new Vector3(1, 1, 1)))
  shadows.registerModel(terrainMesh, { castShadow: false })
  shadows.registerModel(buildingMesh)
  assert.deepEqual([terrainMesh.castShadow, terrainMesh.receiveShadow], [false, true])
  assert.deepEqual([buildingMesh.castShadow, buildingMesh.receiveShadow], [true, true])

  // 切换环境开关后仍保持地形不投射阴影、正常接收阴影。
  shadows.configure({ canvasEnabled: true, castEnabled: true, modelReceiveShadow: false, modelShadowStrength: 0.6 }, true, new Box3(new Vector3(), new Vector3(1, 1, 1)))
  assert.deepEqual([terrainMesh.castShadow, terrainMesh.receiveShadow], [false, false])
  shadows.configure({ canvasEnabled: true, castEnabled: true, modelReceiveShadow: true, modelShadowStrength: 0.6 }, true, new Box3(new Vector3(), new Vector3(1, 1, 1)))
  assert.deepEqual([terrainMesh.castShadow, terrainMesh.receiveShadow], [false, true])
  assert.deepEqual([buildingMesh.castShadow, buildingMesh.receiveShadow], [true, true])
  shadows.dispose()

  // 弯曲着色器不再包含逐顶点 4x4 inverse()，并与山地雾共享 CUSTOM_WORLD_POSITION。
  const noFadeExt = createTerrainViewportExtension({
    bend: { enabled: true, bendStart: 100, radius: 5000, fadeStart: 2000, fadeEnd: 2000 },
  })
  const mesh = new Mesh(new BoxGeometry(), new MeshStandardMaterial())
  noFadeExt.attach(mesh)
  assert.equal(mesh.material.transparent, false, '未启用淡出时不开启 transparent，保留 Early-Z')
  const fog = createSceneFog(new Scene())
  fog.registerModel(mesh)
  const shader = { vertexShader: ShaderLib.standard.vertexShader, fragmentShader: ShaderLib.standard.fragmentShader, uniforms: {} }
  mesh.material.onBeforeCompile(shader, {})
  assert.doesNotMatch(shader.vertexShader, /\binverse\s*\(/, '顶点着色器不得逐顶点求 4x4 逆矩阵')
  assert.match(shader.vertexShader, /terrainWorld\.y -=/)
  assert.match(shader.vertexShader, /mvPosition = viewMatrix \* terrainWorld;/)
  assert.match(shader.vertexShader, /CUSTOM_WORLD_POSITION/)
  assert.doesNotMatch(shader.fragmentShader, /discard;/, '未启用淡出时不注入 fragment discard')
  noFadeExt.dispose()
})

test('离线 GLB 体检工具精确拆分几何/贴图占比与显存估算，并生成合法压缩参数', () => {
  const glbWithTex = buildGlbWithPng(4096, 4096)
  const report = analyzeGlbBuffer(glbWithTex)
  assert.equal(report.meshCount, 1)
  assert.equal(report.totalTriangles, 12)
  assert.equal(report.imageCount, 1)
  assert.equal(report.topImages[0].width, 4096)
  assert.equal(report.topImages[0].height, 4096)
  assert.equal(report.topImages[0].mimeType, 'image/png')
  // 4096 * 4096 * 4 * 1.333 ≈ 89.46 MB
  assert.ok(report.estimatedTextureVramBytes > 85 * 1024 * 1024)
  assert.ok(report.geometryBytes > 0)
  assert.ok(report.imageBytes === 64)

  const args = buildGltfTransformArgs('in.glb', 'out.glb', {
    geometry: 'meshopt', textures: 'ktx2', ktx2Mode: 'uastc', textureSize: 4096, simplify: null,
  })
  assert.deepEqual(args, [
    'optimize', 'in.glb', 'out.glb',
    '--compress', 'meshopt',
    '--texture-compress', 'uastc',
    '--texture-size', '4096',
    '--simplify', 'false',
  ])
})

const webDir = new URL('../web/', import.meta.url).href
const threeHook = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(webDir) && specifier === 'three') {
      return { url: import.meta.url, shortCircuit: true }
    }
    return next(specifier, context)
  },
})
after(() => threeHook.deregister())

export * from 'three'
export class WebGLRenderer {
  domElement = Object.assign(new EventTarget(), {
    ownerDocument: new EventTarget(), dataset: {}, style: {}, clientWidth: 320, clientHeight: 240,
    getRootNode() { return this.ownerDocument },
    setAttribute() {}, setPointerCapture() {}, releasePointerCapture() {}, remove() {},
    getBoundingClientRect() { return { left: 0, top: 0, width: 320, height: 240 } },
  })
  info = { render: { triangles: 0 } }
  shadowMap = {}
  capabilities = { isWebGL2: true }
  extensions = { has: () => false }
  context = { isContextLost: () => false }
  getContext() { return this.context }
  setSize() {}
  setPixelRatio() {}
  dispose() {}
  forceContextLoss() {}
  render(scene) {
    this.info.render.triangles = 0
    scene.traverseVisible(mesh => {
      if (!mesh.isMesh) return
      if (mesh.geometry?.index) this.info.render.triangles += mesh.geometry.index.count / 3
      mesh.onAfterRender()
    })
  }
}

test('正式视口挂载地形时后台预取工程模型，并与正式 CSM+Far 阴影体系同步投射与接收状态', async t => {
  const { createSceneContainerInstance } = await import('../web/scene-viewport.js')
  const frames = new Map()
  let seq = 0
  globalThis.window = { devicePixelRatio: 1 }
  globalThis.ResizeObserver = class { observe() {} disconnect() {} }
  globalThis.requestAnimationFrame = fn => { frames.set(++seq, fn); return seq }
  globalThis.cancelAnimationFrame = id => frames.delete(id)
  t.after(() => {
    for (const name of ['window', 'ResizeObserver', 'requestAnimationFrame', 'cancelAnimationFrame']) delete globalThis[name]
  })
  const refresh = () => { for (const [id, fn] of [...frames]) if (frames.delete(id)) fn() }

  const createdMeshes = new Map()
  t.mock.method(GLTFLoader.prototype, 'parseAsync', async buffer => {
    const tag = new TextDecoder().decode(buffer)
    const mesh = new Mesh(new BoxGeometry(), new MeshStandardMaterial())
    mesh.name = tag
    createdMeshes.set(tag, mesh)
    return { scene: mesh, parser: { associations: new Map() } }
  })

  const prefetched = []
  const host = {
    clientWidth: 320, clientHeight: 240, dataset: {}, style: { removeProperty() {} },
    replaceChildren(canvas) { this.canvas = canvas }, append() {},
  }
  const instance = createSceneContainerInstance(host, {
    id: 'terrain-opt-run',
    baseline: {
      slot: { id: 'slot', containerId: 'view' },
      container: { id: 'view' },
      camera: { position: [0, 0, 8], target: [0, 0, 0] },
      model: { id: 'view', name: '测试', position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] },
      lighting: {
        enabled: true,
        ambient: { enabled: false },
        hemisphere: { enabled: true, skyColor: '#ffffff', groundColor: '#808080', intensity: 1 },
        directional: { enabled: true, color: '#ffffff', intensity: 2, direction: [1, 2, 1], followGaze: false },
      },
      shadow: {
        canvasEnabled: true, castEnabled: true, modelReceiveShadow: true, modelShadowStrength: 0.7,
        mapSize: 1024, near: 1, far: 100, left: -10, right: 10, top: 10, bottom: -10, bias: 0, normalBias: 0, radius: 1,
      },
    },
    geometries: [
      { assetKey: 'building', modelId: 2, placementId: 20, name: '隧道', position: [2, 0, 0], rotation: [0, 0, 0], transform: { upAxis: 'y', forwardAxis: 'z' } },
      { assetKey: 'terrain', modelId: 1, name: '山体', assetSource: 'terrain', position: [0, 0, 0], rotation: [0, 0, 0], transform: { upAxis: 'y', forwardAxis: 'z' } },
    ],
    assetBuffer: async key => new TextEncoder().encode(key).buffer,
    prefetchAssets: keys => { prefetched.push(...keys); return Promise.resolve() },
  }, assert.fail)
  t.after(() => instance.dispose())

  const mounting = instance.mount()
  await flush()
  refresh()
  await flush()
  refresh()
  await flush()
  refresh()
  await mounting

  assert.deepEqual(prefetched, ['building'], '挂载前应预取非首项的工程模型缓冲')
  assert.equal(createdMeshes.get('terrain').castShadow, true, '正式 CSM+Far 阴影体系下地形参与远景静态阴影烘焙')
  assert.equal(createdMeshes.get('terrain').receiveShadow, true, '大地形需接收阴影')
  assert.equal(createdMeshes.get('building').castShadow, true, '工程主体保持投射阴影')
  assert.equal(createdMeshes.get('building').receiveShadow, true, '工程主体保持接收阴影')
})

test('基础单阴影图策略支持按模型粒度禁用大地形 castShadow', async () => {
  const { createSceneShadows } = await import('../web/scene-shadows.js')
  const scene = new Scene()
  const shadows = createSceneShadows({ shadowMap: {} }, scene)
  const terrainMesh = new Mesh(new BoxGeometry(), new MeshStandardMaterial())
  const buildingMesh = new Mesh(new BoxGeometry(), new MeshStandardMaterial())
  shadows.registerModel(terrainMesh, { castShadow: false })
  shadows.registerModel(buildingMesh, { castShadow: true })
  shadows.configure(
    { canvasEnabled: true, castEnabled: true, modelReceiveShadow: true, modelShadowStrength: 0.7 },
    true,
    new Box3(new Vector3(-1, -1, -1), new Vector3(1, 1, 1)),
  )
  assert.equal(terrainMesh.castShadow, false, '显式声明 castShadow:false 时大地形不投射单图阴影')
  assert.equal(terrainMesh.receiveShadow, true)
  assert.equal(buildingMesh.castShadow, true)
  assert.equal(buildingMesh.receiveShadow, true)
  shadows.dispose()
})

function buildGlbWithEmbeddedImage(imageBytes, mimeType = 'image/png') {
  const base = minimalGlb()
  const oldJsonLen = base.readUInt32LE(12)
  const doc = JSON.parse(base.toString('utf8', 20, 20 + oldJsonLen))
  const oldBinHeader = 20 + oldJsonLen
  const oldBinLen = base.readUInt32LE(oldBinHeader)
  const oldBin = base.subarray(oldBinHeader + 8, oldBinHeader + 8 + oldBinLen)

  const newBinOffset = Math.ceil(oldBin.length / 4) * 4
  const newBin = Buffer.concat([oldBin, Buffer.alloc(newBinOffset - oldBin.length), imageBytes])
  const paddedBin = Math.ceil(newBin.length / 4) * 4
  const finalBin = Buffer.concat([newBin, Buffer.alloc(paddedBin - newBin.length)])

  doc.buffers[0].byteLength = finalBin.length
  const imgBvIndex = doc.bufferViews.length
  doc.bufferViews.push({ buffer: 0, byteOffset: newBinOffset, byteLength: imageBytes.length })
  doc.images = [{ name: 'Wutong_Sat', mimeType, bufferView: imgBvIndex }]
  doc.textures = [{ source: 0 }]
  doc.materials = [{ name: 'Wutong_Sat', pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }]
  doc.meshes[0].primitives[0].material = 0

  const json = Buffer.from(JSON.stringify(doc))
  const paddedJson = Math.ceil(json.length / 4) * 4
  const header = Buffer.alloc(20)
  header.write('glTF', 0, 'ascii')
  header.writeUInt32LE(2, 4)
  header.writeUInt32LE(20 + paddedJson + 8 + finalBin.length, 8)
  header.writeUInt32LE(paddedJson, 12)
  header.writeUInt32LE(0x4e4f534a, 16)
  const binChunkHeader = Buffer.alloc(8)
  binChunkHeader.writeUInt32LE(finalBin.length, 0)
  binChunkHeader.writeUInt32LE(0x004e4942, 4)
  return Buffer.concat([header, json, Buffer.alloc(paddedJson - json.length, 0x20), binChunkHeader, finalBin])
}

test('方案 A：真实大贴图 GLB 保结构派生压缩保持图元身份 100% 一致，且结构守卫拦截漂移', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-glb-delivery-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const tools = await detectSystemEncoders()
  assert.equal(tools.bundledKtx2, true, '应内置随包部署的 KTX2 WASM 编码器')
  assert.equal(tools.bundledSharp, true, '应内置随包部署的 sharp 图像处理库')
  assert.equal(tools.bundledMeshopt, true, '应内置随包部署的 Meshopt 压缩器')

  const pngPath = new URL('../packages/dsh-seedthree-renderer/assets/textures/bark/red_maple_albedo.png', import.meta.url)
  const realPng = await readFile(pngPath)
  const sourceGlb = buildGlbWithEmbeddedImage(realPng, 'image/png')
  const inputFile = join(dir, 'source.glb')
  const outputFile = join(dir, 'derived.glb')
  await writeFile(inputFile, sourceGlb)

  const beforeInspect = await inspectGlbStream(createReadStream(inputFile), sourceGlb.length)
  const result = await transcodeGlbPreservingStructure(inputFile, outputFile)
  assert.equal(result.status, 'optimized')
  assert.equal(result.encodedImages, 1)
  assert.ok(result.variantBytes < sourceGlb.length * 0.35, `真实贴图 GLB 应大幅瘦身：${sourceGlb.length} -> ${result.variantBytes}`)

  const derivedBytes = await readFile(outputFile)
  const afterInspect = await inspectGlbStream(createReadStream(outputFile), derivedBytes.length)
  assert.deepEqual(verifyPreservedGlbStructure(beforeInspect.meshes, afterInspect.meshes), { ok: true })

  const report = analyzeGlbBuffer(derivedBytes)
  assert.ok(
    report.extensionsUsed.includes('KHR_texture_basisu'),
    `零配置默认通道应自动输出 KTX2 (KHR_texture_basisu)，实际扩展：${report.extensionsUsed.join(', ')}`,
  )

  // 结构校验守卫应拦截任何图元索引或面数漂移。
  const mutated = structuredClone(afterInspect.meshes)
  mutated[0].primitives[0].gltfNodeIndex += 1
  assert.equal(verifyPreservedGlbStructure(beforeInspect.meshes, mutated).ok, false)

  // 确认 KHR_meshopt_compression 也受前端解码器识别。
  assert.equal(needsCompressedDecoders(new Set([KHR_MESHOPT_EXTENSION])), true)
})

test('方案 A：内置 Meshopt 对真实多面网格保结构压缩且保留全部图元索引', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-glb-meshopt-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const { Document, NodeIO } = await import('@gltf-transform/core')
  const doc = new Document()
  const buf = doc.createBuffer()
  const gridN = 64
  const pos = new Float32Array((gridN + 1) * (gridN + 1) * 3)
  const uv = new Float32Array((gridN + 1) * (gridN + 1) * 2)
  for (let z = 0; z <= gridN; z++) {
    for (let x = 0; x <= gridN; x++) {
      const idx = z * (gridN + 1) + x
      pos[idx * 3] = x * 2
      pos[idx * 3 + 1] = Math.sin(x * 0.25) * Math.cos(z * 0.25) * 15
      pos[idx * 3 + 2] = z * 2
      uv[idx * 2] = x / gridN
      uv[idx * 2 + 1] = z / gridN
    }
  }
  const indices = new Uint32Array(gridN * gridN * 6)
  let ptr = 0
  for (let z = 0; z < gridN; z++) {
    for (let x = 0; x < gridN; x++) {
      const a = z * (gridN + 1) + x
      const b = a + 1
      const c = a + (gridN + 1)
      const d = c + 1
      indices[ptr++] = a; indices[ptr++] = c; indices[ptr++] = b
      indices[ptr++] = b; indices[ptr++] = c; indices[ptr++] = d
    }
  }
  const prim = doc.createPrimitive()
    .setAttribute('POSITION', doc.createAccessor().setType('VEC3').setArray(pos).setBuffer(buf))
    .setAttribute('TEXCOORD_0', doc.createAccessor().setType('VEC2').setArray(uv).setBuffer(buf))
    .setIndices(doc.createAccessor().setType('SCALAR').setArray(indices).setBuffer(buf))
  doc.createScene('Scene').addChild(doc.createNode('Terrain_Mesh').setMesh(doc.createMesh('Terrain_Mesh').addPrimitive(prim)))
  const rawGlb = await new NodeIO().writeBinary(doc)

  const inputFile = join(dir, 'mesh.glb')
  const outputFile = join(dir, 'mesh.opt.glb')
  await writeFile(inputFile, rawGlb)
  const before = await inspectGlbStream(createReadStream(inputFile), rawGlb.byteLength)
  const result = await transcodeGlbPreservingStructure(inputFile, outputFile)
  assert.equal(result.status, 'optimized')
  assert.equal(result.geometryCompressed, true, '内置 Meshopt 应启用几何压缩')
  assert.ok(result.variantBytes < rawGlb.byteLength * 0.35, `Meshopt 几何压缩率应超 65%：${rawGlb.byteLength} -> ${result.variantBytes}`)

  const derived = await readFile(outputFile)
  const after = await inspectGlbStream(createReadStream(outputFile), derived.byteLength)
  assert.deepEqual(verifyPreservedGlbStructure(before.meshes, after.meshes), { ok: true })
  const report = analyzeGlbBuffer(derived)
  assert.ok(report.extensionsUsed.includes('EXT_meshopt_compression'))
})

test('方案 A：存量地形 GLB 首访零阻塞返回原件并后台派生，次访直接下发压缩变体且原通道不变', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-terrain-variant-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const stateFile = join(dir, 'terrain.sqlite')
  const realPng = await readFile(new URL('../packages/dsh-seedthree-renderer/assets/textures/bark/red_maple_albedo.png', import.meta.url))
  const legacyGlb = buildGlbWithEmbeddedImage(realPng, 'image/png')
  const sourceSha = createHash('sha256').update(legacyGlb).digest('hex')

  // 1) 模拟存量：直接通过 store 写入一份已发布的未压缩地形（此时无任何派生缓存）。
  const seedStore = await openTerrainStore({ stateFile })
  const model = await seedStore.createModel('存量梧桐山')
  const slot = await seedStore.reserve(model.id, { fileName: 'legacy.glb', fileSize: legacyGlb.length, version: 'v1', expectRevision: model.revision })
  await seedStore.upload(slot.versionId, slot.uploadToken, [legacyGlb])
  await seedStore.close()

  // 2) 启动地形插件并挂载 HTTP 路由。
  const ctx = new Context()
  const routes = new Map()
  ctx.provide('webServer', {
    register(route) {
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
  })
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname
    const route = routes.get(path) ?? (path.startsWith(terrainApiPath + '/') ? routes.get(terrainApiPath) : undefined)
    if (route?.handler) return route.handler(req, res)
    res.writeHead(404).end()
  })
  t.after(() => ctx.fiber.dispose())
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const origin = 'http://127.0.0.1:' + server.address().port
  await ctx.plugin(terrainPlugin, { stateFile }).await()

  // 3) 不带 variant=optimized：100% 保持原件字节与原件 SHA-256 ETag。
  const rawRes = await fetch(`${origin}${terrainApiPath}/assets/${slot.versionId}`)
  assert.equal(rawRes.status, 200)
  assert.equal(rawRes.headers.get('etag'), `"${sourceSha}"`)
  assert.equal((await rawRes.arrayBuffer()).byteLength, legacyGlb.length)

  // 4) 首次带 ?variant=optimized：零阻塞立刻回传原件，同时返回 pending 并触发后台派生。
  const firstOpt = await fetch(`${origin}${terrainApiPath}/assets/${slot.versionId}?variant=optimized`)
  assert.equal(firstOpt.status, 200)
  assert.equal(firstOpt.headers.get('x-glb-variant'), 'pending')
  assert.equal(firstOpt.headers.get('x-glb-source-sha256'), sourceSha)
  assert.equal((await firstOpt.arrayBuffer()).byteLength, legacyGlb.length)

  // 5) 等待后台派生完成，再次请求 ?variant=optimized 即直接拿到大幅瘦身后的派生压缩版。
  let readyRes = null
  for (let i = 0; i < 150; i++) {
    const res = await fetch(`${origin}${terrainApiPath}/assets/${slot.versionId}?variant=optimized`)
    if (res.headers.get('x-glb-variant') === 'optimized') {
      readyRes = res
      break
    }
    await res.arrayBuffer()
    await delay(100)
  }
  assert.ok(readyRes, '后台派生压缩应在短时间内就绪')
  const variantBytes = new Uint8Array(await readyRes.arrayBuffer())
  const variantSha = readyRes.headers.get('x-glb-variant-sha256')
  assert.equal(readyRes.headers.get('x-glb-source-sha256'), sourceSha)
  assert.equal(readyRes.headers.get('x-glb-original-bytes'), String(legacyGlb.length))
  assert.equal(readyRes.headers.get('etag'), `"${variantSha}"`)
  assert.ok(variantBytes.byteLength < legacyGlb.length * 0.35)
  assert.equal(createHash('sha256').update(variantBytes).digest('hex'), variantSha)

  // 请求 ?variant=preview：若 512px 预览版更小则返回 preview，否则直接返回全清 optimized（零多余往返）。
  const previewRes = await fetch(`${origin}${terrainApiPath}/assets/${slot.versionId}?variant=preview`)
  assert.equal(previewRes.status, 200)
  const previewVariant = previewRes.headers.get('x-glb-variant')
  assert.ok(previewVariant === 'preview' || previewVariant === 'optimized')
  const previewBuf = await previewRes.arrayBuffer()
  assert.ok(previewBuf.byteLength <= variantBytes.byteLength)

  // 带旧原件 ETag 不会误命中 304；带新派生 ETag 精准命中 304。
  const staleCheck = await fetch(`${origin}${terrainApiPath}/assets/${slot.versionId}?variant=optimized`, {
    headers: { 'if-none-match': `"${sourceSha}"` },
  })
  assert.equal(staleCheck.status, 200)
  await staleCheck.arrayBuffer()
  const fresh304 = await fetch(`${origin}${terrainApiPath}/assets/${slot.versionId}?variant=optimized`, {
    headers: { 'if-none-match': `"${variantSha}"` },
  })
  assert.equal(fresh304.status, 304)
})

test('方案 A：前端下载器自动请求 optimized 变体，pending 原件不锁死持久缓存，升级后直接命中压缩缓存', async t => {
  assert.equal(resolveDownloadUrl('/twin/api/terrain/assets/8'), '/twin/api/terrain/assets/8?variant=optimized')
  assert.equal(resolveDownloadUrl('/twin/api/model-versions/assets/9'), '/twin/api/model-versions/assets/9?variant=optimized')
  assert.equal(resolveDownloadUrl('/twin/api/terrain/assets/8?foo=1'), '/twin/api/terrain/assets/8?foo=1&variant=optimized')
  assert.equal(resolveDownloadUrl('/asset'), '/asset')

  const cache = createMemoryCacheStorage()
  const origBytes = new Uint8Array(100).fill(7)
  const optBytes = new Uint8Array(20).fill(9)
  const sha = createHash('sha256').update(origBytes).digest('hex')
  const optSha = createHash('sha256').update(optBytes).digest('hex')
  const urls = []
  let phase = 'pending'
  t.mock.method(globalThis, 'fetch', async url => {
    urls.push(url)
    if (phase === 'pending') {
      return new Response(origBytes, { headers: { 'x-glb-variant': 'pending', 'x-glb-source-sha256': sha } })
    }
    return new Response(optBytes, { headers: { 'x-glb-variant': 'optimized', 'x-glb-source-sha256': sha, 'x-glb-variant-sha256': optSha } })
  })

  // 第 1 次访问收到 pending：不写入持久缓存，避免锁死旧原件。
  const s1 = new AbortController()
  const b1 = await createBufferLoader(
    { [sha]: { url: '/twin/api/terrain/assets/8', bytes: 100 } },
    s1.signal,
    { cache },
  ).loadBuffer(sha, s1.signal)
  await flush()
  assert.equal(b1.byteLength, 100)
  assert.equal(cache.store.size, 0, 'pending 原件不得锁死持久缓存')
  assert.deepEqual(urls, ['/twin/api/terrain/assets/8?variant=optimized'])

  // 第 2 次访问收到 optimized（20B < 原件 100B）：写入持久缓存。
  phase = 'optimized'
  const s2 = new AbortController()
  const b2 = await createBufferLoader(
    { [sha]: { url: '/twin/api/terrain/assets/8', bytes: 100 } },
    s2.signal,
    { cache },
  ).loadBuffer(sha, s2.signal)
  await flush()
  assert.equal(b2.byteLength, 20)
  assert.equal(cache.store.size, 1)

  // 第 3 次访问直接从持久缓存命中 20B 优化版，零网络请求，且不被原件 bytes=100 误判为损坏。
  const s3 = new AbortController()
  const b3 = await createBufferLoader(
    { [sha]: { url: '/twin/api/terrain/assets/8', bytes: 100 } },
    s3.signal,
    { cache },
  ).loadBuffer(sha, s3.signal)
  assert.equal(b3.byteLength, 20)
  assert.equal(urls.length, 2, '第三次访问应直接命中本地压缩变体缓存，零网络请求')

  // 确认派生管理器在转码器异常或被禁用时安全回退原件。
  const fallbackMgr = createGlbDeliveryManager({
    ephemeral: true,
    minSourceBytes: 1,
    transcode: async () => { throw new Error('boom') },
  })
  t.after(() => fallbackMgr.close())
  const res = await fallbackMgr.resolveForDelivery({
    sha256: sha,
    size: 16,
    openOriginal: async () => (await import('node:stream')).Readable.from([Buffer.alloc(16)]),
    wantOptimized: true,
  })
  assert.equal(res.variant, 'pending')
  res.stream.destroy()
})

test('卡点 2：LOD0 512px 预览变体先出图且不污染全清缓存，后台全清升级原位热替换材质贴图', async t => {
  assert.equal(resolveDownloadUrl('/twin/api/terrain/assets/8', 'preview'), '/twin/api/terrain/assets/8?variant=preview')
  assert.equal(resolveDownloadUrl('/twin/api/terrain/assets/8', 'original'), '/twin/api/terrain/assets/8')

  // 1) 服务端预览变体：显著小于全清版时独立下发 preview，并携带 x-glb-full-ready=1。
  const previewPayload = Buffer.alloc(12, 1)
  const fullPayload = Buffer.alloc(40, 2)
  const origPayload = Buffer.alloc(100, 3)
  const sha = createHash('sha256').update(origPayload).digest('hex')
  const previewSha = createHash('sha256').update(previewPayload).digest('hex')
  const fullSha = createHash('sha256').update(fullPayload).digest('hex')
  const mgr = createGlbDeliveryManager({
    ephemeral: true,
    minSourceBytes: 1,
    transcodePreview: async (_src, out) => {
      await writeFile(out, previewPayload)
      return {
        status: 'optimized',
        originalBytes: origPayload.length,
        variantBytes: previewPayload.length,
        variantSha256: previewSha,
        encodedImages: 1,
        geometryCompressed: true,
      }
    },
    transcode: async (_src, out) => {
      await writeFile(out, fullPayload)
      return {
        status: 'optimized',
        originalBytes: origPayload.length,
        variantBytes: fullPayload.length,
        variantSha256: fullSha,
        encodedImages: 1,
        geometryCompressed: true,
      }
    },
  })
  t.after(() => mgr.close())
  const openOriginal = async () => (await import('node:stream')).Readable.from([origPayload])
  await mgr.warm({ sha256: sha, size: origPayload.length, openOriginal })

  const previewRes = await mgr.resolveForDelivery({ sha256: sha, size: origPayload.length, openOriginal, requestedVariant: 'preview' })
  assert.equal(previewRes.variant, 'preview')
  assert.equal(previewRes.size, previewPayload.length)
  assert.equal(previewRes.headers['x-glb-variant'], 'preview')
  assert.equal(previewRes.headers['x-glb-full-ready'], '1')
  previewRes.stream.destroy()

  const fullRes = await mgr.resolveForDelivery({ sha256: sha, size: origPayload.length, openOriginal, requestedVariant: 'optimized' })
  assert.equal(fullRes.variant, 'optimized')
  assert.equal(fullRes.size, fullPayload.length)
  fullRes.stream.destroy()

  // 2) 前端下载器：preview 不写持久缓存；后台拉取 optimized 后写入持久缓存；再次访问直接命中缓存零网络请求。
  const cache = createMemoryCacheStorage()
  const requestedUrls = []
  t.mock.method(globalThis, 'fetch', async url => {
    requestedUrls.push(url)
    if (String(url).includes('variant=preview')) {
      return new Response(previewPayload, {
        headers: { 'x-glb-variant': 'preview', 'x-glb-full-ready': '1', 'x-glb-source-sha256': sha, 'x-glb-variant-sha256': previewSha },
      })
    }
    return new Response(fullPayload, {
      headers: { 'x-glb-variant': 'optimized', 'x-glb-source-sha256': sha, 'x-glb-variant-sha256': fullSha },
    })
  })
  const c1 = new AbortController()
  const loader1 = createBufferLoader({ [sha]: { url: '/twin/api/terrain/assets/8', bytes: 100 } }, c1.signal, { cache })
  const first = await loader1.loadBufferWithMeta(sha, c1.signal, { variant: 'preview' })
  await flush()
  assert.equal(first.variant, 'preview')
  assert.equal(first.buffer.byteLength, 12)
  assert.equal(cache.store.size, 0, 'preview 不得写入全清持久缓存')

  const upgraded = await loader1.loadBufferWithMeta(sha, c1.signal, { variant: 'optimized' })
  await flush()
  assert.equal(upgraded.variant, 'optimized')
  assert.equal(upgraded.buffer.byteLength, 40)
  assert.equal(cache.store.size, 1)
  assert.deepEqual(requestedUrls, [
    '/twin/api/terrain/assets/8?variant=preview',
    '/twin/api/terrain/assets/8?variant=optimized',
  ])

  // 二次冷开即使请求 preview 也直接命中全清持久缓存，零网络请求。
  const c2 = new AbortController()
  const loader2 = createBufferLoader({ [sha]: { url: '/twin/api/terrain/assets/8', bytes: 100 } }, c2.signal, { cache })
  const repeat = await loader2.loadBufferWithMeta(sha, c2.signal, { variant: 'preview' })
  assert.equal(repeat.fromCache, true)
  assert.equal(repeat.variant, 'optimized')
  assert.equal(repeat.buffer.byteLength, 40)
  assert.equal(requestedUrls.length, 2)

  // 3) 原位材质贴图热替换：释放旧预览贴图、保留高清贴图不被临时场景释放、不覆盖程序化地表材质。
  const disposed = []
  const mkTex = label => {
    const tex = new Texture()
    tex.name = label
    tex.addEventListener('dispose', () => disposed.push(label))
    return tex
  }
  const previewAlbedo = mkTex('preview-albedo')
  const previewNormal = mkTex('preview-normal')
  const fullAlbedo = mkTex('full-albedo')
  const fullNormal = mkTex('full-normal')
  const groundAlbedo = mkTex('ground-albedo')

  const targetRoot = new Group()
  const targetMeshA = new Mesh(new BoxGeometry(), new MeshStandardMaterial({ map: previewAlbedo, normalMap: previewNormal }))
  targetMeshA.userData.gltfPrimitive = { gltfNodeIndex: 1, gltfMeshIndex: 0, primitiveIndex: 0 }
  const targetMeshGround = new Mesh(new BoxGeometry(), new MeshStandardMaterial({ name: 'GroundTerrainMaterial', map: groundAlbedo }))
  targetMeshGround.userData.gltfPrimitive = { gltfNodeIndex: 2, gltfMeshIndex: 1, primitiveIndex: 0 }
  targetRoot.add(targetMeshA, targetMeshGround)

  const fullRoot = new Group()
  const fullMeshA = new Mesh(new BoxGeometry(), new MeshStandardMaterial({ map: fullAlbedo, normalMap: fullNormal }))
  fullMeshA.userData.gltfPrimitive = { gltfNodeIndex: 1, gltfMeshIndex: 0, primitiveIndex: 0 }
  const unusedFullTex = mkTex('unused-ground-full')
  const fullMeshGround = new Mesh(new BoxGeometry(), new MeshStandardMaterial({ map: unusedFullTex }))
  fullMeshGround.userData.gltfPrimitive = { gltfNodeIndex: 2, gltfMeshIndex: 1, primitiveIndex: 0 }
  fullRoot.add(fullMeshA, fullMeshGround)

  const stats = upgradeAssetTextures(targetRoot, fullRoot)
  assert.equal(stats.upgradedMeshes, 1)
  assert.equal(stats.upgradedTextures, 2)
  assert.equal(targetMeshA.material.map, fullAlbedo)
  assert.equal(targetMeshA.material.normalMap, fullNormal)
  assert.equal(targetMeshGround.material.map, groundAlbedo, '不得覆盖已激活的 GroundTerrainMaterial')
  assert.ok(disposed.includes('preview-albedo') && disposed.includes('preview-normal'), '被替换的预览贴图必须释放')
  assert.ok(disposed.includes('unused-ground-full'), '未使用的临时高清贴图必须释放')
  assert.ok(!disposed.includes('full-albedo') && !disposed.includes('full-normal'), '转交后的高清贴图不得被误释放')
  assert.ok(!disposed.includes('ground-albedo'))
})

test('渲染包地表 WebP 贴图以 image/webp 正常下发并保留强缓存头', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  let route
  ctx.provide('webServer', { register(entry) { route = entry; return () => {} } })
  await ctx.plugin(rendererPlugin).await()
  const root = ctx.get('seedThreeRenderer').describe().textureRoot
  const res = await route.resource(new Request('http://localhost' + root + 'ground/grass_albedo.webp'))
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('content-type'), 'image/webp')
  assert.match(res.headers.get('cache-control') ?? '', /immutable/)
  const bytes = new Uint8Array(await res.arrayBuffer())
  assert.equal(String.fromCharCode(...bytes.subarray(0, 4)), 'RIFF')
  assert.equal(String.fromCharCode(...bytes.subarray(8, 12)), 'WEBP')

  // P2-5：渲染包版本化路径及主包兼容路径对旧 ground/*.png 请求均以 307 重定向至同名 .webp。
  const legacyPngInPkg = await route.resource(new Request('http://localhost' + root + 'ground/grass_albedo.png'))
  assert.equal(legacyPngInPkg.status, 307)
  assert.equal(legacyPngInPkg.headers.get('location'), root + 'ground/grass_albedo.webp')

  const legacyRoutes = new Map()
  const hostCtx = new Context()
  t.after(() => hostCtx.fiber.dispose())
  hostCtx.provide('webServer', {
    register(entry) { legacyRoutes.set(entry.path, entry); return () => legacyRoutes.delete(entry.path) },
  })
  hostCtx.provide('seedThreeRenderer', { describe: () => ctx.get('seedThreeRenderer').describe() })
  registerLegacyVegetationRoutes(hostCtx, '/twin/formal-scene/assets/')
  const legacyRes = await legacyRoutes.get('/twin/formal-scene/assets/seedthree-assets').resource(
    new Request('http://localhost/twin/formal-scene/assets/seedthree-assets/ground/grass_albedo.png'),
  )
  assert.equal(legacyRes.status, 307)
  assert.equal(legacyRes.headers.get('location'), root + 'ground/grass_albedo.webp')
})

test('P0-1：缓存目录被普通文件占用时不触发 unhandledRejection，回退原件且故障恢复后可重试', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-glb-p0-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const blocker = join(dir, 'not-a-dir')
  await writeFile(blocker, 'occupied')

  const unhandled = []
  const onUnhandled = reason => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  t.after(() => process.off('unhandledRejection', onUnhandled))

  const payload = Buffer.alloc(64, 5)
  const sha = createHash('sha256').update(payload).digest('hex')
  const openOriginal = async () => (await import('node:stream')).Readable.from([payload])
  const mgr = createGlbDeliveryManager({
    cacheDir: blocker,
    minSourceBytes: 1,
    transcode: async (_src, out) => {
      const outBuf = Buffer.alloc(16, 6)
      await writeFile(out, outBuf)
      return {
        status: 'optimized',
        originalBytes: payload.length,
        variantBytes: outBuf.length,
        variantSha256: createHash('sha256').update(outBuf).digest('hex'),
        encodedImages: 1,
        geometryCompressed: true,
      }
    },
  })
  t.after(() => mgr.close())

  await mgr.warm({ sha256: sha, size: payload.length, openOriginal })
  const res = await mgr.resolveForDelivery({ sha256: sha, size: payload.length, openOriginal, requestedVariant: 'optimized' })
  assert.equal(res.variant, 'original')
  res.stream.destroy()
  await delay(50)
  assert.equal(unhandled.length, 0, '缓存目录不可用不得产生未处理 Promise 拒绝')

  // 移除阻断文件后，缓存目录自动重试初始化并成功产出优化变体。
  await rm(blocker, { force: true })
  await mgr.warm({ sha256: sha, size: payload.length, openOriginal })
  const recovered = await mgr.resolveForDelivery({ sha256: sha, size: payload.length, openOriginal, requestedVariant: 'optimized' })
  assert.equal(recovered.variant, 'optimized')
  recovered.stream.destroy()
})

test('P1-1：含已有 EXT_meshopt_compression 与内嵌 PNG 的 GLB 重打包贴图后可完整解码无损坏', async t => {
  const [{ Document, NodeIO }, { ALL_EXTENSIONS, EXTMeshoptCompression }, { MeshoptDecoder, MeshoptEncoder }, { default: sharp }] = await Promise.all([
    import('@gltf-transform/core'),
    import('@gltf-transform/extensions'),
    import('meshoptimizer'),
    import('sharp'),
  ])
  await Promise.all([MeshoptEncoder.ready, MeshoptDecoder.ready])

  // 生成高压缩比 256x256 彩色 PNG，并构建带 EXT_meshopt_compression 的真实有效原件。
  const rawPixels = Buffer.alloc(256 * 256 * 4)
  for (let y = 0; y < 256; y++) {
    for (let x = 0; x < 256; x++) {
      const i = (y * 256 + x) * 4
      rawPixels[i] = (x * 3 + y) & 255
      rawPixels[i + 1] = (y * 2 + (x ^ y)) & 255
      rawPixels[i + 2] = (x + y * 5) & 255
      rawPixels[i + 3] = 255
    }
  }
  const pngBytes = await sharp(rawPixels, { raw: { width: 256, height: 256, channels: 4 } }).png({ compressionLevel: 0 }).toBuffer()

  const doc = new Document()
  const buf = doc.createBuffer()
  const grid = 20
  const pos = new Float32Array((grid + 1) * (grid + 1) * 3)
  const uv = new Float32Array((grid + 1) * (grid + 1) * 2)
  for (let z = 0; z <= grid; z++) {
    for (let x = 0; x <= grid; x++) {
      const k = z * (grid + 1) + x
      pos[k * 3] = x; pos[k * 3 + 1] = Math.sin(x * 0.3) * Math.cos(z * 0.3); pos[k * 3 + 2] = z
      uv[k * 2] = x / grid; uv[k * 2 + 1] = z / grid
    }
  }
  const idx = []
  for (let z = 0; z < grid; z++) {
    for (let x = 0; x < grid; x++) {
      const a = z * (grid + 1) + x, b = a + 1, c = a + grid + 1, d = c + 1
      idx.push(a, c, b, b, c, d)
    }
  }
  const tex = doc.createTexture('albedo').setMimeType('image/png').setImage(new Uint8Array(pngBytes))
  const mat = doc.createMaterial('mat').setBaseColorTexture(tex)
  const prim = doc.createPrimitive()
    .setMaterial(mat)
    .setAttribute('POSITION', doc.createAccessor().setType('VEC3').setArray(pos).setBuffer(buf))
    .setAttribute('TEXCOORD_0', doc.createAccessor().setType('VEC2').setArray(uv).setBuffer(buf))
    .setIndices(doc.createAccessor().setType('SCALAR').setArray(new Uint16Array(idx)).setBuffer(buf))
  const mesh = doc.createMesh('mesh').addPrimitive(prim)
  doc.createScene('scene').addChild(doc.createNode('node').setMesh(mesh))
  doc.createExtension(EXTMeshoptCompression).setRequired(true).setEncoderOptions({ method: EXTMeshoptCompression.EncoderMethod.FILTER })

  const io = new NodeIO()
    .registerExtensions(ALL_EXTENSIONS)
    .registerDependencies({ 'meshopt.encoder': MeshoptEncoder, 'meshopt.decoder': MeshoptDecoder })
  const srcBytes = await io.writeBinary(doc)

  const dir = await mkdtemp(join(tmpdir(), 'dsh-glb-meshopt-p1-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const srcFile = join(dir, 'src-meshopt.glb')
  const outFile = join(dir, 'out-meshopt.glb')
  await writeFile(srcFile, srcBytes)

  const result = await transcodeGlbPreservingStructure(srcFile, outFile, {
    minImageBytes: 1024,
    minSavingsBytes: 1024,
    minSavingsRatio: 0.05,
    textureFormat: 'webp',
  })
  assert.equal(result.status, 'optimized', '含 Meshopt 与大 PNG 的原件应成功产出优化版')
  assert.equal(result.encodedImages, 1)

  // 用真实 NodeIO + MeshoptDecoder 完整解码派生 GLB，验证几何顶点与原件完全一致，无 Invalid typed array length。
  const decoded = await io.read(outFile)
  const decodedPos = decoded.getRoot().listMeshes()[0].listPrimitives()[0].getAttribute('POSITION').getArray()
  assert.equal(decodedPos.length, pos.length)
  assert.ok(Math.abs(decodedPos[4] - pos[4]) < 1e-5)
})

test('P1-2：默认单并发下排队两个任务时调用 close 立即结算所有未启动任务不悬挂', async t => {
  const p1 = Buffer.alloc(64, 1)
  const p2 = Buffer.alloc(64, 2)
  const sha1 = createHash('sha256').update(p1).digest('hex')
  const sha2 = createHash('sha256').update(p2).digest('hex')

  let startedFirst
  const firstStarted = new Promise(resolve => { startedFirst = resolve })
  const mgr = createGlbDeliveryManager({
    ephemeral: true,
    minSourceBytes: 1,
    maxConcurrent: 1,
    enablePreview: false,
    transcode: async (_src, _out, signal) => {
      startedFirst()
      await new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
      return { status: 'passthrough', originalBytes: 64, variantBytes: 64, encodedImages: 0, geometryCompressed: false }
    },
  })

  const w1 = mgr.warm({ sha256: sha1, size: p1.length, openOriginal: async () => (await import('node:stream')).Readable.from([p1]) })
  const w2 = mgr.warm({ sha256: sha2, size: p2.length, openOriginal: async () => (await import('node:stream')).Readable.from([p2]) })
  await firstStarted

  const closed = await Promise.race([
    mgr.close().then(() => 'closed'),
    delay(2000).then(() => 'timeout'),
  ])
  assert.equal(closed, 'closed', 'close() 必须及时结算全部排队中与在途任务，不得悬挂')
  await Promise.all([w1, w2])
})

test('P1-3：元数据与派生文件失配自动自愈重建，且 preview-only passthrough 分支遵守磁盘配额淘汰', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-glb-p1-3-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  // 1) 缺件自愈：删掉 .glb 保留 optimized .meta.json，再次请求自动重建并恢复 optimized。
  const orig = Buffer.alloc(100, 11)
  const opt = Buffer.alloc(32, 22)
  const sha = createHash('sha256').update(orig).digest('hex')
  const optSha = createHash('sha256').update(opt).digest('hex')
  let builds = 0
  const mgr = createGlbDeliveryManager({
    cacheDir: dir,
    minSourceBytes: 1,
    enablePreview: false,
    transcode: async (_src, out) => {
      builds++
      await writeFile(out, opt)
      return { status: 'optimized', originalBytes: orig.length, variantBytes: opt.length, variantSha256: optSha, encodedImages: 1, geometryCompressed: true }
    },
  })
  t.after(() => mgr.close())
  const openOrig = async () => (await import('node:stream')).Readable.from([orig])
  await mgr.warm({ sha256: sha, size: orig.length, openOriginal: openOrig })
  assert.equal(builds, 1)

  // 模拟 .glb 被外部删除但 .meta.json 残留 status=optimized。
  await rm(join(dir, sha + '.glb'), { force: true })
  const miss = await mgr.resolveForDelivery({ sha256: sha, size: orig.length, openOriginal: openOrig, requestedVariant: 'optimized' })
  assert.equal(miss.variant, 'pending')
  miss.stream.destroy()
  await mgr.waitForIdle()
  assert.equal(builds, 2, '缺件后应原子失效并触发重建')
  const healed = await mgr.resolveForDelivery({ sha256: sha, size: orig.length, openOriginal: openOrig, requestedVariant: 'optimized' })
  assert.equal(healed.variant, 'optimized')
  healed.stream.destroy()

  // 2) passthrough + preview-only 分支也触发配额淘汰（30 B 配额下连续生成两个 24 B preview，磁盘只留最新一份）。
  const qDir = await mkdtemp(join(tmpdir(), 'dsh-glb-p1-3-quota-'))
  t.after(() => rm(qDir, { recursive: true, force: true }))
  const origA = Buffer.alloc(80, 1), origB = Buffer.alloc(80, 2)
  const shaA = createHash('sha256').update(origA).digest('hex')
  const shaB = createHash('sha256').update(origB).digest('hex')
  const prevBuf = Buffer.alloc(24, 9)
  const prevSha = createHash('sha256').update(prevBuf).digest('hex')
  const qMgr = createGlbDeliveryManager({
    cacheDir: qDir,
    minSourceBytes: 1,
    maxCacheBytes: 30,
    transcodePreview: async (_src, out) => {
      await writeFile(out, prevBuf)
      return { status: 'optimized', originalBytes: 80, variantBytes: prevBuf.length, variantSha256: prevSha, encodedImages: 1, geometryCompressed: false }
    },
    transcode: async () => ({ status: 'passthrough', reason: 'no gain', originalBytes: 80, variantBytes: 80, encodedImages: 0, geometryCompressed: false }),
  })
  t.after(() => qMgr.close())
  await qMgr.warm({ sha256: shaA, size: origA.length, openOriginal: async () => (await import('node:stream')).Readable.from([origA]) })
  await delay(20)
  await qMgr.warm({ sha256: shaB, size: origB.length, openOriginal: async () => (await import('node:stream')).Readable.from([origB]) })
  const remainingGlbs = (await readdir(qDir)).filter(f => f.endsWith('.glb'))
  assert.deepEqual(remainingGlbs, [shaB + '.preview.glb'], 'passthrough 仅保留预览分支也必须执行配额淘汰')
})

test('P1-4 / P1-7 / P2-3：pending 不钉死 fullKey、HEAD 探测与身份校验隔离 original/optimized，且并发缓存受配额串行约束', async t => {
  const cache = createMemoryCacheStorage()
  const origBytes = new Uint8Array(64).fill(3)
  const optBytes = new Uint8Array(24).fill(8)
  const wrongBytes = new Uint8Array(64).fill(99)
  const sha = createHash('sha256').update(origBytes).digest('hex')
  const optSha = createHash('sha256').update(optBytes).digest('hex')

  let stage = 'pending'
  const calls = []
  let fetchImpl = async (url, init) => {
    const method = init?.method ?? 'GET'
    calls.push(`${method} ${url}`)
    if (method === 'HEAD') {
      return new Response(null, {
        status: 200,
        headers: {
          'x-glb-variant': stage === 'optimized' ? 'optimized' : 'pending',
          'x-glb-source-sha256': sha,
          ...(stage === 'optimized' ? { 'x-glb-variant-sha256': optSha } : {}),
        },
      })
    }
    if (!String(url).includes('variant=')) {
      return new Response(origBytes, { headers: { 'x-glb-variant': 'original', 'x-glb-source-sha256': sha } })
    }
    if (stage === 'pending') {
      return new Response(origBytes, { headers: { 'x-glb-variant': 'pending', 'x-glb-source-sha256': sha } })
    }
    return new Response(optBytes, { headers: { 'x-glb-variant': 'optimized', 'x-glb-source-sha256': sha, 'x-glb-variant-sha256': optSha } })
  }
  t.mock.method(globalThis, 'fetch', (...args) => fetchImpl(...args))

  const s1 = new AbortController()
  const loader = createBufferLoader({ [sha]: { url: '/twin/api/terrain/assets/8', bytes: 64 } }, s1.signal, { cache })
  // 1) pending 不钉死 fullKey，也不污染持久缓存；随后 HEAD 探测就绪后再取 optimized 成功拿到 24B。
  const r1 = await loader.loadBufferWithMeta(sha, s1.signal, { variant: 'optimized' })
  assert.equal(r1.variant, 'pending')
  assert.equal((await loader.probeVariantStatus(sha, s1.signal)).status, 'pending')

  stage = 'optimized'
  assert.equal((await loader.probeVariantStatus(sha, s1.signal)).status, 'optimized')
  const r2 = await loader.loadBufferWithMeta(sha, s1.signal, { variant: 'optimized' })
  assert.equal(r2.variant, 'optimized')
  assert.equal(r2.buffer.byteLength, 24)

  // 2) 显式 original 或 preferOptimized=false 绝不误命中缓存的 optimized 变体。
  const origRes = await createBufferLoader(
    { [sha]: { url: '/twin/api/terrain/assets/8', bytes: 64 } },
    s1.signal,
    { cache, preferOptimized: false },
  ).loadBufferWithMeta(sha, s1.signal, { variant: 'original' })
  assert.equal(origRes.variant, 'original')
  assert.equal(origRes.buffer.byteLength, 64)

  // 3) 响应内容与清单 SHA 不匹配时拒绝且不写入缓存。
  const badSha = 'f'.repeat(64)
  fetchImpl = async () => new Response(wrongBytes, {
    headers: { 'x-glb-variant': 'original', 'x-glb-source-sha256': badSha },
  })
  await assert.rejects(
    () => createBufferLoader({ [badSha]: { url: '/twin/api/terrain/assets/99', bytes: 64 } }, s1.signal, { cache, preferOptimized: false })
      .loadBuffer(badSha, s1.signal),
    /摘要校验不通过/,
  )

  // 4) P2-3：并发写入 maxCacheEntries=1 严格串行淘汰，最终条目数 <= 1；clear 后晚到请求不回填别名。
  const tightCache = createMemoryCacheStorage()
  const bA = new Uint8Array([1, 2, 3, 4]), bB = new Uint8Array([5, 6, 7, 8])
  const kA = createHash('sha256').update(bA).digest('hex')
  const kB = createHash('sha256').update(bB).digest('hex')
  fetchImpl = async url => new Response(String(url).endsWith('/A') ? bA : bB)
  const cConcurrent = new AbortController()
  const tightLoader = createBufferLoader(
    { [kA]: { url: '/glb/A', bytes: 4 }, [kB]: { url: '/glb/B', bytes: 4 } },
    cConcurrent.signal,
    { cache: tightCache, maxCacheEntries: 1, maxCacheTotalBytes: 16, preferOptimized: false },
  )
  await Promise.all([
    tightLoader.loadBuffer(kA, cConcurrent.signal),
    tightLoader.loadBuffer(kB, cConcurrent.signal),
  ])
  assert.equal(tightCache.store.size, 1, '并发缓存写入须串行化，不得超出 maxCacheEntries=1')
})

test('P1-5：真实 ShaderLib 串联地形弯曲与 PR #145 正式阴影采样，二者共享弯曲后 CUSTOM_WORLD_POSITION', () => {
  const mat = new MeshStandardMaterial()
  const terrainExt = createTerrainViewportExtension({
    bend: { enabled: true, bendStart: 100, radius: 5000, fadeStart: 800, fadeEnd: 1000 },
  })
  const mesh = new Mesh(new BoxGeometry(), mat)
  terrainExt.attach(mesh)
  const renderer = {}
  const patcher = createFormalShadowShaderPatcher(renderer, createFormalShadowUniforms())
  patcher.patchMaterial(mesh.material)

  const shader = {
    uniforms: {},
    vertexShader: ShaderLib.standard.vertexShader,
    fragmentShader: ShaderLib.standard.fragmentShader,
  }
  mesh.material.onBeforeCompile(shader, renderer)
  assert.ok(shader.vertexShader.includes('#define CUSTOM_WORLD_POSITION terrainWorld'))
  assert.ok(shader.vertexShader.includes('#ifdef CUSTOM_WORLD_POSITION'))
  assert.ok(shader.vertexShader.includes('vFormalShadowWorldPos = ( CUSTOM_WORLD_POSITION ).xyz;'))
  assert.ok(shader.vertexShader.includes('vFormalShadowViewDepth = -( viewMatrix * vec4( vFormalShadowWorldPos, 1.0 ) ).z;'))
  // 确保地形弯曲计算在 #include <project_vertex>（含阴影世界坐标读取）之前发生。
  const bendIdx = shader.vertexShader.indexOf('terrainWorld.y -=')
  const shadowPosIdx = shader.vertexShader.indexOf('vFormalShadowWorldPos = ( CUSTOM_WORLD_POSITION ).xyz;')
  assert.ok(bendIdx > 0 && shadowPosIdx > bendIdx, '正式阴影世界坐标必须在地形弯曲之后读取 CUSTOM_WORLD_POSITION')

  // 无弯曲普通材质保留 #else 分支计算世界坐标。
  const plainMat = new MeshStandardMaterial()
  patcher.patchMaterial(plainMat)
  const plainShader = { uniforms: {}, vertexShader: ShaderLib.standard.vertexShader, fragmentShader: ShaderLib.standard.fragmentShader }
  plainMat.onBeforeCompile(plainShader, renderer)
  assert.ok(!plainShader.vertexShader.includes('CUSTOM_WORLD_POSITION terrainWorld'))
  assert.ok(plainShader.vertexShader.includes('vFormalShadowWorldPos = ( modelMatrix * formalShadowLocal ).xyz;'))

  patcher.dispose()
  terrainExt.dispose()
})

test('P1-6：贴图热替换保护共享 Source 克隆贴图，覆盖物理材质槽位，并在弯曲地形卸载时准确销毁高清贴图', () => {
  const closedSources = []
  const disposedTex = []
  const mkTex = (label, sharedSource) => {
    const tex = new Texture()
    tex.name = label
    if (sharedSource) {
      tex.source = sharedSource
    } else {
      tex.source = { data: { close() { closedSources.push(label) } } }
    }
    tex.addEventListener('dispose', () => disposedTex.push(label))
    return tex
  }

  const prevAlbedo = mkTex('prev-albedo')
  const prevClearcoat = mkTex('prev-clearcoat')
  const fullAlbedo = mkTex('full-albedo')
  // fullClearcoat 与 fullAlbedo 共享同一个 ImageBitmap Source（模拟 Texture.clone）。
  const fullClearcoat = mkTex('full-clearcoat-clone', fullAlbedo.source)
  const unusedSharedAlias = mkTex('unused-shared-alias', fullAlbedo.source)

  const targetRoot = new Group()
  const origMat = new MeshPhysicalMaterial({ map: prevAlbedo, clearcoatRoughnessMap: prevClearcoat })
  const targetMesh = new Mesh(new BoxGeometry(), origMat)
  targetMesh.userData.gltfPrimitive = { gltfNodeIndex: 0, gltfMeshIndex: 0, primitiveIndex: 0 }
  targetRoot.add(targetMesh)

  // 挂载地形弯曲：克隆原材质并挂到 mesh.material，原材质留在 terrainOriginalMaterials。
  const terrainExt = createTerrainViewportExtension({ bend: { enabled: true, bendStart: 100, radius: 5000, fadeStart: 0, fadeEnd: 0 } })
  terrainExt.attach(targetRoot)
  assert.notEqual(targetMesh.material, origMat)

  const fullRoot = new Group()
  const fullMat = new MeshPhysicalMaterial({ map: fullAlbedo, clearcoatRoughnessMap: fullClearcoat })
  const fullMesh = new Mesh(new BoxGeometry(), fullMat)
  fullMesh.userData.gltfPrimitive = { gltfNodeIndex: 0, gltfMeshIndex: 0, primitiveIndex: 0 }
  // 临时树中另有一个未转移网格持有同一 Source 的克隆贴图。
  const extraFullMesh = new Mesh(new BoxGeometry(), new MeshStandardMaterial({ map: unusedSharedAlias }))
  extraFullMesh.userData.gltfPrimitive = { gltfNodeIndex: 9, gltfMeshIndex: 9, primitiveIndex: 0 }
  fullRoot.add(fullMesh, extraFullMesh)

  const stats = upgradeAssetTextures(targetRoot, fullRoot, disposeModel)
  assert.equal(stats.upgradedTextures, 2)
  assert.equal(targetMesh.material.map, fullAlbedo)
  assert.equal(targetMesh.material.clearcoatRoughnessMap, fullClearcoat)
  assert.equal(origMat.map, fullAlbedo, '弯曲包装保留的原材质必须同步指向高清贴图')
  assert.equal(origMat.clearcoatRoughnessMap, fullClearcoat)
  assert.ok(!closedSources.includes('full-albedo'), '共享 Source 仍被活动贴图使用时绝不可调用 source.data.close()')
  assert.equal(disposedTex.filter(n => n === 'prev-albedo').length, 1)
  assert.equal(disposedTex.filter(n => n === 'prev-clearcoat').length, 1)

  // 模拟视口销毁顺序：先 terrain.dispose() 恢复 origMat，再 disposeModel(targetRoot)。
  terrainExt.dispose()
  assert.equal(targetMesh.material, origMat)
  disposeModel(targetRoot)
  assert.equal(disposedTex.filter(n => n === 'prev-albedo').length, 1, '旧预览贴图不得被二次释放')
  assert.equal(disposedTex.filter(n => n === 'full-albedo').length, 1, '高清贴图在卸载时必须被释放一次')
  assert.equal(disposedTex.filter(n => n === 'full-clearcoat-clone').length, 1)
  assert.equal(closedSources.filter(n => n === 'full-albedo').length, 1, '共享 Source 在最后引用离开时关闭一次')
})

test('P1-8：KTX2 对非 4 倍数尺寸强制四像素对齐，识别 clearcoatRoughnessTexture 线性角色并保护混合角色冲突图', async t => {
  const { default: sharp } = await import('sharp')
  const tools = await detectSystemEncoders()
  if (!tools.bundledKtx2) return

  // 1) 1023×769 非 4 的倍数 PNG：必须对齐为 1020×768 满足 KHR_texture_basisu。
  const w = 1023, h = 769
  const raw = Buffer.alloc(w * h * 4)
  for (let i = 0; i < w * h; i++) {
    raw[i * 4] = (i * 13) & 255
    raw[i * 4 + 1] = (i * 29) & 255
    raw[i * 4 + 2] = (i * 47) & 255
    raw[i * 4 + 3] = 255
  }
  const oddPng = await sharp(raw, { raw: { width: w, height: h, channels: 4 } }).png({ compressionLevel: 0 }).toBuffer()
  // 构建仅用于 clearcoatRoughnessTexture（线性扩展槽位）的 GLB，同时验证 4px 对齐 + 线性 DFD（transferFunction !== 2）。
  const base = buildGlbWithEmbeddedImage(oddPng, 'image/png')
  const jsonLen = base.readUInt32LE(12)
  const binChunk = base.subarray(20 + jsonLen)
  const doc = JSON.parse(base.subarray(20, 20 + jsonLen).toString('utf8'))
  delete doc.materials[0].pbrMetallicRoughness.baseColorTexture
  doc.materials[0].extensions = { KHR_materials_clearcoat: { clearcoatFactor: 1, clearcoatRoughnessTexture: { index: 0 } } }
  doc.extensionsUsed = ['KHR_materials_clearcoat']
  const newJson = Buffer.from(JSON.stringify(doc), 'utf8')
  const padJson = Math.ceil(newJson.length / 4) * 4
  const hdr = Buffer.alloc(20)
  hdr.write('glTF', 0, 'ascii')
  hdr.writeUInt32LE(2, 4)
  hdr.writeUInt32LE(20 + padJson + binChunk.length, 8)
  hdr.writeUInt32LE(padJson, 12)
  hdr.writeUInt32LE(0x4e4f534a, 16)
  const clearcoatGlb = Buffer.concat([hdr, newJson, Buffer.alloc(padJson - newJson.length, 0x20), binChunk])

  const dir = await mkdtemp(join(tmpdir(), 'dsh-glb-p1-8-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const inPath = join(dir, 'odd-clearcoat.glb')
  const outPath = join(dir, 'odd-clearcoat.opt.glb')
  await writeFile(inPath, clearcoatGlb)

  const res = await transcodeGlbPreservingStructure(inPath, outPath, {
    minImageBytes: 1024,
    minSavingsBytes: 1024,
    minSavingsRatio: 0.05,
    textureFormat: 'ktx2',
    enableMeshopt: false,
  })
  assert.equal(res.status, 'optimized')
  const outBuf = await readFile(outPath)
  const outJsonLen = outBuf.readUInt32LE(12)
  const outDoc = JSON.parse(outBuf.subarray(20, 20 + outJsonLen).toString('utf8'))
  const outBin = outBuf.subarray(20 + outJsonLen + 8)
  const imgBv = outDoc.bufferViews[outDoc.images[0].bufferView]
  const ktx2 = outBin.subarray(imgBv.byteOffset, imgBv.byteOffset + imgBv.byteLength)
  const pixelWidth = ktx2.readUInt32LE(20)
  const pixelHeight = ktx2.readUInt32LE(24)
  assert.equal(pixelWidth % 4, 0, `KTX2 宽度必须为 4 的倍数，实际 ${pixelWidth}`)
  assert.equal(pixelHeight % 4, 0, `KTX2 高度必须为 4 的倍数，实际 ${pixelHeight}`)
  assert.equal(pixelWidth, 1020)
  assert.equal(pixelHeight, 768)
  // 读取 KTX2 DFD transferFunction（位于 dfdByteOffset + 4(totalSize) + 16(basic block offset) 的第 2 字节）。
  const dfdOffset = ktx2.readUInt32LE(48)
  const transferFunction = ktx2[dfdOffset + 4 + 14]
  assert.notEqual(transferFunction, 2, 'clearcoatRoughnessTexture 不得标记为 sRGB (transferFunction=2)')
})

test('P1-10：植被对比双面板共享 KTX2 解码时关闭首个面板不提前终止 Worker，且网络失败自动逐出允许重试', async () => {
  const ktx2Glb = patchGlbJson(doc => { doc.extensionsUsed = [BASISU_EXTENSION] })
  const sha = createHash('sha256').update(ktx2Glb).digest('hex')
  const renderer1 = { capabilities: { isWebGL2: true }, extensions: { has: () => false, get: () => null } }
  const renderer2 = { capabilities: { isWebGL2: true }, extensions: { has: () => false, get: () => null } }

  // 1) 验证 disposeRendererDecoders 在 activeUses > 0 时延迟释放，待在途解码结束后再销毁。
  const assigned = []
  const fakeLoader = { setKTX2Loader(loader) { assigned.push(loader) } }
  const releaseLease = await configureGltfLoader(fakeLoader, new Set([BASISU_EXTENSION]), {
    renderer: renderer1,
    ktx2TranscoderPath: '/decoders/basis/',
  })
  let disposedCount = 0
  assigned[0].dispose = () => { disposedCount++ }
  disposeRendererDecoders(renderer1)
  assert.equal(disposedCount, 0, '存在在途共享解码租约时不得提前销毁 KTX2 Worker 池')
  releaseLease()
  assert.equal(disposedCount, 1, '最后在途解码完成后必须立即释放已挂起销毁的 KTX2 Worker 池')

  // 2) 瞬态失败后自动逐出缓存项，二次重试能够成功。
  let attempt = 0
  const cache = createPreviewModelCache({
    fetchModel: async () => {
      attempt++
      if (attempt === 1) throw new Error('transient network drop')
      return new Response(ktx2Glb, { status: 200 })
    },
    parseModel: async () => ({
      scene: new Group(),
      parser: { associations: new Map() },
    }),
  })
  const model = { modelId: 1, versionId: 1, glbUrl: '/twin/api/terrain/assets/1', sha256: sha }
  const first = cache(model, { renderer: renderer1 })
  await assert.rejects(() => first.promise, /transient network drop/)
  first.release()

  const second = cache(model, { renderer: renderer2 })
  const asset = await second.promise
  assert.equal(asset.sha256, sha)
  second.release()
  assert.equal(attempt, 2)
  disposeDracoDecoders()
})

test('P2-4：地形 GLB 路由支持 HEAD 与 If-None-Match 304 且不开启底层对象流', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-terrain-head-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const glb = minimalGlb()
  const glbSha = createHash('sha256').update(glb).digest('hex')
  const stateFile = join(dir, 'terrain.sqlite')
  const seed = await openTerrainStore({ stateFile })
  const model = await seed.createModel('HEAD 地形')
  const slot = await seed.reserve(model.id, { fileName: 'head.glb', fileSize: glb.length, expectRevision: model.revision })
  await seed.upload(slot.versionId, slot.uploadToken, [glb])
  await seed.close()

  let handler
  const ctx = new Context()
  ctx.provide('webServer', {
    register(route) {
      if (route.path === terrainApiPath && 'handler' in route) handler = route.handler
      return () => {}
    },
  })
  await ctx.plugin(terrainPlugin, { stateFile }).await()
  const server = createServer((req, res) => void handler(req, res))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = 'http://127.0.0.1:' + server.address().port
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    await ctx.fiber.dispose()
  })

  const headRes = await fetch(`${origin}${terrainApiPath}/assets/${slot.versionId}`, { method: 'HEAD' })
  assert.equal(headRes.status, 200)
  assert.equal(headRes.headers.get('etag'), `"${glbSha}"`)
  assert.equal(headRes.headers.get('x-glb-source-sha256'), glbSha)
  assert.equal((await headRes.arrayBuffer()).byteLength, 0)

  const head304 = await fetch(`${origin}${terrainApiPath}/assets/${slot.versionId}`, {
    method: 'HEAD',
    headers: { 'if-none-match': `"${glbSha}"` },
  })
  assert.equal(head304.status, 304)
})

test('P2-6：optimize-glb 严格模式拒绝 --geometry draco 与 --simplify 并正确透传 --ktx2-mode', async t => {
  assert.throws(() => resolveStrictTranscodeOptions({
    geometry: 'draco', textures: 'ktx2', ktx2Mode: 'uastc', textureSize: 4096, simplify: null,
  }), /不支持 --geometry draco/)
  assert.throws(() => resolveStrictTranscodeOptions({
    geometry: 'meshopt', textures: 'ktx2', ktx2Mode: 'uastc', textureSize: 4096, simplify: 0.5,
  }), /--simplify/)
  const strict = resolveStrictTranscodeOptions({
    geometry: 'meshopt', textures: 'ktx2', ktx2Mode: 'etc1s', textureSize: 2048, simplify: null,
  })
  assert.equal(strict.enableMeshopt, true)
  assert.equal(strict.textureFormat, 'ktx2')
  assert.equal(strict.ktx2Mode, 'etc1s')
  assert.equal(strict.maxTextureSize, 2048)

  // 进程级 CLI 回归：严格模式下传 --geometry draco 返回非零退出码。
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cli-strict-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const sample = join(dir, 'sample.glb')
  await writeFile(sample, minimalGlb())
  const proc = spawnSync(process.execPath, [
    'scripts/tools/optimize-glb.mjs', sample, '--out', join(dir, 'out.glb'), '--geometry', 'draco',
  ], { encoding: 'utf8' })
  assert.notEqual(proc.status, 0, '严格模式下 --geometry draco 必须返回非零退出码')
  assert.match(proc.stderr, /draco/i)
})
