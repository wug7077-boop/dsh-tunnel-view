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
    const tiers = cover.tiers ?? []
    const total = (key) => tiers.reduce((sum, t) => sum + t[key], 0)
    const cards = cover.farCards ?? []
    return {
      mesh: cover.meshNodeId,
      slots: cover.slots,
      near: total('near'),
      far: total('far'),
      pending: Number.isSafeInteger(cover.pending) ? cover.pending + payload.queued : null,
      errors: cover.errors,
      firstDrawMs: cover.firstDrawMs,
      nearDrawn: drawn(cover.firstDrawMs?.near) ? 1 : 0,
      farDrawn: drawn(cover.firstDrawMs?.far) ? 1 : 0,
      quality:
        cards.length && cards.every((c) => c.effective) ? cards.map((c) => c.effective).join(',') : null,
    }
  })
}

export function forestState(rows, expectedMeshes, coverObjects, expectedEmptyMeshes = []) {
  const expected = new Set(expectedMeshes),
    empty = new Set(expectedEmptyMeshes)
  const planted = rows.filter((r) => r.slots > 0)
  const drawn = rows.filter((r) => r.far > 0)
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

export function distribution(values) {
  return values.length === 3 && values.every(Number.isFinite)
    ? { median: percentile(values, 0.5), min: Math.min(...values), max: Math.max(...values) }
    : null
}

export function explicitRelease(observation) {
  if (!observation?.before?.length || observation.before.length !== observation.after?.length) return null
  return observation.before.every((before, i) => {
    const after = observation.after[i]
    return (
      before.created > 0 &&
      (after.lost || (after.created === after.deleted && after.deleted > before.deleted))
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
      !row.cold.nearMs ||
      !row.cold.farStableMs ||
      !row.hot.farStableMs ||
      !row.hot.nearMs ||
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
