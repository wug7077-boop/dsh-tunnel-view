import { Box3, Matrix4, Vector3 } from 'three'
import { createAirflowEffect } from './airflow.js'

const tau = Math.PI * 2
const signalParts = /(?:^|_)(Front_Arrow|Front_Cross|Back_Arrow|Back_Cross)(?=$|[^a-z])/i
const visibleParts = {
  green_arrow: ['Front_Arrow', 'Back_Cross'], forward: ['Front_Arrow', 'Back_Cross'],
  red_cross: ['Front_Cross', 'Back_Cross'], prohibited: ['Front_Cross', 'Back_Cross'],
  reverse: ['Front_Cross', 'Back_Arrow'], off: [],
}

function bind(root, binding) {
  const { meshPaths, axis = [0, 0, 1], pivot } = binding.rule
  const rotor = binding.profileKey === 'jet_fan'
  const paths = new Set(meshPaths)
  const frameInverse = root.matrixWorld.clone().invert()
  const bounds = new Box3()
  const targets = []
  root.traverse(mesh => {
    if (!mesh.isMesh || paths.size && !paths.has(mesh.userData.meshPath)) return
    const parent = new Matrix4().multiplyMatrices(frameInverse, mesh.parent.matrixWorld)
    const base = mesh.matrix.clone()
    mesh.geometry.computeBoundingBox()
    bounds.union(mesh.geometry.boundingBox.clone().applyMatrix4(parent.clone().multiply(base)))
    const original = mesh.material
    const materials = [].concat(original).map(material => material.clone())
    mesh.material = Array.isArray(original) ? materials : materials[0]
    const name = mesh.userData.meshPath?.split('/').at(-1) ?? mesh.name
    targets.push({ mesh, base, parent, inverse: parent.clone().invert(), original, materials,
      part: name.match(signalParts)?.[1], visible: mesh.visible, auto: mesh.matrixAutoUpdate })
  })
  const hasParts = targets.some(target => target.part)
  const center = pivot ? new Vector3(...pivot) : bounds.getCenter(new Vector3())
  const direction = new Vector3(...axis).normalize()
  const pos = new Matrix4().makeTranslation(center), neg = new Matrix4().makeTranslation(center.clone().negate())
  const motion = new Matrix4(), rotation = new Matrix4()
  const rotating = targets.filter(({ mesh }) => {
    for (let node = mesh.parent; node !== root; node = node.parent) {
      if (targets.some(target => target.mesh === node)) return false
    }
    return true
  })
  let airflow
  if (rotor && targets.length) {
    airflow = createAirflowEffect(root)
    const radius = Math.max(0.01, bounds.getSize(new Vector3()).length() / 3)
    airflow.mesh.position.copy(center)
    airflow.mesh.quaternion.setFromUnitVectors(new Vector3(0, 0, 1), direction)
    airflow.mesh.scale.setScalar(radius)
    airflow.mesh.updateMatrix()
  }
  let state, previousTime, angle = 0, flash = 0
  const paint = (target, color) => {
    const originals = [].concat(target.original)
    target.materials.forEach((material, i) => {
      for (const channel of ['color', 'emissive']) {
        if (color == null) material[channel]?.copy(originals[i][channel])
        else material[channel]?.setHex(color)
      }
    })
  }
  return {
    get active() { return targets.length > 0 && Boolean(state?.visual.radPerSec || state?.visual.blink) },
    apply(next) {
      const wasActive = this.active
      state = next
      if (!wasActive || !this.active) previousTime = undefined
      airflow?.setSpeed(next?.visual.radPerSec ?? 0)
      for (const target of targets) {
        const visible = visibleParts[next?.state]
        target.mesh.visible = visible && target.part ? visible.includes(target.part) : target.visible
        paint(target, hasParts && (!target.part || visible) ? null : next?.visual.color)
      }
    },
    resetClock() { previousTime = undefined },
    step(now) {
      if (!this.active) return
      const dt = Math.min(100, Math.max(0, now - (previousTime ?? now))) / 1000
      previousTime = now
      if (state.visual.blink) {
        flash = (flash + dt) % 1
        for (const target of targets) if (!hasParts || target.part) paint(target, flash < 0.5 ? state.visual.color : 0x441100)
      }
      if (rotor && state.visual.radPerSec) {
        angle = ((angle + state.visual.radPerSec * dt) % tau + tau) % tau
        motion.copy(pos).multiply(rotation.makeRotationAxis(direction, angle)).multiply(neg)
        for (const { mesh, parent, inverse, base } of rotating) {
          mesh.matrixAutoUpdate = false
          mesh.matrix.copy(inverse).multiply(motion).multiply(parent).multiply(base)
          mesh.matrixWorldNeedsUpdate = true
        }
        airflow.advance(dt)
      }
    },
    dispose() {
      airflow?.dispose()
      for (const { mesh, base, original, materials, visible, auto } of targets) {
        mesh.visible = visible
        mesh.matrix.copy(base)
        mesh.matrixWorldNeedsUpdate = true
        mesh.matrixAutoUpdate = auto
        mesh.material = original
        for (const material of materials) material.dispose()
      }
    },
  }
}

export function createModelExtension(config, refreshLayout) {
  let core, source, doc, frame, suspended = false, closed = false
  const roots = new Map(), targets = new Map(), states = new Map()
  function schedule() {
    if (closed || suspended || doc.hidden || ![...targets.values()].some(target => target.active)) {
      if (frame !== undefined) cancelAnimationFrame(frame)
      frame = undefined
      return
    }
    if (frame === undefined) frame = requestAnimationFrame(() => {
      frame = undefined
      core.draw() // beforeDraw only runs after the viewport grants this frame.
      schedule()
    })
  }
  function visibility() {
    for (const target of targets.values()) target.resetClock()
    schedule()
  }
  function close() {
    closed = true
    source?.close()
    doc?.removeEventListener('visibilitychange', visibility)
    if (frame !== undefined) cancelAnimationFrame(frame)
    frame = undefined
    for (const target of targets.values()) target.dispose()
    targets.clear()
    states.clear()
    roots.clear()
  }
  function install(binding) {
    const root = roots.get(binding.placementId)
    if (!root) return
    const target = bind(root, binding)
    targets.set(binding.placementId, target)
    target.apply(states.get(binding.placementId))
  }
  return {
    placementIds: new Set(config.bindings.map(row => row.placementId)),
    attach(asset) {
      asset.updateWorldMatrix(true, true)
      asset.traverse(node => {
        if (node.userData.dynamicPlacementId) roots.set(node.userData.dynamicPlacementId, node)
      })
      for (const binding of config.bindings) if (!targets.has(binding.placementId)) install(binding)
      schedule()
    },
    onInit(viewport) {
      core = viewport
      doc = core.canvas.ownerDocument
      doc.addEventListener('visibilitychange', visibility)
      source = new EventSource(config.streamUrl)
      for (const type of ['snapshot', 'patch']) source.addEventListener(type, event => {
        if (closed) return
        const rows = JSON.parse(event.data).states
        if (type === 'snapshot') states.clear()
        for (const row of rows) states.set(row.placementId, row)
        const ids = type === 'snapshot' ? targets.keys() : rows.map(row => row.placementId)
        let changed = false
        for (const id of ids) if (targets.has(id)) {
          targets.get(id).apply(states.get(id))
          changed = true
        }
        schedule()
        if (changed) core.draw()
      })
      source.addEventListener('error', () => {
        if (closed || !states.size) return
        states.clear()
        for (const target of targets.values()) target.apply({ state: 'offline', visual: { color: 0x666666, radPerSec: 0, blink: false } })
        schedule()
        core.draw()
      })
      source.addEventListener('config', refreshLayout)
      source.addEventListener('disabled', () => { close(); core.draw(); refreshLayout() })
    },
    onContextLost() { suspended = true; visibility() },
    onContextRestored() { suspended = false; visibility() },
    beforeDraw() {
      if (!doc.hidden && !suspended) {
        const now = performance.now()
        for (const target of targets.values()) target.step(now)
      }
    },
    dispose: close,
  }
}
