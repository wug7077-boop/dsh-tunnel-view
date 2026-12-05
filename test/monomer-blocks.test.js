import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  buildDeepLinkUrl,
  buildMonomerCatalog,
  extractSegmentCode,
  formatIntervalCompact,
  formatRangeCode,
  groupSegmentsIntoBlocks,
  parseChainageText,
} from '../web/monomer-blocks.js'

test('固定 100 m 切分百米大段，末节不足 100 m 按实际剩余长度，全部使用纯工程编码无中文', () => {
  const spans = Array.from({ length: 12 }, (_, idx) => {
    const start = 8010 + idx * 10
    const end = start + 10
    return {
      tagId: 86001 + idx,
      name: `田东右线 YK8_${String(start - 8000).padStart(3, '0')}-${String(end - 8000).padStart(3, '0')} 拱圈段`,
      linearStart: idx * 10,
      linearEnd: (idx + 1) * 10,
      mileage: { start, end, mid: start + 5, source: 'surveyed', revision: 'r1' },
    }
  })
  const lengths = Object.fromEntries(spans.map(s => [s.tagId, { length: 10, source: 'override' }]))
  const diagnostics = [{ code: 'mileage-mismatch', tagId: 86003, message: '存在偏差' }]

  const blocks = groupSegmentsIntoBlocks(spans, {
    blockMeters: 100,
    lineTagId: 6035,
    lineName: '田东隧道右线',
    lengths,
    diagnostics,
  })

  assert.equal(blocks.length, 2)
  assert.equal(blocks[0].seq, 1)
  assert.equal(blocks[0].name, 'YK8_010-110')
  assert.equal(blocks[0].length, 100)
  assert.equal(blocks[0].subCount, 10)
  assert.equal(blocks[0].warningCount, 1)
  assert.equal(blocks[0].status, 'warning')
  assert.equal(blocks[0].segments[0].codeName, 'YK8_010-020')
  assert.equal(blocks[0].segments[0].seq, '1.1')
  assert.equal(blocks[0].segments[9].codeName, 'YK8_100-110')
  assert.equal(blocks[0].segments[9].seq, '1.10')

  assert.equal(blocks[1].seq, 2)
  assert.equal(blocks[1].name, 'YK8_110-130')
  assert.equal(blocks[1].length, 20)
  assert.equal(blocks[1].subCount, 2)
  assert.equal(blocks[1].warningCount, 0)
  assert.equal(blocks[1].status, 'ok')
  assert.equal(blocks[1].segments[1].codeName, 'YK8_120-130')

  for (const blk of blocks) {
    assert.doesNotMatch(blk.name, /[\u4e00-\u9fff]/, `大段名不应含中文：${blk.name}`)
    for (const seg of blk.segments) {
      assert.doesNotMatch(seg.codeName, /[\u4e00-\u9fff]/, `子段名不应含中文：${seg.codeName}`)
    }
  }
})

test('extractSegmentCode 与 formatRangeCode 剥离中文并支持跨公里区间编码', () => {
  assert.equal(extractSegmentCode('YK8_010-020 隧道衬砌段', null, 'YK'), 'YK8_010-020')
  assert.equal(extractSegmentCode('左线 ZK6_690-700 洞口', null, 'ZK'), 'ZK6_690-700')
  assert.equal(
    extractSegmentCode('纯中文段名', { tagId: 9, mileage: { start: 7910, end: 8010 } }, 'YK'),
    'YK7_910-8_010',
  )
  assert.equal(formatRangeCode('YK', 7910, 8010), 'YK7_910-8_010')
  assert.equal(formatIntervalCompact(7910, 8010), 'K7+910–K8+010')
})

test('buildMonomerCatalog 仅展示已配置线路的单体，忽略未配置线路的恩上大桥并支持离线降级', () => {
  const lines = [
    { lineTagId: 6035, name: '田东隧道右线', status: 'ready' },
    { lineTagId: 7035, name: '田东隧道左线', status: 'ready' },
  ]
  const roots = [
    { ref: { kind: 'tunnel', id: 2 }, name: '田东隧道' },
    { ref: { kind: 'tunnel', id: 3 }, name: '恩上大桥' },
  ]
  const membersByRoot = new Map([
    // 故意反序返回成员，校验仍按 /twin/api/lines 顺序稳定排列
    [2, [
      { ref: { kind: 'line', id: 7035 }, name: '左线' },
      { ref: { kind: 'line', id: 6035 }, name: '右线' },
    ]],
    [3, []],
  ])

  const configured = buildMonomerCatalog({ lines, roots, membersByRoot })
  assert.equal(configured.length, 1)
  assert.equal(configured[0].name, '田东隧道')
  assert.equal(configured[0].hasEngineeringObject, true)
  assert.deepEqual(configured[0].lines.map(l => [l.lineTagId, l.name, l.hasEngineeringObject]), [
    [6035, '右线', true],
    [7035, '左线', true],
  ])

  // 资产插件离线或尚未导入空间时，降级展示已加载线路，不发资产对象请求。
  const offline = buildMonomerCatalog({ lines, roots: null, membersByRoot: new Map() })
  assert.equal(offline.length, 1)
  assert.equal(offline[0].name, '已接入线路')
  assert.equal(offline[0].hasEngineeringObject, false)
  assert.deepEqual(offline[0].lines.map(l => l.hasEngineeringObject), [false, false])
})

test('parseChainageText 与 buildDeepLinkUrl 对齐桩号语法与四级大屏深链参数', () => {
  assert.equal(parseChainageText('K8+005'), 8005)
  assert.equal(parseChainageText('ZK6+69'), 6690)
  assert.equal(parseChainageText('6+69'), 6690)
  assert.equal(parseChainageText('YK8+010.5'), 8010.5)
  assert.equal(parseChainageText('8005'), 8005)
  assert.equal(parseChainageText('#86002'), null)
  assert.equal(parseChainageText('YK8_010-020'), null)

  assert.equal(
    buildDeepLinkUrl('/twin/scene-overview', { object: { kind: 'tunnel', id: 2 } }),
    '/twin/scene-overview?focusObject=tunnel%3A2',
  )
  assert.equal(
    buildDeepLinkUrl('/twin/scene-triple', { segmentIds: [86001, 86002] }),
    '/twin/scene-triple?focusSegments=86001%2C86002',
  )
})
