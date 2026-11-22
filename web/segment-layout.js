import { interval, lengthSources, query, statusLabels } from '/twin/admin-assets/query.js'

const select = document.getElementById('layout-line')
const notice = document.getElementById('layout-status')
const conflicts = document.getElementById('layout-conflicts')
const section = document.getElementById('layout-segments')
const list = document.getElementById('ordered-segments')
let request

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
    title.textContent = `${index + 1}. 段 #${tagId}`
    mileage.textContent = interval(spans.get(tagId)?.mileage)
    length.textContent = info ? `${info.length} m · ${lengthSources[info.source] ?? '来源未记录'}` : '暂无段长'
    row.append(title, mileage, length)
    list.append(row)
  }
  section.hidden = orderedIds.length === 0
  feedback(data.order.length ? `共 ${data.order.length} 个段，按生效段序排列。` : '暂无生效段序。', data.order.length ? '' : 'warning')
}

async function showLayout() {
  request?.abort()
  request = new AbortController()
  const { signal } = request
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
  } catch (error) {
    if (!signal.aborted) feedback(error.message || '线路布局读取失败。', 'danger')
  }
}

select.addEventListener('change', showLayout)
try {
  const result = await query('lines')
  if (result.code !== 0) throw new Error(result.message)
  select.replaceChildren(...result.data.map(line =>
    new Option(`${line.name} · ${statusLabels[line.status] ?? '状态未知'}`, String(line.lineTagId)),
  ))
  if (select.options.length) {
    select.disabled = false
    await showLayout()
  } else {
    feedback('没有已接入的线路。', 'warning')
  }
} catch (error) {
  feedback(error.message || '线路目录加载失败。', 'danger')
}
