import { formalFocusChannel, lengthSources, lineHref, query, station } from '/twin/admin-assets/query.js'
import { layoutCsv } from '/twin/admin-assets/layout-csv.js'
import {
  buildMonomerCatalog, createStageFocusBridge, formatIntervalCompact, groupSegmentsIntoBlocks, parseChainageText,
} from '/twin/monomer-overview/monomer-blocks.js'

const FOCUS_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M12 2v4m0 12v4M2 12h4m12 0h4"/></svg>'
const CHEVRON_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 6 6 6-6 6"/></svg>'

const byId = id => document.getElementById(id)
const overviewNotice = byId('overview-notice')
const monomerBand = byId('monomer-band')
const lineControlBand = byId('line-control-band')
const overviewGrid = byId('overview-grid')
const monomerTabsEl = byId('monomer-tabs')
const monomerMetaEl = byId('monomer-meta')
const monomerFocusBtn = byId('focus-monomer-btn')
const metricStripEl = byId('metric-strip')
const lineTabsEl = byId('line-tabs')
const lineFocusBtn = byId('focus-line-btn')
const lineCalLink = byId('goto-calibration-btn')
const searchForm = byId('overview-search-form')
const searchInput = byId('overview-search-input')
const statusFilter = byId('overview-status-filter')
const exportBtn = byId('export-ledger-btn')
const exportAllBtn = byId('export-all-btn')
const searchFeedbackEl = byId('quick-search-feedback')
const stripWrap = byId('strip-wrap')
const stripRangeEl = byId('strip-range-label')
const stripEl = byId('segment-strip')
const tableBodyEl = byId('segment-ledger-body')
const ledgerCountEl = byId('ledger-count')
const toggleExpandAllBtn = byId('toggle-expand-all-btn')
const detailEl = byId('segment-detail-content')

const mileageSources = { design: '设计', 'as-built': '竣工', surveyed: '实测', 'derived-arc': '推导弧长' }
const positioningSources = { explicit: '参考点 / 锚点', 'legacy-offset-v1': '旧版偏移' }
const anchorTypes = { tag: '标签', mesh: '网格节点' }
const meters = value => Number(Number(value).toFixed(3))

const escapeHtml = text => String(text ?? '').replace(/[&<>"']/g, ch => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[ch])

const focusBridge = createStageFocusBridge({
  channelName: formalFocusChannel,
  targetSelect: byId('stage-board-target'),
  syncPill: byId('stage-sync-pill'),
  feedbackBar: byId('stage-feedback-bar'),
  feedbackText: byId('stage-feedback-text'),
  feedbackRef: byId('stage-feedback-ref'),
  openBoardLink: byId('stage-open-board'),
  dismissBtn: byId('stage-feedback-dismiss'),
})

const initialParams = new URLSearchParams(location.search)
let catalog = []
let monomerIdx = 0
let lineIdx = 0
let activeLineData = null
let activeBlocks = []
let placementsBySegment = new Map()
let bindingBySegment = new Map()
let expandedBlocks = new Set()
let selection = null
let hitTagIds = new Set()
let hitBlockIds = new Set()
let lineRequest
let detailRequest
let searchRequest

const currentMonomer = () => catalog[monomerIdx]
const currentLine = () => currentMonomer()?.lines[lineIdx] ?? currentMonomer()?.lines[0]
const lineHasAssets = () => Boolean(currentLine()?.hasEngineeringObject)
const hasAssetsMenu = () => Boolean(document.querySelector('#admin-menu a[href^="/twin/assembly-management"]'))

function setNotice(message, tone = '') {
  overviewNotice.textContent = message
  overviewNotice.dataset.tone = tone
}

function setSearchFeedback(message, tone = '') {
  searchFeedbackEl.textContent = message
  searchFeedbackEl.dataset.tone = tone
}

function updateUrl(paramsObj) {
  const url = new URL(location.href)
  for (const [k, v] of Object.entries(paramsObj)) {
    if (v === undefined || v === null || v === '') url.searchParams.delete(k)
    else url.searchParams.set(k, String(v))
  }
  if (url.href !== location.href) history.replaceState(history.state, '', url)
  const lineTagId = url.searchParams.get('lineTagId')
  if (lineTagId) {
    const syncSet = new Set(['/twin/monomer-overview', '/twin/mileage-calibration'])
    for (const link of document.querySelectorAll('.admin-menu-link')) {
      const target = new URL(link.href, location.origin)
      if (syncSet.has(target.pathname)) link.href = lineHref(link.href, lineTagId)
    }
  }
}

async function fetchOptionalJson(path, signal) {
  try {
    const response = await fetch(path, { signal, cache: 'no-store' })
    if (!response.ok) return null
    const payload = await response.json()
    return payload?.code === 0 ? payload.data : null
  } catch {
    return null
  }
}

function placementBusinessLabel(placement) {
  if (placement.businessType?.kind === 'meta-model') {
    return placement.businessType.name || `元模型 #${placement.businessType.metaModelId}`
  }
  return '普通模型构件'
}

function anchorSummary(anchor) {
  if (!anchor) return '未设置定位锚点'
  if (anchor.kind === 'chainage') return `线路桩号 · ${station(anchor.metres)}`
  if (anchor.kind === 'space') return `空间参考点 #${anchor.spaceId}`
  if (anchor.kind === 'world') return `世界坐标 (${anchor.position.map(meters).join(', ')})`
  return '已定位'
}

async function loadOptionalAssetsForLine(line, spanIds, signal) {
  placementsBySegment = new Map()
  bindingBySegment = new Map()
  if (!line?.hasEngineeringObject) return

  const placements = await fetchOptionalJson(`/twin/api/engineering-objects/line/${line.lineTagId}/placements`, signal)
  if (signal.aborted) return
  if (Array.isArray(placements)) {
    for (const row of placements) {
      const segId = row.ownership?.status === 'assigned' ? row.ownership.segmentId : null
      if (segId == null) continue
      const list = placementsBySegment.get(segId) ?? []
      list.push(row)
      placementsBySegment.set(segId, list)
    }
  }

  // 分批读取工程段业务绑定摘要（每次最多 60 个，避免 URL 过长）
  for (let offset = 0; offset < spanIds.length; offset += 60) {
    if (signal.aborted) return
    const chunk = spanIds.slice(offset, offset + 60)
    const params = new URLSearchParams()
    for (const id of chunk) params.append('ref', `segment:${id}`)
    const summaries = await fetchOptionalJson(`/twin/api/business-objects/bindings?${params}`, signal)
    if (signal.aborted || !Array.isArray(summaries)) continue
    for (const item of summaries) {
      if (item?.object?.kind === 'segment') bindingBySegment.set(item.object.id, item)
    }
  }
}

function renderMonomerBand() {
  const monomer = currentMonomer()
  if (!monomer) return
  monomerTabsEl.innerHTML = catalog.map((m, idx) => `
    <button type="button" class="segmented-tab" role="tab"
      aria-selected="${idx === monomerIdx}" data-monomer-idx="${idx}">
      ${escapeHtml(m.name)}
    </button>
  `).join('')

  monomerTabsEl.querySelectorAll('[data-monomer-idx]').forEach(btn => {
    btn.addEventListener('click', () => {
      monomerIdx = Number(btn.dataset.monomerIdx)
      lineIdx = 0
      searchInput.value = ''
      statusFilter.value = 'all'
      hitTagIds.clear()
      hitBlockIds.clear()
      void showLineOverview()
    })
  })

  monomerMetaEl.textContent = monomer.hasEngineeringObject
    ? '仅展示已配置线路/通道的工程单体'
    : '当前按已接入线路快照展示'

  monomerFocusBtn.hidden = !monomer.hasEngineeringObject

  const issueLines = monomer.lines.filter(l => l.status !== 'ready')
  const line = currentLine()
  const blocksCount = activeBlocks.length
  const segCount = activeLineData?.order?.length ?? 0
  const knownLengths = activeLineData ? activeLineData.order.map(id => activeLineData.lengths[id]?.length).filter(v => v !== undefined) : []
  const totalLenText = knownLengths.length ? `${meters(knownLengths.reduce((s, v) => s + v, 0))} m` : '暂无段长'
  const ranges = (activeLineData?.spans ?? []).filter(s => s.mileage).map(s => s.mileage)
  const coverage = ranges.length
    ? `${station(Math.min(...ranges.map(r => r.start)))} – ${station(Math.max(...ranges.map(r => r.end)))}`
    : '待完成标定'
  let totalDevices = 0
  for (const list of placementsBySegment.values()) totalDevices += list.length

  metricStripEl.innerHTML = `
    <div class="metric-cell"><dt>已配置线路 / 通道</dt><dd>${monomer.lines.length} 条 <span class="metric-sub">${escapeHtml(monomer.lines.map(l => l.name).join(' · '))}</span></dd></div>
    <div class="metric-cell"><dt>${escapeHtml(line?.name ?? '当前线')}分段</dt><dd>${blocksCount} 个百米段 <span class="metric-sub">${segCount} 个子段 · ${totalLenText}</span></dd></div>
    <div class="metric-cell"><dt>桩号覆盖范围</dt><dd>${escapeHtml(coverage)}</dd></div>
    <div class="metric-cell"><dt>已装构件与设备</dt><dd>${lineHasAssets() ? `${totalDevices} 项` : '—'} <span class="metric-sub">${lineHasAssets() ? '本线已归属摆放' : '空间台账未关联'}</span></dd></div>
    <div class="metric-cell"><dt>标定与布局健康度</dt><dd>${
      issueLines.length
        ? `<span class="status-pill" data-tone="warning">${issueLines.length} 条线路待校核</span>`
        : `<span class="status-pill" data-tone="ok">全线正常</span>`
    }</dd></div>
  `
}

function renderLineTabs() {
  const monomer = currentMonomer()
  const line = currentLine()
  if (!monomer || !line) return
  lineTabsEl.innerHTML = monomer.lines.map((item, idx) => `
    <button type="button" class="line-tab" role="tab"
      aria-selected="${idx === lineIdx}" data-line-idx="${idx}">
      <span class="line-tab-dot" data-status="${escapeHtml(item.status)}" aria-hidden="true"></span>
      <span>${escapeHtml(item.name)}</span>
    </button>
  `).join('')

  lineTabsEl.querySelectorAll('[data-line-idx]').forEach(btn => {
    btn.addEventListener('click', () => {
      lineIdx = Number(btn.dataset.lineIdx)
      searchInput.value = ''
      statusFilter.value = 'all'
      hitTagIds.clear()
      hitBlockIds.clear()
      void showLineOverview()
    })
  })

  lineFocusBtn.hidden = !lineHasAssets()
  lineCalLink.href = lineHref('/twin/mileage-calibration', line.lineTagId)
  const diagCount = (activeLineData?.diagnostics?.length ?? 0) + (activeLineData?.conflicts?.length ?? 0)
  lineCalLink.textContent = diagCount > 0 ? `校核本线（${diagCount} 项告警）` : '里程标定与校核'
  lineCalLink.dataset.variant = diagCount > 0 ? 'accent-soft' : 'secondary'
}

function computeFilteredGroups() {
  const raw = searchInput.value.trim()
  const mode = statusFilter.value
  const chainageSearch = hitTagIds.size > 0 && parseChainageText(raw) !== null

  const matchesStatus = seg => {
    const devs = placementsBySegment.get(seg.tagId) ?? []
    const bind = bindingBySegment.get(seg.tagId)
    if (mode === 'warning') return seg.status !== 'ok'
    if (mode === 'has-devices') return devs.length > 0
    if (mode === 'unbound') return !bind?.binding
    return true
  }

  const groups = []
  if (chainageSearch) {
    for (const blk of activeBlocks) {
      const subs = blk.segments.filter(s => hitTagIds.has(s.tagId) && matchesStatus(s))
      if (subs.length) {
        expandedBlocks.add(blk.id)
        groups.push({ block: blk, segments: subs })
      }
    }
    return groups
  }

  if (raw && parseChainageText(raw) === null) {
    const kw = raw.replace(/^段\s*#\s*/, '').replace(/^#\s*/, '').toLowerCase()
    for (const blk of activeBlocks) {
      const blkMatch = blk.name.toLowerCase().includes(kw)
      const subs = blk.segments.filter(seg => {
        if (!matchesStatus(seg)) return false
        if (blkMatch) return true
        const devs = placementsBySegment.get(seg.tagId) ?? []
        const devText = devs.map(d => `${d.name} ${placementBusinessLabel(d)}`).join(' ').toLowerCase()
        return seg.codeName.toLowerCase().includes(kw) || String(seg.tagId).includes(kw) || devText.includes(kw)
      })
      if (subs.length) {
        if (!blkMatch) expandedBlocks.add(blk.id)
        groups.push({ block: blk, segments: subs })
      }
    }
    return groups
  }

  for (const blk of activeBlocks) {
    const subs = blk.segments.filter(matchesStatus)
    if (subs.length) groups.push({ block: blk, segments: subs })
  }
  return groups
}

function renderStrip() {
  const line = currentLine()
  if (!activeBlocks.length) {
    stripWrap.hidden = true
    return
  }
  stripWrap.hidden = false
  const ranges = (activeLineData?.spans ?? []).filter(s => s.mileage).map(s => s.mileage)
  const rangeLabel = ranges.length
    ? `${station(Math.min(...ranges.map(r => r.start)))} 至 ${station(Math.max(...ranges.map(r => r.end)))}`
    : '待完成标定'
  stripRangeEl.textContent = `${line.name} · 固定 100 m 分区（末节不足 100 m 按实际剩余长度）· ${rangeLabel}`
  const selectedBlockId = selection?.blockId

  stripEl.innerHTML = activeBlocks.map(blk => `
    <button type="button" class="strip-block${hitBlockIds.has(blk.id) ? ' is-hit' : ''}"
      data-status="${escapeHtml(blk.status)}"
      aria-pressed="${blk.id === selectedBlockId}"
      title="#${blk.seq} ${escapeHtml(blk.name)}（${blk.length} m · ${blk.subCount} 个子段）"
      data-strip-block="${blk.id}">
      <span>#${blk.seq}</span>
      <span class="strip-block-len">${meters(blk.length)}m</span>
    </button>
  `).join('')

  stripEl.querySelectorAll('[data-strip-block]').forEach(btn => {
    btn.addEventListener('click', () => {
      const blockId = btn.dataset.stripBlock
      expandedBlocks.add(blockId)
      selection = { kind: 'block', blockId }
      updateUrl({ tagId: null })
      renderStrip()
      renderTable(computeFilteredGroups())
      void renderDetail()
    })
  })
}

function updateExportButtons(groups) {
  const totalSub = activeLineData?.order?.length ?? 0
  const shownSub = groups.reduce((s, g) => s + g.segments.length, 0)
  const filtering = shownSub !== totalSub
  exportBtn.disabled = !activeLineData || !activeLineData.ok || shownSub === 0
  exportBtn.textContent = filtering ? `导出当前筛选（${shownSub} 条）` : '导出台账 CSV'
  exportAllBtn.hidden = !filtering || !activeLineData || !activeLineData.ok
}

function renderTable(groups) {
  const monomer = currentMonomer()
  const line = currentLine()
  const totalSubShown = groups.reduce((s, g) => s + g.segments.length, 0)
  ledgerCountEl.textContent = `${groups.length} / ${activeBlocks.length} 个百米大段 · ${totalSubShown} 个子段`
  updateExportButtons(groups)

  const allExpanded = groups.length > 0 && groups.every(g => expandedBlocks.has(g.block.id))
  toggleExpandAllBtn.textContent = allExpanded ? '收起全部 10m 段' : '展开全部 10m 段'

  if (!groups.length) {
    tableBodyEl.innerHTML = `<tr><td colspan="7"><div class="empty-state">当前条件下没有匹配的工程段。</div></td></tr>`
    return
  }

  const parts = []
  for (const { block, segments } of groups) {
    const isExpanded = expandedBlocks.has(block.id)
    const blockSelected = selection?.kind === 'block' && selection.blockId === block.id
    const tone = block.status === 'ok' ? 'ok' : 'warning'
    const stateText = block.status === 'ok' ? '正常' : block.status === 'missing-mileage' ? '待标定' : `${block.warningCount} 项告警`
    const devTotal = block.segments.reduce((s, seg) => s + (placementsBySegment.get(seg.tagId)?.length ?? 0), 0)
    const boundTotal = block.segments.filter(seg => bindingBySegment.get(seg.tagId)?.binding).length

    parts.push(`
      <tr class="macro-row${blockSelected ? ' is-selected' : ''}" data-block-row="${block.id}">
        <td class="col-nowrap" data-label="序"><span class="seq-badge">#${block.seq}</span></td>
        <td data-label="工程段名称">
          <div class="macro-name-cell">
            <button type="button" class="expand-btn" data-toggle-block="${block.id}" aria-expanded="${isExpanded}" aria-label="${isExpanded ? '收起' : '展开'} ${escapeHtml(block.name)} 下的子段">
              ${CHEVRON_ICON}
            </button>
            <button type="button" class="seg-name-btn seg-code" data-select-block="${block.id}">${escapeHtml(block.name)}</button>
          </div>
        </td>
        <td class="col-nowrap" data-label="桩号区间">${escapeHtml(formatIntervalCompact(block.start, block.end))}</td>
        <td class="col-nowrap" data-label="段长">${meters(block.length)}m</td>
        <td class="col-nowrap" data-label="设备">${lineHasAssets() ? `${devTotal}项` : '—'}</td>
        <td class="col-nowrap" data-label="绑定">${lineHasAssets() ? `${boundTotal}/${block.subCount}` : '—'}</td>
        <td data-label="状态 / 聚焦">
          <div class="ledger-actions-cell">
            <span class="status-pill" data-tone="${tone}">${stateText}</span>
            ${lineHasAssets() ? `<button type="button" class="focus-mini-btn" data-focus-block="${block.id}" aria-label="在大屏聚焦 ${escapeHtml(block.name)}">${FOCUS_ICON}<span>聚焦</span></button>` : ''}
          </div>
        </td>
      </tr>
    `)

    if (isExpanded) {
      for (const seg of segments) {
        const segSelected = selection?.kind === 'segment' && selection.tagId === seg.tagId
        const segTone = seg.status === 'ok' ? 'ok' : 'warning'
        const segState = seg.status === 'ok' ? '正常' : seg.status === 'missing-mileage' ? '待标定' : '里程告警'
        const devs = placementsBySegment.get(seg.tagId) ?? []
        const bind = bindingBySegment.get(seg.tagId)
        const bindText = !lineHasAssets() ? '—' : bind?.binding ? '已绑定' : '<span class="muted">未绑</span>'

        parts.push(`
          <tr class="sub-row${segSelected ? ' is-selected' : ''}${hitTagIds.has(seg.tagId) ? ' is-hit' : ''}" data-sub-row="${seg.tagId}" data-parent-block="${block.id}">
            <td class="col-nowrap" data-label="序"><span class="muted">${escapeHtml(seg.seq)}</span></td>
            <td data-label="最小颗粒段">
              <div class="sub-indent">
                <button type="button" class="seg-name-btn seg-code" data-select-seg="${seg.tagId}" data-parent-block="${block.id}">${escapeHtml(seg.codeName)}</button>
              </div>
            </td>
            <td class="col-nowrap" data-label="桩号区间">${escapeHtml(formatIntervalCompact(seg.start, seg.end))}</td>
            <td class="col-nowrap" data-label="段长">${meters(seg.length)}m</td>
            <td class="col-nowrap" data-label="设备">${lineHasAssets() ? `${devs.length}项` : '—'}</td>
            <td class="col-nowrap" data-label="绑定">${bindText}</td>
            <td data-label="状态 / 聚焦">
              <div class="ledger-actions-cell">
                <span class="status-pill" data-tone="${segTone}">${segState}</span>
                ${lineHasAssets() ? `<button type="button" class="focus-mini-btn" data-focus-seg="${seg.tagId}" data-parent-block="${block.id}" aria-label="在大屏聚焦 ${escapeHtml(seg.codeName)}">${FOCUS_ICON}<span>聚焦</span></button>` : ''}
              </div>
            </td>
          </tr>
        `)
      }
    }
  }

  tableBodyEl.innerHTML = parts.join('')

  tableBodyEl.querySelectorAll('[data-toggle-block]').forEach(btn => {
    btn.addEventListener('click', event => {
      event.stopPropagation()
      const id = btn.dataset.toggleBlock
      if (expandedBlocks.has(id)) expandedBlocks.delete(id)
      else expandedBlocks.add(id)
      renderTable(groups)
    })
  })

  tableBodyEl.querySelectorAll('tr[data-block-row]').forEach(tr => {
    tr.addEventListener('click', event => {
      if (event.target.closest('[data-toggle-block]') || event.target.closest('[data-focus-block]')) return
      const id = tr.dataset.blockRow
      expandedBlocks.add(id)
      selection = { kind: 'block', blockId: id }
      updateUrl({ tagId: null })
      renderStrip()
      renderTable(groups)
      void renderDetail()
    })
  })

  tableBodyEl.querySelectorAll('[data-focus-block]').forEach(btn => {
    btn.addEventListener('click', event => {
      event.stopPropagation()
      const blk = activeBlocks.find(b => b.id === btn.dataset.focusBlock)
      if (!blk) return
      selection = { kind: 'block', blockId: blk.id }
      renderStrip()
      renderTable(groups)
      void renderDetail()
      focusBridge.focus({
        segmentIds: blk.segments.map(s => s.tagId),
        refText: blk.ref,
        label: `${monomer.name} / ${line.name} / ${blk.name}`,
        level: '百米区段',
      })
    })
  })

  tableBodyEl.querySelectorAll('tr[data-sub-row]').forEach(tr => {
    tr.addEventListener('click', event => {
      if (event.target.closest('[data-focus-seg]')) return
      const tagId = Number(tr.dataset.subRow)
      selection = { kind: 'segment', blockId: tr.dataset.parentBlock, tagId }
      updateUrl({ tagId })
      renderStrip()
      renderTable(groups)
      void renderDetail()
    })
  })

  tableBodyEl.querySelectorAll('[data-focus-seg]').forEach(btn => {
    btn.addEventListener('click', event => {
      event.stopPropagation()
      const tagId = Number(btn.dataset.focusSeg)
      const blk = activeBlocks.find(b => b.id === btn.dataset.parentBlock)
      const seg = blk?.segments.find(s => s.tagId === tagId)
      if (!seg) return
      selection = { kind: 'segment', blockId: blk.id, tagId }
      updateUrl({ tagId })
      renderStrip()
      renderTable(groups)
      void renderDetail()
      focusBridge.focus({
        object: { kind: 'segment', id: seg.tagId },
        refText: seg.ref,
        label: `${monomer.name} / ${line.name} / ${seg.codeName}`,
        level: '工程段',
      })
    })
  })
}

async function loadAdvancedMeasurement(lineTagId, tagId, container, signal) {
  container.innerHTML = '<p class="muted" style="margin:0;font-size:12px;">正在读取工程测量与参考点参数…</p>'
  try {
    const [segRes, refRes, bendRes] = await Promise.all([
      query('segment-detail', { lineTagId, tagId }, signal),
      query('reference-point', { lineTagId, tagId }, signal).catch(() => ({ code: -1, message: '参考点读取失败。' })),
      query('linear-bend-config', { lineTagId }, signal).catch(() => ({ code: -1 })),
    ])
    if (signal.aborted) return
    if (segRes.code !== 0) {
      container.innerHTML = `<p class="muted" style="margin:0;font-size:12px;">${escapeHtml(segRes.message || '段测量详情读取失败。')}</p>`
      return
    }
    const item = segRes.data
    const pos = item.positioning
    const valid = pos?.ok
    const refPoint = refRes.code === 0 ? refRes.data?.referencePoint : null
    const refText = refRes.code !== 0
      ? (refRes.message || '参考点尚未采集')
      : !refPoint
        ? `无独立参考点（定位来源：${positioningSources[pos?.source] ?? pos?.source ?? '未知'}）`
        : `#${refPoint.id} · 偏移 X ${meters(refPoint.offsetX)} / Y ${meters(refPoint.offsetY)} / Z ${meters(refPoint.offsetZ)} m · 锚点 ${refPoint.anchorType ? `${anchorTypes[refPoint.anchorType] ?? refPoint.anchorType} #${refPoint.anchorId}` : '无'}`
    const bendCfg = bendRes.code === 0 ? bendRes.data?.config : null
    const bendSummary = bendRes.code === 503 ? '弯曲配置尚未采集'
      : bendRes.code !== 0 ? '弯曲配置读取失败'
        : !bendCfg ? '未启用弯曲 · 直线姿态排布'
          : `模式 ${bendCfg.mode} · ${bendCfg.enabled ? '已启用' : '已停用'}`

    container.innerHTML = `
      <dl class="advanced-kv">
        <dt>对象引用</dt><dd>segment:${item.tagId}（内部编号 #${item.tagId}）</dd>
        <dt>沿线累计距离</dt><dd>${item.linearStart === null || item.linearEnd === null ? '暂无' : `${meters(item.linearStart)} – ${meters(item.linearEnd)} m`} · ${item.length ? `${item.length.length} m（${lengthSources[item.length.source] ?? '来源未记录'}）` : '暂无段长'}</dd>
        <dt>标定来源</dt><dd>${item.mileage ? `${mileageSources[item.mileage.source] ?? item.mileage.source} · 版本 ${escapeHtml(item.mileage.revision)}` : '暂无标定'}</dd>
        <dt>定位偏移</dt><dd>${valid ? ['X', 'Y', 'Z'].map(a => `${a} ${meters(pos['offset' + a])} m`).join(' · ') : '暂无有效定位'}</dd>
        <dt>主轴 / 旋转角</dt><dd>${valid ? `${pos.axis.toUpperCase()} 轴 · ${pos.rotation.join(' / ')}` : '暂无有效定位'}</dd>
        <dt>定位来源 / 锚点链</dt><dd>${valid ? `${positioningSources[pos.source] ?? pos.source} · ${pos.anchorPath.map(id => `#${id}`).join(' → ') || '无'}` : '暂无有效定位'}</dd>
        <dt>参考点记录</dt><dd id="reference-status">${escapeHtml(refText)}</dd>
        <dt>全线弯曲状态</dt><dd>${escapeHtml(bendSummary)}</dd>
      </dl>
    `
  } catch (error) {
    if (!signal.aborted) {
      container.innerHTML = `<p class="muted" style="margin:0;font-size:12px;">${escapeHtml(error.message || '测量参数读取失败。')}</p>`
    }
  }
}

async function renderDetail() {
  detailRequest?.abort()
  const monomer = currentMonomer()
  const line = currentLine()
  if (!selection || !activeBlocks.length) {
    detailEl.innerHTML = '<div class="empty-state">请选择百米大段或展开选择工程段查看业务详情。</div>'
    return
  }

  const blk = activeBlocks.find(b => b.id === selection.blockId) ?? activeBlocks[0]
  if (!blk) return

  if (selection.kind === 'block') {
    const tone = blk.status === 'ok' ? 'ok' : 'warning'
    const stateLabel = blk.status === 'ok' ? '区段正常' : blk.status === 'missing-mileage' ? '待完成标定' : `含 ${blk.warningCount} 个告警子段`
    const allDevs = blk.segments.flatMap(s => (placementsBySegment.get(s.tagId) ?? []).map(d => ({ ...d, segCode: s.codeName })))
    const boundTotal = blk.segments.filter(s => bindingBySegment.get(s.tagId)?.binding).length

    detailEl.innerHTML = `
      <div>
        <div class="detail-breadcrumb">
          <span>${escapeHtml(monomer.name)}</span><span>/</span>
          <span>${escapeHtml(line.name)}</span><span>/</span>
          <span>#${blk.seq} 百米区段</span>
        </div>
        <div class="detail-title-row">
          <h2 class="seg-code">${escapeHtml(blk.name)}</h2>
          <span class="status-pill" data-tone="${tone}">${stateLabel}</span>
        </div>
      </div>
      <div class="detail-actions">
        ${lineHasAssets() ? `<button type="button" class="btn btn-sm" data-variant="primary" id="detail-focus-block-btn">${FOCUS_ICON}<span>在大屏聚焦此区段</span></button>` : ''}
        <button type="button" class="btn btn-sm" id="detail-toggle-subs-btn">${expandedBlocks.has(blk.id) ? '收起 10m 子段' : '展开 10m 子段'}</button>
      </div>
      <dl class="fact-grid">
        <div><dt>区段桩号区间</dt><dd>${escapeHtml(formatIntervalCompact(blk.start, blk.end))}</dd></div>
        <div><dt>区段长度 / 子段</dt><dd>${meters(blk.length)} m · ${blk.subCount} 个子段</dd></div>
        <div><dt>区段构件与设备</dt><dd>${lineHasAssets() ? `${allDevs.length} 项` : '—'}</dd></div>
        <div><dt>业务台账覆盖</dt><dd>${lineHasAssets() ? `已绑定 ${boundTotal} / ${blk.subCount} 段` : '—'}</dd></div>
      </dl>
      <div class="device-section">
        <div class="section-bar" style="margin-bottom:0">
          <h3>下属最小颗粒段（${blk.subCount}）</h3>
          <span class="section-count">点击查看单段详情</span>
        </div>
        <div class="sub-pills-grid">
          ${blk.segments.map(s => `
            <button type="button" class="sub-pill-btn" data-status="${escapeHtml(s.status)}" data-jump-sub="${s.tagId}">
              <span>${escapeHtml(s.codeName)}</span>
              <span class="muted">${meters(s.length)}m${lineHasAssets() ? ` · ${(placementsBySegment.get(s.tagId)?.length ?? 0)}项` : ''}</span>
            </button>
          `).join('')}
        </div>
      </div>
      ${lineHasAssets() ? `
        <div class="device-section">
          <div class="section-bar" style="margin-bottom:0">
            <h3>区段内构件与设备（${allDevs.length}）</h3>
            <span class="section-count">单台直达聚焦</span>
          </div>
          ${allDevs.length ? `
            <ul class="device-list">
              ${allDevs.slice(0, 8).map(dev => `
                <li class="device-row">
                  <div class="device-meta">
                    <span class="device-name">${escapeHtml(dev.name)}</span>
                    <span class="device-sub">${escapeHtml(dev.segCode)} · ${escapeHtml(placementBusinessLabel(dev))} · ${escapeHtml(anchorSummary(dev.anchor))}</span>
                  </div>
                  <button type="button" class="focus-mini-btn" data-focus-dev="${dev.ref.id}" data-focus-dev-name="${escapeHtml(dev.name)}">
                    ${FOCUS_ICON}<span>聚焦</span>
                  </button>
                </li>
              `).join('')}
            </ul>
            ${allDevs.length > 8 ? `<p class="muted" style="font-size:12px;margin:0;">区段共 ${allDevs.length} 项，已展示前 8 项；点击上方具体 10 m 子段查看完整清单。</p>` : ''}
          ` : '<div class="empty-state">该百米区段暂未挂载构件与设备。</div>'}
        </div>
      ` : ''}
    `

    byId('detail-focus-block-btn')?.addEventListener('click', () => {
      focusBridge.focus({
        segmentIds: blk.segments.map(s => s.tagId),
        refText: blk.ref,
        label: `${monomer.name} / ${line.name} / ${blk.name}`,
        level: '百米区段',
      })
    })
    byId('detail-toggle-subs-btn')?.addEventListener('click', () => {
      if (expandedBlocks.has(blk.id)) expandedBlocks.delete(blk.id)
      else expandedBlocks.add(blk.id)
      renderTable(computeFilteredGroups())
      void renderDetail()
    })
    detailEl.querySelectorAll('[data-jump-sub]').forEach(btn => {
      btn.addEventListener('click', () => {
        const tagId = Number(btn.dataset.jumpSub)
        expandedBlocks.add(blk.id)
        selection = { kind: 'segment', blockId: blk.id, tagId }
        updateUrl({ tagId })
        renderTable(computeFilteredGroups())
        void renderDetail()
      })
    })
    detailEl.querySelectorAll('[data-focus-dev]').forEach(btn => {
      btn.addEventListener('click', () => {
        focusBridge.focus({
          object: { kind: 'placement', id: Number(btn.dataset.focusDev) },
          refText: `placement:${btn.dataset.focusDev}`,
          label: `${monomer.name} / ${line.name} / ${btn.dataset.focusDevName}`,
          level: '构件与设备',
        })
      })
    })
    return
  }

  const seg = blk.segments.find(s => s.tagId === selection.tagId) ?? blk.segments[0]
  if (!seg) return

  const controller = new AbortController()
  detailRequest = controller
  const tone = seg.status === 'ok' ? 'ok' : 'warning'
  const stateLabel = seg.status === 'ok' ? '状态正常' : seg.status === 'missing-mileage' ? '待完成标定' : '需复核标定'
  const devs = placementsBySegment.get(seg.tagId) ?? []
  const bind = bindingBySegment.get(seg.tagId)
  const returnTo = encodeURIComponent(location.pathname + location.search)
  const assemblyHref = `/twin/assembly-management#/assembly-management?object=segment:${seg.tagId}&returnTo=${returnTo}`
  const spaceHref = `/twin/tags#/tags?space=${seg.tagId}&view=placements&returnTo=${returnTo}`

  detailEl.innerHTML = `
    <div>
      <div class="detail-breadcrumb">
        <span>${escapeHtml(monomer.name)}</span><span>/</span>
        <span>${escapeHtml(line.name)}</span><span>/</span>
        <button type="button" class="seg-name-btn seg-code" style="font-size:12px;" id="back-to-block-btn">${escapeHtml(blk.name)}</button><span>/</span>
        <span>${meters(seg.length)} m 段</span>
      </div>
      <div class="detail-title-row">
        <h2 id="segment-name" class="seg-code">${escapeHtml(seg.codeName)}</h2>
        <span class="status-pill" data-tone="${tone}">${stateLabel}</span>
      </div>
    </div>
    <div class="detail-actions">
      ${lineHasAssets() ? `<button type="button" class="btn btn-sm" data-variant="primary" id="detail-focus-seg-btn">${FOCUS_ICON}<span>在大屏聚焦此段</span></button>` : ''}
      ${lineHasAssets() ? `<a class="btn btn-sm" href="${assemblyHref}">查看装配与业务</a>` : ''}
      ${lineHasAssets() ? `<a class="btn btn-sm" href="${spaceHref}">维护空间归属</a>` : ''}
    </div>
    <dl class="fact-grid">
      <div><dt>工程桩号区间</dt><dd>${escapeHtml(formatIntervalCompact(seg.start, seg.end))}</dd></div>
      <div><dt>中点桩号 / 段长</dt><dd>${seg.mid !== null ? station(seg.mid) : '待标定'} · ${meters(seg.length)} m</dd></div>
      <div><dt>绑定业务实例</dt><dd id="detail-biz-name">${lineHasAssets() ? (bind?.binding ? escapeHtml(bind.binding.business.name) : '尚未绑定业务实例') : '空间台账未关联'}</dd></div>
      <div><dt>业务运行状态</dt><dd id="detail-biz-status">${bind?.binding ? '读取中…' : '—'}</dd></div>
    </dl>
    ${seg.issues.length ? `
      <div class="detail-alert" role="note">
        <strong>校核告警（${seg.issues.length}）：${escapeHtml(seg.issues[0].message || seg.issues[0].code)}</strong>
        <a href="${lineHref(`/twin/mileage-calibration?tab=diagnostics&tagId=${seg.tagId}`, line.lineTagId)}">前往「里程标定与校核」处理 →</a>
      </div>
    ` : ''}
    ${lineHasAssets() ? `
      <div class="device-section">
        <div class="section-bar" style="margin-bottom:0">
          <h3>段内构件与设备（${devs.length}）</h3>
          <span class="section-count">单台直达大屏聚焦</span>
        </div>
        ${devs.length ? `
          <ul class="device-list">
            ${devs.map(dev => `
              <li class="device-row">
                <div class="device-meta">
                  <span class="device-name">${escapeHtml(dev.name)}</span>
                  <span class="device-sub">${escapeHtml(placementBusinessLabel(dev))} · ${escapeHtml(anchorSummary(dev.anchor))}</span>
                </div>
                <button type="button" class="focus-mini-btn" data-focus-dev="${dev.ref.id}" data-focus-dev-name="${escapeHtml(dev.name)}">
                  ${FOCUS_ICON}<span>聚焦</span>
                </button>
              </li>
            `).join('')}
          </ul>
        ` : '<div class="empty-state">该工程段暂未挂载构件或设备摆放实例。</div>'}
      </div>
    ` : ''}
    <div class="advanced-box">
      <button type="button" class="disclosure-btn" id="detail-adv-toggle" aria-expanded="false" aria-controls="detail-adv-body">
        <span>工程测量与定位参数（高级）</span>
        <svg class="disclosure-caret" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>
      </button>
      <div id="detail-adv-body" class="disclosure-body" hidden></div>
    </div>
  `

  byId('back-to-block-btn')?.addEventListener('click', () => {
    selection = { kind: 'block', blockId: blk.id }
    updateUrl({ tagId: null })
    renderTable(computeFilteredGroups())
    void renderDetail()
  })
  byId('detail-focus-seg-btn')?.addEventListener('click', () => {
    focusBridge.focus({
      object: { kind: 'segment', id: seg.tagId },
      refText: seg.ref,
      label: `${monomer.name} / ${line.name} / ${seg.codeName}`,
      level: '工程段',
    })
  })
  detailEl.querySelectorAll('[data-focus-dev]').forEach(btn => {
    btn.addEventListener('click', () => {
      focusBridge.focus({
        object: { kind: 'placement', id: Number(btn.dataset.focusDev) },
        refText: `placement:${btn.dataset.focusDev}`,
        label: `${monomer.name} / ${line.name} / ${btn.dataset.focusDevName}`,
        level: '构件与设备',
      })
    })
  })

  let loadedAdvanced = false
  const advBtn = byId('detail-adv-toggle')
  const advBody = byId('detail-adv-body')
  advBtn?.addEventListener('click', () => {
    const open = advBtn.getAttribute('aria-expanded') !== 'true'
    advBtn.setAttribute('aria-expanded', String(open))
    advBody.hidden = !open
    if (open && !loadedAdvanced) {
      loadedAdvanced = true
      void loadAdvancedMeasurement(line.lineTagId, seg.tagId, advBody, controller.signal)
    }
  })

  // 若绑定了业务实例，异步补全业务状态文本
  if (bind?.binding?.business?.id) {
    const biz = await fetchOptionalJson(`/twin/api/business-objects/${encodeURIComponent(bind.binding.business.id)}`, controller.signal)
    if (!controller.signal.aborted) {
      const statusEl = byId('detail-biz-status')
      if (statusEl) {
        statusEl.textContent = biz?.status?.text
          ? `${biz.status.text}${biz.status.updatedAt ? `（${biz.status.updatedAt.slice(0, 10)}）` : ''}`
          : '已绑定（暂无人工状态）'
      }
    }
  }
}

async function runSearch(focusTagId = null) {
  const line = currentLine()
  if (!line || !activeLineData) return
  const raw = searchInput.value.trim()
  updateUrl({ chainage: raw || null })
  searchRequest?.abort()
  hitTagIds.clear()
  hitBlockIds.clear()

  if (!raw) {
    setSearchFeedback('')
    const groups = computeFilteredGroups()
    renderStrip()
    renderTable(groups)
    void renderDetail()
    return
  }

  const parsed = parseChainageText(raw)
  if (parsed !== null) {
    const controller = new AbortController()
    searchRequest = controller
    setSearchFeedback('正在按桩号定位…')
    try {
      const res = await query('chainage', { lineTagId: line.lineTagId, chainage: raw }, controller.signal)
      if (controller.signal.aborted) return
      const hits = res.data?.hits ?? []
      if ((res.code === 0 || (res.status === 409 && hits.length > 0)) && hits.length > 0) {
        for (const hit of hits) hitTagIds.add(hit.tagId)
        for (const blk of activeBlocks) {
          if (blk.segments.some(s => hitTagIds.has(s.tagId))) {
            hitBlockIds.add(blk.id)
            expandedBlocks.add(blk.id)
          }
        }
        const targetId = (focusTagId && hits.some(h => h.tagId === focusTagId)) ? focusTagId : hits[0].tagId
        const ownerBlock = activeBlocks.find(b => b.segments.some(s => s.tagId === targetId))
        if (ownerBlock) selection = { kind: 'segment', blockId: ownerBlock.id, tagId: targetId }
        const resolvedLabel = Number.isFinite(res.data?.chainage) ? station(res.data.chainage) : raw
        setSearchFeedback(
          hits.length > 1
            ? `桩号 ${resolvedLabel} 位于交界处，命中 ${hits.length} 个相邻子段（已自动展开）。`
            : `桩号 ${resolvedLabel} 命中工程段 ${ownerBlock?.segments.find(s => s.tagId === targetId)?.codeName ?? `#${targetId}`}。`,
          hits.length > 1 ? 'warning' : '',
        )
        const groups = computeFilteredGroups()
        renderStrip()
        renderTable(groups)
        void renderDetail()
      } else {
        setSearchFeedback(res.message || '桩号未命中任何工程段。', res.status === 404 || res.status === 422 ? 'warning' : 'danger')
        const groups = computeFilteredGroups()
        renderStrip()
        renderTable(groups)
      }
    } catch (error) {
      if (!controller.signal.aborted) setSearchFeedback(error.message || '桩号查询失败。', 'danger')
    }
    return
  }

  // 非桩号文本：按段编码 / 编号 / 设备名筛选
  const groups = computeFilteredGroups()
  const subCount = groups.reduce((s, g) => s + g.segments.length, 0)
  setSearchFeedback(
    subCount > 0 ? `按「${raw}」匹配 ${groups.length} 个百米大段、${subCount} 个子段。` : `未找到与「${raw}」匹配的工程段或设备。`,
    subCount > 0 ? '' : 'warning',
  )
  if (groups.length > 0 && (!selection || !groups.some(g => g.block.id === selection.blockId))) {
    selection = { kind: 'block', blockId: groups[0].block.id }
  }
  renderStrip()
  renderTable(groups)
  void renderDetail()
}

export async function showLineOverview({ focusTagId = null, initialChainage = null } = {}) {
  const monomer = currentMonomer()
  const line = currentLine()
  if (!monomer || !line) return

  lineRequest?.abort()
  const controller = new AbortController()
  lineRequest = controller
  updateUrl({ lineTagId: line.lineTagId })
  activeLineData = null
  activeBlocks = []
  expandedBlocks.clear()
  selection = null
  hitTagIds.clear()
  hitBlockIds.clear()
  setSearchFeedback('')
  renderMonomerBand()
  renderLineTabs()
  setNotice(`正在读取 ${monomer.name} / ${line.name} 分段数据…`)

  try {
    const spansRes = await query('linear-spans', { lineTagId: line.lineTagId }, controller.signal)
    if (controller.signal.aborted) return
    const conflicted = spansRes.status === 409 && Array.isArray(spansRes.data?.conflicts)
    if (spansRes.code !== 0 && !conflicted) throw new Error(spansRes.message || '线路布局读取失败。')

    activeLineData = conflicted
      ? { ok: false, lineTagId: line.lineTagId, order: [], spans: [], lengths: {}, conflicts: spansRes.data.conflicts, diagnostics: [] }
      : spansRes.data

    if (!activeLineData.ok) {
      setNotice(`${line.name}存在 ${activeLineData.conflicts.length} 项布局冲突，请前往「里程标定与校核」排查。`, 'danger')
      overviewGrid.hidden = true
      stripWrap.hidden = true
      renderMonomerBand()
      renderLineTabs()
      return
    }

    const spanMap = new Map(activeLineData.spans.map(s => [s.tagId, s]))
    const orderedSpans = activeLineData.order.map(id => spanMap.get(id)).filter(Boolean)
    activeBlocks = groupSegmentsIntoBlocks(orderedSpans, {
      blockMeters: 100,
      lineTagId: line.lineTagId,
      lineName: line.name,
      lengths: activeLineData.lengths,
      diagnostics: activeLineData.diagnostics,
    })

    await loadOptionalAssetsForLine(line, activeLineData.order, controller.signal)
    if (controller.signal.aborted) return

    setNotice('')
    overviewGrid.hidden = false

    if (focusTagId) {
      const owner = activeBlocks.find(b => b.segments.some(s => s.tagId === focusTagId))
      if (owner) {
        expandedBlocks.add(owner.id)
        selection = { kind: 'segment', blockId: owner.id, tagId: focusTagId }
      }
    }
    if (!selection && activeBlocks.length > 0) {
      expandedBlocks.add(activeBlocks[0].id)
      selection = { kind: 'block', blockId: activeBlocks[0].id }
    }

    renderMonomerBand()
    renderLineTabs()

    if (initialChainage) {
      searchInput.value = initialChainage
      await runSearch(focusTagId)
      return
    }

    const groups = computeFilteredGroups()
    renderStrip()
    renderTable(groups)
    void renderDetail()
  } catch (error) {
    if (!controller.signal.aborted) {
      setNotice(error.message || '读取单体线路数据失败。', 'danger')
      overviewGrid.hidden = true
      stripWrap.hidden = true
    }
  }
}

function downloadCsv(tagIds) {
  if (!activeLineData?.ok) return
  const line = currentLine()
  const csv = layoutCsv(activeLineData, tagIds ? { tagIds } : undefined)
  if (!csv) return
  const slug = `${(line?.name ?? `line-${line?.lineTagId}`).replace(/[\\/:*?"<>|\s]+/g, '-')}-${line?.lineTagId}`
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }))
  const a = document.createElement('a')
  a.href = url
  a.download = `${slug}-layout.csv`
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 0)
}

monomerFocusBtn.addEventListener('click', () => {
  const m = currentMonomer()
  if (!m?.hasEngineeringObject) return
  focusBridge.focus({ object: { kind: 'tunnel', id: m.id }, refText: m.ref, label: `${m.name}（全单体）`, level: '单体' })
})

lineFocusBtn.addEventListener('click', () => {
  const m = currentMonomer()
  const l = currentLine()
  if (!l) return
  focusBridge.focus({ object: { kind: 'line', id: l.lineTagId }, refText: `line:${l.lineTagId}`, label: `${m.name} / ${l.name}`, level: '线路' })
})

searchForm.addEventListener('submit', event => {
  event.preventDefault()
  void runSearch()
})

statusFilter.addEventListener('change', () => {
  if (statusFilter.value !== 'all') {
    for (const blk of activeBlocks) expandedBlocks.add(blk.id)
  }
  const groups = computeFilteredGroups()
  renderStrip()
  renderTable(groups)
  void renderDetail()
})

toggleExpandAllBtn.addEventListener('click', () => {
  const groups = computeFilteredGroups()
  const allExpanded = groups.length > 0 && groups.every(g => expandedBlocks.has(g.block.id))
  if (allExpanded) expandedBlocks.clear()
  else for (const g of groups) expandedBlocks.add(g.block.id)
  renderTable(groups)
  void renderDetail()
})

exportBtn.addEventListener('click', () => {
  const groups = computeFilteredGroups()
  const ids = groups.flatMap(g => g.segments.map(s => s.tagId))
  downloadCsv(ids)
})

exportAllBtn.addEventListener('click', () => downloadCsv())

async function boot() {
  try {
    const [linesRes, roots] = await Promise.all([
      query('lines'),
      hasAssetsMenu() ? fetchOptionalJson('/twin/api/engineering-objects') : Promise.resolve(null),
    ])
    if (linesRes.code !== 0) throw new Error(linesRes.message || '线路目录加载失败。')
    const lines = linesRes.data ?? []
    if (!lines.length) {
      setNotice('暂无已配置线路/通道的工程单体。', 'warning')
      return
    }

    const membersByRoot = new Map()
    if (Array.isArray(roots)) {
      await Promise.all(roots.filter(r => r?.ref?.kind === 'tunnel').map(async root => {
        const members = await fetchOptionalJson(`/twin/api/engineering-objects/tunnel/${root.ref.id}/members`)
        if (Array.isArray(members)) membersByRoot.set(root.ref.id, members)
      }))
    }

    catalog = buildMonomerCatalog({ lines, roots, membersByRoot })
    if (!catalog.length) {
      setNotice('暂无已配置线路/通道的工程单体。', 'warning')
      return
    }

    const requestedLine = Number(initialParams.get('lineTagId'))
    const requestedTag = Number(initialParams.get('tagId')) || null
    const requestedChainage = initialParams.get('chainage')
    if (requestedLine) {
      catalog.forEach((m, mi) => {
        const li = m.lines.findIndex(l => l.lineTagId === requestedLine)
        if (li >= 0) { monomerIdx = mi; lineIdx = li }
      })
    }

    monomerBand.hidden = false
    lineControlBand.hidden = false
    await showLineOverview({ focusTagId: requestedTag, initialChainage: requestedChainage })
  } catch (error) {
    setNotice(error.message || '孪生单体数据加载失败。', 'danger')
  }
}

await boot()
