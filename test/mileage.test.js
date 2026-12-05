import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { runInThisContext } from 'node:vm'
import { parseChainageExpression } from '../dist/chainage.js'
import { formalFocusChannel, interval, lineHref, loadLineSelect, query, station } from '../web/admin-query.js'
import { buildMonomerCatalog, extractSegmentCode, groupSegmentsIntoBlocks } from '../web/monomer-blocks.js'
import {
  buildMileageDiagnostics,
  deriveSegmentMileage,
  parseChainageFromSegmentName,
  parseMileageExpectRevision,
  validateMileageConfigDraft,
  validateMileageConfigWrite,
  MileageValidationError,
} from '../dist/mileage.js'

const calibration = {
  axis: 'z', originAxisValue: 0, originChainage: 6700,
  increasesToward: 'negative', source: 'as-built', revision: 'r1',
}
const segment = (tagId, name, offsetZ) => ({
  tagId, name, length: 10, positioning: { offsetX: 0, offsetY: 0, offsetZ },
})

function assess(segments, options = {}) {
  return buildMileageDiagnostics({
    lineTagId: 9, calibration, thresholds: { mismatchMeters: 1 }, segments, ...options,
  })
}

test('解析区间、跨公里端点和子标签中点', () => {
  assert.deepEqual(parseChainageFromSegmentName('YK7_990-1000'), {
    form: 'range', start: 7990, end: 8000, mid: 7995,
  })
  assert.deepEqual(parseChainageFromSegmentName('拱圈(10m)-ZK6705'), {
    form: 'mid', start: null, end: null, mid: 6705,
  })
  for (const invalid of [null, '', '普通段', 'ZK6_700-690', 'ZK6_700-700']) {
    assert.equal(parseChainageFromSegmentName(invalid), null)
  }
})

test('按轴向与标定原点推导，保留来源与版本', () => {
  const input = { calibration, axisValue: 5, length: 10 }
  assert.deepEqual(deriveSegmentMileage(input), {
    start: 6690, end: 6700, mid: 6695, source: 'as-built', revision: 'r1',
  })
  assert.equal(deriveSegmentMileage({
    ...input, calibration: { ...calibration, originAxisValue: 2, increasesToward: 'positive' },
  }).mid, 6703)
  assert.equal(deriveSegmentMileage({ ...input, length: -1 }), null)
  assert.equal(deriveSegmentMileage({ ...input, axisValue: NaN }), null)
})

test('缺少标定时返回整线诊断，缺少定位时保留段的位置', () => {
  const fact = segment(1, 'ZK6_690-700', 5)
  for (const invalid of [null, { axis: 'z' }]) {
    const result = assess([fact], { calibration: invalid })
    assert.deepEqual(result.ranges, [null])
    assert.deepEqual(result.diagnostics.map(d => [d.code, d.tagId]), [['mileage-source-absent', 9]])
  }
  const result = assess([fact, { ...fact, tagId: 2, positioning: null }, segment(3, 'ZK6_660-670', 35)])
  assert.deepEqual(result.ranges.map(r => r?.mid ?? null), [6695, null, 6665])
  assert.deepEqual(result.diagnostics, [])
})

test('逆向相邻区间计算实际缺口，偏差严格超过阈值才告警', () => {
  const result = assess([
    segment(1, 'ZK6_691-701', 5),
    segment(2, 'ZK6_668-678', 25),
    segment(3, '普通段', 35),
  ])
  assert.deepEqual(result.ranges.map(r => r?.mid ?? null), [6695, 6675, null])
  const [unparsed, gap, mismatch] = result.diagnostics
  assert.deepEqual(result.diagnostics.map(d => d.code), ['mileage-name-unparsed', 'mileage-gap', 'mileage-mismatch'])
  assert.equal(unparsed.tagId, 3)
  assert.deepEqual([gap.tagId, gap.previous, gap.next, gap.gap], [2, 6680, 6690, 10])
  assert.deepEqual([mismatch.tagId, mismatch.expected, mismatch.actual, mismatch.threshold], [2, 6673, 6675, 1])
})

test('相接、重叠、缺口等于容差时均无断链告警', () => {
  const first = segment(1, '段-ZK6695', 5)
  for (const mid of [6705, 6700, 6706]) {
    const next = segment(2, `段-ZK${mid}`, 6700 - mid)
    assert.deepEqual(assess([first, next]).diagnostics, [])
    assert.deepEqual(assess([next, first]).diagnostics, [])
  }
})

test('段长缺失时保持空区间，也不跨过该段计算缺口', () => {
  const missing = { ...segment(2, '段-ZK6685', 15), length: null }
  const result = assess([segment(1, '段-ZK6695', 5), missing, segment(3, '段-ZK6655', 45)])
  assert.deepEqual(result.ranges.map(range => range?.mid ?? null), [6695, null, 6655])
  assert.deepEqual(result.diagnostics, [])
})

test('按配置选择 X、Y、Z 坐标分量', () => {
  const positioning = { offsetX: 1, offsetY: 5, offsetZ: 9 }
  for (const [axis, expected] of [['x', 6699], ['y', 6695], ['z', 6691]]) {
    const fact = { ...segment(1, `段-ZK${expected}`, 0), positioning }
    const result = assess([fact], { calibration: { ...calibration, axis } })
    assert.equal(result.ranges[0].mid, expected)
    assert.deepEqual(result.diagnostics, [])
  }
})

test('标定写入和试算共用字段闭集、有限数和非负容差约束', () => {
  const draft = { calibration, thresholds: { mismatchMeters: 0 } }
  assert.deepEqual(validateMileageConfigDraft(draft), draft)
  assert.deepEqual(validateMileageConfigWrite({ ...draft, expectRevision: 0 }), { ...draft, expectRevision: 0 })
  assert.deepEqual(validateMileageConfigDraft({ ...draft, calibration: null }), { ...draft, calibration: null })
  const invalidDrafts = [
    null, [], {}, { ...draft, extra: 0 }, { ...draft, calibration: {} },
    { ...draft, calibration: { ...calibration, extra: 0 } }, { ...draft, thresholds: { mismatchMeters: 0, extra: 0 } },
    ...Object.keys(calibration).map(key => ({
      ...draft, calibration: Object.fromEntries(Object.entries(calibration).filter(([name]) => name !== key)),
    })),
    ...Object.entries({ axis: 'w', source: 'auto', increasesToward: 1, revision: '  ', originAxisValue: Infinity, originChainage: '3' })
      .map(([key, value]) => ({ ...draft, calibration: { ...calibration, [key]: value } })),
    ...[-1, Infinity, NaN, '0', null, false].map(mismatchMeters => ({ ...draft, thresholds: { mismatchMeters } })),
  ]
  for (const invalid of invalidDrafts) {
    assert.throws(() => validateMileageConfigDraft(invalid), MileageValidationError)
    assert.throws(() => validateMileageConfigWrite({ ...invalid, expectRevision: 0 }), MileageValidationError)
  }
  assert.throws(() => validateMileageConfigDraft({ ...draft, expectRevision: 0 }), MileageValidationError)
  assert.throws(() => validateMileageConfigWrite(draft), MileageValidationError)
  for (const value of [-1, 1.5, '0', false, NaN, Infinity, null, undefined, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => parseMileageExpectRevision(value), MileageValidationError)
    assert.throws(() => validateMileageConfigWrite({ ...draft, expectRevision: value }), MileageValidationError)
  }
})

test('桩号解析兼容左右线前缀与小数米，负数桩号格式化保留负号', () => {
  assert.equal(parseChainageExpression('K6+69'), 6690)
  assert.equal(parseChainageExpression('ZK8+005'), 8005)
  assert.equal(parseChainageExpression('yk8+005.5'), 8005.5)
  assert.equal(parseChainageExpression('8005.25'), 8005.25)
  assert.equal(parseChainageExpression('K6+6900'), null)
  assert.equal(station(8005), 'K8+005')
  assert.equal(station(8005.5), 'K8+005.5')
  assert.equal(station(-50), '-K0+050')
  assert.equal(station(-1050.5), '-K1+050.5')
})

// 极简 DOM 桩：页面脚本只用属性、子节点和事件监听，足以在 Node 里驱动真实交互。
function node() {
  const listeners = new Map()
  let value = ''
  return {
    children: [], dataset: {}, hidden: false, disabled: false, checked: false, open: false, text: '',
    get value() { return value },
    set value(next) { value = String(next) },
    get textContent() { return this.text },
    set textContent(value) { this.text = String(value); this.children = [] },
    get valueAsNumber() { return this.value.trim() === '' ? NaN : Number(this.value) },
    append(...nodes) { this.children.push(...nodes) },
    replaceChildren(...nodes) { this.children = nodes; this.text = '' },
    setAttribute(name, value) { this[name] = String(value) },
    hasAttribute(name) { return Boolean(this[name]) },
    toggleAttribute(name, force) { this[name] = force ?? !this[name] },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener(type, handler) { listeners.set(type, [...listeners.get(type) ?? [], handler]) },
    async fire(type, event = {}) {
      for (const handler of listeners.get(type) ?? []) {
        await handler({ preventDefault() {}, stopImmediatePropagation() {}, ...event })
      }
    },
  }
}

test('标定页改动后未试算时提示先试算，高危改动加重提示，试算成功后撤下且保存不弹确认框', async t => {
  const stored = { lineTagId: 9, source: 'snapshot', revision: 0, editable: true, available: true, updatedAt: '2026-12-05 00:00:00',
    calibration, thresholds: { mismatchMeters: 1 }, snapshotBaseline: { calibration, thresholds: { mismatchMeters: 1 } } }
  const puts = []
  let confirms = 0
  const reply = data => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, json: async () => ({ code: 0, data }) })
  t.mock.method(globalThis, 'fetch', async (url, { method = 'GET', body } = {}) => {
    const path = new URL(url, 'http://localhost').pathname
    if (path.endsWith('/lines')) return reply([{ lineTagId: 9, name: '测试线', status: 'ready' }])
    if (path.endsWith('/linear-spans')) return reply({ ok: true, spans: [], order: [], lengths: {}, conflicts: [], diagnostics: [] })
    if (path.endsWith('/engineering-objects')) return reply([])
    if (path.endsWith('/preview')) return reply({ currentSummary: { status: 'ready' }, draftSummary: { status: 'ready' }, sampleSpans: [],
      diagnosticChanges: { added: [], addedTotal: 0, removed: [], removedTotal: 0 } })
    if (method === 'PUT') puts.push(JSON.parse(body))
    return reply(stored)
  })
  const fields = Object.fromEntries(['axis', 'increasesToward', 'originAxisValue', 'originChainage', 'source', 'revision', 'mismatchMeters']
    .map(name => [name, node()]))
  const select = node()
  const form = Object.assign(node(), { elements: fields, reportValidity: () => true })
  const byId = id => { if (!elements.has(id)) elements.set(id, node()); return elements.get(id) }
  const elements = new Map([['calibration-form', form], ['calibration-line', select]])
  Object.defineProperty(select, 'selectedOptions', { get: () => select.children.filter(option => option.value === select.value) })
  const settle = async () => { for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve)) }
  // 页面脚本与它依赖的 admin-query 都直接读全局的 location、history、document 等，测试期间临时提供。
  const names = ['location', 'history', 'document', 'window', 'confirm', 'Option']
  const previous = names.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)])
  Object.assign(globalThis, {
    location: { origin: 'http://localhost', href: 'http://localhost/twin/mileage-calibration?lineTagId=9', search: '?lineTagId=9' },
    history: { state: null, replaceState() {} }, window: node(), confirm: () => { confirms++; return true },
    document: { getElementById: byId, createElement: node, querySelector: () => null, querySelectorAll: () => [] },
    Option: class { constructor(text, value) { this.textContent = text; this.value = value; this.dataset = {} } },
  })
  t.after(() => { for (const [key, descriptor] of previous) descriptor ? Object.defineProperty(globalThis, key, descriptor) : delete globalThis[key] })
  const source = (await readFile(new URL('../web/mileage-calibration.js', import.meta.url), 'utf8')).replace(/^import .*$/gm, '')
  const start = runInThisContext('(async ({ formalFocusChannel, interval, lineHref, loadLineSelect, query, station, buildMonomerCatalog, createStageFocusBridge, extractSegmentCode, groupSegmentsIntoBlocks }) => {\n' + source + '\n})')
  await start({
    formalFocusChannel, interval, lineHref, loadLineSelect, query, station,
    buildMonomerCatalog, createStageFocusBridge: () => ({ ping() {}, focus() {} }), extractSegmentCode, groupSegmentsIntoBlocks,
  })
  await settle()
  const status = byId('calibration-status')
  const edit = async (name, value) => { fields[name].value = value; await form.fire('input') }
  const plain = '草稿尚未保存。'
  const general = plain + '当前参数已修改，建议先点击「试算预览」核对桩号与诊断变化。'
  const risky = plain + '当前改动涉及标定轴、递增方向或原点，将改变全线桩号推导，建议先点击「试算预览」核对桩号与诊断变化再保存。'
  assert.equal(status.textContent, '')
  await edit('mismatchMeters', '2')
  assert.deepEqual([status.textContent, status.dataset.tone], [general, ''])
  await edit('originChainage', '8105')
  assert.deepEqual([status.textContent, status.dataset.tone], [risky, 'warning'])
  // 改回最近一次试算过的取值不算新改动。
  await edit('mismatchMeters', '1')
  await edit('originChainage', String(calibration.originChainage))
  assert.deepEqual([status.textContent, status.dataset.tone], [plain, ''])
  await edit('originChainage', '8105')
  await byId('preview-calibration').fire('click')
  await settle()
  assert.deepEqual([status.textContent, status.dataset.tone], [plain, ''])
  // 未试算的高危改动照常保存，不弹确认框。
  await edit('originChainage', '8205')
  await form.fire('submit')
  await settle()
  assert.deepEqual(puts, [{ calibration: { ...calibration, originChainage: 8205 }, thresholds: { mismatchMeters: 1 }, expectRevision: 0 }])
  assert.deepEqual([confirms, status.textContent], [0, '标定已保存。'])
  byId('no-calibration').checked = true
  await form.fire('input')
  assert.equal(status.textContent, '已勾选「显式设为无标定」：保存后将清除该线路桩号能力（尚未保存）。')
})
