import { interval, lengthSources, lineHref, loadLineSelect, query, station } from '/twin/admin-assets/query.js'
import { layoutCsv } from '/twin/admin-assets/layout-csv.js'

const exportButton = document.getElementById('export-layout')
const exportAllButton = document.getElementById('export-all')
const select = document.getElementById('layout-line')
const notice = document.getElementById('layout-status')
const summary = document.getElementById('layout-summary')
const bendBox = document.getElementById('bend-config')
const bendText = document.getElementById('bend-config-text')
const conflicts = document.getElementById('layout-conflicts')
const section = document.getElementById('layout-segments')
const list = document.getElementById('ordered-segments')
const segmentFilter = document.getElementById('segment-id-filter')
const sourceFilter = document.getElementById('segment-length-source')
const statusFilter = document.getElementById('segment-status-filter')
const filterSummary = document.getElementById('segment-filter-summary')
let request
let exportLayout
let exportLineName

const orderSourceLabels = { explicit: '显式布局', derived: '推导布局', none: '无生效段序' }
const meters = value => `${value.toFixed(3)} m`

function feedback(message, tone = '') {
  notice.textContent = message
  notice.dataset.tone = tone
}

// 兼容「段 #86001」「#86001」与裸段 ID；桩号补足米位后与列表展示的写法对齐。
function keywordForms(raw) {
  const text = raw.trim().replace(/^段\s*#\s*/, '').replace(/^#\s*/, '').toLowerCase()
  const chainage = text.match(/^(?:[zy])?k?(\d+)\+(\d{1,3})$/)
  return chainage ? [text, `k${chainage[1]}+${chainage[2].padEnd(3, '0')}`] : [text]
}

function renderSummary(data, bend) {
  const order = data.order
  const lengths = order.map(tagId => data.lengths[tagId]?.length)
  const known = lengths.filter(length => length !== undefined)
  const missing = lengths.length - known.length
  const config = bend.code === 0 ? bend.data.config : null
  const bendStatus = bend.code === 503 ? '尚未采集'
    : bend.code !== 0 ? '读取失败'
    : !config ? '未配置'
    : `${config.enabled ? '已启用' : '已停用'}（模式 ${config.mode}）`
  const items = [
    ['段序来源', orderSourceLabels[data.orderSource] ?? data.orderSource],
    ['总段数', String(order.length)],
    ['总长度', known.length === 0 ? '暂无段长' : meters(known.reduce((sum, length) => sum + length, 0))
      + (missing ? `（${missing} 段缺段长）` : '')],
    ['弯曲状态', bendStatus],
  ]
  for (const [term, detail] of items) {
    const group = document.createElement('div')
    const dt = document.createElement('dt')
    const dd = document.createElement('dd')
    dt.textContent = term
    dd.textContent = detail
    group.append(dt, dd)
    summary.append(group)
  }
  summary.hidden = false
  if (config) {
    const params = Object.entries(config.params ?? {})
      .map(([key, value]) => `${key}=${Array.isArray(value) ? `（${value.length} 项）` : JSON.stringify(value)}`)
    bendText.textContent = `模式 ${config.mode} · ${config.enabled ? '已启用' : '已停用'}${params.length ? '：' + params.join('，') : ''}。本页只读，配置由线路数据源维护。`
    bendBox.hidden = false
  }
}

function renderRows(data) {
  const spans = new Map(data.spans.map(span => [span.tagId, span]))
  const orderedIds = data.order
  for (const [index, tagId] of orderedIds.entries()) {
    const row = document.createElement('li')
    const title = document.createElement('strong')
    const tag = document.createElement('span')
    const mileage = document.createElement('span')
    const length = document.createElement('span')
    const linear = document.createElement('span')
    const span = spans.get(tagId)
    const range = span?.mileage
    const info = data.lengths[tagId]
    const name = span?.name ?? `段 #${tagId}`
    const sequence = document.createElement('span')
    sequence.className = 'layout-sequence'
    sequence.textContent = String(index + 1)
    title.append(sequence)
    const link = document.createElement('a')
    link.className = 'layout-segment-link'
    link.dataset.controlKind = 'flat'
    link.href = lineHref(`/twin/line-query?tagId=${tagId}`, data.lineTagId)
    link.textContent = name
    title.append(link)
    tag.className = 'segment-tag'
    tag.textContent = `#${tagId}`
    title.append(tag)
    row.dataset.tagId = String(tagId)
    row.dataset.search = `${name} #${tagId} ${range ? `${station(range.start)} ${station(range.mid)} ${station(range.end)} ${range.start} ${range.mid} ${range.end}` : ''}`.toLowerCase()
    row.dataset.lengthSource = info?.source ?? ''
    row.toggleAttribute('data-missing-length', info == null)
    row.toggleAttribute('data-missing-mileage', range == null)
    mileage.textContent = interval(range)
    length.textContent = info ? `${info.length} m · ${lengthSources[info.source] ?? '来源未记录'}` : '暂无段长'
    linear.textContent = span?.linearStart === null || span?.linearStart === undefined || span.linearEnd === null
      ? '暂无沿线距离'
      : `沿线 ${meters(span.linearStart)} – ${meters(span.linearEnd)}`
    row.append(title, mileage, length, linear)
    list.append(row)
  }
  section.hidden = orderedIds.length === 0
  applyFilters()
  const state = data.diagnostics.find(item => item.code === 'layout-disabled' || item.code === 'layout-absent')?.code
  feedback(orderedIds.length ? `共 ${orderedIds.length} 个段，按生效段序排列。`
    : state === 'layout-disabled' ? '线路的段布局已停用，暂无生效段序。'
    : state === 'layout-absent' ? '线路尚未建立段布局，暂无生效段序。'
    : '暂无生效段序。', orderedIds.length ? '' : 'warning')
}

function updateExport(count, total) {
  const filtering = count !== total
  exportButton.disabled = exportLayout === undefined || count === 0
  exportButton.textContent = filtering ? `导出当前筛选（${count} 条）` : '导出 CSV'
  exportAllButton.hidden = !filtering || exportLayout === undefined
}

function applyFilters() {
  const keywords = keywordForms(segmentFilter.value)
  const source = sourceFilter.value
  const status = statusFilter.value
  let count = 0
  for (const row of list.children) {
    const matchesKeyword = keywords.some(keyword => !keyword || row.dataset.search.includes(keyword))
    const matchesSource = source === 'all' || row.dataset.lengthSource === source
    const matchesStatus = status === 'all' || row.hasAttribute(`data-${status}`)
    row.hidden = !matchesKeyword || !matchesSource || !matchesStatus
    if (!row.hidden) count++
  }
  const total = list.children.length
  filterSummary.textContent = total === 0 ? '' : count === 0
    ? '没有符合筛选条件的线段。'
    : `显示 ${count} / ${total} 个段。`
  updateExport(count, total)
}

segmentFilter.addEventListener('input', applyFilters)
sourceFilter.addEventListener('change', applyFilters)
statusFilter.addEventListener('change', applyFilters)

async function showLayout() {
  request?.abort()
  request = new AbortController()
  const { signal } = request
  const lineTagId = select.value
  exportLayout = exportLineName = undefined
  segmentFilter.value = ''
  sourceFilter.value = statusFilter.value = 'all'
  filterSummary.textContent = ''
  exportButton.disabled = true
  exportButton.textContent = '导出 CSV'
  section.hidden = conflicts.hidden = summary.hidden = bendBox.hidden = exportAllButton.hidden = true
  list.replaceChildren()
  conflicts.replaceChildren()
  summary.replaceChildren()
  feedback('正在读取线路布局…')
  try {
    const [result, bend] = await Promise.all([
      query('linear-spans', { lineTagId }, signal),
      query('linear-bend-config', { lineTagId }, signal).catch(() => ({ code: -1 })),
    ])
    if (signal.aborted) return
    if (result.code !== 0) throw new Error(result.message)
    renderSummary(result.data, bend)
    if (!result.data.ok) {
      feedback('线路布局存在冲突，请核对布局成员。', 'warning')
      for (const conflict of result.data.conflicts) {
        const item = document.createElement('li')
        item.textContent = conflict.message
        conflicts.append(item)
      }
      conflicts.hidden = false
      return
    }
    if (result.data.order.length > 0) {
      exportLayout = result.data
      exportLineName = `${(select.selectedOptions[0]?.dataset.name ?? `line-${lineTagId}`).replace(/[\\/:*?"<>|\s]+/g, '-')}-${lineTagId}`
    }
    renderRows(result.data)
  } catch (error) {
    if (!signal.aborted) feedback(error.message || '线路布局读取失败。', 'danger')
  }
}

function download(csv) {
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }))
  const download = document.createElement('a')
  download.href = url
  download.download = `${exportLineName}-layout.csv`
  download.click()
  setTimeout(() => URL.revokeObjectURL(url), 0)
}

exportButton.addEventListener('click', () => {
  if (!exportLayout) return
  const csv = layoutCsv(exportLayout, { tagIds: [...list.children].filter(row => !row.hidden).map(row => Number(row.dataset.tagId)) })
  if (csv) download(csv)
})

exportAllButton.addEventListener('click', () => {
  const csv = exportLayout && layoutCsv(exportLayout)
  if (csv) download(csv)
})

try {
  if (!await loadLineSelect(select, showLayout)) {
    feedback('没有已接入的线路。', 'warning')
  }
} catch (error) {
  feedback(error.message || '线路目录加载失败。', 'danger')
}
