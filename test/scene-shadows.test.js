import assert from 'node:assert/strict'
import test from 'node:test'
import { Box3, BoxGeometry, Group, Matrix4, Mesh, MeshPhysicalMaterial, MeshStandardMaterial, InstancedMesh, PerspectiveCamera, Scene, ShaderLib, Texture, Vector3 } from 'three'
import { createGlassTransmissionController } from '../web/formal-glass-transmission.js'
import { createTerrainViewportExtension } from '../dist/web/terrain/viewport-extension.js'
import { createSceneFog } from '../web/scene-fog.js'
import { createSceneShadows } from '../web/scene-shadows.js'

const shadow = { canvasEnabled: true, castEnabled: true, modelReceiveShadow: true, modelShadowStrength: 0.6 }
const bounds = new Box3(new Vector3(0, 0, 0), new Vector3(2, 2, 2))
const standardShader = () => ({ vertexShader: ShaderLib.standard.vertexShader, fragmentShader: ShaderLib.standard.fragmentShader, uniforms: {} })

test('正式 PBR 地形保留来源、弯曲、模型阴影和雾的着色器，共享材质只注册一次', () => {
  const source = new MeshStandardMaterial()
  const renderer = { shadowMap: {} }
  let variant = 'gltf-a'
  source.customProgramCacheKey = () => variant
  let sourceCalls = 0
  source.onBeforeCompile = function (shader, target) {
    assert.equal(this, mesh.material)
    assert.equal(target, renderer)
    sourceCalls++
  }
  const mesh = new Mesh(undefined, source)
  const terrain = createTerrainViewportExtension({ bend: { enabled: true, bendStart: 49, radius: 2, fadeStart: 500, fadeEnd: 1000 } })
  terrain.attach(mesh)
  const material = mesh.material
  const scene = new Scene(), shadows = createSceneShadows(renderer, scene), fog = createSceneFog(scene)
  shadows.configure(shadow, true, bounds)
  // 实际挂载顺序。两个批次共享一个材质，原模型也可以再登记。
  for (const root of [mesh, new Mesh(mesh.geometry, material), mesh]) {
    shadows.registerModel(root)
    fog.registerModel(root)
  }
  const shader = standardShader()
  material.onBeforeCompile(shader, renderer)
  assert.equal(sourceCalls, 1)
  assert.equal(shader.uniforms.terrainBendRadius.value, 2)
  assert.match(shader.vertexShader, /terrainWorld\.y -=/)
  assert.equal(shader.uniforms.modelShadowStrength.value, shadow.modelShadowStrength)
  assert.match(shader.fragmentShader, /directionalLightShadow\.shadowIntensity \* modelShadowStrength/)
  assert.equal(shader.fragmentShader.split('uniform float modelShadowStrength;').length - 1, 1)
  assert.equal(shader.vertexShader.split('varying vec3 vTunnelFogWorld;').length - 1, 1)
  assert.strictEqual(shader.uniforms.tunnelFogRange, fog.uniforms.tunnelFogRange)
  const key = material.customProgramCacheKey()
  assert.match(key, /gltf-a.*terrain-bend.*shadow.*fog/)
  variant = 'gltf-b'
  assert.equal(material.customProgramCacheKey(), key.replace('gltf-a', 'gltf-b'))
  terrain.dispose()
  shadows.dispose()
  assert.strictEqual(mesh.material, source)
  assert.equal(source.customProgramCacheKey(), 'gltf-b')
})

test('独立视口的 PBR 克隆使用各自的阴影强度和雾 uniform，默认 cache key 保留来源钩子', () => {
  const source = new MeshStandardMaterial()
  const views = [0.2, 0.8].map(modelShadowStrength => {
    const material = source.clone(), scene = new Scene(), renderer = { shadowMap: {} }
    material.onBeforeCompile = function upstream(shader) { shader.uniforms.fromSource = { value: 1 } }
    const originalKey = material.customProgramCacheKey()
    const shadows = createSceneShadows(renderer, scene), fog = createSceneFog(scene)
    const mesh = new Mesh(undefined, material)
    shadows.configure({ ...shadow, modelShadowStrength }, true, bounds)
    shadows.registerModel(mesh)
    fog.registerModel(mesh)
    const shader = standardShader()
    material.onBeforeCompile(shader, renderer)
    assert.equal(shader.uniforms.fromSource.value, 1)
    assert.ok(material.customProgramCacheKey().startsWith(originalKey + '/'))
    return { shadows, ...shader.uniforms }
  })
  assert.notEqual(views[0].tunnelFogRange, views[1].tunnelFogRange)
  assert.deepEqual(views.map(view => view.modelShadowStrength.value), [0.2, 0.8])
  views[0].shadows.configure(undefined, false, bounds)
  views[0].shadows.dispose()
  assert.deepEqual(views.map(view => view.modelShadowStrength.value), [0, 0.8])
  views[1].shadows.dispose()
})

test('逐批注册后，环境开关更新每个批次的投射与接收状态', () => {
  const shadows = createSceneShadows({ shadowMap: {} }, new Scene())
  const meshes = [new Mesh(), new Mesh()]
  shadows.configure(shadow, true, new Box3())
  for (const mesh of meshes) shadows.registerModel(mesh)
  shadows.configure({ ...shadow, modelReceiveShadow: false }, true, bounds)
  assert.deepEqual(meshes.map(mesh => [mesh.castShadow, mesh.receiveShadow]), [[true, false], [true, false]])
  shadows.configure(undefined, false, bounds)
  assert.ok(meshes.every(mesh => !mesh.castShadow && !mesh.receiveShadow))
  shadows.dispose()
})

test('边界扩展复用地面接收面及其资源，后续批次无需再访问既有模型', () => {
  const scene = new Scene()
  const shadows = createSceneShadows({ shadowMap: {} }, scene)
  const earlier = new Group()
  earlier.add(new Mesh(undefined, new MeshStandardMaterial()))
  shadows.configure(shadow, true, new Box3())
  shadows.registerModel(earlier)
  shadows.updateBounds(bounds)
  const receiver = scene.children[0]
  const resources = [receiver.geometry, receiver.material]
  let released = 0
  for (const resource of resources) resource.addEventListener('dispose', () => { released++ })
  earlier.traverse = () => assert.fail('重复遍历既有模型')
  shadows.registerModel(new Mesh())
  const expanded = new Box3(new Vector3(-4, -2, -6), new Vector3(8, 4, 6))
  shadows.updateBounds(expanded)
  assert.ok(scene.children[0] === receiver)
  assert.ok(receiver.geometry === resources[0] && receiver.material === resources[1])
  assert.deepEqual(receiver.position.toArray(), [2, -2.02, 0])
  const size = new Box3().setFromObject(receiver).getSize(new Vector3())
  assert.equal(size.x, 72)
  assert.equal(size.z, 72)
  assert.equal(released, 0)
  shadows.dispose()
  shadows.dispose()
  assert.equal(released, 2)
  assert.equal(scene.children.length, 0)
})

test('薄玻璃变体保留雾与阴影，跟随材质原地编辑并在换绑后释放', () => {
  const glass = createGlassTransmissionController(), scene = new Scene()
  const root = new Group(), camera = new PerspectiveCamera(45, 1, 0.1, 1000)
  const source = new MeshPhysicalMaterial({ transmission: 0.12 })
  const mesh = new Mesh(new BoxGeometry(), [source])
  mesh.position.z = -100
  root.add(mesh)
  scene.add(root)
  const shadows = createSceneShadows({ shadowMap: {} }, scene), fog = createSceneFog(scene)
  shadows.configure(shadow, true, bounds)
  shadows.registerModel(root)
  fog.registerModel(root)
  glass.register(root)
  const sample = now => glass.render(scene, camera, 800, 800, () => mesh.material[0], now)
  assert.equal(sample(0), source)
  const old = sample(250)
  assert.equal(old.transmission, 0)
  const shader = standardShader()
  old.onBeforeCompile(shader, {})
  assert.strictEqual(shader.uniforms.tunnelFogRange, fog.uniforms.tunnelFogRange)
  assert.equal(shader.uniforms.modelShadowStrength.value, shadow.modelShadowStrength)
  assert.equal(old.customProgramCacheKey(), source.customProgramCacheKey())
  let freed = 0
  old.addEventListener('dispose', () => freed++)
  const version = source.version, texture = new Texture()
  source.roughness = 0.27
  source.emissiveIntensity = 2.4
  source.map = texture
  source.color.setHex(0xabcdef)
  assert.equal(source.version, version)
  const updated = sample(300)
  assert.equal(freed, 1)
  assert.equal(updated.roughness, 0.27)
  assert.equal(updated.emissiveIntensity, 2.4)
  assert.equal(updated.color.getHex(), 0xabcdef)
  assert.notEqual(updated.color, source.color)
  assert.equal(updated.map, texture)
  updated.addEventListener('dispose', () => freed++)
  const replacement = new MeshPhysicalMaterial({ transmission: 0.15 })
  mesh.material[0] = replacement
  const last = sample(301)
  assert.equal(freed, 2)
  assert.equal(last.opacity, 0.85)
  last.addEventListener('dispose', () => freed++)
  assert.throws(() => glass.render(scene, camera, 800, 800, () => { throw Error('draw failed') }, 302))
  assert.equal(mesh.material[0], replacement)
  root.removeFromParent()
  sample(303)
  glass.dispose()
  assert.equal(freed, 3)
  shadows.dispose()
})

test('同一批次任一近处实例保留透射，换姿后重新按屏幕尺寸判定', () => {
  const scene = new Scene(), root = new Group(), camera = new PerspectiveCamera(45, 1, 0.1, 1000)
  const source = new MeshPhysicalMaterial({ transmission: 0.12 })
  const batch = new InstancedMesh(new BoxGeometry(), source, 2)
  root.add(batch)
  scene.add(root)
  const position = z => new Matrix4().makeTranslation(0, 0, z)
  batch.setMatrixAt(0, position(-100))
  batch.setMatrixAt(1, position(-2))
  const glass = createGlassTransmissionController()
  glass.register(root)
  const sample = now => glass.render(scene, camera, 800, 800, () => batch.material, now)
  assert.equal(sample(0), source)
  assert.equal(sample(300), source)
  batch.setMatrixAt(1, position(-100))
  batch.instanceMatrix.needsUpdate = true
  assert.equal(sample(320), source)
  assert.equal(sample(570).transmission, 0)
  batch.setMatrixAt(0, position(-2))
  batch.instanceMatrix.needsUpdate = true
  assert.equal(sample(571), source)
  glass.dispose()
})

test('多材质槽仅近似薄弱透射，厚玻璃、纹理透射与形变网格保持原状', () => {
  const root = new Scene(), camera = new PerspectiveCamera(45, 1, 0.1, 1000)
  const base = [
    new MeshPhysicalMaterial({ transmission: 0.25 }),
    new MeshPhysicalMaterial({ transmission: 0.251 }),
    new MeshPhysicalMaterial({ transmission: 0.15, thickness: 1 }),
    new MeshPhysicalMaterial({ transmission: 0.15, transmissionMap: new Texture() }),
  ]
  const mesh = new Mesh(new BoxGeometry(), base)
  mesh.position.z = -100
  const morph = mesh.clone()
  morph.morphTargetInfluences = [0.5]
  root.add(mesh, morph)
  const glass = createGlassTransmissionController()
  glass.register(root)
  const render = (t, inspect) => glass.render(root, camera, 800, 800, inspect, t)
  render(0, () => {})
  render(300, () => {
    assert.equal(mesh.material[0].transmission, 0)
    for (let i = 1; i < base.length; i++) assert.equal(mesh.material[i], base[i])
    assert.equal(morph.material[0], base[0])
  })
  assert.equal(mesh.material, base)
  glass.dispose()
})
