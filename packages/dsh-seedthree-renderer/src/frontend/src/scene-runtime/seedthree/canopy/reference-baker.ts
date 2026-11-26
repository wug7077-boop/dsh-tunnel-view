import * as THREE from 'three'
import { withBakeSession, type BakerDeps, type LowQualityBakeOptions } from '../far-cards/baker'
import { NEUTRAL_SEEDTHREE_WIND, runWithSeedthreeWindScope } from '../wind-scope'
import {
  REFERENCE_TREE_VERTEX,
  REFERENCE_TREE_FRAGMENT,
  REFERENCE_FOREST_LIGHT_GLSL,
} from './reference-recipe.js'
import {
  outerRingCardCacheKey,
  type OuterRingCardAsset,
  type OuterRingCardDescriptor,
} from './types'

/** 与 HTML 同一捕获 shader、相机、通道与过滤方式；不走旧远卡的 PBR/深度重建近似。 */
export async function bakeReferenceOuterRingAsset(
  request: { source: THREE.Object3D; descriptor: OuterRingCardDescriptor; signal: AbortSignal },
  opts: LowQualityBakeOptions,
  deps: BakerDeps,
): Promise<OuterRingCardAsset | null> {
  return withBakeSession(
    request.signal,
    async bakeRenderer => {
      const renderer = bakeRenderer as THREE.WebGLRenderer
      const root = request.source.clone(true)
      const sourceMaterials = new Set<THREE.Material>()
      const sourceTints = new Map<THREE.Object3D, THREE.Color>()
      root.traverse(object => {
        const mesh = object as THREE.Mesh
        if (mesh.isMesh) {
          const list = Array.isArray(mesh.material) ? mesh.material : [mesh.material]
          list.forEach(material => sourceMaterials.add(material))
          const color = (list[0] as THREE.MeshStandardMaterial | undefined)?.color
          if (color) sourceTints.set(mesh, color.clone())
        }
      })
      root.updateMatrixWorld(true)
      const bounds = new THREE.Box3().setFromObject(root)
      if (bounds.isEmpty()) return null
      opts.degrade?.(root)
      const size = bounds.getSize(new THREE.Vector3())
      const treeHeight = bounds.max.y
      const span = Math.max(Math.hypot(size.x, size.z) * 0.95, treeHeight) * 1.13
      const center = new THREE.Vector3(0, treeHeight * 0.5, 0)
      const width = request.descriptor.captureResolution * 8
      const height = request.descriptor.captureResolution * 3
      const scene = new THREE.Scene()
      const camera = new THREE.OrthographicCamera(
        -span / 2,
        span / 2,
        span / 2,
        -span / 2,
        0.1,
        220,
      )
      const materials: THREE.ShaderMaterial[] = []
      const maps: THREE.Texture[] = []
      const degradedMaterials = new Set<THREE.Material>()
      root.traverse(object => {
        const mesh = object as THREE.Mesh
        if (!mesh.isMesh) return
        const original = (
          Array.isArray(mesh.material) ? mesh.material[0] : mesh.material
        ) as THREE.MeshStandardMaterial
        if (!sourceMaterials.has(original)) degradedMaterials.add(original)
        const map =
          original.map?.clone() ?? new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1)
        map.anisotropy = 4
        map.wrapS = map.wrapT = THREE.ClampToEdgeWrapping
        map.colorSpace = THREE.SRGBColorSpace
        map.needsUpdate = true
        maps.push(map)
        const material = new THREE.ShaderMaterial({
          side: THREE.DoubleSide,
          vertexShader: REFERENCE_TREE_VERTEX,
          // 捕获只执行 uBake=1/2；保留示例完整片元代码并给其展示分支补足宿主函数。
          fragmentShader: `precision highp float;\nuniform vec3 uSun;\n${REFERENCE_FOREST_LIGHT_GLSL}\nvec3 groundN(vec2 p){return vec3(0,1,0);}\nfloat ground(vec2 p){return 0.0;}\nfloat mountainShadow(vec3 p){return 1.0;}\nvec3 atmosphere(vec3 rgb,vec3 p){return rgb;}\n${REFERENCE_TREE_FRAGMENT}`,
          uniforms: {
            uMap: { value: map },
            uTint: {
              value:
                mesh.name === 'foliage'
                  ? (sourceTints.get(mesh) ?? new THREE.Color(0xdfe8c8))
                  : new THREE.Color(0xffffff),
            },
            uLeaf: { value: mesh.name === 'foliage' ? 1 : 0 },
            uCenter: { value: bounds.getCenter(new THREE.Vector3()) },
            uRadius: { value: size.clone().multiplyScalar(0.5) },
            uRoot: { value: new THREE.Vector3() },
            uMaxHeight: { value: treeHeight },
            uBake: { value: 1 },
          },
        })
        mesh.material = material
        mesh.frustumCulled = false
        materials.push(material)
      })
      scene.add(root)
      const target = new THREE.WebGLRenderTarget(width, height, {
        type: THREE.UnsignedByteType,
        format: THREE.RGBAFormat,
        depthBuffer: true,
      })
      target.texture.colorSpace = THREE.NoColorSpace
      const previous = {
        target: renderer.getRenderTarget(),
        clear: renderer.getClearColor(new THREE.Color()).clone(),
        alpha: renderer.getClearAlpha(),
        autoClear: renderer.autoClear,
        viewport: renderer.getViewport(new THREE.Vector4()),
        scissor: renderer.getScissor(new THREE.Vector4()),
        scissorTest: renderer.getScissorTest(),
      }
      const textures: THREE.DataTexture[] = []
      const views: OuterRingCardAsset['views'][number][] = []
      let completed = false
      try {
        renderer.setRenderTarget(target)
        renderer.setClearColor(0, 0)
        renderer.autoClear = false
        for (const mode of [1, 2]) {
          materials.forEach(material => {
            material.uniforms.uBake!.value = mode
          })
          renderer.setViewport(0, 0, width, height)
          renderer.setScissorTest(false)
          renderer.clear()
          renderer.setScissorTest(true)
          for (let row = 0; row < 3; row++)
            for (let col = 0; col < 8; col++) {
              if (request.signal.aborted) return null
              const azimuth = (col * Math.PI) / 4,
                elevation = ((15 + row * 30) * Math.PI) / 180
              const direction = new THREE.Vector3(
                Math.sin(azimuth) * Math.cos(elevation),
                Math.sin(elevation),
                Math.cos(azimuth) * Math.cos(elevation),
              )
              camera.position.copy(direction).multiplyScalar(90).add(center)
              camera.lookAt(center)
              camera.updateMatrixWorld()
              renderer.setViewport(
                col * request.descriptor.captureResolution,
                row * request.descriptor.captureResolution,
                request.descriptor.captureResolution,
                request.descriptor.captureResolution,
              )
              renderer.setScissor(
                col * request.descriptor.captureResolution,
                row * request.descriptor.captureResolution,
                request.descriptor.captureResolution,
                request.descriptor.captureResolution,
              )
              renderer.clear()
              // §4.1 风行：24 视图同步绘制段安装本格风（try/finally 恢复前值）
              runWithSeedthreeWindScope(deps.wind ?? NEUTRAL_SEEDTHREE_WIND, () => {
                renderer.render(scene, camera)
              })
              if (mode === 1)
                views.push({
                  direction: direction.toArray(),
                  right: new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 0).toArray(),
                  up: new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 1).toArray(),
                  origin: center.toArray(),
                  extent: [span, span],
                  uvRect: [col / 8, row / 3, (col + 1) / 8, (row + 1) / 3],
                })
            }
          const bytes = new Uint8Array(width * height * 4)
          renderer.readRenderTargetPixels(target, 0, 0, width, height, bytes)
          const texture = new THREE.DataTexture(bytes, width, height, THREE.RGBAFormat)
          texture.colorSpace = THREE.NoColorSpace
          texture.minFilter = texture.magFilter = THREE.LinearFilter
          texture.generateMipmaps = false
          texture.needsUpdate = true
          textures.push(texture)
        }
        completed = true
        return {
          key: outerRingCardCacheKey(request.descriptor),
          descriptor: request.descriptor,
          textures,
          views,
          pivot: new THREE.Vector3(),
          bounds,
          reference: { span, treeHeight, cols: 8, rows: 3 },
          estimatedGpuBytes: width * height * 8,
          estimatedCpuBytes: width * height * 8,
        }
      } finally {
        if (!completed) textures.forEach(texture => texture.dispose())
        renderer.setScissorTest(previous.scissorTest)
        renderer.setScissor(previous.scissor)
        renderer.setRenderTarget(previous.target)
        renderer.setViewport(previous.viewport)
        renderer.setClearColor(previous.clear, previous.alpha)
        renderer.autoClear = previous.autoClear
        target.dispose()
        materials.forEach(material => material.dispose())
        degradedMaterials.forEach(material => material.dispose())
        maps.forEach(map => map.dispose())
        scene.remove(root)
      }
    },
    deps,
  )
}
