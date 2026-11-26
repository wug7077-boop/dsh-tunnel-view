export const order = ['old', 'new', 'new', 'old', 'old', 'new']

export function percentile(values, p) {
  if (!values.length || values.some((n) => !Number.isFinite(n))) return null
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]
}

export function inputFrames({ frameTimes, inputTimes }, moved) {
  const dt = []
  if (moved && inputTimes.length >= 2) {
    for (let i = 1; i < frameTimes.length; i++) {
      if (frameTimes[i - 1] >= inputTimes[0] && frameTimes[i] <= inputTimes.at(-1))
        dt.push(frameTimes[i] - frameTimes[i - 1])
    }
  }
  return { count: dt.length, p95Ms: percentile(dt, 0.95), maxMs: dt.length ? Math.max(...dt) : null }
}
export function poseMatches(view, camera) {
  const close = (a, b, epsilon) => a?.length === 3 && b.every((v, i) => Math.abs(v - a[i]) < epsilon)
  if (camera.fov != null && view?.optics?.fov !== camera.fov) return false
  if (!close(view?.position, camera.position, 0.1)) return false
  if (view.target) return close(view.target, camera.target, 0.1)
  // Legacy R3F stores omit the OrbitControls target. Verify the actual optical axis.
  const axis = camera.target.map((v, i) => v - camera.position[i])
  return close(
    view.direction,
    axis.map((v) => v / Math.hypot(...axis)),
    0.001,
  )
}

// Preserve firstDrawMs (mount-relative); load milestones use document timeOrigin.
export function formalCoverage(payload) {
  if (!Array.isArray(payload?.covers) || !Number.isSafeInteger(payload.queued) || payload.queued < 0)
    throw Error('Malformed formal vegetation receipt')
  const drawn = (ms) => Number.isFinite(ms) && ms >= 0
  return payload.covers.map((cover) => {
    const tiers = cover.tiers
    const total = (key) =>
      Array.isArray(tiers) &&
      (tiers.length || cover.slots === 0) &&
      tiers.every((t) => Number.isSafeInteger(t[key]) && t[key] >= 0)
        ? tiers.reduce((sum, t) => sum + t[key], 0)
        : null
    const cards = cover.farCards ?? []
    return {
      mesh: cover.meshNodeId,
      slots: cover.slots,
      near: total('near'),
      far: total('far'),
      pending:
        Number.isSafeInteger(cover.pending) && cover.pending >= 0 ? cover.pending + payload.queued : null,
      errors: Array.isArray(cover.errors) ? cover.errors : ['Missing formal error receipt'],
      firstDrawMs: cover.firstDrawMs,
      nearDrawn: drawn(cover.firstDrawMs?.near) ? 1 : null,
      farDrawn: drawn(cover.firstDrawMs?.far) ? 1 : null,
      quality:
        cards.length && cards.every((c) => c.effective) ? cards.map((c) => c.effective).join(',') : null,
    }
  })
}

export function forestState(rows, expectedMeshes, coverObjects, expectedEmptyMeshes = []) {
  const expected = new Set(expectedMeshes),
    empty = new Set(expectedEmptyMeshes)
  const planted = rows.filter((r) => r.slots > 0)
  const drawn = planted.filter((r) => r.far > 0)
  const covered =
    expected.size >= 2 &&
    rows.length === expected.size &&
    new Set(rows.map((r) => r.mesh)).size === expected.size &&
    coverObjects === expected.size &&
    planted.length >= 2 &&
    rows.every((r) => expected.has(r.mesh) && (empty.has(r.mesh) ? r.slots === 0 : r.slots > 0))
  return {
    covered,
    near: planted.some((r) => expected.has(r.mesh) && r.near > 0 && r.nearDrawn > 0 && !r.errors?.length),
    far:
      covered &&
      rows.every((r) => r.pending === 0 && !r.errors?.length) &&
      planted.every((r) => Boolean(r.quality)) &&
      drawn.length > 0 &&
      drawn.every((r) => r.farDrawn > 0),
  }
}

// Per-camera acceptance. The known empty cover participates in settling, never in the draw quorum.
export function studyReady(rows, state, ring, expectedSlots) {
  if (!state.covered || !rows.every((r) => r.pending === 0 && !r.errors?.length)) return false
  const planted = rows.filter((r) => r.slots > 0)
  if (expectedSlots && !rows.every((r) => r.slots === expectedSlots[r.mesh])) return false
  if (!planted.every((r) => r.quality)) return false
  if (ring === 'near') return state.near
  const far = state.far && planted.every((r) => r.far > 0 && r.farDrawn > 0)
  return ring === 'far' ? far : far && state.near
}

export function stableWindow(previous, signature, ms, ready) {
  if (!ready) return null
  return previous?.signature === signature ? previous : { signature, ms }
}

export function distribution(values) {
  return values.length === 3 && values.every(Number.isFinite)
    ? { median: percentile(values, 0.5), min: Math.min(...values), max: Math.max(...values) }
    : null
}

export function explicitRelease(observation) {
  if (!observation?.before?.length || observation.before.length !== observation.after?.length) return null
  const active = observation.before
    .map((before, i) => ({ before, after: observation.after[i] }))
    .filter(({ before }) => before.attached !== false || !before.lost)
  if (!active.length) return null
  return active.every(({ before, after }) => {
    return (
      before.created > 0 &&
      ((!before.lost && after.lost) || (after.created === after.deleted && after.deleted > before.deleted))
    )
  })
}

export function inputComparison(report) {
  const reasons = []
  if (report.groups.map((g) => g.side).join() !== order.join()) reasons.push('incomplete ABBAAB sequence')
  if (!report.config.old.expectedMeshes.length || !report.config.new.expectedMeshes.length)
    reasons.push('forest disabled or unwitnessed')
  if (report.config.old.inputSha256 !== report.config.new.inputSha256)
    reasons.push('different workload fingerprints')
  for (const side of ['old', 'new']) {
    const pins = report.pins?.[side]
    for (const kind of ['client', 'terrain', 'vegetation']) {
      if (!pins?.before?.[kind]?.sha256 || pins.before[kind].sha256 !== pins.after?.[kind]?.sha256)
        reasons.push(side + ' ' + kind + ' deployment proof missing')
    }
  }
  if (report.pins?.old?.before?.terrain?.sha256 !== report.pins?.new?.before?.terrain?.sha256)
    reasons.push('terrain changed')
  if (
    !report.config.old.sceneFingerprint ||
    report.config.old.sceneFingerprint !== report.config.new.sceneFingerprint
  )
    reasons.push('matching placement and environment fingerprint missing')
  if (
    !report.config.old.opticsFingerprint ||
    report.config.old.opticsFingerprint !== report.config.new.opticsFingerprint
  )
    reasons.push('matching formal projection and image evidence missing')
  const renderers = new Set()
  for (const row of report.groups) {
    const first = row.before
    if (
      !poseMatches(first, report.camera) ||
      first.width !== report.viewport.width ||
      first.height !== report.viewport.height
    )
      reasons.push(row.label + ' camera or size')
    if (!first?.renderer || /swiftshader|llvmpipe/i.test(first.renderer))
      reasons.push(row.label + ' renderer')
    renderers.add(first?.renderer)
    if (
      ![row.cold, row.hot].every(
        (r) =>
          poseMatches(r.firstView, report.camera) &&
          r.firstView?.width === report.viewport.width &&
          r.firstView?.height === report.viewport.height,
      )
    )
      reasons.push(row.label + ' load view mismatch')
    if (
      [row.cold, row.hot].some(
        (load) =>
          load.studyReadyMs == null ||
          (report.config.requiredRing !== 'far' && load.nearMs == null) ||
          (report.config.requiredRing !== 'near' && load.farStableMs == null) ||
          load.failure ||
          load.forestFailure,
      ) ||
      !row.input?.p95Ms ||
      row.failure ||
      row.errors.length ||
      row.httpErrors.length
    )
      reasons.push(row.label + ' incomplete witnesses')
    if (!explicitRelease(row.release)) reasons.push(row.label + ' explicit release missing')
  }
  if (renderers.size !== 1) reasons.push('renderer changed')
  for (const side of ['old', 'new']) if (!report.triple[side]?.ready) reasons.push(side + ' triple')
  const values = report.summary
  const old = values.old.inputP95Ms?.median,
    current = values.new.inputP95Ms?.median
  return { reasons, frameTimeRatio: !reasons.length && old > 0 && current > 0 ? current / old : null }
}
