import { interval, lengthSources, lineHref, loadLineSelect, query, station } from '/twin/admin-assets/query.js'

const byId = id => document.getElementById(id)
const lineSelect = byId('line')
const chainageInput = byId('chainage')
const searchButton = byId('search')
const notice = byId('notice')
const noticeLinks = byId('notice-links')
const coverage = byId('coverage')
const hitsList = byId('hits')
const diagram = byId('hits-diagram')
const table = byId('hits-table')
const emptyHits = byId('empty-hits')
const detail = byId('detail')
const detailStatus = byId('detail-status')
const fields = byId('segment-fields')
const referenceStatus = byId('reference-status')
const referenceFields = byId('reference-fields')
const initialParams = new URLSearchParams(location.search)
const mileageSources = { design: '设计', 'as-built': '竣工', surveyed: '实测', 'derived-arc': '推导弧长' }
const positioningSources = { explicit: '参考点 / 锚点', 'legacy-offset-v1': '旧版偏移' }
const anchorTypes = { tag: '标签', mesh: '网格节点' }
const meters = value => Number(value.toFixed(3))
/** 候选段的示意图块，按段 ID 与表格行同步选中态。 */
const blocks = new Map()
let searchRequest
let detailRequest
let referenceRequest
let coverageRequest
let booted = false

function feedback(message, tone = '', links = []) {
  notice.textContent = message
  notice.dataset.tone = tone
  noticeLinks.replaceChildren(...links.map(([label, path]) => {
    const link = document.createElement('a')
    link.href = path
    link.textContent = label
    return link
  }))
  noticeLinks.hidden = links.length === 0
}

function updateUrlParam(key, value) {
  const url = new URL(location.href)
  if (value === undefined || value === null) url.searchParams.delete(key)
  else url.searchParams.set(key, value)
  if (url.href !== location.href) history.replaceState(history.state, '', url)
}

function renderFields(list, cells) {
  list.replaceChildren(...cells.flatMap(([label, value]) => {
    const key = document.createElement('dt')
    const text = document.createElement('dd')
    key.textContent = label
    if (Array.isArray(value)) {
      const items = document.createElement('ul')
      items.replaceChildren(...value.map(entry => {
        const item = document.createElement('li')
        item.textContent = entry
        return item
      }))
      text.append(items)
    } else text.textContent = value
    return [key, text]
  }))
}

function clearDetail() {
  detailRequest?.abort()
  referenceRequest?.abort()
  updateUrlParam('tagId')
  detail.hidden = true
  detailStatus.textContent = '请选择命中的线段。'
}

function clearResults() {
  hitsList.replaceChildren()
  diagram.replaceChildren()
  blocks.clear()
  diagram.hidden = table.hidden = true
  emptyHits.hidden = false
  clearDetail()
}

function markSelected(tagId) {
  for (const [id, block] of blocks) block.classList.toggle('selected', id === tagId)
  for (const button of hitsList.querySelectorAll('button')) {
    const active = Number(button.dataset.tagId) === tagId
    button.setAttribute('aria-pressed', String(active))
    button.closest('tr').classList.toggle('selected', active)
  }
}

/** 选中线路后给出桩号覆盖范围；只是辅助信息，读取失败不提示。 */
async function showCoverage() {
  coverageRequest?.abort()
  const controller = new AbortController()
  coverageRequest = controller
  coverage.replaceChildren()
  coverage.hidden = true
  try {
    const result = await query('linear-spans', { lineTagId: lineSelect.value }, controller.signal)
    if (controller.signal.aborted || result.code !== 0) return
    const ranges = result.data.spans.filter(span => span.mileage).map(span => span.mileage)
    coverage.textContent = ranges.length
      ? `本线桩号覆盖 ${station(Math.min(...ranges.map(range => range.start)))} 至 `
        + `${station(Math.max(...ranges.map(range => range.end)))}，共 ${ranges.length} 个可查段。`
      : '本线暂无带桩号的段。'
    coverage.hidden = false
  } catch {
    // 覆盖范围读不到时留空，不影响桩号查询。
  }
}

function updateLine() {
  searchRequest?.abort()
  searchButton.removeAttribute('data-pending')
  clearResults()
  const line = lineSelect.selectedOptions[0]?.dataset
  const ready = line?.status === 'ready'
  chainageInput.disabled = searchButton.disabled = !ready
  if (booted) updateUrlParam('chainage')
  // 布局冲突的线路读不到段序，覆盖范围随冲突提示一并省略。
  if (line?.status !== 'layout-conflict') void showCoverage()
  if (line?.status === 'layout-conflict') {
    feedback(`${line.name}存在布局冲突，请先检查段布局。`, 'warning', [
      ['段布局查看', lineHref('/twin/segment-layout', lineSelect.value)],
      ['线路诊断', lineHref('/twin/line-diagnostics', lineSelect.value)],
    ])
  } else if (line?.status === 'mileage-unavailable') {
    feedback(`${line.name}缺少可用段里程，请先检查标定。`, 'warning', [
      ['里程标定', lineHref('/twin/mileage-calibration', lineSelect.value)],
      ['段布局查看', lineHref('/twin/segment-layout', lineSelect.value)],
      ['线路诊断', lineHref('/twin/line-diagnostics', lineSelect.value)],
    ])
  } else {
    feedback(line ? '' : '请选择线路。')
  }
}

/** 参考点按需读取：200 无记录与 503 未采集分别说明，不与段详情互相阻塞。 */
async function showReference(lineTagId, tagId) {
  const controller = new AbortController()
  referenceRequest = controller
  referenceFields.replaceChildren()
  referenceStatus.textContent = '正在读取参考点…'
  try {
    const result = await query('reference-point', { lineTagId, tagId }, controller.signal)
    if (controller.signal.aborted) return
    if (result.code !== 0) {
      referenceStatus.textContent = result.message || '参考点读取失败。'
      return
    }
    const { referencePoint, positioning } = result.data
    if (!referencePoint) {
      referenceStatus.textContent = `该段没有参考点记录，当前定位来自${positioningSources[positioning.source] ?? positioning.source}。`
      return
    }
    referenceStatus.textContent = ''
    const anchor = referencePoint.anchorType
      ? `${anchorTypes[referencePoint.anchorType] ?? referencePoint.anchorType} #${referencePoint.anchorId}` : '无'
    const rotation = Array.isArray(referencePoint.rotation) && referencePoint.rotation.every(Number.isFinite)
      ? referencePoint.rotation.join(' / ') : JSON.stringify(referencePoint.rotation) ?? '未记录'
    renderFields(referenceFields, [
      ['参考点 #', String(referencePoint.id)],
      ['所属段', `#${referencePoint.tagId}`],
      ['偏移', ['X', 'Y', 'Z'].map(axis => `${axis} ${meters(referencePoint['offset' + axis])} m`).join(' · ')],
      ['主轴 / 旋转角', `${referencePoint.axis?.toUpperCase() ?? '未记录'}${referencePoint.axis ? ' 轴' : ''} · ${rotation}`],
      ['锚点', anchor],
      ['状态', referencePoint.enabled ? '已启用' : '已停用'],
      ['修订', String(referencePoint.revision ?? '未记录')],
      ['更新时间', referencePoint.updatedAt ?? '未记录'],
    ])
  } catch (error) {
    if (!controller.signal.aborted) referenceStatus.textContent = error.message || '参考点读取失败。'
  }
}

async function showDetail(lineTagId, tagId, { scroll = true } = {}) {
  clearDetail()
  markSelected(tagId)
  const controller = new AbortController()
  detailRequest = controller
  detailStatus.textContent = '正在读取线段详情…'
  referenceStatus.textContent = '正在读取参考点…'
  try {
    const result = await query('segment-detail', { lineTagId, tagId }, controller.signal)
    if (controller.signal.aborted) return
    if (result.code !== 0) throw new Error(result.message)
    const item = result.data
    const positioning = item.positioning
    byId('segment-name').textContent = item.name
    const valid = positioning.ok
    renderFields(fields, [
      ['段 ID', String(item.tagId)],
      ['工程桩号', interval(item.mileage)],
      ['中点桩号', item.mileage ? station(item.mileage.mid) : '暂无里程'],
      ['标定来源', item.mileage ? `${mileageSources[item.mileage.source] ?? item.mileage.source} · 版本 ${item.mileage.revision}` : '暂无标定'],
      ['段长', item.length ? `${item.length.length} m · ${lengthSources[item.length.source] ?? '来源未记录'}` : '暂无段长'],
      ['沿线距离', item.linearStart === null || item.linearEnd === null
        ? '暂无沿线距离' : `${meters(item.linearStart)} – ${meters(item.linearEnd)} m`],
      ['定位偏移', valid
        ? ['X', 'Y', 'Z'].map(axis => `${axis} ${meters(positioning['offset' + axis])} m`).join(' · ')
        : '暂无有效定位'],
      ['定位来源', valid ? positioningSources[positioning.source] ?? positioning.source : '暂无有效定位'],
      ['主轴 / 旋转角', valid ? `${positioning.axis.toUpperCase()} 轴 · ${positioning.rotation.join(' / ')}` : '暂无有效定位'],
      ['锚点链', valid ? positioning.anchorPath.map(id => `#${id}`).join(' → ') || '无' : '暂无有效定位'],
      ['定位冲突', positioning.conflicts.length
        ? positioning.conflicts.map(conflict => `${conflict.code}：${conflict.message}`) : '无'],
    ])
    detailStatus.textContent = ''
    detail.hidden = false
    updateUrlParam('tagId', item.tagId)
    if (scroll) detail.scrollIntoView({ block: 'nearest' })
    void showReference(lineTagId, item.tagId)
  } catch (error) {
    if (!controller.signal.aborted) detailStatus.textContent = error.message || '线段详情读取失败。'
  }
}

function showHits(lineTagId, hits) {
  emptyHits.hidden = hits.length > 0
  table.hidden = diagram.hidden = !hits.length
  for (const hit of hits) {
    const label = `${hit.name} · #${hit.tagId}`
    const row = hitsList.insertRow()
    const id = row.insertCell()
    id.dataset.label = '段名 / 段编号'
    id.textContent = label
    const range = row.insertCell()
    range.dataset.label = '桩号区间'
    range.textContent = interval(hit.mileage)
    const block = document.createElement('button')
    block.type = 'button'
    block.dataset.controlKind = 'button'
    block.dataset.tagId = String(hit.tagId)
    block.setAttribute('aria-pressed', 'false')
    block.setAttribute('aria-label', `查看 ${label} 详情`)
    const name = document.createElement('small')
    name.textContent = hit.name
    const start = document.createElement('small')
    start.textContent = hit.mileage ? station(hit.mileage.start) : '缺少桩号'
    block.append(name, document.createElement('span'), start)
    block.addEventListener('click', () => showDetail(lineTagId, hit.tagId))
    diagram.append(block)
    blocks.set(hit.tagId, block)
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'btn'
    button.dataset.variant = 'secondary'
    button.dataset.controlKind = 'button'
    button.dataset.tagId = String(hit.tagId)
    button.setAttribute('aria-pressed', 'false')
    button.textContent = '查看'
    button.setAttribute('aria-label', `查看 ${label} 详情`)
    button.addEventListener('click', () => showDetail(lineTagId, hit.tagId))
    const action = row.insertCell()
    action.dataset.label = '操作'
    action.append(button)
  }
}

async function runSearch(focusTagId = null) {
  if (searchButton.disabled) return
  const rawChainage = chainageInput.value.trim()
  if (!rawChainage) {
    feedback('请输入有效桩号，例如 K8+005 或 8005。', 'warning')
    chainageInput.focus()
    return
  }
  const lineTagId = lineSelect.value
  updateUrlParam('chainage', rawChainage)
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
      const focused = hits.find(hit => hit.tagId === focusTagId)
      if (hits.length === 1) {
        feedback(`${resolved}命中 1 个段，已加载段详情。`)
        await showDetail(lineTagId, hits[0].tagId, { scroll: false })
      } else if (focused) {
        feedback(`${resolved}桩号命中 ${hits.length} 个段，已选中链接指定的段。`, 'warning')
        await showDetail(lineTagId, focused.tagId, { scroll: false })
      } else {
        feedback(`${resolved}桩号命中 ${hits.length} 个段，请选择。`, 'warning')
      }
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
}

byId('search-form').addEventListener('submit', event => {
  event.preventDefault()
  void runSearch()
})

try {
  if (!await loadLineSelect(lineSelect, updateLine, { preferReady: true })) {
    feedback('没有已接入的线路。', 'warning')
  } else if (initialParams.has('chainage')) {
    chainageInput.value = initialParams.get('chainage')
    await runSearch(Number(initialParams.get('tagId')) || null)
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
booted = true
