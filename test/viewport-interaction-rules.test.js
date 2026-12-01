import assert from 'node:assert/strict'
import test from 'node:test'
import {
  computeFocusDistance, computeFocusPosition, defaultViewportInteractionConfig, parseViewportInteractionConfig,
  parseViewportInteractionRevision, pickViewportHit, resolveViewportInteractionConfig,
} from '../dist/viewport-interaction-rules.js'

test('视口交互从干净默认值开始，验证完整配置及参数边界', () => {
  const defaults = defaultViewportInteractionConfig()
  assert.deepEqual(defaults, {
    mode: 'skip', selectionGranularity: 'placement', rules: [], containerOverrides: {},
    focus: { enabled: true, doubleClickMs: 500, sizeFactor: 3, minDistance: 10, maxDistance: 500,
      fallbackDistance: 100, minHeightAbove: 3, transitionMs: 200 },
  })
  assert.deepEqual(parseViewportInteractionConfig(defaults), defaults)
  const boundary = { ...defaults, focus: { ...defaults.focus, maxDistance: 10, doubleClickMs: 1,
    transitionMs: 0, minHeightAbove: 0, sizeFactor: 0.5 } }
  assert.deepEqual(parseViewportInteractionConfig(boundary), boundary)
  assert.equal(parseViewportInteractionRevision(1), 1)
  for (const value of [undefined, 0, -1, 1.2, '1', NaN, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => parseViewportInteractionRevision(value), { status: 400 })
  }
  for (const focus of [null, [], { ...defaults.focus, distance: 100 },
    ...Object.entries({ enabled: 'true', doubleClickMs: 0.1, sizeFactor: Infinity, minDistance: 0,
      maxDistance: 9, fallbackDistance: NaN, minHeightAbove: -1, transitionMs: -1 })
      .map(([key, value]) => ({ ...defaults.focus, [key]: value }))]) {
    assert.throws(() => parseViewportInteractionConfig({ ...defaults, focus }), { status: 400 })
  }
  for (const change of [{ mode: 'pass' }, { selectionGranularity: 'mesh' }, { unexpected: true }, { rules: null },
    { rules: [{ kind: 'instance', id: 1 }] }, { rules: [{ kind: 'model', id: '1' }] }, { rules: [{ kind: 'placement', id: 0 }] },
    { containerOverrides: [] }, { containerOverrides: { ' ': {} } }, { containerOverrides: { one: null } },
    ...[{ focusEnabled: 1 }, { maxDistance: 9 }, { selectionGranularity: 'line' }, { transitionMs: 1 }]
      .map(one => ({ containerOverrides: { one } }))]) {
    assert.throws(() => parseViewportInteractionConfig({ ...defaults, ...change }), { status: 400 })
  }
  const sameRule = { kind: 'model', id: 7 }
  assert.throws(() => parseViewportInteractionConfig({ ...defaults, rules: [sameRule, sameRule] }), { status: 409 })
})

test('容器合并仅覆盖三项可配置参数，缺失容器沿用全局值', () => {
  const global = defaultViewportInteractionConfig()
  const config = parseViewportInteractionConfig({ ...global, containerOverrides: {
    overview: { selectionGranularity: 'tunnel', focusEnabled: false, maxDistance: 20 },
    work: { selectionGranularity: 'segment' },
  } })
  assert.deepEqual(resolveViewportInteractionConfig(config, 'overview'), {
    ...config, selectionGranularity: 'tunnel', focus: { ...global.focus, enabled: false, maxDistance: 20 },
  })
  assert.deepEqual(resolveViewportInteractionConfig(config, 'work'), { ...config, selectionGranularity: 'segment' })
  assert.deepEqual(resolveViewportInteractionConfig(config, 'missing'), config)
  assert.deepEqual(resolveViewportInteractionConfig(config, 'constructor'), config)
  assert.equal(config.focus.maxDistance, 500)
  assert.equal(defaultViewportInteractionConfig().focus.maxDistance, 500)
})

test('拾取按前后顺序忽略装饰命中，并区分 skip 穿透与 block 阻断', () => {
  const front = { placementId: 3, modelId: 4, metaModelId: 5 }
  const back = { placementId: 4, modelId: 5 }
  const decoration = { placementId: 1, modelId: 2, isDecorative: true }
  for (const rule of [{ kind: 'meta-model', id: 5 }, { kind: 'model', id: 4 }, { kind: 'placement', id: 3 }]) {
    const rules = [rule]
    assert.equal(pickViewportHit([decoration, front, back], { mode: 'skip', rules }), back)
    assert.equal(pickViewportHit([decoration, front, back], { mode: 'block', rules }), null)
    assert.equal(pickViewportHit([decoration, front], { mode: 'skip', rules }), null)
    assert.equal(pickViewportHit([decoration, back, front], { mode: 'block', rules }), back)
  }
  const rules = [{ kind: 'placement', id: decoration.placementId }]
  assert.equal(pickViewportHit([decoration, front], { mode: 'block', rules }), front)
  assert.equal(pickViewportHit([decoration], { mode: 'skip', rules: [] }), null)
  assert.equal(pickViewportHit([], { mode: 'block', rules: [] }), null)
})

test('聚焦按半径夹紧距离，异常半径使用兜底，目标近侧按世界 Y 轴抬升', () => {
  const config = defaultViewportInteractionConfig()
  assert.equal(computeFocusDistance(1, config.focus), 10)
  assert.equal(computeFocusDistance(12, config.focus), 36)
  assert.equal(computeFocusDistance(1000, config.focus), 500)
  assert.equal(computeFocusDistance(Number.MAX_VALUE, config.focus), 500)
  for (const radius of [0, -1, NaN, Infinity]) assert.equal(computeFocusDistance(radius, config.focus), 100)
  const effective = resolveViewportInteractionConfig({ ...config, containerOverrides: { work: { maxDistance: 20 } } }, 'work')
  assert.equal(computeFocusDistance(12, effective.focus), 20)

  const target = [5, 2, -1]
  assert.deepEqual(computeFocusPosition([15, 2, -1], target, 6, 3), [11, 5, -1])
  assert.deepEqual(computeFocusPosition([-5, 2, -1], target, 6, 3), [-1, 5, -1])
  assert.deepEqual(computeFocusPosition([8, 6, -1], target, 10, 3), [11, 10, -1])
  assert.deepEqual(computeFocusPosition([8, -2, -1], target, 10, 3), [11, 5, -1])
  assert.deepEqual(computeFocusPosition(target, target, 6, 3), [5, 5, 5])
})
