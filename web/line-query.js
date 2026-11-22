const byId = id => document.getElementById(id)
const lineSelect = byId('line')
const chainageInput = byId('chainage')
const searchButton = byId('search')
const notice = byId('notice')
const hitsList = byId('hits')
const emptyHits = byId('empty-hits')
const detail = byId('detail')
const detailStatus = byId('detail-status')
const fields = byId('segment-fields')
const statusLabels = {
  ready: '可查桩号',
  'mileage-unavailable': '缺少可用里程',
  'layout-conflict': '布局冲突',
}
const lengthSources = { override: '人工设置', spacing: '相邻段距', name: '段名推导', default: '默认段长' }
let lines = []
let searchRequest
let detailRequest

function feedback(message, tone = '') {
  notice.textContent = message
  notice.dataset.tone = tone
}

async function query(route, params = {}, signal) {
  const url = new URL(`/twin/api/${route}`, location.origin)
  url.search = new URLSearchParams(params)
  const response = await fetch(url, { signal })
  if (!response.headers.get('content-type')?.includes('application/json')) {
    throw new Error(`服务返回 HTTP ${response.status}，请检查登录或服务状态。`)
  }
  return { status: response.status, ...(await response.json()) }
}

function clearDetail() {
  detailRequest?.abort()
  detail.hidden = true
  detailStatus.textContent = '请选择命中的线段。'
}

function clearResults() {
  hitsList.replaceChildren()
  emptyHits.hidden = false
  clearDetail()
}

function updateLine() {
  searchRequest?.abort()
  searchButton.removeAttribute('data-pending')
  clearResults()
  const line = lines.find(entry => String(entry.lineTagId) === lineSelect.value)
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

function station(value) {
  const normalized = Math.round(value * 1000) / 1000
  const km = Math.floor(normalized / 1000)
  const [meters, fraction] = (normalized - km * 1000).toFixed(3).split('.')
  const decimal = fraction.replace(/0+$/, '')
  return `K${km}+${meters.padStart(3, '0')}${decimal ? `.${decimal}` : ''}`
}

function interval(range) {
  return range ? `${station(range.start)} 至 ${station(range.end)}` : '暂无里程'
}

async function showDetail(lineTagId, tagId, selected) {
  clearDetail()
  for (const button of hitsList.querySelectorAll('button')) {
    button.setAttribute('aria-pressed', String(button === selected))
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
  } catch (error) {
    if (!controller.signal.aborted) detailStatus.textContent = error.message || '线段详情读取失败。'
  }
}

function showHits(lineTagId, hits) {
  emptyHits.hidden = hits.length > 0
  for (const hit of hits) {
    const item = document.createElement('li')
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'btn'
    button.dataset.variant = 'secondary'
    button.dataset.controlKind = 'button'
    button.setAttribute('aria-pressed', 'false')
    button.textContent = `段 #${hit.tagId} · ${interval(hit.mileage)}`
    button.addEventListener('click', () => showDetail(lineTagId, hit.tagId, button))
    item.append(button)
    hitsList.append(item)
  }
}

lineSelect.addEventListener('change', updateLine)
byId('search-form').addEventListener('submit', async event => {
  event.preventDefault()
  if (searchButton.disabled) return
  const lineTagId = lineSelect.value
  searchRequest?.abort()
  clearResults()
  const controller = new AbortController()
  searchRequest = controller
  searchButton.disabled = true
  searchButton.setAttribute('data-pending', '')
  feedback('正在查询桩号…')
  try {
    const result = await query('chainage', { lineTagId, chainage: chainageInput.value.trim() }, controller.signal)
    if (controller.signal.aborted) return
    const hits = result.data?.hits
    if (result.code === 0 || (result.status === 409 && hits?.length > 0)) {
      showHits(lineTagId, hits)
      feedback(hits.length > 1 ? `桩号命中 ${hits.length} 个段，请选择。` : '命中 1 个段，请选择查看详情。', hits.length > 1 ? 'warning' : '')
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
  const result = await query('lines')
  if (result.code !== 0) throw new Error(result.message)
  lines = result.data
  if (lines.length === 0) {
    feedback('没有已接入的线路。', 'warning')
  } else {
    lineSelect.replaceChildren(...lines.map(entry =>
      new Option(`${entry.name} · ${statusLabels[entry.status] ?? '状态未知'}`, String(entry.lineTagId)),
    ))
    lineSelect.disabled = false
    lineSelect.value = String((lines.find(entry => entry.status === 'ready') ?? lines[0]).lineTagId)
    updateLine()
  }
} catch (error) {
  feedback(error.message || '线路目录加载失败。', 'danger')
}
