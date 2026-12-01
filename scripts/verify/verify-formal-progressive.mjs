// Browser fixture for the shipped entry points. Run after npm run build.
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const path = name => fileURLToPath(new URL('../../' + name, import.meta.url))
const address = 'http://formal-scene.test'
const triangle = Buffer.from(new Float32Array([-1, -1, 0, 1, -1, 0, 0, 1, 0]).buffer)
const description = Buffer.from(JSON.stringify({
  asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0, name: 'surface' }],
  meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
  buffers: [{ byteLength: triangle.length }], bufferViews: [{ buffer: 0, byteLength: triangle.length }],
  accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [-1, -1, 0], max: [1, 1, 0] }],
}))
const padded = Buffer.alloc(Math.ceil(description.length / 4) * 4, 32)
description.copy(padded)
const words = values => Buffer.from(new Uint32Array(values).buffer)
const glb = Buffer.concat([words([0x46546c67, 2, 28 + padded.length + triangle.length, padded.length, 0x4e4f534a]),
  padded, words([triangle.length, 0x004e4942]), triangle])

function slot(index, total) {
  const camera = { name: '主体', position: [0, 0, 4], target: [0, 0, 0] }
  const model = { id: 'fixture', name: '测试模型', position: [0, 0, 0], rotation: [0, 0, 0], scale: [1, 1, 1] }
  const geometry = { assetKey: 'primary', placementId: 11, modelId: 1, versionId: 2, name: '主体',
    position: [0, 0, 0], rotation: [0, 0, 0], transform: { upAxis: 'y', forwardAxis: 'z' } }
  const tail = { ...geometry, name: '背景', assetKey: 'tail', modelId: 3, placementId: 13, position: [7, 0, 0] }
  const overview = total === 1
  return { id: 'run-' + index, name: '测试格', rect: { x: index / total, y: 0, w: 1 / total, h: 1 }, issues: [],
    baseline: { slot: { id: 'slot-' + index, containerId: 'container-' + index }, container: { id: 'container-' + index }, camera, model },
    cameras: index === 0 ? [camera, { ...camera, name: '近景', position: [0, 0, 3] }] : [], autoFrame: index !== 0,
    geometries: overview ? [tail, { ...geometry, terrainPattern: 'surface' }] : [geometry, tail],
    terrain: overview ? { mode: 'static', enabled: false, radius: 900, fadeStart: 200, fadeEnd: 400 } : undefined }
}

const files = new Map(['open-design.css', 'line-query.css', 'admin-query.js'].map(name =>
  ['/twin/formal-scene/assets/' + name, 'web/' + name]))
for (const name of ['scene-viewport.js', 'three.module.min.js', 'three.core.min.js'])
  files.set('/twin/formal-scene/assets/' + name, 'dist/web/' + name)
for (const name of ['formal-scene.js', 'formal-scene.css']) files.set('/twin/formal-scene/' + name, 'web/' + name)
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
  args: ['--enable-unsafe-swiftshader'] })
try {
  for (const [route, total] of [['scene-overview', 1], ['scene-triple', 3]]) {
    const page = await browser.newPage({ viewport: { width: 1100, height: 720 } })
    const release = Promise.withResolvers()
    const errors = []
    const downloads = []
    let scenario = 'normal'
    const finishDownload = Promise.withResolvers()
    await page.addInitScript(() => {
      const schedule = window.setTimeout.bind(window)
      window.setTimeout = (callback, ms, ...args) =>
        schedule(callback, window.injectTimeout && [60000, 500, 1500].includes(ms) ? 50 : ms, ...args)
    })
    page.on('pageerror', error => errors.push(error.message))
    page.on('console', message => {
      if (message.type() === 'error' && message.text().includes('Shader Error')) errors.push(message.text())
    })
    await page.route(address + '/**', async intercepted => {
      const pathname = new URL(intercepted.request().url()).pathname
      if (pathname === '/twin/' + route) return intercepted.fulfill({ path: path('web/formal-scene.html') })
      if (files.has(pathname)) return intercepted.fulfill({ path: path(files.get(pathname)) })
      if (pathname === '/twin/api/formal-scene') {
        const slots = Array.from({ length: total }, (_, i) => slot(i, total))
        if (total === 3) Object.assign(slots[0].geometries[0], { vegetationBound: true, vegetationEnabled: true })
        if (scenario === 'recover') slots[0].geometries = [slots[0].geometries[1]]
        return intercepted.fulfill({ json: {
          id: route, slots, vegetationInputs: {},
          assets: { primary: { url: '/models/primary' }, tail: { url: '/models/tail' } },
        } })
      }
      if (pathname.startsWith('/models/')) {
        downloads.push(pathname)
        if (pathname.endsWith('/tail')) {
          await release.promise
          if (scenario === 'timeout') {
            await finishDownload.promise
          }
        }
        return intercepted.fulfill({ body: glb })
      }
      throw new Error('Unexpected fixture request ' + pathname)
    })
    try {
      await page.goto(address + '/twin/' + route)
      const parts = page.locator('.formal-part')
      await page.waitForFunction(n => document.querySelectorAll('[data-phase="interactive"][data-state="loading"]').length === n, total)
      const snapshot = () => parts.locator('canvas').evaluateAll(items => items.map(item => ({ ...item.dataset })))
      const first = await snapshot()
      assert.ok(first.every(item => Number(item.verticalFov) === 45))
      assert.ok(first.every(item => Number(item.firstFrameAt) <= Number(item.interactiveAt) && Number(item.triangles) > 0 &&
        item.mountedCount === '1' && !item.allReadyAt))
      assert.ok(first.every(item => item.firstFrameModel === '1' && item.firstFrameMesh === 'surface'))
      if (total === 1) assert.equal(first[0].firstFrameTerrain, 'true')
      await page.locator('select').selectOption('1')
      await parts.first().locator('canvas').click()
      assert.equal(await parts.first().getAttribute('data-picked-placement'), '11')
      const before = await snapshot()
      const firstSlot = parts.first()
      const loseContext = total === 3 && await firstSlot.locator('canvas').evaluateHandle(canvas =>
        canvas.getContext('webgl2').getExtension('WEBGL_lose_context'))
      if (loseContext) {
        await loseContext.evaluate(extension => extension.loseContext())
        await firstSlot.locator('.formal-error:not([hidden])').waitFor()
        assert.equal(await firstSlot.getAttribute('data-state'), 'recovering')
        assert.match(await firstSlot.locator('.formal-error').textContent(), /图形设备已中断/)
        assert.equal(await page.locator('select').isDisabled(), true)
      }
      release.resolve()
      if (loseContext) {
        // 后台装配可以先完成。失效格仍展示恢复提示，同页其他格可继续使用。
        await page.waitForFunction(() => document.querySelectorAll('[data-state="ready"]').length === 2 &&
          document.querySelector('[data-state="recovering"] canvas')?.dataset.allReadyAt)
        await loseContext.evaluate(extension => extension.restoreContext())
        await loseContext.dispose()
      }
      await page.waitForFunction(n => document.querySelectorAll('[data-state="ready"]').length === n, total)
      if (loseContext) {
        assert.equal(await firstSlot.locator('canvas').getAttribute('data-context-state'), 'restored')
        assert.ok(Number(await firstSlot.locator('canvas').getAttribute('data-triangles')) > 0)
        assert.equal(await firstSlot.locator('.formal-error').isHidden(), true)
        assert.equal(await page.locator('select').isEnabled(), true)
      }
      const after = await snapshot()
      assert.deepEqual(downloads, ['/models/primary', '/models/tail'])
      assert.ok(after.every(item => item.mountedCount === '2' && Number(item.allReadyAt) > Number(item.interactiveAt)))
      assert.deepEqual(after.map(item => [item.cameraPosition, item.cameraTarget]), before.map(item => [item.cameraPosition, item.cameraTarget]))
      assert.deepEqual(errors, [])
      console.log(route, after.map(item => [item.firstFrameAt, item.interactiveAt, item.allReadyAt].map(Number)))
      if (total === 1) {
        const receipts = await page.evaluate(async spec => {
          const { createSceneContainerInstance } = await import('/twin/formal-scene/assets/scene-viewport.js')
          const host = document.createElement('div')
          host.style.cssText = 'position:fixed;inset:0;width:400px;height:300px'
          document.body.append(host)
          const events = []
          const instance = createSceneContainerInstance(host, { ...spec,
            assetBuffer: async (key, signal) => (await fetch('/models/' + key, { signal })).arrayBuffer(),
            onGltfParsed(gltf) {
              gltf.scene.traverse(mesh => {
                if (mesh.isMesh) {
                  const association = gltf.parser.associations.get(mesh)
                  mesh.userData.gltfPrimitive = {
                    gltfNodeIndex: association.nodes,
                    gltfMeshIndex: association.meshes,
                    primitiveIndex: association.primitives,
                  }
                }
              })
            },
            onInteractive() { events.push('interactive') },
            onTerrainMounted({ root, signal, modelId, versionId }) {
              root.traverse(mesh => {
                if (mesh.userData.formalTerrain) events.push([mesh.name, modelId, versionId, mesh.userData.gltfPrimitive?.primitiveIndex])
              })
              signal.addEventListener('abort', () => events.push('disposed'), { once: true })
            },
          }, () => {})
          try {
            await instance.mount()
            events.push('ready')
            await instance.focus()
            events.push(JSON.parse(host.querySelector('canvas').dataset.cameraTarget))
          } finally { instance.dispose(); host.remove() }
          return events
        }, slot(0, 1))
        assert.deepEqual(receipts, ['interactive', ['surface', 1, 2, 0], 'ready', [7, 0, 0], 'disposed'])
        const refresh = () => page.evaluate(() => {
          const channel = new BroadcastChannel('tunnel-formal-space-bindings')
          channel.postMessage('container-0')
          channel.close()
        })
        scenario = 'timeout'
        await page.evaluate(() => { window.injectTimeout = true })
        const pendingTail = page.waitForRequest(address + '/models/tail')
        await refresh()
        await pendingTail
        await page.waitForSelector('.formal-part[data-state="ready"] details:not([hidden])')
        assert.match(await parts.first().locator('details').textContent(), /背景.*无进度.*3 次/)
        assert.equal((await snapshot())[0].mountedCount, '1')
        assert.equal(await page.locator('select').isEnabled(), true)
        finishDownload.resolve()
        scenario = 'recover'
        await refresh()
        await page.waitForFunction(() => document.querySelector('.formal-part[data-state="ready"] details')?.hidden)
        assert.equal((await snapshot())[0].mountedCount, '1')
        assert.deepEqual(errors, [])
      }
    } finally { release.resolve(); finishDownload.resolve(); await page.close() }
  }
} finally { await browser.close() }
