import { interval, lengthSources, loadLineSelect, query, station } from '/twin/admin-assets/query.js'

const byId = id => document.getElementById(id)
const lineSelect = byId('line')
const chainageInput = byId('chainage')
const searchButton = byId('search')
const notice = byId('notice')
const hitsList = byId('hits')
const diagram = byId('hits-diagram')
const table = byId('hits-table')
const emptyHits = byId('empty-hits')
const detail = byId('detail')
const detailStatus = byId('detail-status')
const fields = byId('segment-fields')
const initialParams = new URLSearchParams(location.search)
let searchRequest
let detailRequest

function feedback(message, tone = '') {
  notice.textContent = message
  notice.dataset.tone = tone
}

function updateDetailLink(tagId) {
  const url = new URL(location.href)
  if (tagId === undefined) url.searchParams.delete('tagId')
  else url.searchParams.set('tagId', tagId)
  if (url.href !== location.href) history.replaceState(history.state, '', url)
}

function clearDetail() {
  detailRequest?.abort()
  updateDetailLink()
  detail.hidden = true
  detailStatus.textContent = '请选择命中的线段。'
}

function clearResults() {
  hitsList.replaceChildren()
  diagram.replaceChildren()
  diagram.hidden = table.hidden = true
  emptyHits.hidden = false
  clearDetail()
}

function updateLine() {
  searchRequest?.abort()
  searchButton.removeAttribute('data-pending')
  clearResults()
  const line = lineSelect.selectedOptions[0]?.dataset
  const ready = line?.status === 'ready'
  chainageInput.disabled = searchButton.disabled = !ready
  if (line?.status === 'layout-conflict') {
    feedback(`${line.name}存在布局冲突，请先检查段布局。`, 'warning')
  } else if (line?.status === 'mileage-unavailable') {
    feedback(`${line.name}缺少可用段里程，请先检查标定。`, 'warning')
  } else {
    feedback(line ? '' : '请选择线路。')
  }
}

async function showDetail(lineTagId, tagId, selected) {
  clearDetail()
  for (const button of hitsList.querySelectorAll('button')) {
    const active = button === selected
    button.setAttribute('aria-pressed', String(active))
    button.closest('tr').classList.toggle('selected', active)
    diagram.children[button.closest('tr').sectionRowIndex]?.classList.toggle('selected', active)
  }
  const controller = new AbortController()
  detailRequest = controller
  detailStatus.textContent = '正在读取线段详情…'
  try {
    const result = await query('segment-detail', { lineTagId, tagId }, controller.signal)
    if (controller.signal.aborted) return
    if (result.code !== 0) throw new Error(result.message)
    const item = result.data
    byId('segment-name').textContent = item.name
    const cells = [
      ['段 ID', String(item.tagId)],
      ['工程桩号', interval(item.mileage)],
      ['段长', item.length ? `${item.length.length} m · ${lengthSources[item.length.source] ?? '来源未记录'}` : '暂无段长'],
      ['沿线距离', item.linearStart === null || item.linearEnd === null ? '暂无沿线距离' : `${item.linearStart}–${item.linearEnd} m`],
      ['定位偏移', item.positioning.ok
        ? ['X', 'Y', 'Z'].map(axis => `${axis} ${Number(item.positioning[`offset${axis}`].toFixed(3))} m`).join(' · ')
        : '暂无有效定位'],
    ]
    fields.replaceChildren(...cells.flatMap(([label, value]) => {
      const key = document.createElement('dt')
      const text = document.createElement('dd')
      key.textContent = label
      text.textContent = value
      return [key, text]
    }))
    detailStatus.textContent = ''
    detail.hidden = false
    updateDetailLink(item.tagId)
    if (!selected) detail.scrollIntoView({ block: 'nearest' })
  } catch (error) {
    if (!controller.signal.aborted) detailStatus.textContent = error.message || '线段详情读取失败。'
  }
}

function showHits(lineTagId, hits) {
  emptyHits.hidden = hits.length > 0
  table.hidden = diagram.hidden = !hits.length
  for (const hit of hits) {
    const row = hitsList.insertRow()
    const id = row.insertCell()
    id.dataset.label = '段编号'
    id.textContent = '段 #' + hit.tagId
    const range = row.insertCell()
    range.dataset.label = '桩号区间'
    range.textContent = interval(hit.mileage)
    const segment = document.createElement('div')
    const name = document.createElement('small')
    name.textContent = id.textContent
    const bar = document.createElement('span')
    const start = document.createElement('small')
    start.textContent = hit.mileage ? station(hit.mileage.start) : '缺少桩号'
    segment.append(name, bar, start)
    diagram.append(segment)
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'btn'
    button.dataset.variant = 'secondary'
    button.dataset.controlKind = 'button'
    button.setAttribute('aria-pressed', 'false')
    button.textContent = '查看'
    button.setAttribute('aria-label', '查看段 #' + hit.tagId)
    button.addEventListener('click', () => showDetail(lineTagId, hit.tagId, button))
    const action = row.insertCell()
    action.dataset.label = '操作'
    action.append(button)
  }
}

byId('search-form').addEventListener('submit', async event => {
  event.preventDefault()
  if (searchButton.disabled) return
  const rawChainage = chainageInput.value.trim()
  if (!rawChainage) {
    feedback('请输入有效桩号，例如 K8+005 或 8005。', 'warning')
    chainageInput.focus()
    return
  }
  const lineTagId = lineSelect.value
  searchRequest?.abort()
  clearResults()
  const controller = new AbortController()
  searchRequest = controller
  searchButton.disabled = true
  searchButton.setAttribute('data-pending', '')
  feedback('正在查询桩号…')
  try {
    const result = await query('chainage', { lineTagId, chainage: rawChainage }, controller.signal)
    if (controller.signal.aborted) return
    const hits = result.data?.hits
    if (result.code === 0 || (result.status === 409 && hits?.length > 0)) {
      showHits(lineTagId, hits)
      const resolved = Number.isFinite(result.data?.chainage)
        ? `已按 ${station(result.data.chainage)}（${result.data.chainage} m）查询：`
        : ''
      feedback(
        hits.length > 1 ? `${resolved}桩号命中 ${hits.length} 个段，请选择。` : `${resolved}命中 1 个段，请选择查看详情。`,
        hits.length > 1 ? 'warning' : '',
      )
    } else {
      feedback(result.message || '查询失败。', result.status === 404 ? 'warning' : 'danger')
    }
  } catch (error) {
    if (!controller.signal.aborted) feedback(error.message || '查询失败。', 'danger')
  } finally {
    if (!controller.signal.aborted) {
      searchButton.disabled = false
      searchButton.removeAttribute('data-pending')
    }
  }
})

try {
  if (!await loadLineSelect(lineSelect, updateLine, { preferReady: true })) {
    feedback('没有已接入的线路。', 'warning')
  } else if (initialParams.has('tagId')) {
    if (initialParams.get('lineTagId') === lineSelect.value) {
      await showDetail(lineSelect.value, initialParams.get('tagId'))
    } else {
      detailStatus.textContent = '链接中的线路已不在目录内，请重新选择线段。'
    }
  }
} catch (error) {
  feedback(error.message || '线路目录加载失败。', 'danger')
}
