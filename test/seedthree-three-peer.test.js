import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import { WebGLGeometries } from 'three/src/renderers/webgl/WebGLGeometries.js'

test('独立浏览器产物与大屏共用 Three 几何身份，并分别释放两侧的属性', async t => {
  const hostDir = new URL('../dist/web/', import.meta.url)
  const rendererUrl = new URL('../packages/dsh-seedthree-renderer/dist/public/renderer.js', import.meta.url)
  const html = await readFile(new URL('../web/formal-scene.html', import.meta.url), 'utf8')
  const { imports } = JSON.parse(html.match(/<script type="importmap">([\s\S]*?)<\/script>/)[1])
  const peers = new Set()
  const hooks = registerHooks({ resolve(specifier, context, next) {
    if (context.parentURL === rendererUrl.href && Object.hasOwn(imports, specifier)) {
      assert.ok(imports[specifier].startsWith('/twin/formal-scene/assets/'))
      peers.add(specifier)
      return { url: new URL(imports[specifier].split('/').at(-1), hostDir).href, shortCircuit: true }
    }
    return next(specifier, context)
  } })
  t.after(() => hooks.deregister())
  const host = await import(new URL('three.module.min.js', hostDir))
  const { mountSeedthreeCover } = await import(rendererUrl)
  assert.deepEqual(peers, new Set(['three', 'three/core']))
  t.mock.method(host.TextureLoader.prototype, 'loadAsync', async () => new host.DataTexture())
  const mesh = new host.Mesh(new host.PlaneGeometry(32, 32).rotateX(-Math.PI / 2))
  const renderer = { domElement: Object.assign(new EventTarget(), { clientWidth: 320, clientHeight: 240 }),
    capabilities: { isWebGL2: true, maxTextureSize: 4096 } }
  const cover = mountSeedthreeCover({ mesh, renderer, scene: new host.Scene(), assetBase: '/textures',
    config: { enabled: true, trees: { enabled: true, species: 'redMaple' } } })
  t.after(() => cover.dispose())
  assert.ok(cover.group instanceof host.Group)
  const camera = new host.PerspectiveCamera(45, 1, 0.1, 500)
  camera.position.set(0, 10, 20)
  camera.lookAt(0, 0, 0)
  camera.updateMatrixWorld()
  let now = performance.now()
  t.mock.method(performance, 'now', () => now)
  let tree
  for (let i = 0; i < 40 && !tree; i++) {
    now += 17
    cover.update(camera)
    await setImmediate()
    cover.group.traverse(node => { if (node.isInstancedMesh) tree ??= node.geometry })
  }
  assert.ok(tree instanceof host.BufferGeometry, JSON.stringify(cover.stats()))
  assert.notEqual(mesh.geometry.id, tree.id)
  const info = { memory: { geometries: 0 } }
  const released = []
  const attributes = new Set()
  const registry = WebGLGeometries({}, { remove: attribute => attributes.add(attribute) }, info,
    { releaseStatesOfGeometry: geometry => released.push(geometry) })
  registry.get(mesh, mesh.geometry)
  registry.get(null, tree)
  assert.equal(info.memory.geometries, 2)
  cover.dispose()
  mesh.geometry.dispose()
  await setImmediate()
  assert.deepEqual(released, [tree, mesh.geometry])
  assert.ok(attributes.has(tree.attributes.position))
  assert.ok(attributes.has(mesh.geometry.attributes.position))
  assert.equal(info.memory.geometries, 0)
})
