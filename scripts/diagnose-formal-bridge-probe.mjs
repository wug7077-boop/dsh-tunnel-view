// Executed before the packaged viewport, on the single local formal scene.
export function installBridgeDrawProbe({ variant, bindings }) {
  const emit = (type, data) => console.debug('BRIDGE_TRACE ' + JSON.stringify({ type, data }))
  let readPixels = 0,
    seq = 0,
    last,
    lastFrame,
    rendererId = 0,
    atlasQueued = false
  const pacing = {
    mainFrames: 0,
    skipped: 0,
    completed: 0,
    maxObservedWaitMs: 0,
    maxCompletedWaitMs: 0,
    waitFailed: 0,
  }
  const readbacks = new Map()
  for (const proto of [
    globalThis.WebGL2RenderingContext?.prototype,
    globalThis.WebGLRenderingContext?.prototype,
  ]) {
    if (!proto || !Object.hasOwn(proto, 'readPixels')) continue
    const read = proto.readPixels
    proto.readPixels = function (...args) {
      readPixels++
      const sig = [this.canvas?.isConnected, this.canvas?.width, this.canvas?.height, args[2], args[3]].join(
        '/',
      )
      if (!readbacks.has(sig)) {
        readbacks.set(sig, 0)
        emit('read-source', {
          sig,
          stack: new Error().stack?.split('\n').slice(2, 8),
          now: performance.now(),
        })
      }
      readbacks.set(sig, readbacks.get(sig) + 1)
      return read.apply(this, args)
    }
  }
  window.bridgeStatus = () => ({ readPixels, readbacks: Object.fromEntries(readbacks), seq, last, pacing })
  window.addEventListener(
    'webglcontextlost',
    (ev) =>
      emit('lost', {
        now: performance.now(),
        readPixels,
        seq,
        last,
        lastFrame,
        canvas: ev.target?.dataset?.slot ?? null,
      }),
    true,
  )
  if (variant === 'clean') return
  const bus = (window.__THREE_DEVTOOLS__ ??= new EventTarget())
  const known = new WeakMap(),
    coverParents = new WeakMap(),
    coverBindings = new WeakMap(),
    hist = []
  const anchored = (camera) =>
    camera && Math.abs(camera.position.x + 240) < 0.05 && Math.abs(camera.position.y - 283) < 0.05
  function captureAtlas(texture) {
    const cross = (p, q, r) => (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0])
    function hull(points) {
      if (!points.length) return []
      points.sort((a, b) => a[0] - b[0] || a[1] - b[1])
      function half(list) {
        const h = []
        for (const p of list) {
          while (h.length > 1 && cross(h[h.length - 2], h[h.length - 1], p) <= 0) h.pop()
          h.push(p)
        }
        return h.slice(0, -1)
      }
      return [...half(points), ...half(points.reverse())]
    }
    const levels = [],
      seen = new Set()
    for (const source of [texture.image, ...texture.mipmaps]) {
      if (!source?.data || seen.has(source.data)) continue
      const { width, height, data } = source
      const channels = data.length / (width * height)
      if (channels !== 4) continue
      seen.add(data)
      const cells = []
      for (let y = 0; y < 4; y++)
        for (let x = 0; x < 8; x++) {
          const x0 = Math.floor((x * width) / 8),
            y0 = Math.floor((y * height) / 4)
          const x1 = Math.floor(((x + 1) * width) / 8),
            y1 = Math.floor(((y + 1) * height) / 4)
          const points = []
          let texels = 0
          for (let py = y0; py < y1; py++) {
            let low = x1,
              high = x0 - 1
            for (let px = x0; px < x1; px++)
              if (data[(py * width + px) * 4 + 3] > 0) {
                low = Math.min(low, px)
                high = px
                texels++
              }
            if (high >= low)
              for (const xx of [low - x0, high - x0 + 1])
                for (const yy of [py - y0, py - y0 + 1]) points.push([xx, yy])
          }
          cells.push({ x, y, rect: [x0, y0, x1 - x0, y1 - y0], texels, hull: hull(points) })
        }
      levels.push({ width, height, cells })
    }
    emit('atlas', {
      binding: 1718567,
      grid: [8, 4],
      cutoff: 'alpha > 0',
      coordinates: 'local integer texel edges in raw image.data row order',
      flipY: texture.flipY,
      format: texture.format,
      type: texture.type,
      magFilter: texture.magFilter,
      minFilter: texture.minFilter,
      levels,
    })
  }
  function identify(o) {
    let m = known.get(o)
    if (m) {
      m.binding = coverBindings.get(coverParents.get(o)) ?? m.binding
      return m
    }
    let parent = o,
      forest = false,
      tier = null,
      asset = null,
      binding = null
    while (parent) {
      if (parent.name === 'SeedthreeCover') {
        forest = true
        coverParents.set(o, parent)
        binding = coverBindings.get(parent) ?? binding
      }
      if (parent.name?.startsWith('S3Layer_LOD')) tier = parent.name
      if (parent.userData?.assetKey) asset = parent.userData.assetKey
      const prim = parent.userData?.gltfPrimitive,
        version = parent.userData?.placements?.[0]?.versionId
      if (prim && version)
        binding =
          bindings.find(
            (v) =>
              v.version === version &&
              v.node === prim.gltfNodeIndex &&
              v.mesh === prim.gltfMeshIndex &&
              v.primitive === prim.primitiveIndex,
          )?.meshNodeId ?? binding
      parent = parent.parent
    }
    const p = o.userData?.placements?.[0],
      mat = [].concat(o.material ?? [])[0]
    const category = forest
      ? (tier ?? 'forest-elements')
      : o.userData?.formalTerrain
        ? 'terrain'
        : p
          ? 'model'
          : mat?.uniforms?.density?.value?.isData3DTexture
            ? 'cloud'
            : mat?.isShadowMaterial
              ? 'shadow-receiver'
              : o.renderOrder === -100
                ? 'sky'
                : 'other'
    m = {
      category,
      binding,
      name: (o.name ?? '').slice(0, 85),
      id: o.id,
      model: p?.modelId ?? null,
      version: p?.versionId ?? null,
      placementName: p?.name ?? null,
      source: asset?.slice(0, 14) ?? null,
      prim: o.userData?.gltfPrimitive ?? null,
      type: mat?.type,
      geometry: o.geometry?.type,
      vertices: o.geometry?.attributes.position?.count ?? null,
      indices: o.geometry?.index?.count ?? null,
      instanced: !!o.isInstancedMesh,
      placementRows: o.userData?.placements?.length ?? 0,
    }
    known.set(o, m)
    return m
  }
  function visibility(o, camera) {
    const g = o.geometry
    if (!g?.attributes?.position) return null
    if (!g.boundingSphere) g.computeBoundingSphere()
    if (!g.boundingSphere || !Number.isFinite(g.boundingSphere.radius)) return null
    const pv = camera.projectionMatrix.clone().multiply(camera.matrixWorldInverse),
      e = pv.elements
    const planes = [
      [0, 1],
      [0, -1],
      [1, 1],
      [1, -1],
      [2, 1],
      [2, -1],
    ].map(([axis, sign]) => {
      const v = [0, 4, 8, 12].map((base) => e[base + 3] + sign * e[base + axis])
      const n = Math.hypot(...v.slice(0, 3))
      return v.map((x) => x / n)
    })
    const full = o.isInstancedMesh ? o.count : 1,
      n = Math.min(full, 4096)
    const center = g.boundingSphere.center.clone(),
      eye = center.clone(),
      world = o.matrixWorld.clone(),
      local = world.clone()
    const counts = {
      total: full,
      examined: n,
      front: 0,
      behind: 0,
      intersects: 0,
      eyeRange: [null, null],
      zeroScale: 0,
    }
    for (let j = 0; j < n; j++) {
      if (o.isInstancedMesh) {
        o.getMatrixAt(n === full ? j : Math.floor((j * full) / n), local)
        world.multiplyMatrices(o.matrixWorld, local)
      }
      const scale = world.getMaxScaleOnAxis()
      if (!(scale > 1e-7)) {
        counts.zeroScale++
        continue
      }
      center.copy(g.boundingSphere.center).applyMatrix4(world)
      eye.copy(center).applyMatrix4(camera.matrixWorldInverse)
      const distance = -eye.z
      counts[distance > 0 ? 'front' : 'behind']++
      const range = counts.eyeRange
      range[0] = range[0] === null ? distance : Math.min(range[0], distance)
      range[1] = range[1] === null ? distance : Math.max(range[1], distance)
      if (
        planes.every(
          ([a, b, c, d]) =>
            a * center.x + b * center.y + c * center.z + d >= -g.boundingSphere.radius * scale,
        )
      )
        counts.intersects++
    }
    return counts
  }
  function ignore(m, pass) {
    switch (variant) {
      case 'forest-off':
        return m.category.startsWith('S3Layer_') || m.category === 'forest-elements'
      case 'dominant-off':
        return m.category.startsWith('S3Layer_') && m.binding === 1718567
      case 'bridge-strip-off':
        return m.category.startsWith('S3Layer_') && m.binding === 1718299
      case 'offscreen-forest-off':
        return m.category.startsWith('S3Layer_') && pass === 'offscreen'
      case 'color-forest-off':
        return m.category.startsWith('S3Layer_') && pass === 'color'
      case 'terrain-off':
        return m.category === 'terrain'
      case 'cloud-off':
        return m.category === 'cloud'
      case 'shadow-off':
        return pass === 'shadow'
      case 'models-off':
        return m.category === 'model'
      default:
        return false
    }
  }
  bus.addEventListener('observe', (event) => {
    const r = event.detail
    if (!r?.isWebGLRenderer || !r.domElement) return
    const context = ++rendererId,
      gl = r.getContext(),
      direct = r.renderBufferDirect,
      render = r.render
    let camera,
      current,
      frame,
      t = 0,
      number = 0,
      fence,
      issueAt = 0,
      lastWait = 0
    const timerExt = variant === 'fence-timing' ? gl.getExtension('EXT_disjoint_timer_query_webgl2') : null
    let query,
      timers,
      timed = false,
      captured = false
    function switchTimer(key) {
      if (!timers || query?.key === key) return
      if (query) gl.endQuery(timerExt.TIME_ELAPSED_EXT)
      query = null
      if (key) {
        query = { key, value: gl.createQuery() }
        timers.push(query)
        gl.beginQuery(timerExt.TIME_ELAPSED_EXT, query.value)
      }
    }
    function readTimers() {
      if (
        !timed ||
        captured ||
        !timers?.length ||
        !timers.every((q) => gl.getQueryParameter(q.value, gl.QUERY_RESULT_AVAILABLE))
      )
        return
      const disjoint = gl.getParameter(timerExt.GPU_DISJOINT_EXT),
        groups = {}
      for (const q of timers) {
        groups[q.key] = (groups[q.key] ?? 0) + gl.getQueryParameter(q.value, gl.QUERY_RESULT) / 1e6
        gl.deleteQuery(q.value)
      }
      emit('gpu-timers', { disjoint, groups, queries: timers.length })
      captured = true
      timers = null
    }
    const once = new Set()
    for (const method of ['drawElements', 'drawElementsInstanced', 'drawArrays', 'drawArraysInstanced']) {
      const original = gl[method]
      gl[method] = function (...args) {
        const count = method.startsWith('drawElements') ? args[1] : args[2]
        const instances = method.endsWith('Instanced') ? args.at(-1) : 1
        const row = {
          ...current?.info,
          context,
          attached: gl.canvas.isConnected,
          pass: current?.pass ?? 'unclassified',
          pipeline: current?.pipeline,
          method,
          count,
          instances,
          submitted: count * instances,
        }
        last = { seq: ++seq, now: performance.now(), frame: number, ...row }
        if (frame) {
          const key = row.pass + '/' + row.category + '/' + (row.pipeline?.colorWrite ? 'color' : 'depth')
          const a = (frame.classes[key] ??= { calls: 0, submitted: 0 })
          a.calls++
          a.submitted += row.submitted
          frame.calls++
          if (!frame.top || frame.top.submitted < row.submitted) frame.top = row
          hist.push(row)
          if (hist.length > 8) hist.shift()
        }
        if (current && anchored(camera) && (row.submitted >= 150000 || row.category === 'cloud')) {
          const key = row.pass + '/' + row.id
          if (!once.has(key)) {
            once.add(key)
            const sample = { ...row, visibility: visibility(current.object, camera), now: performance.now() }
            emit('large-draw', sample)
          }
        }
        return original.apply(this, args)
      }
    }
    r.renderBufferDirect = function (drawCamera, scene, geometry, material, object, group) {
      const info = identify(object),
        target = r.getRenderTarget()
      const pass = !r.domElement.isConnected
        ? 'bake'
        : target
          ? material?.isMeshDepthMaterial || material?.isMeshDistanceMaterial
            ? 'shadow'
            : 'offscreen'
          : 'color'
      if (timers && !timed)
        switchTimer(pass + '/' + info.category + '/' + (material.colorWrite ? 'color' : 'depth'))
      const count = Math.min(
        geometry.index?.count ?? geometry.attributes.position?.count ?? 0,
        group?.count ?? Infinity,
        geometry.drawRange?.count ?? Infinity,
      )
      const product = count * (object.isInstancedMesh ? object.count : 1)
      if (info.category === 'S3Layer_LOD2' && pass === 'color' && anchored(camera) && object.count) {
        const texture = object.material?.userData?.nearSourceUniforms?.uNearAlbedo?.value
        if (info.binding === 1718567 && !atlasQueued && texture?.image?.data) {
          atlasQueued = true
          setTimeout(() => captureAtlas(texture), 0)
        }
        const key = 'rows/' + info.binding + '/' + object.id + '/' + object.count
        if (!once.has(key)) {
          once.add(key)
          emit('forest-rows', {
            ...info,
            now: performance.now(),
            frame: number,
            instances: object.count,
            indices: count,
            visibility: visibility(object, camera),
          })
        }
      }
      if (ignore(info, pass)) {
        if (frame) {
          const k = pass + '/' + info.category
          const f = (frame.skipped[k] ??= { calls: 0, submitted: 0 })
          f.calls++
          f.submitted += product
        }
        return
      }
      const prior = current
      current = {
        info,
        pass,
        object,
        pipeline: {
          material: material?.type,
          side: material?.side,
          colorWrite: material?.colorWrite,
          depthWrite: material?.depthWrite,
          alphaToCoverage: material?.alphaToCoverage,
          depthFunc: material?.depthFunc,
          target: target && {
            name: target.texture.name,
            width: target.width,
            height: target.height,
            samples: target.samples,
          },
        },
      }
      try {
        return direct.call(this, drawCamera, scene, geometry, material, object, group)
      } finally {
        current = prior
      }
    }
    r.render = function (scene, viewCamera) {
      camera = viewCamera
      const paced =
        (variant === 'fence' || variant === 'fence-timing') && gl.canvas.isConnected && !r.getRenderTarget()
      if (paced && fence) {
        const now = performance.now(),
          wait = now - issueAt,
          signal = gl.clientWaitSync(fence, 0, 0)
        pacing.maxObservedWaitMs = Math.max(wait, pacing.maxObservedWaitMs)
        if (signal === gl.TIMEOUT_EXPIRED) {
          pacing.skipped++
          if (now - lastWait > 800) {
            lastWait = now
            emit('fence-wait', { wait, ...pacing })
          }
          return
        }
        if (signal === gl.WAIT_FAILED) pacing.waitFailed++
        else {
          pacing.completed++
          pacing.maxCompletedWaitMs = Math.max(wait, pacing.maxCompletedWaitMs)
        }
        gl.deleteSync(fence)
        fence = null
      }
      if (timed) readTimers()
      if (gl.canvas.isConnected && gl.canvas.dataset.vegetation) {
        const groups = scene.children.filter((o) => o.name === 'SeedthreeCover')
        const covers = JSON.parse(gl.canvas.dataset.vegetation).covers
        // mount() adds one scene child just before the host appends each evidence row.
        covers.forEach((c, i) => {
          if (groups[i]) coverBindings.set(groups[i], c.meshNodeId)
        })
        if (
          timerExt &&
          !timed &&
          !timers &&
          number > 10 &&
          anchored(camera) &&
          covers.length === 6 &&
          covers.every((c) => c.pending === 0)
        ) {
          timers = []
        }
      }
      frame = {
        number: ++number,
        now: performance.now(),
        position: camera.position.toArray(),
        fov: camera.fov,
        classes: {},
        skipped: {},
        calls: 0,
        top: null,
      }
      try {
        return render.call(this, scene, camera)
      } finally {
        if (timers && !timed) {
          switchTimer(null)
          timed = true
        }
        if (paced && !gl.isContextLost()) {
          fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0)
          gl.flush()
          issueAt = performance.now()
          pacing.mainFrames++
        }
        if (performance.now() - t >= 640) {
          t = performance.now()
          lastFrame = {
            ...frame,
            context,
            attached: gl.canvas.isConnected,
            returned: t,
            seq,
            tail: [...hist],
            resources: { ...r.info.memory },
            programs: r.info.programs?.length,
          }
          emit('frame', lastFrame)
        }
        frame = null
      }
    }
    emit('renderer', {
      version: gl.getParameter(gl.VERSION),
      timerQuerySupported: !!timerExt,
      size: [r.domElement.width, r.domElement.height],
    })
  })
}
