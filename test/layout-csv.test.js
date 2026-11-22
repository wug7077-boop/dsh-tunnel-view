import assert from 'node:assert/strict'
import { test } from 'node:test'
import { layoutCsv } from '../web/layout-csv.js'

test('按生效段序导出并区分零值与缺失值', () => {
  const data = {
    ok: true,
    order: [9, 2],
    lengths: { 2: { length: 0, source: 'override' } },
    spans: [
      { tagId: 2, mileage: { start: 0, mid: 0, end: 1 } },
      { tagId: 9, mileage: null },
    ],
  }
  assert.deepEqual(layoutCsv(data).split('\r\n'), [
    '\uFEFF段序,段ID,段长(米),段长来源,起点桩号(米),中点桩号(米),终点桩号(米)',
    '1,9,,,,,',
    '2,2,0,override,0,0,1',
    '',
  ])
  assert.equal(layoutCsv({ ...data, order: [] }), null)
  assert.equal(layoutCsv({ ...data, ok: false }), null)
})
