import assert from 'node:assert/strict'
import test from 'node:test'
import { Box3, Group, Mesh, MeshStandardMaterial, Scene, Vector3 } from 'three'
import { createSceneShadows } from '../web/scene-shadows.js'

const shadow = { canvasEnabled: true, castEnabled: true, modelReceiveShadow: true, modelShadowStrength: 0.6 }
const bounds = new Box3(new Vector3(0, 0, 0), new Vector3(2, 2, 2))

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
