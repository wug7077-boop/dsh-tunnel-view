import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { registerHooks } from 'node:module'
import test, { after } from 'node:test'
import { setImmediate as flush, setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { Box3, BoxGeometry, Group, Mesh, MeshStandardMaterial, Scene, ShaderLib, Texture, Vector3 } from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import * as terrainPlugin from 'dsh-tunnel-view/terrain'
import { terrainApiPath } from 'dsh-tunnel-view/terrain-contract'
import { inspectGlbStream } from '../dist/glb-inspect.js'
import { createGlbDeliveryManager, detectSystemEncoders, transcodeGlbPreservingStructure, verifyPreservedGlbStructure } from '../dist/glb-delivery.js'
import rendererPlugin from '../packages/dsh-seedthree-renderer/dist/index.js'
import { openTerrainStore } from '../dist/terrain-store.js'
import { registerAdminPages } from '../dist/admin-pages.js'
import { registerVegetationAdminPages } from '../dist/vegetation-admin-pages.js'
import { createTerrainViewportExtension } from '../dist/web/terrain/viewport-extension.js'
import { upgradeAssetTextures } from '../dist/web/scene-viewport.js'
import { analyzeGlbBuffer, buildGltfTransformArgs } from '../scripts/tools/optimize-glb.mjs'
import { minimalGlb } from '../e2e/harness/seed-minimal.mjs'
import {
  BASISU_EXTENSION,
  DRACO_EXTENSION,
  KHR_MESHOPT_EXTENSION,
  MESHOPT_EXTENSION,
  configureGltfLoader,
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
  const keyA = 'a'.repeat(64)
  const keyB = 'b'.repeat(64)
  const keyC = 'c'.repeat(64)
  const fetched = []
  let fetchHandler = async url => {
    fetched.push(url)
    const tag = url.slice(-1)
    return new Response(new Uint8Array([tag.charCodeAt(0), 1, 2, 3]))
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
    { cache, maxCacheEntries: 2, maxCacheTotalBytes: 8 },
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
    { cache, maxCacheEntries: 2, maxCacheTotalBytes: 8 },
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
  const beforeFetches = fetched.length
  const repaired = await createBufferLoader(
    { [brokenKey]: { url: '/glb/R', bytes: 4 } },
    new AbortController().signal,
    { cache },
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

test('正式视口挂载地形时后台预取工程模型，并只对工程主体开启 castShadow', async t => {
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
  const sha = 'd'.repeat(64)
  const urls = []
  let phase = 'pending'
  t.mock.method(globalThis, 'fetch', async url => {
    urls.push(url)
    if (phase === 'pending') {
      return new Response(new Uint8Array(100), { headers: { 'x-glb-variant': 'pending' } })
    }
    return new Response(new Uint8Array(20), { headers: { 'x-glb-variant': 'optimized' } })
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
  const sha = 'e'.repeat(64)
  const previewPayload = Buffer.alloc(12, 1)
  const fullPayload = Buffer.alloc(40, 2)
  const origPayload = Buffer.alloc(100, 3)
  const mgr = createGlbDeliveryManager({
    ephemeral: true,
    minSourceBytes: 1,
    transcodePreview: async (_src, out) => {
      await writeFile(out, previewPayload)
      return {
        status: 'optimized',
        originalBytes: origPayload.length,
        variantBytes: previewPayload.length,
        variantSha256: createHash('sha256').update(previewPayload).digest('hex'),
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
        variantSha256: createHash('sha256').update(fullPayload).digest('hex'),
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
      return new Response(new Uint8Array(12), { headers: { 'x-glb-variant': 'preview', 'x-glb-full-ready': '1' } })
    }
    return new Response(new Uint8Array(40), { headers: { 'x-glb-variant': 'optimized' } })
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
})
