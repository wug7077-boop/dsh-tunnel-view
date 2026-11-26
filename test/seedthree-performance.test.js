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
} from '../scripts/verify-seedthree-performance-summary.mjs'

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
  const { formalCoverage } = await import('../scripts/verify-seedthree-performance-summary.mjs')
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
  covers[0].firstDrawMs = { near: null, far: null }
  assert.equal(state(0).far, false)
  assert.equal(formalCoverage({ covers, queued: 0 })[0].nearDrawn, 0)
})
