// Executed by Playwright in the authenticated page. Observe the shared Three
// Scene's actual color pass without substituting any asset or production module.
export async function inspectPreviewGroups({ kind, resources }) {
  const { Scene } = await import('three')
  const canvas = document.querySelector('#draftCanvas canvas')
  let pass
  const previous = Object.getOwnPropertyDescriptor(Scene.prototype, 'onBeforeRender')
  const original = Scene.prototype.onBeforeRender
  Scene.prototype.onBeforeRender = function (renderer, scene, camera, ...rest) {
    if (renderer.domElement === canvas && renderer.getRenderTarget() === null) pass = { renderer, scene, camera }
    return original.call(this, renderer, scene, camera, ...rest)
  }
  try { window.matrixPreview.measureColor(kind === 'outer' ? 'far' : 'near') }
  finally {
    if (previous) Object.defineProperty(Scene.prototype, 'onBeforeRender', previous)
    else delete Scene.prototype.onBeforeRender
  }
  if (!pass) throw Error('Could not observe the live preview canvas.')
  const { renderer, scene, camera } = pass
  const cover = scene.getObjectByName('SeedthreeCover')
  const layer = cover.getObjectByName(kind === 'outer' ? 'S3Layer_LOD2' : 'S3Layer_LOD0')
  const groups = new Map()
  layer.traverseVisible(object => {
    if (!object.isInstancedMesh || !object.count) return
    const owners = new Set()
    for (const material of [object.material].flat()) {
      if (kind === 'outer' && material.userData.canopyReferenceRecipe) owners.add('outer-reference-atlas')
      if (kind === 'saguaro') {
        const image = material.map?.image
        const src = image?.currentSrc || image?.src
        const path = src && new URL(src, location.href).pathname
        if (path?.includes('/bark/saguaro_skin_')) owners.add('stem')
        if (path?.includes('/leaves/saguaro_spines_')) owners.add('spines')
      }
      if (kind === 'mixed') for (const value of Object.values(material)) {
        if (!value?.isTexture) continue
        const src = value.image?.currentSrc || value.image?.src
        if (!src) continue
        const path = new URL(src, location.href).pathname
        for (const resource of resources) if (path.endsWith('/' + resource.path)) owners.add(resource.owner)
      }
    }
    for (const owner of owners) {
      if (!groups.has(owner)) groups.set(owner, [])
      groups.get(owner).push(object)
    }
  })
  const gl = renderer.getContext()
  function pixels() {
    const rgba = new Uint8Array(canvas.width * canvas.height * 4)
    renderer.render(scene, camera)
    gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, rgba)
    return rgba
  }
  const evidence = {}
  for (const [owner, objects] of groups) {
    const baseline = pixels(), control = pixels()
    let hidden
    try {
      for (const object of objects) object.visible = false
      hidden = pixels()
    } finally {
      for (const object of objects) object.visible = true
      renderer.render(scene, camera)
    }
    let changedPixels = 0, noise = 0
    for (let i = 0; i < baseline.length; i += 4) {
      if (baseline[i] !== control[i] || baseline[i + 1] !== control[i + 1] || baseline[i + 2] !== control[i + 2]) noise++
      else if (hidden[i] !== control[i] || hidden[i + 1] !== control[i + 1] || hidden[i + 2] !== control[i + 2]) changedPixels++
    }
    evidence[owner] = { changedPixels, noise, bucketRows: objects.map(object => object.count) }
  }
  return evidence
}

export async function capturePreviewBuffer(pane = 'draft') {
  const { Scene } = await import('three')
  const canvas = document.getElementById(pane + 'Canvas').querySelector('canvas')
  return new Promise((resolve, reject) => {
    const previous = Object.getOwnPropertyDescriptor(Scene.prototype, 'onAfterRender')
    const original = Scene.prototype.onAfterRender
    const cleanup = () => {
      clearTimeout(timer)
      if (previous) Object.defineProperty(Scene.prototype, 'onAfterRender', previous)
      else delete Scene.prototype.onAfterRender
    }
    const timer = setTimeout(() => { cleanup(); reject(Error('No live canvas color pass.')) }, 10000)
    Scene.prototype.onAfterRender = function (renderer, ...args) {
      const result = original.call(this, renderer, ...args)
      if (renderer.domElement === canvas && renderer.getRenderTarget() === null) {
        cleanup()
        try {
          const rect = canvas.getBoundingClientRect()
          resolve({ data: canvas.toDataURL('image/png'), width: canvas.width, height: canvas.height,
            rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height } })
        } catch (error) { reject(error) }
      }
      return result
    }
  })
}

// Keep the proven camera and the live buckets. Inspect bounds/location and take
// a second local exposure only when a group submits rows but colors no pixels.
export async function diagnosePreviewGeometry({ owner, resources, referencePose }) {
  const { Scene, Matrix4, Vector3, Frustum, Raycaster } = await import('three')
  const canvas = document.querySelector('#draftCanvas canvas')
  let pass
  const previous = Object.getOwnPropertyDescriptor(Scene.prototype, 'onBeforeRender')
  const original = Scene.prototype.onBeforeRender
  Scene.prototype.onBeforeRender = function (renderer, scene, camera, ...args) {
    if (renderer.domElement === canvas && !renderer.getRenderTarget()) pass = { renderer, scene, camera }
    return original.call(this, renderer, scene, camera, ...args)
  }
  try { window.matrixPreview.measureColor('near') }
  finally {
    if (previous) Object.defineProperty(Scene.prototype, 'onBeforeRender', previous)
    else delete Scene.prototype.onBeforeRender
  }
  const { renderer, scene, camera } = pass
  const gl = renderer.getContext(), layer = scene.getObjectByName('S3Layer_LOD0')
  const output = { buckets: [], pairs: {}, images: {}, owner }
  const selected = []
  const terrain = scene.children.find(node => node.isMesh && node.userData.gltfPrimitive)
  const frustum = new Frustum().setFromProjectionMatrix(new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse))
  let bestScore = Infinity, focus
  layer.traverseVisible(mesh => {
    if (!mesh.isInstancedMesh || !mesh.count) return
    const geometry = mesh.geometry
    geometry.computeBoundingBox()
    const bounds = geometry.boundingBox.clone()
    const materials = [mesh.material].flat()
    const owners = new Set()
    for (const material of materials) for (const value of Object.values(material)) {
      const src = value?.isTexture && (value.image?.currentSrc || value.image?.src)
      if (!src) continue
      for (const resource of resources) if (new URL(src, location.href).pathname.endsWith('/' + resource.path)) owners.add(resource.owner)
    }
    const eligible = !owner || owners.has(owner)
    if (eligible) selected.push(mesh)
    const inspected = Math.min(250, mesh.count)
    const row = { owners: [...owners], count: mesh.count, inspected, vertices: geometry.attributes.position.count, indices: geometry.index?.count,
      geometryBounds: [bounds.min.toArray(), bounds.max.toArray()], visibleInFrustum: 0,
      drawRange: { start: geometry.drawRange.start, count: Number.isFinite(geometry.drawRange.count) ? geometry.drawRange.count : 'all' },
      materials: materials.map(m => ({ name: m.name, type: m.type, opacity: m.opacity, side: m.side, alphaTest: m.alphaTest,
        visible: m.visible, map: m.map?.source.data?.src ?? null })), worldSamples: [] }
    const matrix = new Matrix4()
    for (let i = 0; i < inspected; i++) {
      mesh.getMatrixAt(i, matrix)
      if (Math.abs(matrix.determinant()) < 1e-9) continue
      matrix.premultiply(mesh.matrixWorld)
      const box = bounds.clone().applyMatrix4(matrix), center = box.getCenter(new Vector3())
      const size = box.getSize(new Vector3())
      const inFrustum = frustum.intersectsBox(box)
      if (inFrustum) row.visibleInFrustum++
      const clip = center.clone().project(camera)
      const score = Math.hypot(clip.x, clip.y) + (inFrustum ? 0 : 10)
      if (row.worldSamples.length < 3) row.worldSamples.push({ center: center.toArray(), size: size.toArray(), ndc: clip.toArray() })
      if (eligible && Number.isFinite(score) && size.length() > 0 && score < bestScore) {
        bestScore = score
        const hit = new Raycaster(center.clone().add(new Vector3(0, 1000, 0)), new Vector3(0, -1, 0)).intersectObject(terrain, false)[0]
        focus = { row: i, center, size, worldBounds: [box.min.toArray(), box.max.toArray()], ndc: clip.toArray(), terrainY: hit?.point.y ?? null }
      }
    }
    output.buckets.push(row)
  })
  function paired(label) {
    function pixels(name) {
      renderer.render(scene, camera)
      const bytes = new Uint8Array(canvas.width * canvas.height * 4)
      gl.readPixels(0, 0, canvas.width, canvas.height, gl.RGBA, gl.UNSIGNED_BYTE, bytes)
      output.images[label + '-' + name] = canvas.toDataURL('image/png')
      return bytes
    }
    const on = pixels('on')
    let off
    try { for (const mesh of selected) mesh.visible = false; off = pixels('off') }
    finally { for (const mesh of selected) mesh.visible = true; renderer.render(scene, camera) }
    let changedPixels = 0
    for (let i = 0; i < on.length; i += 4)
      if (on[i] !== off[i] || on[i + 1] !== off[i + 1] || on[i + 2] !== off[i + 2]) changedPixels++
    output.pairs[label] = { changedPixels }
  }
  paired('fixed')
  const terrainMaterials = [...new Set([terrain.material].flat())]
  const terrainVisible = terrainMaterials.map(m => m.visible)
  try {
    for (const material of terrainMaterials) material.visible = false
    paired('terrain-hidden')
  } finally { terrainMaterials.forEach((m, i) => { m.visible = terrainVisible[i] }) }
  if (focus || referencePose) {
    const eye = camera.position.clone(), quaternion = camera.quaternion.clone()
    try {
      let center
      if (referencePose) {
        if (referencePose.fov !== camera.fov) throw Error('Local reference lens differs from the mounted preview lens.')
        center = new Vector3().fromArray(referencePose.center)
        camera.position.fromArray(referencePose.eye)
      } else {
        center = focus.center
        const distance = Math.max(2, 1.65 * Math.max(focus.size.x, focus.size.y, focus.size.z))
        camera.position.copy(center).add(new Vector3(distance * .25, distance * .25, distance))
      }
      camera.lookAt(center)
      camera.updateMatrixWorld()
      const bounds = referencePose ? {} : { ...focus, size: focus.size.toArray() }
      output.focus = { ...bounds, replayed: !!referencePose, center: center.toArray(),
        eye: camera.position.toArray(), fov: camera.fov }
      paired('local')
    } finally {
      camera.position.copy(eye)
      camera.quaternion.copy(quaternion)
      camera.updateMatrixWorld()
      renderer.render(scene, camera)
    }
  }
  return output
}
