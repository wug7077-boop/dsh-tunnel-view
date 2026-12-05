import assert from 'node:assert/strict'
import test from 'node:test'
import {
  BackSide, BatchedMesh, Bone, Box3, BoxGeometry, BufferGeometry, DoubleSide, Float32BufferAttribute,
  FrontSide, GreaterEqualCompare, Group, InstancedMesh, LessEqualCompare, LineSegments, Matrix4,
  Mesh, MeshBasicMaterial, MeshDepthMaterial, MeshLambertMaterial, MeshStandardMaterial,
  PerspectiveCamera, Plane, PlaneGeometry, Scene, ShaderChunk, ShaderLib, Skeleton, SkinnedMesh,
  Texture, Uint16BufferAttribute, Vector3, Vector4, WebGLRenderTarget,
} from 'three'
import {
  buildLightBasis,
  computeCascadeBias,
  computeCascadeSliceRange,
  computeFrustumSliceBoundingSphere,
  computePracticalSplits,
  createShadowCamera,
  fitBoundsCamera,
  fitCascadeCamera,
  resolveShadowStrategy,
} from '../web/shadows/cascade-math.js'
import { createShadowAtlas } from '../web/shadows/shadow-atlas.js'
import { createFormalSceneShadows } from '../web/formal-scene-shadows.js'
import { createSceneFog } from '../web/scene-fog.js'
import { createTerrainViewportExtension } from '../dist/web/terrain/viewport-extension.js'

function createMockWebGL2Renderer({ reversedDepthBuffer = true, maxTextureSize = 4096, pixelRatio = 1 } = {}) {
  let currentTarget = null
  let currentCubeFace = 0
  let currentMipLevel = 0
  const canvasViewport = new Vector4(0, 0, 1280, 720)
  const canvasScissor = new Vector4(0, 0, 1280, 720)
  let canvasScissorTest = false
  let glViewport = new Vector4(0, 0, 1280 * pixelRatio, 720 * pixelRatio)
  let glScissor = new Vector4(0, 0, 1280 * pixelRatio, 720 * pixelRatio)
  let glScissorTest = false
  let depthMask = true
  let contextLost = false
  const renderCalls = []
  const clearCalls = []

  const gl = {
    VIEWPORT: 0x0ba2,
    SCISSOR_BOX: 0x0c10,
    SCISSOR_TEST: 0x0c11,
    DEPTH_WRITEMASK: 0x0b72,
    isContextLost: () => contextLost,
    getParameter(param) {
      if (param === gl.VIEWPORT) return [glViewport.x, glViewport.y, glViewport.z, glViewport.w]
      if (param === gl.SCISSOR_BOX) return [glScissor.x, glScissor.y, glScissor.z, glScissor.w]
      if (param === gl.SCISSOR_TEST) return glScissorTest
      if (param === gl.DEPTH_WRITEMASK) return depthMask
      return null
    },
  }

  const renderer = {
    capabilities: { isWebGL2: true, reversedDepthBuffer, maxTextureSize },
    shadowMap: { enabled: true },
    autoClear: true,
    state: {
      viewport(v) { glViewport.copy(v) },
      scissor(v) { glScissor.copy(v) },
      setScissorTest(flag) { glScissorTest = Boolean(flag) },
      buffers: {
        depth: {
          setMask(flag) { depthMask = Boolean(flag) },
          getMask: () => depthMask,
        },
      },
    },
    renderCalls,
    clearCalls,
    getContext: () => gl,
    setContextLost(flag) { contextLost = Boolean(flag) },
    getPixelRatio: () => pixelRatio,
    getRenderTarget: () => currentTarget,
    getActiveCubeFace: () => currentCubeFace,
    getActiveMipmapLevel: () => currentMipLevel,
    setRenderTarget(target, cubeFace = 0, mipLevel = 0) {
      currentTarget = target
      currentCubeFace = cubeFace
      currentMipLevel = mipLevel
      if (target) {
        glViewport.copy(target.viewport)
        glScissor.copy(target.scissor)
        glScissorTest = Boolean(target.scissorTest)
      } else {
        glViewport.copy(canvasViewport).multiplyScalar(pixelRatio).floor()
        glScissor.copy(canvasScissor).multiplyScalar(pixelRatio).floor()
        glScissorTest = canvasScissorTest
      }
    },
    setViewport(x, y, w, h) {
      if (x?.isVector4) canvasViewport.copy(x)
      else canvasViewport.set(x, y, w, h)
      glViewport.copy(canvasViewport).multiplyScalar(pixelRatio).round()
    },
    setScissor(x, y, w, h) {
      if (x?.isVector4) canvasScissor.copy(x)
      else canvasScissor.set(x, y, w, h)
      glScissor.copy(canvasScissor).multiplyScalar(pixelRatio).round()
    },
    setScissorTest(flag) {
      canvasScissorTest = Boolean(flag)
      glScissorTest = canvasScissorTest
    },
    clearDepth() {
      clearCalls.push({
        target: currentTarget,
        viewport: glViewport.clone(),
        scissor: glScissor.clone(),
        scissorTest: glScissorTest,
        depthMask,
      })
    },
    render(scene, camera) {
      const drawn = []
      scene.traverseVisible(node => {
        if (!node.layers.test(camera.layers)) return
        if (node.isMesh || node.isLine || node.isPoints || node.isSprite) {
          drawn.push({
            node,
            material: node.material,
            overrideMaterial: scene.overrideMaterial,
          })
          if (Array.isArray(node.material) && node.geometry?.groups?.length) {
            for (const group of node.geometry.groups) {
              const gm = node.material[group.materialIndex]
              if (gm && gm.visible !== false) {
                node.onBeforeRender?.(renderer, scene, camera, node.geometry, gm, group)
                node.onAfterRender?.(renderer, scene, camera, node.geometry, gm, group)
              }
            }
          } else if (node.material && node.material.visible !== false) {
            node.onBeforeRender?.(renderer, scene, camera, node.geometry, node.material, null)
            node.onAfterRender?.(renderer, scene, camera, node.geometry, node.material, null)
          }
        }
      })
      renderCalls.push({
        target: currentTarget,
        viewport: glViewport.clone(),
        scissor: glScissor.clone(),
        scissorTest: glScissorTest,
        camera,
        drawn,
      })
    },
  }
  return renderer
}

const defaultShadowPreset = {
  canvasEnabled: true,
  castEnabled: true,
  modelReceiveShadow: true,
  modelShadowStrength: 0.85,
  mapSize: 4096,
  near: 1,
  far: 500,
  left: -200,
  right: 200,
  top: 200,
  bottom: -200,
  radius: 1,
  bias: -0.001,
  normalBias: 0.1,
}

test('实用分割、混合重叠带与场景尺度策略：小场景单级退化，大场景 3 级 CSM + Far', () => {
  const uniform = computePracticalSplits(3, 1, 1000, 0)
  const log = computePracticalSplits(3, 1, 1000, 1)
  const practical = computePracticalSplits(3, 1, 1000, 0.72)
  assert.equal(uniform.length, 3)
  assert.equal(practical[2], 1000)
  assert.ok(log[0] < practical[0] && practical[0] < uniform[0])
  assert.ok(practical[0] < practical[1] && practical[1] < practical[2])

  // 入场级联必须前移覆盖上一级联 12% 混合带
  const range1 = computeCascadeSliceRange(1, 0.5, practical, 0.12)
  assert.ok(range1.sliceNear < practical[0] * (1 - 0.12))
  assert.equal(range1.sliceFar, practical[1])

  const smallBounds = new Box3(new Vector3(-20, 0, -20), new Vector3(20, 15, 20))
  const smallStrategy = resolveShadowStrategy(smallBounds, defaultShadowPreset)
  assert.equal(smallStrategy.mode, 'single')
  assert.equal(smallStrategy.cascadeCount, 1)
  assert.equal(smallStrategy.farEnabled, false)

  const hugeBounds = new Box3(new Vector3(-12000, -100, -12000), new Vector3(12000, 900, 12000))
  const largeStrategy = resolveShadowStrategy(hugeBounds, defaultShadowPreset)
  assert.equal(largeStrategy.mode, 'csm')
  assert.equal(largeStrategy.cascadeCount, 3)
  assert.equal(largeStrategy.farEnabled, true)
  assert.equal(largeStrategy.csmNear, 0.5)
  assert.equal(largeStrategy.csmFar, 1800)
})

test('Stable CSM 数学：近天顶基底连续无跳变、外接球旋转不变、上风山体不被裁且远景偏置收敛', () => {
  // 校验近天顶太阳方向（y=0.989999 vs 0.990001）基底连续无 90° 跳变
  const dA = new Vector3(Math.sqrt(1 - 0.989999 * 0.989999), 0.989999, 0).normalize()
  const dB = new Vector3(Math.sqrt(1 - 0.990001 * 0.990001), 0.990001, 0).normalize()
  const basisA = buildLightBasis(dA)
  const basisB = buildLightBasis(dB)
  assert.ok(basisA.right.dot(basisB.right) > 0.99999, '近天顶方向基底不应发生轴跳变')
  assert.ok(basisA.up.dot(basisB.up) > 0.99999)

  const camera = new PerspectiveCamera(45, 16 / 9, 0.5, 45000)
  camera.position.set(100, 30, 120)
  camera.lookAt(100, 20, 0)
  camera.updateMatrixWorld(true)
  const sphereA = computeFrustumSliceBoundingSphere(camera, 0.5, 45)
  camera.rotation.y += 1.1
  camera.rotation.x -= 0.35
  camera.updateMatrixWorld(true)
  const sphereB = computeFrustumSliceBoundingSphere(camera, 0.5, 45)
  assert.ok(Math.abs(sphereA.radius - sphereB.radius) < 1e-9, '相机旋转不应改变子视锥外接球半径')

  const sunDir = new Vector3(1, 1.2, 0.8).normalize()
  const shadowCam = createShadowCamera()
  const worldBounds = new Box3(new Vector3(-2000, 0, -2000), new Vector3(2000, 600, 2000))
  const fitted = fitCascadeCamera({
    shadowCamera: shadowCam,
    sphere: sphereA,
    sunDirection: sunDir,
    tileSize: 2048,
    worldBounds,
    reversedDepth: true,
  })
  for (const coord of [fitted.snappedCenterLight[0], fitted.snappedCenterLight[1]]) {
    const ratio = coord / fitted.texelSize
    assert.ok(Math.abs(ratio - Math.round(ratio)) < 1e-6)
  }

  // 上风向高山（位于太阳方向 800m 处）投影深度应严格位于 [0, 1] 内不被 near 裁掉
  const upwindPeak = sphereA.center.clone().addScaledVector(sunDir, 800)
  worldBounds.expandByPoint(upwindPeak)
  const withPeak = fitCascadeCamera({
    shadowCamera: shadowCam,
    sphere: sphereA,
    sunDirection: sunDir,
    tileSize: 2048,
    worldBounds,
    reversedDepth: true,
  })
  const projected = upwindPeak.clone().applyMatrix4(withPeak.matrix)
  assert.ok(projected.z >= 0 && projected.z <= 1, `上风山峰深度越界：${projected.z}`)

  // 正向深度 vs 反向深度矩阵与远景世界空间偏置上限验证
  const camStd = createShadowCamera()
  const camRev = createShadowCamera()
  const stdFit = fitBoundsCamera({ shadowCamera: camStd, worldBounds, sunDirection: sunDir, tileSize: 2048, reversedDepth: false })
  const revFit = fitBoundsCamera({ shadowCamera: camRev, worldBounds, sunDirection: sunDir, tileSize: 2048, reversedDepth: true })
  const nearWorld = camStd.position.clone().addScaledVector(sunDir, -camStd.near)
  const farWorld = camStd.position.clone().addScaledVector(sunDir, -camStd.far)
  assert.ok(Math.abs(nearWorld.clone().applyMatrix4(stdFit.matrix).z - 0) < 1e-4)
  assert.ok(Math.abs(farWorld.clone().applyMatrix4(stdFit.matrix).z - 1) < 1e-4)
  assert.ok(Math.abs(nearWorld.clone().applyMatrix4(revFit.matrix).z - 1) < 1e-4)
  assert.ok(Math.abs(farWorld.clone().applyMatrix4(revFit.matrix).z - 0) < 1e-4)

  const biasStd = computeCascadeBias({ texelSize: 0.2, depthSpan: 2000, reversedDepth: false })
  const biasRev = computeCascadeBias({ texelSize: 0.2, depthSpan: 2000, reversedDepth: true })
  assert.ok(biasStd.depthBias < 0 && biasRev.depthBias > 0)

  // 16km 弯曲地形天顶下世界等效 depthBias 与 normalBias 必须收敛在合理上限内
  const biasZenithFar = computeCascadeBias({ texelSize: 8.5, depthSpan: 12000, reversedDepth: true, isFar: true })
  assert.ok(Math.abs(biasZenithFar.depthBias) * 12000 <= 2.5, '远景世界等效 depthBias 应收敛')
  assert.ok(biasZenithFar.normalBias <= 4.5, '远景 normalBias 应受世界空间上限约束')
})

test('Shadow Atlas：DPR 2 物理象限坐标、1×1 兜底纹理、多材质组语义、父节点不连坐子投射者与异常状态恢复', () => {
  const renderer = createMockWebGL2Renderer({ reversedDepthBuffer: true, maxTextureSize: 4096, pixelRatio: 2 })
  const scene = new Scene()

  // 混合多材质组：[DoubleSide 可见, FrontSide 可见, shadowSide=BackSide, 隐藏组, alphaTest+opacity]
  const alphaTex = new Texture()
  const mixedPlane = new Mesh(new BoxGeometry(10, 1, 10), [
    new MeshStandardMaterial({ side: DoubleSide }),
    new MeshStandardMaterial({ side: FrontSide }),
    new MeshStandardMaterial({ side: FrontSide, shadowSide: BackSide }),
    new MeshStandardMaterial({ visible: false }),
    new MeshStandardMaterial({ alphaTest: 0.4, opacity: 0.65, alphaMap: alphaTex }),
  ])
  mixedPlane.castShadow = true

  // 非投射父 Mesh 下挂合法投射子 Mesh（绝不可连坐隐藏子投射者），同时验证隐藏组下子 Mesh 不被渲染
  const nonCasterParent = new Mesh(new BoxGeometry(5, 5, 5), new MeshStandardMaterial())
  nonCasterParent.castShadow = false
  const nestedCasterChild = new Mesh(new BoxGeometry(3, 3, 3), new MeshStandardMaterial())
  nestedCasterChild.castShadow = true
  nonCasterParent.add(nestedCasterChild)

  const hiddenGroup = new Group()
  hiddenGroup.visible = false
  const hiddenChildCaster = new Mesh(new BoxGeometry(4, 4, 4), new MeshStandardMaterial())
  hiddenChildCaster.castShadow = true
  hiddenGroup.add(hiddenChildCaster)

  // 原生 customDepthMaterial + onBeforeShadow 支持
  let beforeShadowCalled = 0
  const customDepthMesh = new Mesh(new BoxGeometry(2, 2, 2), new MeshStandardMaterial())
  customDepthMesh.castShadow = true
  customDepthMesh.customDepthMaterial = new MeshDepthMaterial({ side: DoubleSide })
  customDepthMesh.onBeforeShadow = () => { beforeShadowCalled++ }

  const outline = new LineSegments(new BufferGeometry())
  scene.add(mixedPlane, nonCasterParent, hiddenGroup, customDepthMesh, outline)

  // 预设活跃自定义 renderTarget + 自定义 viewport/scissor + depthMask=false，验证渲染后分毫不差地恢复
  const callerRt = new WebGLRenderTarget(100, 100)
  callerRt.viewport.set(5, 8, 85, 23)
  callerRt.scissor.set(5, 8, 85, 23)
  callerRt.scissorTest = true
  renderer.setRenderTarget(callerRt, 2, 1)
  renderer.state.buffers.depth.setMask(false)

  const atlas = createShadowAtlas(renderer, { preferredAtlasSize: 4096 })
  const fallback = atlas.fallbackTexture
  assert.ok(fallback && fallback.compareFunction === GreaterEqualCompare, '兜底深度纹理应已初始化且带 compareFunction')
  assert.equal(renderer.getRenderTarget(), callerRt)
  assert.equal(renderer.getActiveCubeFace(), 2)
  assert.equal(renderer.getActiveMipmapLevel(), 1)
  assert.equal(renderer.state.buffers.depth.getMask(), false)

  const cam = createShadowCamera()
  const ok = atlas.renderSlot(3, scene, cam, null)
  assert.equal(ok, true)

  // DPR=2 下 Slot 3 的物理像素视口/裁剪框必须仍是 [2048, 2048, 2048, 2048]（不被乘以 2）
  const call = renderer.renderCalls[0]
  assert.deepEqual(call.viewport.toArray(), [2048, 2048, 2048, 2048])
  assert.deepEqual(call.scissor.toArray(), [2048, 2048, 2048, 2048])
  assert.equal(call.scissorTest, true)

  // 父网格未投射但子投射者必须成功渲染；隐藏组下节点与轮廓线不得渲染
  const drawnNodes = call.drawn.map(entry => entry.node)
  assert.ok(drawnNodes.includes(nestedCasterChild))
  assert.ok(!drawnNodes.includes(nonCasterParent))
  assert.ok(!drawnNodes.includes(hiddenChildCaster))
  assert.ok(!drawnNodes.includes(outline))
  assert.equal(beforeShadowCalled, 1)

  // 多材质组语义逐槽保留
  const mixedDraw = call.drawn.find(entry => entry.node === mixedPlane)
  assert.ok(Array.isArray(mixedDraw.material) && mixedDraw.material.length === 5)
  assert.equal(mixedDraw.material[0].side, DoubleSide)
  assert.equal(mixedDraw.material[1].side, FrontSide)
  assert.equal(mixedDraw.material[2].side, BackSide)
  assert.equal(mixedDraw.material[3].visible, false)
  assert.equal(mixedDraw.material[4].alphaTest, 0.4)
  assert.equal(mixedDraw.material[4].opacity, 0.65)
  assert.equal(mixedDraw.material[4].alphaMap, alphaTex)

  // 渲染完成后精确恢复调用方的 renderTarget、cubeFace、mipLevel、viewport、scissor 与 depthMask
  assert.equal(renderer.getRenderTarget(), callerRt)
  assert.equal(renderer.getActiveCubeFace(), 2)
  assert.equal(renderer.getActiveMipmapLevel(), 1)
  assert.deepEqual(renderer.getContext().getParameter(renderer.getContext().VIEWPORT), [5, 8, 85, 23])
  assert.equal(renderer.getContext().getParameter(renderer.getContext().SCISSOR_TEST), true)
  assert.equal(renderer.state.buffers.depth.getMask(), false)
  assert.equal(nonCasterParent.visible, true)
  assert.equal(mixedPlane.layers.mask, 1)

  // 即使过滤回调抛异常，所有已修改的节点状态和渲染器状态也必须全部复原
  let seen = 0
  assert.throws(() => atlas.renderSlot(0, scene, cam, () => {
    if (++seen === 2) throw new Error('boom')
    return true
  }), /boom/)
  assert.equal(mixedPlane.layers.mask, 1)
  assert.equal(nestedCasterChild.layers.mask, 1)
  assert.equal(renderer.getRenderTarget(), callerRt)
  assert.equal(renderer.state.buffers.depth.getMask(), false)

  // 同 key 更换 shadowDepthHook 闭包时必须生成新深度材质而不是复用旧闭包
  let hookVersion = 1
  const makeHook = v => ({ key: ':same-key', apply(shader) { shader.uniforms.v = { value: v } } })
  const hookMesh = new Mesh(new BoxGeometry(10, 10, 10), new MeshStandardMaterial())
  hookMesh.castShadow = true
  hookMesh.userData.shadowDepthHook = makeHook(1)
  scene.add(hookMesh)
  atlas.renderSlot(0, scene, cam, node => node === hookMesh)
  const depthMat1 = renderer.renderCalls.at(-1).drawn[0].material
  hookVersion = 2
  hookMesh.userData.shadowDepthHook = makeHook(hookVersion)
  atlas.renderSlot(0, scene, cam, node => node === hookMesh)
  const depthMat2 = renderer.renderCalls.at(-1).drawn[0].material
  assert.notEqual(depthMat1, depthMat2)
  const s1 = { vertexShader: ShaderLib.depth.vertexShader, fragmentShader: ShaderLib.depth.fragmentShader, uniforms: {} }
  const s2 = { vertexShader: ShaderLib.depth.vertexShader, fragmentShader: ShaderLib.depth.fragmentShader, uniforms: {} }
  depthMat1.onBeforeCompile(s1, renderer)
  depthMat2.onBeforeCompile(s2, renderer)
  assert.equal(s1.uniforms.v.value, 1)
  assert.equal(s2.uniforms.v.value, 2)

  callerRt.dispose()
  atlas.dispose()

  // 正向深度设备下 compareFunction 为 LessEqualCompare 且显存受限时自动降级为 2048
  const stdRenderer = createMockWebGL2Renderer({ reversedDepthBuffer: false, maxTextureSize: 2048 })
  const stdAtlas = createShadowAtlas(stdRenderer, { preferredAtlasSize: 4096 })
  assert.equal(stdAtlas.ensureTarget(), true)
  assert.equal(stdAtlas.atlasSize, 2048)
  assert.equal(stdAtlas.texture.compareFunction, LessEqualCompare)
  stdAtlas.dispose()
})

test('大场景阴影控制器：关闭阴影不绑 null、共享材质跨视口零重复注入、动态投射者即时刷新且不惊动 Far、纯采样调参零重烘', () => {
  const originalLightsChunk = ShaderChunk.lights_fragment_begin
  const rendererA = createMockWebGL2Renderer({ reversedDepthBuffer: true, maxTextureSize: 4096 })
  const rendererB = createMockWebGL2Renderer({ reversedDepthBuffer: true, maxTextureSize: 4096 })
  const sceneA = new Scene()
  const sceneB = new Scene()

  // 两个视口共享同一个 PBR Material 实例
  const sharedPbr = new MeshStandardMaterial()
  const terrainMesh = new Mesh(new BoxGeometry(16000, 40, 16000), new MeshStandardMaterial())
  terrainMesh.name = 'Ground_Main'
  terrainMesh.userData.formalTerrain = true
  const bridgePier = new Mesh(new BoxGeometry(20, 40, 20), sharedPbr)
  const rotorMesh = new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial())
  const lampBatch = new InstancedMesh(new BoxGeometry(0.2, 0.2, 0.2), new MeshStandardMaterial(), 4)
  for (let i = 0; i < 4; i++) lampBatch.setMatrixAt(i, new Matrix4().makeTranslation(i * 10, 0, 0))
  lampBatch.instanceMatrix.needsUpdate = true
  sceneA.add(terrainMesh, bridgePier, rotorMesh, lampBatch)

  const terrainExt = createTerrainViewportExtension({
    bend: { enabled: true, bendStart: 500, radius: 10000, fadeStart: 20000, fadeEnd: 30000 },
    meshPattern: 'Ground',
  })
  terrainExt.attach(terrainMesh)
  const probeBox = new Box3(new Vector3(-10000, 0, -10000), new Vector3(10000, 500, 10000))
  terrainMesh.userData.shadowDepthHook.expandBounds(probeBox)
  assert.ok(probeBox.min.y < -5000, '弯曲深度钩子应向下扩展阴影包围盒')

  const shadowsA = createFormalSceneShadows(rendererA, sceneA)
  const fogA = createSceneFog(sceneA)
  const shadowsB = createFormalSceneShadows(rendererB, sceneB)

  const focusBounds = new Box3(new Vector3(-100, 0, -100), new Vector3(100, 50, 100))
  const worldBounds = new Box3(new Vector3(-8000, -20, -8000), new Vector3(8000, 400, 8000))

  // 冷启动关闭阴影：uFormalShadowAtlas 绝不为 null（绑定 1×1 compare 兜底纹理），且 meta.x = 0
  shadowsA.configure({ ...defaultShadowPreset, canvasEnabled: false }, false, focusBounds, worldBounds)
  shadowsA.registerModel(sceneA)
  fogA.registerModel(sceneA)
  assert.ok(shadowsA.uniforms.uFormalShadowAtlas.value !== null, '关闭阴影时必须绑定已初始化的兜底 compare 纹理')
  assert.equal(shadowsA.uniforms.uFormalShadowMeta.value.x, 0)

  // 第二个视口注册同一个 sharedPbr，不得重复注入 GLSL，且各自绑定自己的 uniforms
  const meshB = new Mesh(new BoxGeometry(10, 10, 10), sharedPbr)
  sceneB.add(meshB)
  shadowsB.configure({ ...defaultShadowPreset, modelShadowStrength: 0.25 }, true, new Box3(new Vector3(-5, -5, -5), new Vector3(5, 5, 5)))
  shadowsB.registerModel(sceneB)

  assert.equal(ShaderChunk.lights_fragment_begin, originalLightsChunk)
  const compiledSharedA = { vertexShader: ShaderLib.standard.vertexShader, fragmentShader: ShaderLib.standard.fragmentShader, uniforms: {} }
  const compiledSharedB = { vertexShader: ShaderLib.standard.vertexShader, fragmentShader: ShaderLib.standard.fragmentShader, uniforms: {} }
  sharedPbr.onBeforeCompile(compiledSharedA, rendererA)
  sharedPbr.onBeforeCompile(compiledSharedB, rendererB)
  assert.equal(compiledSharedA.fragmentShader.split('uniform sampler2DShadow uFormalShadowAtlas;').length - 1, 1)
  assert.equal(compiledSharedB.fragmentShader.split('uniform sampler2DShadow uFormalShadowAtlas;').length - 1, 1)
  assert.equal(compiledSharedA.uniforms.uFormalShadowMeta, shadowsA.uniforms.uFormalShadowMeta)
  assert.equal(compiledSharedB.uniforms.uFormalShadowMeta, shadowsB.uniforms.uFormalShadowMeta)

  // 打开阴影并执行首帧绘制
  shadowsA.configure(defaultShadowPreset, true, focusBounds, worldBounds)
  const camera = new PerspectiveCamera(45, 16 / 9, 0.5, 45000)
  camera.position.set(0, 60, 200)
  camera.lookAt(0, 0, 0)
  camera.updateMatrixWorld(true)
  const sunFrame = { direction: new Vector3(0.4, 0.8, 0.45).normalize().toArray() }
  shadowsA.beforeDraw({ camera, sunFrame })
  assert.deepEqual(shadowsA.stats().slotRenders, [1, 1, 1, 1])

  // 缓存命中时（微小 2cm 位移不改量化键）采样矩阵与已烘深度严格保持一致不漂移
  const mat0Before = shadowsA.uniforms.uFormalShadowMatrices.value[0].clone()
  camera.position.addScaledVector(new Vector3(0.4, 0.8, 0.45).normalize(), 0.02)
  camera.updateMatrixWorld(true)
  shadowsA.beforeDraw({ camera, sunFrame })
  if (shadowsA.stats().slotRenders[0] === 1) {
    assert.ok(shadowsA.uniforms.uFormalShadowMatrices.value[0].equals(mat0Before), '缓存命中时采样矩阵不得漂移')
  }

  // 镜头静止时动态设备（小转子/实例）移动：触发动态 CSM 重绘，但不惊动静态 Far（Slot 3 仍为 1）
  const beforeAnim = shadowsA.stats().slotRenders
  rotorMesh.rotation.y += 0.8
  rotorMesh.updateMatrixWorld(true)
  shadowsA.beforeDraw({ camera, sunFrame })
  const afterAnim = shadowsA.stats().slotRenders
  assert.ok(afterAnim[0] > beforeAnim[0], '静止镜头下动态投射者旋转必须刷新 CSM')
  assert.equal(afterAnim[3], beforeAnim[3], '近景小动态构件变化不应重烘静态 Far')

  // 外部扩展热替换材质：下一帧自动补齐正式阴影着色器 patch
  const hotClonedMat = new MeshStandardMaterial()
  bridgePier.material = hotClonedMat
  shadowsA.beforeDraw({ camera, sunFrame })
  const compiledHot = { vertexShader: ShaderLib.standard.vertexShader, fragmentShader: ShaderLib.standard.fragmentShader, uniforms: {} }
  hotClonedMat.onBeforeCompile(compiledHot, rendererA)
  assert.match(compiledHot.fragmentShader, /formalShadowEvaluate/)

  // 仅调整 modelShadowStrength（纯采样参数）：不触发任何深度图重烘，但远影快照强度与版本号同步更新
  const snapFull = shadowsA.getFarShadowSnapshot()
  assert.ok(snapFull && snapFull.ready)
  assert.deepEqual(snapFull.tileOffset, [0.5, 0.5])
  assert.equal(snapFull.strength, defaultShadowPreset.modelShadowStrength)
  assert.ok(snapFull.fallbackTexture?.isDepthTexture)
  const beforeStrength = shadowsA.stats().slotRenders
  shadowsA.configure({ ...defaultShadowPreset, modelShadowStrength: 0.45 }, true, focusBounds, worldBounds)
  shadowsA.beforeDraw({ camera, sunFrame })
  assert.deepEqual(shadowsA.stats().slotRenders, beforeStrength)
  assert.equal(shadowsA.uniforms.uFormalShadowMeta.value.y, 0.45)
  const snapWeak = shadowsA.getFarShadowSnapshot()
  assert.ok(snapWeak && snapWeak.strength === 0.45 && snapWeak.version > snapFull.version)

  // 关闭接收（ON → receive OFF）：不绑 null，meta.x 降为 0，且 getFarShadowSnapshot 返回 null
  shadowsA.configure({ ...defaultShadowPreset, modelReceiveShadow: false }, true, focusBounds, worldBounds)
  shadowsA.beforeDraw({ camera, sunFrame })
  assert.ok(shadowsA.uniforms.uFormalShadowAtlas.value !== null)
  assert.equal(shadowsA.uniforms.uFormalShadowMeta.value.x, 0)
  assert.equal(shadowsA.getFarShadowSnapshot(), null)

  // 小场景单级模式（shadowsB）：Slot 0 渲染完成后也提供共享远影快照（tileOffset = [0, 0]）
  shadowsB.beforeDraw({ camera, sunFrame })
  const snapSingle = shadowsB.getFarShadowSnapshot()
  assert.ok(snapSingle && snapSingle.ready)
  assert.deepEqual(snapSingle.tileOffset, [0, 0])
  assert.equal(snapSingle.strength, 0.25)

  // formalShadowHandled=true 的材质（如远卡/外环树卡）由自身消费共享远影，宿主不再重复注入防双重压暗
  const handledMat = new MeshStandardMaterial()
  handledMat.userData.formalShadowHandled = true
  const handledMesh = new Mesh(new BoxGeometry(2, 2, 2), handledMat)
  handledMesh.receiveShadow = true
  sceneB.add(handledMesh)
  shadowsB.beforeDraw({ camera, sunFrame })
  assert.equal(handledMat.customProgramCacheKey().includes('/formal-csm-far-shadow'), false)

  terrainExt.dispose()
  shadowsA.dispose()
  shadowsB.dispose()
})

test('阴影着色器与山地雾对外部包装材质（如地表协调）和跨视口共享材质严格幂等，且校验 receiveShadow 与外部 Lambert 接收者', () => {
  const rendererA = createMockWebGL2Renderer({ reversedDepthBuffer: true })
  const rendererB = createMockWebGL2Renderer({ reversedDepthBuffer: true })
  const sceneA = new Scene()
  const sceneB = new Scene()
  const sharedMat = new MeshStandardMaterial()
  const meshA = new Mesh(new BoxGeometry(10, 10, 10), sharedMat)
  const meshB = new Mesh(new BoxGeometry(10, 10, 10), sharedMat)
  sceneA.add(meshA)
  sceneB.add(meshB)

  const shadowsA = createFormalSceneShadows(rendererA, sceneA)
  const fogA = createSceneFog(sceneA, rendererA)
  const shadowsB = createFormalSceneShadows(rendererB, sceneB)
  const fogB = createSceneFog(sceneB, rendererB)
  const bounds = new Box3(new Vector3(-20, -20, -20), new Vector3(20, 20, 20))
  shadowsA.configure(defaultShadowPreset, true, bounds)
  shadowsB.configure(defaultShadowPreset, true, bounds)
  shadowsA.registerModel(sceneA)
  fogA.registerModel(sceneA)
  shadowsB.registerModel(sceneB)
  fogB.registerModel(sceneB)

  // 跨视口共享材质：CSM 与山地雾各自只注入 1 份声明，且 uniform 按渲染器严格隔离
  for (const [renderer, shadows, fog] of [[rendererA, shadowsA, fogA], [rendererB, shadowsB, fogB]]) {
    const shader = { vertexShader: ShaderLib.standard.vertexShader, fragmentShader: ShaderLib.standard.fragmentShader, uniforms: {} }
    sharedMat.onBeforeCompile(shader, renderer)
    assert.equal(shader.vertexShader.split('varying vec3 vFormalShadowWorldPos;').length - 1, 1)
    assert.equal(shader.vertexShader.split('varying vec3 vTunnelFogWorld;').length - 1, 1)
    assert.equal(shader.fragmentShader.split('uniform sampler2DShadow uFormalShadowAtlas;').length - 1, 1)
    assert.equal(shader.fragmentShader.split('applyTunnelMountainFog(').length - 1, 2) // 声明 1 + 调用 1
    assert.match(shader.fragmentShader, /directLight\.visible && receiveShadow && uFormalShadowMeta\.x > 0\.5/)
    assert.equal(shader.uniforms.uFormalShadowMeta, shadows.uniforms.uFormalShadowMeta)
    assert.equal(shader.uniforms.tunnelFogRange, fog.uniforms.tunnelFogRange)
  }

  // 模拟 SeedThree surface-coordination 包装材质：克隆新材质并链式调用 source.onBeforeCompile
  const oldCompile = sharedMat.onBeforeCompile
  const oldKey = sharedMat.customProgramCacheKey.bind(sharedMat)
  const coordinated = sharedMat.clone()
  coordinated.customProgramCacheKey = () => `${oldKey()}|sc:blend`
  coordinated.onBeforeCompile = (shader, activeRenderer) => {
    oldCompile.call(sharedMat, shader, activeRenderer)
    shader.fragmentShader = shader.fragmentShader.replace('#include <color_fragment>', '#include <color_fragment>\n// sc')
  }
  meshA.material = coordinated
  shadowsA.registerModel(sceneA)
  fogA.registerModel(sceneA)
  const compiledCoordinated = { vertexShader: ShaderLib.standard.vertexShader, fragmentShader: ShaderLib.standard.fragmentShader, uniforms: {} }
  coordinated.onBeforeCompile(compiledCoordinated, rendererA)
  assert.equal(compiledCoordinated.vertexShader.split('varying vec3 vFormalShadowWorldPos;').length - 1, 1, '包装材质不得重复注入 CSM 顶点声明')
  assert.equal(compiledCoordinated.fragmentShader.split('uniform sampler2DShadow uFormalShadowAtlas;').length - 1, 1, '包装材质不得重复注入 CSM 片元声明')
  assert.equal(compiledCoordinated.vertexShader.split('varying vec3 vTunnelFogWorld;').length - 1, 1, '包装材质不得重复注入山地雾声明')
  assert.equal(coordinated.customProgramCacheKey().split('/formal-csm-far-shadow').length - 1, 1)
  assert.equal(coordinated.customProgramCacheKey().split('/tunnel-mountain-fog').length - 1, 1)

  // 外部未登记场景网格（如植被 Lambert 材质）开启 receiveShadow 时自动接入同一图集；MeshBasicMaterial 保持不注入
  const extLambert = new Mesh(new BoxGeometry(5, 5, 5), new MeshLambertMaterial())
  extLambert.receiveShadow = true
  const extBasic = new Mesh(new BoxGeometry(5, 5, 5), new MeshBasicMaterial())
  extBasic.receiveShadow = true
  sceneA.add(extLambert, extBasic)

  // 自定义剥离 <lights_fragment_begin> 的 Lambert 材质（如外环树卡）不应注入悬空 varying
  const customStripped = new MeshLambertMaterial()
  customStripped.onBeforeCompile = shader => {
    shader.fragmentShader = shader.fragmentShader.replace('#include <lights_fragment_begin>', '')
  }
  const extCanopy = new Mesh(new BoxGeometry(2, 2, 2), customStripped)
  extCanopy.receiveShadow = true
  sceneA.add(extCanopy)

  // 模拟 SeedThree 近/中环叶片受光包装（前置展开 lights_fragment_begin，但保留 getDirectionalLightInfo 锚点）
  const nearCanopyMat = new MeshStandardMaterial()
  nearCanopyMat.onBeforeCompile = shader => {
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <lights_fragment_begin>',
      ShaderChunk.lights_fragment_begin + '\n// seedthree-leaf-transmission',
    )
  }
  const extNearCanopy = new Mesh(new BoxGeometry(2, 2, 2), nearCanopyMat)
  extNearCanopy.receiveShadow = true
  sceneA.add(extNearCanopy)

  const camera = new PerspectiveCamera(45, 16 / 9, 0.5, 5000)
  camera.position.set(0, 20, 40)
  camera.lookAt(0, 0, 0)
  camera.updateMatrixWorld(true)
  shadowsA.beforeDraw({ camera, sunFrame: { direction: [0.4, 0.8, 0.45] } })

  const compiledLambert = { vertexShader: ShaderLib.lambert.vertexShader, fragmentShader: ShaderLib.lambert.fragmentShader, uniforms: {} }
  extLambert.material.onBeforeCompile(compiledLambert, rendererA)
  assert.equal(compiledLambert.fragmentShader.split('uniform sampler2DShadow uFormalShadowAtlas;').length - 1, 1)
  assert.equal(extBasic.material.customProgramCacheKey().includes('/formal-csm-far-shadow'), false)

  const compiledCanopy = { vertexShader: ShaderLib.lambert.vertexShader, fragmentShader: ShaderLib.lambert.fragmentShader, uniforms: {} }
  customStripped.onBeforeCompile(compiledCanopy, rendererA)
  assert.equal(compiledCanopy.vertexShader.includes('vFormalShadowWorldPos'), false)
  assert.equal(compiledCanopy.fragmentShader.includes('uFormalShadowAtlas'), false)

  const compiledNearCanopy = { vertexShader: ShaderLib.standard.vertexShader, fragmentShader: ShaderLib.standard.fragmentShader, uniforms: {} }
  nearCanopyMat.onBeforeCompile(compiledNearCanopy, rendererA)
  assert.equal(compiledNearCanopy.vertexShader.split('varying vec3 vFormalShadowWorldPos;').length - 1, 1)
  assert.equal(compiledNearCanopy.fragmentShader.split('uniform sampler2DShadow uFormalShadowAtlas;').length - 1, 1)
  assert.match(compiledNearCanopy.fragmentShader, /formalShadowEvaluate\(/)
  assert.match(compiledNearCanopy.fragmentShader, /seedthree-leaf-transmission/)

  fogA.dispose()
  fogB.dispose()
  shadowsA.dispose()
  shadowsB.dispose()
})

test('Layer 31 非投射隔离、共享原生 customDepthMaterial 组可见性与回调契约，以及等数量 clippingPlanes 隔离', () => {
  const renderer = createMockWebGL2Renderer({ reversedDepthBuffer: true })
  const scene = new Scene()
  const mainCam = new PerspectiveCamera(45, 16 / 9, 0.5, 500)
  const shadowCam = createShadowCamera()

  // 1) 非投射者已在 Layer 31：不得渗入深度通道，且 renderSlot 后原层掩码完整恢复
  const nonCasterL31 = new Mesh(new BoxGeometry(4, 4, 4), new MeshStandardMaterial())
  nonCasterL31.castShadow = false
  nonCasterL31.layers.set(31)
  const originalL31Mask = nonCasterL31.layers.mask
  scene.add(nonCasterL31)

  // 2) 两个网格共享同一原生 customDepthMaterial：保留各自组可见性、原标志位与绘制期 onBeforeShadow/onAfterShadow 契约
  const sharedDepth = new MeshDepthMaterial({ side: DoubleSide, colorWrite: true })
  sharedDepth.allowOverride = true
  const groupedGeo = new PlaneGeometry(10, 10, 2, 1)
  groupedGeo.addGroup(0, 6, 0)
  groupedGeo.addGroup(6, 6, 1)
  const groupedMesh = new Mesh(groupedGeo, [
    new MeshStandardMaterial({ visible: false }),
    new MeshStandardMaterial({ visible: true }),
  ])
  groupedMesh.castShadow = true
  groupedMesh.customDepthMaterial = sharedDepth
  const otherMesh = new Mesh(new BoxGeometry(3, 3, 3), new MeshStandardMaterial())
  otherMesh.castShadow = true
  otherMesh.customDepthMaterial = sharedDepth
  const hookEvents = []
  let afterCount = 0
  for (const m of [groupedMesh, otherMesh]) {
    m.onBeforeShadow = function (r, obj, cam, sCam, geo, mat, grp) {
      hookEvents.push({
        self: obj === this,
        mainCam: cam === mainCam,
        shadowCam: sCam === shadowCam,
        atlasBound: r.getRenderTarget()?.depthTexture?.name === 'FormalShadowAtlasDepth',
        hasGroup: grp !== null,
        depthMat: mat === sharedDepth,
      })
    }
    m.onAfterShadow = () => { afterCount++ }
  }
  scene.add(groupedMesh, otherMesh)

  // 3) 两个独立裁剪材质具有相同平面数量（1 个）但平面方程不同：不得共用同一深度材质缓存
  const planeA = new Plane(new Vector3(1, 0, 0), -100)
  const planeB = new Plane(new Vector3(1, 0, 0), 100)
  const clipCasterA = new Mesh(new BoxGeometry(2, 2, 2), new MeshStandardMaterial({ clipShadows: true, clippingPlanes: [planeA] }))
  const clipCasterB = new Mesh(new BoxGeometry(2, 2, 2), new MeshStandardMaterial({ clipShadows: true, clippingPlanes: [planeB] }))
  const solidCaster = new Mesh(new BoxGeometry(2, 2, 2), new MeshStandardMaterial({ wireframe: false }))
  const wireCaster = new Mesh(new BoxGeometry(2, 2, 2), new MeshStandardMaterial({ wireframe: true }))
  clipCasterA.castShadow = true
  clipCasterB.castShadow = true
  solidCaster.castShadow = true
  wireCaster.castShadow = true
  scene.add(clipCasterA, clipCasterB, solidCaster, wireCaster)

  let observedNonCasterMask = null
  let observedGroupedDepthMats = null
  let observedClipPlanesA = null
  let observedClipPlanesB = null
  let observedSolidWire = null
  let observedWireWire = null
  const origRender = renderer.render
  renderer.render = (s, cam) => {
    observedNonCasterMask = nonCasterL31.layers.mask
    observedGroupedDepthMats = Array.isArray(groupedMesh.material) ? [...groupedMesh.material] : [groupedMesh.material]
    observedClipPlanesA = clipCasterA.material.clippingPlanes
    observedClipPlanesB = clipCasterB.material.clippingPlanes
    observedSolidWire = solidCaster.material.wireframe
    observedWireWire = wireCaster.material.wireframe
    return origRender(s, cam)
  }

  const atlas = createShadowAtlas(renderer, { preferredAtlasSize: 1024 })
  assert.equal(atlas.renderSlot(0, scene, shadowCam, null, mainCam), true)

  assert.equal(observedNonCasterMask, 0, '非投射者的 Layer 31 在深度通道期间必须被临时关闭')
  assert.equal(nonCasterL31.layers.mask, originalL31Mask, '深度通道结束后非投射者的 Layer 31 必须完整恢复')
  assert.equal(observedGroupedDepthMats[0].visible, false, '不可见源材质组在使用 customDepthMaterial 时仍须保持不可见')
  assert.equal(observedGroupedDepthMats[1], sharedDepth)
  assert.equal(sharedDepth.colorWrite, true, '共享原生 customDepthMaterial 的 colorWrite 必须恢复原值')
  assert.equal(sharedDepth.allowOverride, true, '共享原生 customDepthMaterial 的 allowOverride 必须恢复原值')
  assert.equal(hookEvents.length, 2)
  assert.equal(afterCount, 2)
  assert.deepEqual(hookEvents[0], { self: true, mainCam: true, shadowCam: true, atlasBound: true, hasGroup: true, depthMat: true })
  assert.deepEqual(hookEvents[1], { self: true, mainCam: true, shadowCam: true, atlasBound: true, hasGroup: false, depthMat: true })
  assert.notEqual(observedClipPlanesA, observedClipPlanesB, '等平面数的独立裁剪材质不得互相覆盖 clippingPlanes')
  assert.equal(observedClipPlanesA[0], planeA)
  assert.equal(observedClipPlanesB[0], planeB)
  assert.equal(observedSolidWire, false)
  assert.equal(observedWireWire, true, 'wireframe 投射者派生的深度材质必须保留 wireframe=true')

  atlas.dispose()
})

test('SkinnedMesh 骨骼姿态、BatchedMesh 实例变化、原地材质属性变更与无位姿变动的 Far 材质热替换均自动失效刷新', () => {
  const renderer = createMockWebGL2Renderer({ reversedDepthBuffer: true })
  const scene = new Scene()
  const root = new Group()
  scene.add(root)

  // SkinnedMesh（近景小构件，半径 < 4m，变化应刷新 CSM 而不惊动静态 Far）
  const skGeo = new PlaneGeometry(2, 2)
  const vCount = skGeo.attributes.position.count
  skGeo.setAttribute('skinIndex', new Uint16BufferAttribute(new Uint16Array(vCount * 4), 4))
  const weights = new Float32Array(vCount * 4)
  for (let i = 0; i < weights.length; i += 4) weights[i] = 1
  skGeo.setAttribute('skinWeight', new Float32BufferAttribute(weights, 4))
  const skinned = new SkinnedMesh(skGeo, new MeshStandardMaterial({ side: FrontSide }))
  const bone = new Bone()
  skinned.add(bone)
  root.add(skinned)
  scene.updateMatrixWorld(true)
  skinned.bind(new Skeleton([bone]))

  // BatchedMesh（近景小构件，半径 < 4m）
  const bp = new PlaneGeometry(2, 2)
  const batched = new BatchedMesh(2, bp.attributes.position.count, bp.index.count, new MeshStandardMaterial({ side: DoubleSide }))
  const bg = batched.addGeometry(bp)
  const bi = batched.addInstance(bg)
  batched.setMatrixAt(bi, new Matrix4().makeTranslation(10, 5, -20))
  root.add(batched)

  // Large Far caster (radius > 4m)
  const farMat = new MeshStandardMaterial({ side: FrontSide })
  const farCaster = new Mesh(new BoxGeometry(300, 120, 300), farMat)
  farCaster.position.set(0, 60, -2000)
  root.add(farCaster)

  const shadows = createFormalSceneShadows(renderer, scene)
  const bounds = new Box3(new Vector3(-1000, -10, -4000), new Vector3(1000, 300, 200))
  shadows.registerModel(root)
  shadows.configure(defaultShadowPreset, true, bounds, bounds)

  const camera = new PerspectiveCamera(45, 16 / 9, 0.5, 12000)
  camera.position.set(0, 60, 100)
  camera.lookAt(0, 0, -1000)
  camera.updateMatrixWorld(true)
  const sunFrame = { direction: [0.5, 0.8, 0.3] }

  shadows.beforeDraw({ camera, sunFrame })
  assert.deepEqual(shadows.stats().slotRenders, [1, 1, 1, 1])

  // 0) 静止帧模拟 Three 渲染器逐帧上传 boneTexture 与 _indirectTexture：四个象限不得任何无故重绘
  skinned.skeleton.computeBoneTexture()
  for (let frame = 0; frame < 3; frame++) {
    skinned.skeleton.update()
    if (batched._indirectTexture) batched._indirectTexture.needsUpdate = true
    shadows.beforeDraw({ camera, sunFrame })
  }
  assert.deepEqual(shadows.stats().slotRenders, [1, 1, 1, 1], '静止 SkinnedMesh/BatchedMesh 逐帧渲染上传不得触发任何槽位重绘')

  // 1) 静止镜头下 SkinnedMesh 骨骼位移 -> 自动刷新 CSM 且不惊动静态 Far
  bone.position.z -= 12
  shadows.beforeDraw({ camera, sunFrame })
  assert.equal(shadows.stats().slotRenders[0], 2)
  assert.equal(shadows.stats().slotRenders[3], 1)

  // 2) BatchedMesh 实例矩阵变更 -> 自动刷新 CSM
  batched.setMatrixAt(bi, new Matrix4().makeTranslation(25, 5, -30))
  shadows.beforeDraw({ camera, sunFrame })
  assert.equal(shadows.stats().slotRenders[0], 3)

  // 3) 原地修改材质 side（FrontSide -> DoubleSide）-> 自动刷新 CSM & Far
  farMat.side = DoubleSide
  farMat.needsUpdate = true
  shadows.beforeDraw({ camera, sunFrame })
  assert.equal(shadows.stats().slotRenders[0], 4)
  assert.equal(shadows.stats().slotRenders[3], 2)

  // 4) 模拟 setModelExtension（placement 未变）：热替换 Far 投射者材质后重调 registerModel + invalidate({ includeFar: false }) 仍须刷新 Slot 3
  farCaster.material = new MeshStandardMaterial({ side: FrontSide })
  shadows.registerModel(root)
  shadows.invalidate({ includeFar: false })
  shadows.beforeDraw({ camera, sunFrame })
  assert.equal(shadows.stats().slotRenders[3], 3, '无位姿变动的大构件材质热替换必须触发 Slot 3 重烘')

  shadows.dispose()
})

test('computeCascadeBias 先按世界空间上限封顶再归一化，超大深度跨度下不反向突破上限', () => {
  // 近级联：texelSize = 0.09m, depthSpan = 20km -> worldBiasCap = 0.0315m
  const nearExtreme = computeCascadeBias({
    texelSize: 0.09,
    depthSpan: 20000,
    baseBias: -0.0005,
    baseNormalBias: 0.05,
    reversedDepth: true,
    isFar: false,
  })
  const nearWorldOffset = Math.abs(nearExtreme.depthBias) * 20000
  assert.ok(nearWorldOffset <= 0.0315 + 1e-6, `20km 跨度近级联世界深度偏置超限: ${nearWorldOffset}`)
  assert.ok(Math.abs(nearExtreme.depthBias) >= 2 / 16777215, '仍应高于 DEPTH24 精度下限')

  // 远景 Far：texelSize = 10m, depthSpan = 150km -> worldBiasCap = 2.0m
  const farExtreme = computeCascadeBias({
    texelSize: 10,
    depthSpan: 150000,
    baseBias: -0.0005,
    baseNormalBias: 0.05,
    reversedDepth: true,
    isFar: true,
  })
  const farWorldOffset = Math.abs(farExtreme.depthBias) * 150000
  assert.ok(farWorldOffset <= 2.0 + 1e-6, `150km 跨度远景世界深度偏置超限: ${farWorldOffset}`)
  assert.ok(Math.abs(farExtreme.depthBias) >= 2 / 16777215, '仍应高于 DEPTH24 精度下限')
})
