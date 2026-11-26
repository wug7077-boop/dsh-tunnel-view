const tiers = ['near', 'mid', 'far']

// This is an explicit inspection, never part of the animation loop. Keep the same
// camera, wind uniforms and placement for the reference, control and hidden frames.
export function measurePreviewColor({ renderer, scene, camera, cover, mesh, originalMaterial }, layer) {
  const levels = cover.group.children.filter(child => /^S3Layer_LOD\d+$/.test(child.name))
  const tier = tiers.indexOf(layer)
  let subjects
  if (tier >= 0) subjects = levels[tier] ? [levels[tier]] : []
  else if (layer === 'element') subjects = cover.group.children.filter(child => !levels.includes(child))
  else if (layer === 'surface') subjects = [mesh]
  else throw Error('未知植被绘制层：' + layer)
  const gl = renderer.getContext()
  const { width, height } = renderer.domElement
  function pixels() {
    const result = new Uint8Array(width * height * 4)
    renderer.render(scene, camera)
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, result)
    return result
  }
  const previous = new Map()
  const populatedRows = new Set()
  let colorDrawCalls = 0
  const before = pixels()
  for (const subject of subjects) subject.traverseVisible(object => {
    if (!object.isMesh || previous.has(object)) return
    const original = object.onAfterRender
    previous.set(object, original)
    object.onAfterRender = function (...args) {
      original.apply(this, args)
      if (args[0] !== renderer || renderer.getRenderTarget() || scene.overrideMaterial ||
        !args[4].colorWrite || ![object.material].flat().includes(args[4])) return
      colorDrawCalls++
      if (!object.isInstancedMesh) return
      const rows = object.instanceMatrix.array
      let populated = 0
      for (let i = 0; i < object.count * 16; i += 16) {
        if (rows[i] ** 2 + rows[i + 1] ** 2 + rows[i + 2] ** 2 > 1e-16) populated++
      }
      populatedRows.add(populated)
    }
  })
  let control
  try { control = pixels() }
  finally { for (const [object, original] of previous) object.onAfterRender = original }
  const appliedMaterial = mesh.material
  const hide = layer === 'surface' ? mesh.children : subjects
  const visibility = hide.map(object => object.visible)
  let without
  try {
    if (layer === 'surface') mesh.material = originalMaterial
    for (const object of hide) object.visible = false
    without = pixels()
  } finally {
    mesh.material = appliedMaterial
    hide.forEach((object, i) => { object.visible = visibility[i] })
    renderer.render(scene, camera)
  }
  let changedPixels = 0, controlChangedPixels = 0
  for (let i = 0; i < control.length; i += 4) {
    if (before[i] !== control[i] || before[i + 1] !== control[i + 1] || before[i + 2] !== control[i + 2]) controlChangedPixels++
    else if (control[i] !== without[i] || control[i + 1] !== without[i + 1] || control[i + 2] !== without[i + 2]) changedPixels++
  }
  return { layer, width, height, changedPixels, controlChangedPixels, colorDrawCalls, populatedRows: [...populatedRows] }
}
