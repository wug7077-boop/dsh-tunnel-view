import { Box3, Frustum, Matrix4, Vector3 } from 'three'

const farPixels = 64, nearPixels = 96, farDelayMs = 250

function supported(material) {
  return material?.isMeshPhysicalMaterial && material.transmission > 0 && material.transmission <= 0.25
    && material.thickness === 0 && material.transmissionMap === null && !material.displacementMap
}

function eligible(mesh) {
  return mesh.isMesh && !mesh.isSkinnedMesh && !mesh.isBatchedMesh && !mesh.morphTexture
    && !mesh.morphTargetInfluences?.length && !mesh.geometry.morphAttributes.position?.length
}

function makeFar(source) {
  const far = source.clone()
  // Three 不克隆编译钩子。雾、阴影继续使用宿主为基础材质登记的着色器和 uniform。
  far.onBeforeCompile = (shader, renderer) => source.onBeforeCompile(shader, renderer)
  far.customProgramCacheKey = () => source.customProgramCacheKey()
  far.onBeforeRender = source.onBeforeRender
  far.userData = { ...source.userData }
  far.name = source.name + ':far-glass'
  far.transmission = 0
  far.transparent = true
  far.depthWrite = false
  const keys = Object.keys(source).filter(key => key !== '_listeners' && key !== 'userData')
  for (const hook of ['onBeforeCompile', 'onBeforeRender', 'customProgramCacheKey']) {
    if (!Object.hasOwn(source, hook)) keys.push(hook)
  }
  const values = keys.map(key => source[key])
  // Color、向量及裁剪面支持原地修改。保留值快照，使变体自身继续拥有这些可变对象。
  const uniforms = values.filter(value => value?.isColor || value?.isVector2 || value?.isVector3 || value?.isEuler)
    .map(value => [value, value.clone()])
  const planes = source.clippingPlanes?.map(plane => plane.clone())
  const range = [...source.iridescenceThicknessRange]
  function changed() {
    return keys.some((key, i) => source[key] !== values[i]) || uniforms.some(([value, copy]) => !value.equals(copy))
      || planes && (planes.length !== source.clippingPlanes.length || planes.some((plane, i) => !plane.equals(source.clippingPlanes[i])))
      || range.some((value, i) => source.iridescenceThicknessRange[i] !== value)
  }
  return { far, changed }
}

/** 每个视口持有自己的候选目录。仅在主场景绘制期间借用网格材质槽，业务模块始终持有基础材质。 */
export function createGlassTransmissionController() {
  const entries = new Map()
  const boundsVersions = new WeakMap()
  const projection = new Matrix4(), frustum = new Frustum()
  const instance = new Matrix4(), world = new Matrix4(), modelView = new Matrix4()
  const worldBox = new Box3(), corner = new Vector3()

  function forget(mesh, entry) {
    for (const { far } of entry.variants.values()) far.dispose()
    entries.delete(mesh)
  }

  function register(root) {
    // 批次替换和模型联动都可能重建材质或实例。此时再遍历本批资产，不在逐帧路径扫描场景。
    for (const [mesh, entry] of entries) if (entry.root === root) forget(mesh, entry)
    root.traverse(mesh => {
      if (!eligible(mesh) || ![].concat(mesh.material).some(supported)) return
      if (entries.has(mesh)) forget(mesh, entries.get(mesh))
      entries.set(mesh, { root, variants: new Map(), belowSince: null, distant: false,
        viewProjection: new Matrix4(), worldMatrix: new Matrix4() })
    })
  }

  function projectedPixels(box, matrix, camera, width, height) {
    const determinant = matrix.determinant()
    if (box.isEmpty() || !Number.isFinite(determinant) || determinant === 0) return Infinity
    worldBox.copy(box).applyMatrix4(matrix)
    if (!frustum.intersectsBox(worldBox)) return 0
    modelView.multiplyMatrices(camera.matrixWorldInverse, matrix)
    let left = Infinity, right = -Infinity, bottom = Infinity, top = -Infinity
    for (let i = 0; i < 8; i++) {
      corner.set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z)
      corner.applyMatrix4(modelView)
      if (-corner.z <= camera.near) return Infinity
      corner.applyMatrix4(camera.projectionMatrix)
      left = Math.min(left, corner.x)
      right = Math.max(right, corner.x)
      bottom = Math.min(bottom, corner.y)
      top = Math.max(top, corner.y)
    }
    const pixels = Math.max((right - left) * width / 2, (top - bottom) * height / 2)
    return Number.isFinite(pixels) ? pixels : Infinity
  }

  function measure(mesh, entry, camera, width, height) {
    const geometry = mesh.geometry, position = geometry.getAttribute('position')
    if (!position || !(width > 0 && height > 0)) return Infinity
    const version = position.data?.version ?? position.version
    const old = boundsVersions.get(geometry)
    if (!old || old.position !== position || old.version !== version || !geometry.boundingBox) {
      if (old || !geometry.boundingBox) geometry.computeBoundingBox()
      boundsVersions.set(geometry, { position, version })
    }
    mesh.updateWorldMatrix(true, false)
    const bounds = boundsVersions.get(geometry), buffer = mesh.instanceMatrix, count = mesh.isInstancedMesh ? mesh.count : 1
    if (bounds === entry.bounds && width === entry.width && height === entry.height && count === entry.count
      && buffer === entry.buffer && buffer?.version === entry.bufferVersion && entry.worldMatrix.equals(mesh.matrixWorld)
      && entry.viewProjection.equals(projection)) return entry.pixels

    Object.assign(entry, { bounds, width, height, count, buffer, bufferVersion: buffer?.version, pixels: 0 })
    entry.worldMatrix.copy(mesh.matrixWorld)
    entry.viewProjection.copy(projection)
    for (let i = 0; i < count; i++) {
      if (mesh.isInstancedMesh) {
        mesh.getMatrixAt(i, instance)
        world.multiplyMatrices(mesh.matrixWorld, instance)
      } else world.copy(mesh.matrixWorld)
      entry.pixels = Math.max(entry.pixels, projectedPixels(geometry.boundingBox, world, camera, width, height))
      // 一个材质槽服务整个实例批。任一近景实例都须保留真实透射。
      if (entry.pixels >= nearPixels) break
    }
    return entry.pixels
  }

  function effective(entry, source) {
    if (!supported(source)) return source
    let variant = entry.variants.get(source)
    // roughness、emissiveIntensity 和贴图引用等可以直接赋值而不递增 version。
    if (!variant || variant.changed()) {
      variant?.far.dispose()
      variant = makeFar(source)
      entry.variants.set(source, variant)
    }
    variant.far.opacity = source.opacity * (1 - source.transmission)
    return variant.far
  }

  function render(scene, camera, width, height, draw, now = performance.now()) {
    if (!entries.size) return draw()
    camera.updateWorldMatrix(true, false)
    projection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
    frustum.setFromProjectionMatrix(projection, camera.coordinateSystem, camera.reversedDepth)
    const swaps = []
    try {
      for (const [mesh, entry] of entries) {
        let inRoot = false, inScene = false, visible = mesh.layers.test(camera.layers)
        for (let node = mesh; node; node = node.parent) {
          if (node === entry.root) inRoot = true
          if (node === scene) inScene = true
          if (!node.visible) visible = false
        }
        if (!inRoot || !inScene) { forget(mesh, entry); continue }
        const base = mesh.material
        for (const [source, variant] of entry.variants) {
          if (supported(source) && (base === source || Array.isArray(base) && base.includes(source))) continue
          variant.far.dispose()
          entry.variants.delete(source)
        }
        const pixels = visible && eligible(mesh) ? measure(mesh, entry, camera, width, height) : Infinity
        if (pixels <= farPixels) {
          entry.belowSince ??= now
          if (now - entry.belowSince >= farDelayMs) entry.distant = true
        } else {
          entry.belowSince = null
          if (pixels >= nearPixels) entry.distant = false
        }
        if (!entry.distant) continue
        const far = Array.isArray(base) ? base.map(source => effective(entry, source)) : effective(entry, base)
        swaps.push({ mesh, base, far })
        mesh.material = far
      }
      return draw()
    } finally {
      for (const { mesh, base, far } of swaps) if (mesh.material === far) mesh.material = base
    }
  }

  return { register, render, dispose() { for (const [mesh, entry] of entries) forget(mesh, entry) } }
}
