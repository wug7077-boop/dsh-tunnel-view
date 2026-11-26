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
