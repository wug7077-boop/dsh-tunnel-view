import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  distribution,
  explicitRelease,
  forestState,
  inputComparison,
  inputFrames,
  order,
  percentile,
  poseMatches,
  studyReady,
  stableWindow,
} from '../scripts/verify/verify-seedthree-performance-summary.mjs'

test('old alternating schedule, nearest indexed percentile, no dropping outliers or missing group', () => {
  assert.equal(order.join(','), 'old,new,new,old,old,new')
  assert.equal(percentile([...Array(20).fill(10), 900], 0.95), 10)
  assert.deepEqual(distribution([900, 15, 14]), { median: 15, min: 14, max: 900 })
  assert.equal(distribution([0, null, 10]), null)
  assert.equal(distribution([5, 6]), null)
})

test('only full frame intervals during trusted input count and motion needs a witness', () => {
  const sample = { frameTimes: [0, 10, 20, 34, 300, 999], inputTimes: [9, 100, 310] }
  assert.deepEqual(inputFrames(sample, true), { count: 3, p95Ms: 266, maxMs: 266 })
  assert.equal(inputFrames(sample, false).p95Ms, null)
  assert.equal(inputFrames({ ...sample, inputTimes: [] }, true).p95Ms, null)
})

test('preset position and target or actual optical axis must match', () => {
  const camera = { position: [0, 2, 0], target: [0, 5, 0] }
  assert.ok(poseMatches({ position: camera.position, direction: [0, 1, 0] }, camera))
  assert.ok(!poseMatches({ position: camera.position, target: [0, 0, 0] }, camera))
  assert.ok(!poseMatches(null, camera))
})

test('near and far milestones require real multi-mesh draw and resolved far assets', () => {
  const row = {
    slots: 8,
    built: 1,
    pending: 0,
    near: 2,
    far: 3,
    nearDrawn: 4,
    farDrawn: 8,
    quality: 'balanced',
  }
  const rows = ['a', 'b'].map((mesh) => ({ ...row, mesh }))
  assert.deepEqual(forestState(rows, ['a', 'b'], 2), { covered: true, near: true, far: true })
  assert.ok(!forestState(rows, ['a', 'c'], 2).covered)
  assert.ok(!forestState(rows, ['a', 'b'], 1).covered)
  assert.ok(
    !forestState(
      rows.map((r) => ({ ...r, quality: null })),
      ['a', 'b'],
      2,
    ).far,
  )
  assert.ok(
    !forestState(
      rows.map((r) => ({ ...r, nearDrawn: 0 })),
      ['a', 'b'],
      2,
    ).near,
  )
  assert.ok(!forestState([], [], 0).far)
})

test('release requires original contexts and explicit destruction or positive context loss', () => {
  const before = [{ created: 11, deleted: 2 }]
  assert.equal(explicitRelease({ before, after: [{ created: 11, deleted: 10, lost: false }] }), false)
  assert.equal(explicitRelease({ before, after: [] }), null)
  assert.equal(explicitRelease({ before, after: [{ created: 11, deleted: 11, lost: false }] }), true)
  assert.equal(explicitRelease({ before, after: [{ created: 11, deleted: 10, lost: true }] }), true)
  const alreadyLost = { created: 11, deleted: 2, lost: true }
  assert.equal(explicitRelease({ before: [{ ...alreadyLost, attached: true }], after: [alreadyLost] }), false)
  assert.equal(explicitRelease({ before: [{ ...alreadyLost, attached: false }], after: [alreadyLost] }), null)
})

test('missing run never yields an input comparison', () => {
  const side = { expectedMeshes: [], inputSha256: 'disabled' }
  const summary = { inputP95Ms: { median: 12 } }
  const result = inputComparison({
    groups: [],
    triple: {},
    config: { old: side, new: side },
    summary: { old: summary, new: summary },
  })
  assert.equal(result.frameTimeRatio, null)
  assert.ok(result.reasons.includes('incomplete ABBAAB sequence'))
})

test('formal receipt distinguishes a drawn frame at zero from null, queued work and confirmed empty seam', async () => {
  const { formalCoverage } = await import('../scripts/verify/verify-seedthree-performance-summary.mjs')
  const planted = {
    slots: 100,
    tiers: [{ near: 3, far: 5 }],
    pending: 0,
    farCards: [{ effective: 'low' }],
    errors: [],
    firstDrawMs: { near: 0, far: 40 },
  }
  const covers = [
    { ...planted, meshNodeId: 1 },
    { ...planted, meshNodeId: 2 },
    {
      ...planted,
      meshNodeId: 1718181,
      slots: 0,
      tiers: [],
      farCards: [],
      firstDrawMs: { near: null, far: null },
    },
  ]
  const state = (queued) => forestState(formalCoverage({ covers, queued }), [1, 2, 1718181], 3, [1718181])
  assert.deepEqual(state(0), { covered: true, near: true, far: true })
  assert.equal(state(1).far, false)
  const missingTier = formalCoverage({ covers: [{ ...planted, tiers: null }], queued: 0 })[0]
  assert.equal(missingTier.near, null)
  assert.equal(missingTier.far, null)
  covers[0].firstDrawMs = { near: null, far: null }
  assert.equal(state(0).far, false)
  assert.equal(formalCoverage({ covers, queued: 0 })[0].nearDrawn, null)
})

test('the bridge needs all nonempty far draws, the near view needs a drawn near tree and every cover settled', () => {
  const row = { slots: 48, near: 0, far: 48, nearDrawn: null, farDrawn: 1, pending: 0, quality: 'balanced' }
  const rows = [
    { ...row, mesh: 1 },
    { ...row, mesh: 2 },
    { ...row, mesh: 3, slots: 0, far: 0, quality: null, farDrawn: null },
  ]
  const run = (ring, counts) => studyReady(rows, forestState(rows, [1, 2, 3], 3, [3]), ring, counts)
  assert.equal(run('far'), true)
  assert.equal(run('near'), false)
  rows[0] = { ...rows[0], near: 48, nearDrawn: 1, far: 0, farDrawn: null }
  assert.equal(run('near', { 1: 48, 2: 48, 3: 0 }), true)
  assert.equal(run('near', { 1: 47, 2: 48, 3: 0 }), false)
  assert.equal(run('far'), false)
  rows[2].pending = null
  assert.equal(run('near'), false)
  rows[2].pending = 0
  rows[1].errors = ['asset missing']
  assert.equal(run('near'), false)
})

test('a pending cover resets the stability clock even when tier counts never change', () => {
  const a = stableWindow(null, 'same tiers', 10000, true)
  assert.equal(stableWindow(a, 'same tiers', 11000, true), a)
  const missing = stableWindow(a, 'same tiers', 12000, false)
  assert.equal(missing, null)
  assert.equal(stableWindow(missing, 'same tiers', 14000, true).ms, 14000)
  assert.equal(stableWindow(a, 'changed tiers', 15000, true).ms, 15000)
})

test('camera acceptance reads the live vertical FOV as well as pose', () => {
  const camera = { position: [0, 0, 5], target: [0, 0, 0], fov: 45 }
  const view = { position: camera.position, target: camera.target }
  assert.equal(poseMatches(view, camera), false)
  assert.equal(poseMatches({ ...view, optics: { fov: 46 } }, camera), false)
  assert.equal(poseMatches({ ...view, optics: { fov: 45 } }, camera), true)
})

test('matched overview removes exactly the approved model/placement pairs and only their exclusive assets', async () => {
  const { matchedPlacementManifest } = await import('../scripts/verify/verify-seedthree-performance-match.mjs')
  const ids = [
    [1001874, 1001871],
    [1001875, 1001871],
    [1001879, 1001876],
    [1001884, 1001881],
    [1001885, 1001881],
    [1001889, 1001886],
  ]
  const rows = Array.from({ length: 3669 }, (_, i) => ({ placementId: i, assetKey: 'kept' }))
  rows.push(
    ...ids.map(([placementId, modelId], i) => ({
      placementId,
      modelId,
      versionId: modelId + 1,
      assetKey: i ? 'kept' : 'only',
    })),
  )
  const spec = {
    slots: [{ baseline: { container: { id: 'scene-s0' } }, geometries: rows }],
    assets: { kept: { url: '/shared' }, only: { url: '/exclusive' } },
  }
  const plan = matchedPlacementManifest(spec)
  assert.deepEqual(plan.exclusivePaths, ['/exclusive'])
  assert.deepEqual(plan.sharedPaths, ['/shared'])
  assert.equal(spec.slots[0].geometries.length, 3675)
  assert.notEqual(plan.before, plan.after)
  rows.at(-1).modelId = 999
  assert.throws(() => matchedPlacementManifest(spec), /approved/)
})

test('legacy cross-check requires every member to match the observed identity and position', async () => {
  const { matchedPlacementManifest } = await import('../scripts/verify/verify-seedthree-performance-match.mjs')
  const regular = Array.from({ length: 3667 }, (_, i) => ({
    modelId: i + 20,
    tagId: i + 10,
    position: [i, 0, 0],
    assetKey: 'a',
  }))
  // 正式目录按旧运行时定位所用的最具体标签记录两座桥，与旧运行时的观察值逐项相同。
  const bridges = [
    { modelId: 9770, versionId: 9780, tagId: 14260, position: [-30.125, 105, 320], assetKey: 'a' },
    { modelId: 9773, versionId: 9783, tagId: 14261, position: [30.125, 105, 320], assetKey: 'a' },
  ]
  const extra = [
    [1001874, 1001871],
    [1001875, 1001871],
    [1001879, 1001876],
    [1001884, 1001881],
    [1001885, 1001881],
    [1001889, 1001886],
  ].map(([placementId, modelId]) => ({ placementId, modelId, versionId: modelId + 1, assetKey: 'a' }))
  const spec = {
    slots: [{ baseline: { container: { id: 'scene-s0' } }, geometries: [...regular, ...bridges, ...extra] }],
    assets: { a: { url: '/shared' } },
  }
  const old = [
    ...regular.map((r) => [r.modelId + ':' + r.tagId, r.position]),
    ['9770:14260', [-30.125, 105, 320]],
    ['9773:14261', [30.125, 105, 320]],
  ]
  const primary = matchedPlacementManifest(spec)
  const cross = matchedPlacementManifest(spec, old)
  assert.equal(cross.before, primary.before)
  assert.equal(cross.after, primary.after)
  const moved = [...old]
  moved[0] = [moved[0][0], [12, 0, 0]]
  assert.throws(() => matchedPlacementManifest(spec, moved), /Legacy position differs: 20\b/)
  // 目录退回两座桥共用父标签的位置时，交叉核验必须报出这座桥。
  spec.slots[0].geometries[3667] = { ...bridges[0], tagId: 14259, position: [0, 105, 120] }
  assert.throws(() => matchedPlacementManifest(spec, old), /Legacy position differs: 9770\b/)
})
