// Runs in the authenticated editor page. Swatches use actual near and middle
// materials produced by the installed renderer, with identical UVs and lighting.
export async function measureLeafTint({ descriptor, presets }) {
  const THREE = await import('three')
  const runtime = await import(descriptor.moduleUrl)
  const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: false })
  const gl = renderer.getContext()
  const debug = gl.getExtension('WEBGL_debug_renderer_info')
  const device = debug && gl.getParameter(debug.UNMASKED_RENDERER_WEBGL)
  if (!/SwiftShader|llvmpipe/i.test(device)) throw Error('Software WebGL required: ' + device)
  // The material test owns one real software GL context. Offscreen far-card
  // capture would allocate a second context and bake unrelated full tree atlases.
  const getContext = HTMLCanvasElement.prototype.getContext
  HTMLCanvasElement.prototype.getContext = function (type, ...args) {
    if (this !== renderer.domElement && /webgl/i.test(type)) return null
    return getContext.call(this, type, ...args)
  }
  const size = 80
  renderer.setSize(size * 2, size, false)
  renderer.setClearColor(0, 0)
  const target = new THREE.WebGLRenderTarget(size * 2, size)
  const terrain = new THREE.PlaneGeometry(14, 14).rotateX(-Math.PI / 2)
  const ground = new THREE.MeshStandardMaterial()
  const camera = new THREE.PerspectiveCamera(50, 2, 0.1, 200)
  camera.position.set(0, 7, 10)
  camera.lookAt(0, 2, 0)
  camera.updateMatrixWorld()
  const owners = []
  const paths = { oak: 'white_oak_single_albedo.png', maple: 'red_maple_single_albedo.png' }
  const board = new THREE.Scene()
  board.add(new THREE.AmbientLight(0xffffff, 2))
  const view = new THREE.OrthographicCamera(-2, 2, 1, -1, 0.1, 5)
  view.position.z = 2
  const quad = new THREE.PlaneGeometry(2, 2)
  quad.setAttribute('aCanopyOrigin', new THREE.Float32BufferAttribute([0,-3,-3, 0,-3,-3, 0,-3,-3, 0,-3,-3], 3))
  quad.setAttribute('aThickness', new THREE.Float32BufferAttribute([0.7, 0.7, 0.7, 0.7], 1))
  const swatches = [-1, 1].map((x, i) => {
    const mesh = new THREE.InstancedMesh(quad, ground, 1)
    mesh.setMatrixAt(0, new THREE.Matrix4())
    mesh.position.x = x
    mesh.renderOrder = i
    board.add(mesh)
    return mesh
  })
  function capture(materials) {
    const inputs = []
    swatches.forEach((mesh, i) => {
      mesh.material = materials[i]
      mesh.onAfterRender = () => {
        const program = renderer.properties.get(mesh.material).currentProgram.program
        const read = key => {
          const location = gl.getUniformLocation(program, key)
          return location === null ? null : gl.getUniform(program, location)
        }
        const color = read('seedthreeLeafTint')
        inputs[i] = { color: color && Array.from(color), amount: read('seedthreeLeafTintAmount') }
      }
    })
    renderer.setRenderTarget(target)
    renderer.render(board, view)
    const rgba = new Uint8Array(2 * size * size * 4)
    renderer.readRenderTargetPixels(target, 0, 0, size * 2, size, rgba)
    const halves = [new Uint8Array(size * size * 4), new Uint8Array(size * size * 4)]
    const image = new ImageData(size * 2, size)
    for (let y = 0; y < size; y++) {
      const start = y * size * 8
      image.data.set(rgba.subarray(start, start + size * 8), (size - 1 - y) * size * 8)
      for (let i = 0; i < 2; i++) halves[i].set(rgba.subarray(start + i * size * 4, start + (i + 1) * size * 4), y * size * 4)
    }
    const canvas = document.createElement('canvas')
    canvas.width = size * 2; canvas.height = size
    canvas.getContext('2d').putImageData(image, 0, 0)
    return { inputs, halves, png: canvas.toDataURL('image/png').split(',')[1] }
  }
  function compare(a, b) {
    let different = 0, covered = 0, alphaDifferences = 0
    for (let i = 0; i < a.length; i += 4) {
      if (a[i + 3] !== b[i + 3]) alphaDifferences++
      if (a[i + 3]) {
        covered++
        if (Math.max(...[0,1,2].map(k => Math.abs(a[i+k] - b[i+k]))) > 1) different++
      }
    }
    return { different, covered, alphaDifferences }
  }
  async function sampleLayer(layer) {
    const materials = Object.fromEntries(owners.map(owner => [owner.name, {}]))
    const deadline = performance.now() + 90000
    while (true) {
      for (const owner of owners) {
        const found = materials[owner.name]
        if (found.oak && (!owner.name.startsWith('mix') || found.maple)) continue
        owner.cover.update(camera)
        owner.cover.group.getObjectByName(layer)?.traverse(node => {
          if (!node.isInstancedMesh || !node.count) return
          const image = node.material.map?.image
          const src = image?.currentSrc || image?.src
          for (const [species, file] of Object.entries(paths)) {
            if (src?.endsWith('/' + file)) found[species] = node.material
          }
        })
      }
      if (owners.every(o => materials[o.name].oak && (!o.name.startsWith('mix') || materials[o.name].maple))) break
      if (performance.now() >= deadline) {
        const details = owners.map(o => [o.name, Object.keys(materials[o.name]), o.cover.stats()])
        throw Error(layer + ' materials unavailable: ' + JSON.stringify(details))
      }
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    const by = materials
    const pairs = {
      oakWarmCool: capture([by.singleWarm.oak, by.mixWarm.oak]),
      oakCoolWarm: capture([by.mixWarm.oak, by.singleWarm.oak]),
      oakOriginalRestored: capture([by.original.oak, by.singleGreen.oak]),
      mapleWarmRestored: capture([by.mixWarm.maple, by.mixGreen.maple]),
      oakWarmCoolAgain: capture([by.singleWarm.oak, by.mixGreen.oak]),
    }
    const warm = pairs.oakWarmCool.halves, swapped = pairs.oakCoolWarm.halves
    return { instances: owners.map(o => ({ preset: o.name, leaves: Object.keys(by[o.name]), slots: o.cover.stats().slots })),
      inputs: Object.fromEntries(Object.entries(pairs).map(([k,p]) => [k,p.inputs])),
      comparisons: {
        twoPresets: compare(...warm), warmMoved: compare(warm[0], swapped[1]), coolMoved: compare(warm[1], swapped[0]),
        restoreOak: compare(...pairs.oakOriginalRestored.halves), warmVsOriginal: compare(warm[0], pairs.oakOriginalRestored.halves[0]),
        restoreMaple: compare(...pairs.mapleWarmRestored.halves), warmAgain: compare(warm[0], pairs.oakWarmCoolAgain.halves[0]),
        untouchedMixRow: compare(warm[1], pairs.oakWarmCoolAgain.halves[1]),
      }, images: Object.fromEntries(Object.entries(pairs).map(([k,p]) => [k,p.png])),
    }
  }
  try {
    for (const [name, config] of Object.entries(presets)) {
      const scene = new THREE.Scene()
      const mesh = new THREE.Mesh(terrain, ground)
      scene.add(mesh)
      const cover = runtime.mountSeedthreeCover({ renderer, scene, mesh, config, textureRoot: descriptor.textureRoot,
        wind: () => ({ strength: 0, speed: 0 }) })
      owners.push({ name, cover })
    }
    const near = await sampleLayer('S3Layer_LOD0')
    camera.position.set(0, 7, 53)
    camera.lookAt(0, 2, 0)
    camera.updateMatrixWorld()
    const middle = await sampleLayer('S3Layer_LOD1')
    return { device, size, near, middle }
  } finally {
    owners.forEach(o => o.cover.dispose())
    HTMLCanvasElement.prototype.getContext = getContext
    swatches.forEach(mesh => mesh.dispose())
    quad.dispose(); terrain.dispose(); ground.dispose(); target.dispose(); renderer.dispose()
  }
}

// Read the actual far texture bound to a visible LOD2 card. The complete tree,
// renderer, cache, bake size, and binding all come from the published module.
export async function measurePublishedFarCard({ descriptor, presets, quality }) {
  const THREE = await import('three')
  const { mountSeedthreeCover } = await import(descriptor.moduleUrl)
  const renderer = new THREE.WebGLRenderer({ alpha: true, antialias: false })
  const gl = renderer.getContext()
  const debug = gl.getExtension('WEBGL_debug_renderer_info')
  const device = debug && gl.getParameter(debug.UNMASKED_RENDERER_WEBGL)
  if (!/SwiftShader|llvmpipe/i.test(device)) throw Error('Software capture required: ' + device)
  renderer.setSize(128, 80, false)
  const camera = new THREE.PerspectiveCamera(50, 128 / 80, 0.1, 300)
  camera.position.set(0, 7, 95)
  camera.lookAt(0, 2, 0)
  camera.updateMatrixWorld()
  const geometry = new THREE.PlaneGeometry(14, 14).rotateX(-Math.PI / 2)
  const ground = new THREE.MeshStandardMaterial()
  const covers = new Set()
  async function materialFor(preset) {
    const config = structuredClone(preset)
    config.trees.farCard.quality = quality
    const mesh = new THREE.Mesh(geometry, ground)
    const scene = new THREE.Scene()
    scene.add(mesh)
    const cover = mountSeedthreeCover({ renderer, scene, mesh, config, textureRoot: descriptor.textureRoot })
    covers.add(cover)
    const deadline = performance.now() + 120000
    while (performance.now() < deadline) {
      cover.update(camera)
      const state = cover.stats()
      if (state.farCards.some(card => card.effective === quality)) {
        let material
        cover.group.getObjectByName('S3Layer_LOD2')?.traverse(node => {
          if (!material && node.isInstancedMesh && node.count && node.material.map?.isDataTexture) material = node.material
        })
        if (material) return { cover, map: material.map, data: material.userData.nearSourceUniforms?.uNearNormalAo.value }
      }
      if (state.farCards.length && !state.farCards.some(card => card.effective === quality)) {
        throw Error('Unexpected far-card fallback: ' + JSON.stringify(state.farCards))
      }
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    throw Error('Published far card unavailable: ' + JSON.stringify(cover.stats()))
  }
  function compare(a, b) {
    let covered = 0, changed = 0, alphaDifferences = 0
    for (let i = 0; i < a.image.data.length; i += 4) {
      const from = a.image.data, to = b.image.data
      if (from[i + 3] !== to[i + 3]) alphaDifferences++
      if (from[i + 3]) {
        covered++
        if ([0, 1, 2].some(k => Math.abs(from[i + k] - to[i + k]) > 1)) changed++
      }
    }
    return { covered, changed, alphaDifferences }
  }
  async function digest(texture) {
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', texture.image.data))
    return Array.from(hash, b => b.toString(16).padStart(2, '0')).join('')
  }
  async function encode(texture) {
    const { width, height, data } = texture.image
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const pixels = new ImageData(width, height)
    for (let y = 0; y < height; y++) {
      const start = y * width * 4
      pixels.data.set(data.subarray(start, start + width * 4), (height - y - 1) * width * 4)
    }
    canvas.getContext('2d').putImageData(pixels, 0, 0)
    return { width, height, sha256: await digest(texture),
      png: canvas.toDataURL('image/png').split(',')[1] }
  }
  try {
    const original = await materialFor(presets.original)
    const warm = await materialFor(presets.singleWarm)
    const secondWarm = await materialFor(presets.singleWarm)
    const originalImage = await encode(original.map)
    const originalPixels = { image: { data: original.map.image.data.slice() } }
    const originalData = original.data ? await digest(original.data) : null
    const changed = compare(warm.map, original.map)
    // Keep the warm asset live in two viewports. Release the cold original
    // before admitting another full-resolution balanced atlas to the GPU budget.
    original.cover.dispose()
    covers.delete(original.cover)
    const restored = await materialFor(presets.singleGreen)
    return {
      device, quality, separateTexture: original.map !== warm.map, reusedTexture: warm.map === secondWarm.map,
      changed, restored: compare(originalPixels, restored.map),
      dataSha256: originalData ? [originalData, await digest(warm.data), await digest(restored.data)] : null,
      images: { original: originalImage, warm: await encode(warm.map), restored: await encode(restored.map) },
    }
  } finally {
    covers.forEach(cover => cover.dispose())
    renderer.dispose()
    ground.dispose()
    geometry.dispose()
  }
}
