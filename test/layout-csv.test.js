import assert from 'node:assert/strict'
import { test } from 'node:test'
import { layoutCsv } from '../web/layout-csv.js'

const data = {
  ok: true,
  lineTagId: 6035,
  order: [9, 2, 5],
  lengths: {
    2: { length: 0, source: 'override' },
    9: { length: 12.5, source: 'spacing' },
  },
  spans: [
    { tagId: 2, name: '段,二"号', linearStart: 0, linearEnd: 0, mileage: { start: 0, mid: 0, end: 1 } },
    { tagId: 9, name: '两\n行段', linearStart: 0, linearEnd: 12.5, mileage: { start: 8005, mid: 8010, end: 8015 } },
    { tagId: 5, linearStart: 12.5, linearEnd: null, mileage: null },
  ],
}

test('按生效段序导出段名、格式化桩号、沿线距离与中文段长来源，缺名回退段 ID', () => {
  assert.deepEqual(layoutCsv(data).split('\r\n'), [
    '﻿段序,段名,段ID,段长(米),段长来源,起点桩号,中点桩号,终点桩号,沿线起点(米),沿线终点(米)',
    '1,"两\n行段",9,12.5,相邻段距,K8+005,K8+010,K8+015,0.000,12.500',
    '2,"段,二""号",2,0,人工设置,K0+000,K0+000,K0+001,0.000,0.000',
    '3,段 #5,5,,,,,,12.500,',
    '',
  ])
})

test('按 RFC 4180 转义逗号、引号与换行', () => {
  const csv = layoutCsv({ ...data, order: [9], lengths: {},
    spans: [{ tagId: 9, name: 'a,"b"\r\nc', linearStart: null, linearEnd: null, mileage: null }] })
  const cells = csv.slice(1).split('\r\n')
  assert.equal(cells[0], '段序,段名,段ID,段长(米),段长来源,起点桩号,中点桩号,终点桩号,沿线起点(米),沿线终点(米)')
  assert.equal(cells[1], '1,"a,""b""')
  assert.equal(cells[2], 'c",9,,,,,,,')
})

test('只导出指定段时段序沿用全线编号，无行时返回 null', () => {
  assert.deepEqual(layoutCsv(data, { tagIds: [2] }).split('\r\n'), [
    '﻿段序,段名,段ID,段长(米),段长来源,起点桩号,中点桩号,终点桩号,沿线起点(米),沿线终点(米)',
    '2,"段,二""号",2,0,人工设置,K0+000,K0+000,K0+001,0.000,0.000',
    '',
  ])
  assert.equal(layoutCsv(data, { tagIds: [404] }), null)
  assert.equal(layoutCsv({ ...data, order: [] }), null)
  assert.equal(layoutCsv({ ...data, ok: false }), null)
})
