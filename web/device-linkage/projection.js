// All slots on a board subscribe to the same layout projection. A stalled GPU
// can skip samples of the shared phase without slowing down the other slots.
const projections = new Map()
const tau = 2 * Math.PI
export function joinProjection(url, doc, listener) {
  let page = projections.get(url)
  if (!page) {
    const source = new EventSource(url),
      states = new Map(),
      clocks = new Map(),
      listeners = new Set()
    let raf, frameTime
    function schedule() {
      const needed = !doc.hidden && [...listeners].some((l) => l.active())
      if (!needed && raf !== undefined) {
        cancelAnimationFrame(raf)
        raf = undefined
      }
      if (needed && raf === undefined)
        raf = requestAnimationFrame((now) => {
          raf = undefined
          frameTime = now
          try {
            for (const l of listeners) if (l.active()) l.draw()
          } finally {
            frameTime = undefined
            schedule()
          }
        })
    }
    function phase(id) {
      let clock = clocks.get(id)
      if (!clock) clocks.set(id, (clock = { angle: 0, flash: 0, flow: 0, roleAngles: Object.create(null) }))
      const now = frameTime ?? performance.now(),
        visual = states.get(id)?.visual
      const dt = Math.max(0, Math.min(100, now - (clock.last ?? now))) / 1000
      clock.last = now
      for (const a of states.get(id)?.actions ?? []) {
        if (a.action === 'rotate' && !a.frozen && Number.isFinite(a.value))
          clock.roleAngles[a.role] = ((clock.roleAngles[a.role] ?? 0) + a.value * dt) % tau
      }
      clock.angle = (((clock.angle + (visual?.radPerSec ?? 0) * dt) % tau) + tau) % tau
      const speed = visual?.radPerSec ?? 0
      const rate = Math.min(1.5, 0.3 + Math.log1p(Math.abs(speed)) * 0.16)
      clock.flow = (clock.flow + dt * rate * Math.sign(speed) + 1) % 1
      clock.flash = (clock.flash + dt) % 1
      return { ...clock, dt }
    }
    function receive(type, rows) {
      const changes = new Set(type === 'snapshot' || type === 'error' ? states.keys() : [])
      if (type === 'snapshot' || type === 'error') states.clear()
      for (const row of rows) {
        const id = row.placementId,
          old = states.get(id)
        if (type === 'removed') {
          states.delete(id)
          clocks.delete(id)
        } else states.set(id, row)
        if (
          old?.state !== row.state ||
          JSON.stringify(old?.actions) !== JSON.stringify(row.actions) ||
          JSON.stringify(old?.visual) !== JSON.stringify(row.visual) ||
          type === 'removed'
        )
          changes.add(id)
      }
      for (const id of changes) if (clocks.has(id)) clocks.get(id).last = undefined
      for (const l of listeners) l.update(changes, states)
      schedule()
    }
    for (const type of ['snapshot', 'patch', 'removed'])
      source.addEventListener(type, (event) => receive(type, JSON.parse(event.data).states))
    source.addEventListener('error', () => receive('error', []))
    source.addEventListener('reset', () => {
      for (const l of listeners) l.refresh()
    })
    source.addEventListener('disabled', () => {
      receive('error', [])
      source.close()
      for (const l of listeners) l.refresh()
    })
    function visibility() {
      for (const c of clocks.values()) c.last = undefined
      for (const l of listeners) l.visibility?.(doc.hidden)
      schedule()
    }
    doc.addEventListener('visibilitychange', visibility)
    page = {
      listeners,
      states,
      schedule,
      phase,
      resetClock: visibility,
      close() {
        if (raf !== undefined) cancelAnimationFrame(raf)
        source.close()
        doc.removeEventListener('visibilitychange', visibility)
        projections.delete(url)
      },
    }
    projections.set(url, page)
  }
  page.listeners.add(listener)
  return {
    ...page,
    leave() {
      page.listeners.delete(listener)
      if (!page.listeners.size) page.close()
      else page.schedule()
    },
  }
}
