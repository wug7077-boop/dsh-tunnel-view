import { interval, lengthSources, lineHref, loadLineSelect, query } from '/twin/admin-assets/query.js'
import { layoutCsv } from '/twin/admin-assets/layout-csv.js'

const exportButton = document.getElementById('export-layout')
const select = document.getElementById('layout-line')
const notice = document.getElementById('layout-status')
const conflicts = document.getElementById('layout-conflicts')
const section = document.getElementById('layout-segments')
const list = document.getElementById('ordered-segments')
const segmentFilter = document.getElementById('segment-id-filter')
const statusFilter = document.getElementById('segment-status-filter')
const filterSummary = document.getElementById('segment-filter-summary')
let request
let exportLayout

function feedback(message, tone = '') {
  notice.textContent = message
  notice.dataset.tone = tone
}

function renderRows(data) {
  const spans = new Map(data.spans.map(span => [span.tagId, span]))
  const orderedIds = data.order
  for (const [index, tagId] of orderedIds.entries()) {
    const row = document.createElement('li')
    const title = document.createElement('strong')
    const mileage = document.createElement('span')
    const length = document.createElement('span')
    const info = data.lengths[tagId]
    const sequence = document.createElement('span')
    sequence.className = 'layout-sequence'
    sequence.textContent = String(index + 1)
    title.append(sequence)
    const link = document.createElement('a')
    link.className = 'layout-segment-link'
    link.dataset.controlKind = 'flat'
    link.href = lineHref(`/twin/line-query?tagId=${tagId}`, data.lineTagId)
    link.textContent = `段 #${tagId}`
    title.append(link)
    const range = spans.get(tagId)?.mileage
    row.dataset.tagId = String(tagId)
    row.toggleAttribute('data-missing-length', info == null)
    row.toggleAttribute('data-missing-mileage', range == null)
    mileage.textContent = interval(range)
    length.textContent = info ? `${info.length} m · ${lengthSources[info.source] ?? '来源未记录'}` : '暂无段长'
    row.append(title, mileage, length)
    list.append(row)
  }
  section.hidden = orderedIds.length === 0
  applyFilters()
  feedback(data.order.length ? `共 ${data.order.length} 个段，按生效段序排列。` : '暂无生效段序。', data.order.length ? '' : 'warning')
}

function applyFilters() {
  const id = segmentFilter.value.trim()
  const status = statusFilter.value
  let count = 0
  for (const row of list.children) {
    const matchesId = row.dataset.tagId.includes(id)
    const matchesStatus = status === 'all' || row.hasAttribute(`data-${status}`)
    row.hidden = !matchesId || !matchesStatus
    if (!row.hidden) count++
  }
  filterSummary.textContent = count === 0
    ? '没有符合筛选条件的线段。'
    : `显示 ${count} / ${list.children.length} 个段。`
}

segmentFilter.addEventListener('input', applyFilters)
statusFilter.addEventListener('change', applyFilters)

async function showLayout() {
  request?.abort()
  request = new AbortController()
  const { signal } = request
  exportLayout = null
  segmentFilter.value = ''
  statusFilter.value = 'all'
  filterSummary.textContent = ''
  exportButton.disabled = true
  section.hidden = conflicts.hidden = true
  list.replaceChildren()
  conflicts.replaceChildren()
  feedback('正在读取线路布局…')
  try {
    const result = await query('linear-spans', { lineTagId: select.value }, signal)
    if (signal.aborted) return
    if (result.code !== 0) throw new Error(result.message)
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
    renderRows(result.data)
    if (result.data.order.length > 0) {
      exportLayout = result.data
      exportButton.disabled = false
    }
  } catch (error) {
    if (!signal.aborted) feedback(error.message || '线路布局读取失败。', 'danger')
  }
}

exportButton.addEventListener('click', () => {
  if (!exportLayout) return
  const csv = layoutCsv(exportLayout)
  if (csv === null) return
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }))
  const download = document.createElement('a')
  download.href = url
  download.download = `line-${exportLayout.lineTagId}-layout.csv`
  download.click()
  setTimeout(() => URL.revokeObjectURL(url), 0)
})

try {
  if (!await loadLineSelect(select, showLayout)) {
    feedback('没有已接入的线路。', 'warning')
  }
} catch (error) {
  feedback(error.message || '线路目录加载失败。', 'danger')
}
