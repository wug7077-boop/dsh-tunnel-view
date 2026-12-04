import { Box3, Matrix4, Vector3 } from 'three'
import { createAirflowEffect } from './airflow.js'

import { joinProjection } from './projection.js'
const signalParts = /(?:^|_)(Front_Arrow|Front_Cross|Back_Arrow|Back_Cross)(?=$|[^a-z])/i
const visibleParts = {
  green_arrow: ['Front_Arrow', 'Back_Cross'],
  forward: ['Front_Arrow', 'Back_Cross'],
  red_cross: ['Front_Cross', 'Back_Cross'],
  prohibited: ['Front_Cross', 'Back_Cross'],
  reverse: ['Front_Cross', 'Back_Arrow'],
  off: [],
}

function bind(root, binding) {
  if (binding.actionRoles) {
    const parts = new Map()
    const roleFrozen = (role, diagnostics) => Boolean(binding.assetMismatch || diagnostics?.model || diagnostics?.[role])
    for (const role of binding.actionRoles) {
      if (!binding.roles[role]?.length) continue
      parts.set(role, bind(root, {
        ...binding,
        actionRoles: undefined,
        explicitRole: role,
        profileKey: '',
        frozen: roleFrozen(role, binding.diagnostics),
        rule: { ...binding.rule, meshPaths: binding.roles[role] },
      }))
    }
    return {
      get active() {
        for (const part of parts.values()) if (part.active) return true
        return false
      },
      apply(state) { for (const part of parts.values()) part.apply(state) },
      step(phase) { for (const part of parts.values()) part.step(phase) },
      updateDiagnostics(diagnostics) {
        for (const [role, part] of parts) part.setFrozen(roleFrozen(role, diagnostics))
      },
      dispose() { for (const part of parts.values()) part.dispose() },
    }
  }
  const { meshPaths, axis = [0, 0, 1], pivot } = binding.rule
  const rotor = binding.profileKey === 'jet_fan'
  const paths = new Set(meshPaths)
  const frameInverse = root.matrixWorld.clone().invert()
  const bounds = new Box3()
  const targets = []
  root.traverse((mesh) => {
    if (!mesh.isMesh || (paths.size && !paths.has(mesh.userData.meshPath))) return
    const parent = new Matrix4().multiplyMatrices(frameInverse, mesh.parent.matrixWorld)
    const base = mesh.matrix.clone()
    mesh.geometry.computeBoundingBox()
    bounds.union(mesh.geometry.boundingBox.clone().applyMatrix4(parent.clone().multiply(base)))
    const original = mesh.material
    const materials = [].concat(original).map((material) => material.clone())
    mesh.material = Array.isArray(original) ? materials : materials[0]
    const name = mesh.userData.meshPath?.split('/').at(-1) ?? mesh.name
    const mapped = Object.entries(binding.roles ?? {})
      .filter(([, paths]) => paths.includes(mesh.userData.meshPath))
      .map(([role]) => role)
    targets.push({
      mesh,
      base,
      parent,
      inverse: parent.clone().invert(),
      original,
      materials,
      part: mapped[0] ?? name.match(signalParts)?.[1],
      overlap: mapped.length > 1,
      visible: mesh.visible,
      auto: mesh.matrixAutoUpdate,
    })
  })
  const hasParts = targets.some((target) => target.part)
  const complete =
    !binding.frozen &&
    !targets.some((t) => t.overlap) &&
    new Set(targets.map((t) => t.part?.toLowerCase()).filter(Boolean)).size === 4
  const center = pivot ? new Vector3(...pivot) : bounds.getCenter(new Vector3())
  const direction = new Vector3(...axis).normalize()
  const pos = new Matrix4().makeTranslation(center),
    neg = new Matrix4().makeTranslation(center.clone().negate())
  const motion = new Matrix4(),
    rotation = new Matrix4()
  const rotating = targets.filter(({ mesh }) => {
    for (let node = mesh.parent; node !== root; node = node.parent) {
      if (targets.some((target) => target.mesh === node)) return false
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
  let state, speed = 0, highlight = false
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
    get active() {
      if (binding.explicitRole) return !binding.frozen && Boolean(speed || highlight)
      return (
        !binding.frozen &&
        (!hasParts || rotor || complete) &&
        targets.length > 0 &&
        Boolean(state?.visual.radPerSec || state?.visual.blink)
      )
    },
    setFrozen(frozen) {
      if (Boolean(binding.frozen) === frozen) return
      binding = { ...binding, frozen }
      this.apply(state)
    },
    apply(next) {
      state = next
      if (binding.explicitRole) {
        const actions = next?.actions?.filter(a => a.role === binding.explicitRole && !a.frozen && !binding.frozen) ?? []
        speed = actions.find(a => a.action === 'rotate')?.value ?? 0
        const visible = actions.find(a => a.action === 'visibility')
        const fault = actions.find(a => a.action === 'fault_highlight')
        highlight = fault?.value === true
        for (const target of targets) {
          if (visible) target.mesh.visible = Boolean(visible.value)
          if (fault) paint(target, highlight ? 0xff4215 : null)
        }
        return
      }
      airflow?.setSpeed(binding.frozen ? 0 : (next?.visual.radPerSec ?? 0))
      for (const target of targets) {
        const visible = visibleParts[next?.state]
        target.mesh.visible =
          !rotor && target.part
            ? complete && Boolean(visible?.some((role) => role.toLowerCase() === target.part.toLowerCase()))
            : target.visible
        paint(
          target,
          binding.frozen
            ? !hasParts || target.part
              ? 0x666666
              : null
            : !rotor && hasParts
              ? null
              : next?.visual.color,
        )
      }
    },
    step({ angle, flash, flow, roleAngles }) {
      if (!state || binding.frozen) return
      if (binding.explicitRole) {
        angle = roleAngles?.[binding.explicitRole] ?? 0
        if (highlight) for (const target of targets) paint(target, flash < 0.5 ? 0xff4215 : 0x441100)
      } else if (state.visual.blink) {
        for (const target of targets)
          if (!hasParts || target.part) paint(target, flash < 0.5 ? state.visual.color : 0x441100)
      }
      if (rotor || (binding.explicitRole && speed)) {
        motion.copy(pos).multiply(rotation.makeRotationAxis(direction, angle)).multiply(neg)
        for (const { mesh, parent, inverse, base } of rotating) {
          mesh.matrixAutoUpdate = false
          mesh.matrix.copy(inverse).multiply(motion).multiply(parent).multiply(base)
          mesh.matrixWorldNeedsUpdate = true
        }
        airflow?.setPhase(flow)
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
  let core,
    page,
    suspended = false,
    waiting = false,
    dirty = false,
    pending
  const lifetime = new AbortController()
  const roots = new Map(),
    targets = new Map()
  const offline = { state: 'offline', visual: { color: 0x666666, radPerSec: 0, blink: false } }
  const listener = {
    refresh: refreshLayout,
    active: () => !suspended && [...targets.values()].some((target) => target.active),
    draw() {
      dirty = true
      if (waiting || core.canvas.ownerDocument.hidden || suspended || lifetime.signal.aborted) return
      waiting = true
      core.draw()
      if (!waiting || !core.finishDeferredDraw) {
        waiting = false
        return
      }
      const attempt = new AbortController()
      pending = attempt
      const signal = AbortSignal.any([lifetime.signal, attempt.signal, core.signal])
      void core
        .finishDeferredDraw(signal)
        .catch(() => {})
        .finally(() => {
          if (pending === attempt) {
            pending = undefined
            waiting = false
          }
        })
    },
    visibility(hidden) {
      if (hidden || suspended) {
        pending?.abort()
        pending = undefined
        waiting = false
      } else if (dirty && !this.active()) this.draw()
    },
    update(ids, states) {
      let changed = false
      for (const id of ids)
        if (targets.has(id)) {
          targets.get(id).apply(states.get(id) ?? offline)
          changed = true
        }
      if (changed) this.draw()
    },
  }
  return {
    canUpdate(next) {
      return next.streamUrl === config.streamUrl
    },
    update(next, assets) {
      const nextRoots = new Map()
      for (const asset of assets)
        asset.traverse((node) => {
          if (node.userData.dynamicPlacementId) nextRoots.set(node.userData.dynamicPlacementId, node)
        })
      for (const [id, target] of targets) {
        const old = config.bindings.find((b) => b.placementId === id),
          replacement = next.bindings.find((b) => b.placementId === id)
        if (old?.actionRoles && replacement?.actionRoles && nextRoots.get(id) === roots.get(id)) {
          const { diagnostics, frozen, ...geometry } = replacement
          const { diagnostics: oldDiagnostics, frozen: oldFrozen, ...oldGeometry } = old
          if (JSON.stringify(oldGeometry) === JSON.stringify(geometry)) {
            target.updateDiagnostics(diagnostics)
            continue
          }
        }
        if (
          replacement?.frozen &&
          old?.profileKey === 'jet_fan' &&
          !old.actionRoles &&
          !replacement.actionRoles &&
          nextRoots.get(id) === roots.get(id)
        ) {
          target.setFrozen(true)
          continue
        }
        if (nextRoots.get(id) !== roots.get(id) || JSON.stringify(old) !== JSON.stringify(replacement)) {
          target.dispose()
          targets.delete(id)
          roots.delete(id)
        }
      }
      config = next
      for (const asset of assets) this.attach(asset)
    },
    placementIds: new Set(config.bindings.map((row) => row.placementId)),
    attach(asset) {
      asset.updateWorldMatrix(true, true)
      asset.traverse((node) => {
        if (node.userData.dynamicPlacementId) roots.set(node.userData.dynamicPlacementId, node)
      })
      for (const b of config.bindings)
        if (roots.has(b.placementId) && !targets.has(b.placementId)) {
          const root = roots.get(b.placementId)
          const assetKey = root.parent?.userData.assetKey
          const target = bind(root, b.sha256 && assetKey && b.sha256 !== assetKey ? { ...b, frozen: true, assetMismatch: true } : b)
          targets.set(b.placementId, target)
          target.apply(page?.states.get(b.placementId))
        }
      page?.schedule()
    },
    onInit(viewport) {
      core = viewport
      page = joinProjection(config.streamUrl, core.canvas.ownerDocument, listener)
    },
    onContextLost() {
      suspended = true
      page?.resetClock()
    },
    onContextRestored() {
      suspended = false
      page?.resetClock()
    },
    beforeDraw() {
      waiting = false
      dirty = false
      if (!suspended && !core.canvas.ownerDocument.hidden)
        for (const [id, target] of targets) target.step(page.phase(id))
    },
    dispose() {
      lifetime.abort()
      page?.leave()
      for (const target of targets.values()) target.dispose()
      targets.clear()
      roots.clear()
    },
  }
}
