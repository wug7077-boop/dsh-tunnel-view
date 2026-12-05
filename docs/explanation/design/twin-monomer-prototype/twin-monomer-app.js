const FOCUS_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M12 2v4m0 12v4M2 12h4m12 0h4"/></svg>'
const CHEVRON_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 6 6 6-6 6"/></svg>'

const AXIS_LABEL = { x: 'X 轴', y: 'Y 轴', z: 'Z 轴' }
const DIR_LABEL = { positive: '正方向递增', negative: '负方向递增' }
const SOURCE_LABEL = { design: '设计', 'as-built': '竣工', surveyed: '实测', 'derived-arc': '推导弧长' }

function station(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return '暂无桩号'
  const normalized = Math.round(value * 1000) / 1000
  const sign = normalized < 0 ? '-' : ''
  const abs = Math.abs(normalized)
  const km = Math.floor(abs / 1000)
  const [meters, fraction] = (abs - km * 1000).toFixed(3).split('.')
  const decimal = fraction.replace(/0+$/, '')
  return `${sign}K${km}+${meters.padStart(3, '0')}${decimal ? `.${decimal}` : ''}`
}

function intervalText(item) {
  if (item.start === null || item.end === null) return '待标定'
  return `${station(item.start)}–${station(item.end)}`
}

function parseChainage(raw) {
  const cleaned = String(raw ?? '').trim().toUpperCase()
  if (!cleaned) return null
  const num = cleaned.match(/^(-?\d+(?:\.\d+)?)$/)
  if (num) return Number(num[1])
  const match = cleaned.match(/^(?:[ZYEKW]{1,2})?K(\d+)\+(\d{1,3})(?:\.(\d+))?$/)
  if (!match) return null
  const km = Number(match[1])
  const m = Number(match[2].padEnd(3, '0'))
  const frac = match[3] ? Number('0.' + match[3]) : 0
  return km * 1000 + m + frac
}

function escapeHtml(text) {
  return String(text ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[ch])
}

function allSegmentsOf(line) {
  return line.blocks.flatMap(b => b.segments)
}

function initDrawer() {
  const toggle = document.getElementById('admin-menu-toggle')
  if (!toggle) return
  toggle.addEventListener('click', () => {
    const open = document.body.toggleAttribute('data-menu-open')
    toggle.setAttribute('aria-expanded', String(open))
  })
}

function createStageFocusController() {
  const bar = document.getElementById('stage-feedback-bar')
  const titleEl = document.getElementById('stage-feedback-text')
  const refEl = document.getElementById('stage-feedback-ref')
  const dismissBtn = document.getElementById('stage-feedback-dismiss')
  const boardSelect = document.getElementById('stage-board-target')
  if (dismissBtn && bar) {
    dismissBtn.addEventListener('click', () => { bar.hidden = true })
  }
  return function triggerFocus({ ref, label, level }) {
    if (!bar || !titleEl || !refEl) return
    const board = boardSelect ? boardSelect.value : '全线大屏 · 作业三屏'
    const ms = 28 + (Math.abs(ref.split('').reduce((acc, ch) => acc + ch.charCodeAt(0), 0)) % 35)
    titleEl.textContent = `已推送${level}聚焦指令 → ${label}（${board}已响应 · ${ms} ms）`
    refEl.textContent = ref
    bar.hidden = false
  }
}

async function loadData() {
  const res = await fetch('_shared/data.json')
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

function bootOverview(data) {
  const focusStage = createStageFocusController()
  const params = new URLSearchParams(location.search)
  const requestedLine = Number(params.get('line'))
  const requestedSeg = Number(params.get('segment'))

  let monomerIdx = 0
  let lineIdx = 1 // 默认展示田东隧道右线（含 YK8_010-110 与 YK8_000-010 告警段）
  /** 当前右侧详情选中项：{ kind: 'block', blockId } 或 { kind: 'segment', blockId, tagId } */
  let selection = null
  /** 已展开显示 10m 最小颗粒段的百米大段 ID 集合 */
  let expandedBlocks = new Set()
  let hitTagIds = new Set()
  let hitBlockIds = new Set()

  if (requestedLine) {
    data.monomers.forEach((m, mi) => {
      const li = m.lines.findIndex(l => l.lineTagId === requestedLine)
      if (li >= 0) { monomerIdx = mi; lineIdx = li }
    })
  }

  const monomerTabsEl = document.getElementById('monomer-tabs')
  const monomerMetaEl = document.getElementById('monomer-meta')
  const monomerFocusBtn = document.getElementById('focus-monomer-btn')
  const metricStripEl = document.getElementById('metric-strip')
  const lineTabsEl = document.getElementById('line-tabs')
  const lineFocusBtn = document.getElementById('focus-line-btn')
  const lineCalLink = document.getElementById('goto-calibration-btn')
  const searchForm = document.getElementById('overview-search-form')
  const searchInput = document.getElementById('overview-search-input')
  const statusFilter = document.getElementById('overview-status-filter')
  const exportBtn = document.getElementById('export-ledger-btn')
  const quickHintsEl = document.getElementById('quick-search-feedback')
  const stripEl = document.getElementById('segment-strip')
  const stripRangeEl = document.getElementById('strip-range-label')
  const tableBodyEl = document.getElementById('segment-ledger-body')
  const ledgerCountEl = document.getElementById('ledger-count')
  const toggleExpandAllBtn = document.getElementById('toggle-expand-all-btn')
  const detailEl = document.getElementById('segment-detail-content')

  const currentMonomer = () => data.monomers[monomerIdx]
  const currentLine = () => currentMonomer().lines[lineIdx] ?? currentMonomer().lines[0]

  function initDefaultSelection() {
    const line = currentLine()
    if (requestedSeg) {
      for (const blk of line.blocks) {
        const hit = blk.segments.find(s => s.tagId === requestedSeg)
        if (hit) {
          expandedBlocks = new Set([blk.id])
          selection = { kind: 'segment', blockId: blk.id, tagId: hit.tagId }
          return
        }
      }
    }
    const firstBlock = line.blocks[0]
    expandedBlocks = firstBlock ? new Set([firstBlock.id]) : new Set()
    selection = firstBlock ? { kind: 'block', blockId: firstBlock.id } : null
  }

  function renderMonomerBand() {
    const monomer = currentMonomer()
    monomerTabsEl.innerHTML = data.monomers.map((m, idx) => `
      <button type="button" class="segmented-tab" role="tab"
        aria-selected="${idx === monomerIdx}" data-monomer-idx="${idx}">
        ${escapeHtml(m.name)}
      </button>
    `).join('')

    monomerTabsEl.querySelectorAll('[data-monomer-idx]').forEach(btn => {
      btn.addEventListener('click', () => {
        monomerIdx = Number(btn.dataset.monomerIdx)
        lineIdx = 0
        hitTagIds.clear()
        hitBlockIds.clear()
        searchInput.value = ''
        statusFilter.value = 'all'
        initDefaultSelection()
        renderAll()
      })
    })

    monomerMetaEl.textContent = `${monomer.category} · 仅展示已配置线路/通道的工程单体`

    const totalBlocks = monomer.lines.reduce((s, l) => s + l.totalBlocks, 0)
    const totalSegs = monomer.lines.reduce((s, l) => s + l.totalSegments, 0)
    const totalDevices = monomer.lines.reduce((s, l) => s + l.deviceCount, 0)
    const issueLines = monomer.lines.filter(l => l.status !== 'ready')
    const segs = monomer.lines.flatMap(allSegmentsOf)
    const starts = segs.map(s => s.start).filter(v => v !== null)
    const ends = segs.map(s => s.end).filter(v => v !== null)
    const coverage = starts.length ? `${station(Math.min(...starts))} – ${station(Math.max(...ends))}` : '待完成标定'

    metricStripEl.innerHTML = `
      <div class="metric-cell"><dt>已配置线路 / 通道</dt><dd>${monomer.lines.length} 条 <span class="metric-sub">${monomer.lines.map(l => l.name).join(' · ')}</span></dd></div>
      <div class="metric-cell"><dt>工程分段</dt><dd>${totalBlocks} 个百米段 <span class="metric-sub">${totalSegs} 个 10m 子段</span></dd></div>
      <div class="metric-cell"><dt>桩号覆盖范围</dt><dd>${escapeHtml(coverage)}</dd></div>
      <div class="metric-cell"><dt>已装构件与设备</dt><dd>${totalDevices} 项 <span class="metric-sub">可定位至大屏</span></dd></div>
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
    lineTabsEl.innerHTML = monomer.lines.map((item, idx) => `
      <button type="button" class="line-tab" role="tab"
        aria-selected="${idx === lineIdx}" data-line-idx="${idx}">
        <span class="line-tab-dot" data-status="${escapeHtml(item.status)}" aria-hidden="true"></span>
        <span>${escapeHtml(item.name)}</span>
        <span class="line-tab-meta">${item.totalBlocks} 大段 / ${item.totalSegments} 子段 · ${item.deviceCount} 项设备</span>
      </button>
    `).join('')

    lineTabsEl.querySelectorAll('[data-line-idx]').forEach(btn => {
      btn.addEventListener('click', () => {
        lineIdx = Number(btn.dataset.lineIdx)
        hitTagIds.clear()
        hitBlockIds.clear()
        searchInput.value = ''
        statusFilter.value = 'all'
        initDefaultSelection()
        renderAll()
      })
    })

    lineCalLink.href = `mileage-calibration.html?line=${line.lineTagId}`
    const issueCount = line.diagnostics.length + line.conflicts.length
    lineCalLink.textContent = issueCount > 0 ? `校核本线（${issueCount} 项告警）` : '里程标定与校核'
    lineCalLink.dataset.variant = issueCount > 0 ? 'accent-soft' : 'secondary'
  }

  function computeFiltered() {
    const line = currentLine()
    const raw = searchInput.value.trim()
    const mode = statusFilter.value
    const chainageVal = parseChainage(raw)
    hitTagIds = new Set()
    hitBlockIds = new Set()

    const matchesStatus = seg => {
      if (mode === 'warning') return seg.status !== 'ok'
      if (mode === 'has-devices') return seg.devices.length > 0
      if (mode === 'unbound') return !seg.businessBinding
      return true
    }

    const result = []
    if (chainageVal !== null) {
      for (const blk of line.blocks) {
        const subs = blk.segments.filter(s => s.start !== null && s.end !== null && chainageVal >= s.start && chainageVal <= s.end && matchesStatus(s))
        if (subs.length) {
          hitBlockIds.add(blk.id)
          subs.forEach(s => hitTagIds.add(s.tagId))
          expandedBlocks.add(blk.id)
          result.push({ block: blk, segments: subs, autoFilteredSubs: true })
        }
      }
      if (hitTagIds.size > 0) {
        quickHintsEl.textContent = hitTagIds.size > 1
          ? `桩号 ${station(chainageVal)} 位于交界处，命中 ${hitTagIds.size} 个相邻 10 m 子段（已自动展开）。`
          : `桩号 ${station(chainageVal)} 命中最小颗粒段 ${result[0].segments[0].name}（所属大段 ${result[0].block.name}）。`
      } else {
        quickHintsEl.textContent = `当前线路 ${line.name} 未命中桩号 ${station(chainageVal)}（覆盖范围：${line.chainageRange}）。`
      }
      return result
    }

    if (raw) {
      const kw = raw.toLowerCase()
      for (const blk of line.blocks) {
        const blockHit = blk.name.toLowerCase().includes(kw)
        const matchedSubs = blk.segments.filter(seg => {
          if (!matchesStatus(seg)) return false
          if (blockHit) return true
          const devText = seg.devices.map(d => `${d.name} ${d.type}`).join(' ').toLowerCase()
          return seg.name.toLowerCase().includes(kw) || String(seg.tagId).includes(kw) || devText.includes(kw)
        })
        if (matchedSubs.length) {
          hitBlockIds.add(blk.id)
          if (!blockHit) {
            matchedSubs.forEach(s => hitTagIds.add(s.tagId))
            expandedBlocks.add(blk.id)
          }
          result.push({ block: blk, segments: matchedSubs, autoFilteredSubs: !blockHit })
        }
      }
      quickHintsEl.textContent = `按「${raw}」匹配 ${result.length} 个百米大段、${result.reduce((s, r) => s + r.segments.length, 0)} 个 10 m 子段。`
      return result
    }

    quickHintsEl.textContent = ''
    for (const blk of line.blocks) {
      const subs = blk.segments.filter(matchesStatus)
      if (subs.length) {
        result.push({ block: blk, segments: subs, autoFilteredSubs: mode !== 'all' })
      }
    }
    return result
  }

  function renderStrip() {
    const line = currentLine()
    stripRangeEl.textContent = `${line.name} · 固定 100 m 分区（末节不足 100 m 按实际剩余长度）· ${line.chainageRange}`
    const selectedBlockId = selection?.blockId
    stripEl.innerHTML = line.blocks.map(blk => `
      <button type="button" class="strip-block${hitBlockIds.has(blk.id) ? ' is-hit' : ''}"
        data-status="${escapeHtml(blk.status)}"
        aria-pressed="${blk.id === selectedBlockId}"
        title="#${blk.seq} ${escapeHtml(blk.name)}（${blk.length} m · ${blk.subCount} 个子段）"
        data-strip-block="${blk.id}">
        <span>#${blk.seq}</span>
        <span class="strip-block-len">${blk.length}m</span>
      </button>
    `).join('')

    stripEl.querySelectorAll('[data-strip-block]').forEach(btn => {
      btn.addEventListener('click', () => {
        const blockId = btn.dataset.stripBlock
        expandedBlocks.add(blockId)
        selection = { kind: 'block', blockId }
        renderStrip()
        renderTable(computeFiltered())
        renderDetail()
      })
    })
  }

  function renderTable(groups) {
    const line = currentLine()
    const monomer = currentMonomer()
    const totalSubShown = groups.reduce((s, g) => s + g.segments.length, 0)
    ledgerCountEl.textContent = `${groups.length} / ${line.totalBlocks} 个百米大段 · ${totalSubShown} 个 10 m 子段`

    const allExpanded = groups.length > 0 && groups.every(g => expandedBlocks.has(g.block.id))
    toggleExpandAllBtn.textContent = allExpanded ? '收起全部 10m 段' : '展开全部 10m 段'

    if (!groups.length) {
      tableBodyEl.innerHTML = `<tr><td colspan="7"><div class="empty-state">当前条件下没有匹配的工程段，可清空搜索词或切换筛选状态。</div></td></tr>`
      return
    }

    const htmlParts = []
    for (const { block, segments, autoFilteredSubs } of groups) {
      const isExpanded = expandedBlocks.has(block.id)
      const blockSelected = selection?.kind === 'block' && selection.blockId === block.id
      const tone = block.status === 'ok' ? 'ok' : 'warning'
      const stateText = block.status === 'ok' ? '正常' : block.status === 'missing-mileage' ? '待标定' : `${block.warningCount} 项告警`
      const subBadge = autoFilteredSubs && segments.length !== block.subCount
        ? `命中 ${segments.length}/${block.subCount} 段`
        : `${block.subCount}×10m${block.length < 100 ? ' 尾段' : ''}`

      htmlParts.push(`
        <tr class="macro-row${blockSelected ? ' is-selected' : ''}" data-block-row="${block.id}">
          <td class="col-nowrap" data-label="序"><span class="seq-badge">#${block.seq}</span></td>
          <td data-label="工程段名称">
            <div class="macro-name-cell">
              <button type="button" class="expand-btn" data-toggle-block="${block.id}" aria-expanded="${isExpanded}" aria-label="${isExpanded ? '收起' : '展开'} ${escapeHtml(block.name)} 下的 10m 子段">
                ${CHEVRON_ICON}
              </button>
              <button type="button" class="seg-name-btn seg-code" data-select-block="${block.id}">${escapeHtml(block.name)}</button>
            </div>
          </td>
          <td class="col-nowrap" data-label="桩号区间">${escapeHtml(intervalText(block))}</td>
          <td class="col-nowrap" data-label="段长">${block.length}m</td>
          <td class="col-nowrap" data-label="设备">${block.deviceCount}项</td>
          <td class="col-nowrap" data-label="绑定">${block.boundCount}/${block.subCount}</td>
          <td data-label="操作">
            <div class="ledger-actions-cell">
              <span class="status-pill" data-tone="${tone}">${stateText}</span>
              <button type="button" class="focus-mini-btn" data-focus-block="${block.id}" aria-label="在大屏聚焦 ${escapeHtml(block.name)}">
                ${FOCUS_ICON}<span>聚焦</span>
              </button>
            </div>
          </td>
        </tr>
      `)

      if (isExpanded) {
        for (const seg of segments) {
          const segSelected = selection?.kind === 'segment' && selection.tagId === seg.tagId
          const segTone = seg.status === 'ok' ? 'ok' : 'warning'
          const segState = seg.status === 'ok' ? '正常' : seg.status === 'missing-mileage' ? '待标定' : '里程告警'
          htmlParts.push(`
            <tr class="sub-row${segSelected ? ' is-selected' : ''}${hitTagIds.has(seg.tagId) ? ' is-hit' : ''}" data-sub-row="${seg.tagId}" data-parent-block="${block.id}">
              <td class="col-nowrap" data-label="序"><span class="muted">${escapeHtml(seg.seq)}</span></td>
              <td data-label="最小颗粒段">
                <div class="sub-indent">
                  <button type="button" class="seg-name-btn seg-code" data-select-seg="${seg.tagId}" data-parent-block="${block.id}">${escapeHtml(seg.name)}</button>
                </div>
              </td>
              <td class="col-nowrap" data-label="桩号区间">${escapeHtml(intervalText(seg))}</td>
              <td class="col-nowrap" data-label="段长">${seg.length}m</td>
              <td class="col-nowrap" data-label="设备">${seg.devices.length}项</td>
              <td class="col-nowrap" data-label="绑定">${seg.businessBinding ? escapeHtml(seg.businessBinding.state) : '<span class="muted">未绑</span>'}</td>
              <td data-label="操作">
                <div class="ledger-actions-cell">
                  <span class="status-pill" data-tone="${segTone}">${segState}</span>
                  <button type="button" class="focus-mini-btn" data-focus-seg="${seg.tagId}" data-parent-block="${block.id}" aria-label="在大屏聚焦 ${escapeHtml(seg.name)}">
                    ${FOCUS_ICON}<span>聚焦</span>
                  </button>
                </div>
              </td>
            </tr>
          `)
        }
      }
    }

    tableBodyEl.innerHTML = htmlParts.join('')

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
        renderStrip()
        renderTable(groups)
        renderDetail()
      })
    })

    tableBodyEl.querySelectorAll('[data-focus-block]').forEach(btn => {
      btn.addEventListener('click', event => {
        event.stopPropagation()
        const id = btn.dataset.focusBlock
        const blk = line.blocks.find(b => b.id === id)
        if (!blk) return
        selection = { kind: 'block', blockId: id }
        renderStrip()
        renderTable(groups)
        renderDetail()
        focusStage({ ref: blk.ref, label: `${monomer.name} / ${line.name} / ${blk.name}（${blk.length} m 区段）`, level: '百米区段' })
      })
    })

    tableBodyEl.querySelectorAll('tr[data-sub-row]').forEach(tr => {
      tr.addEventListener('click', event => {
        if (event.target.closest('[data-focus-seg]')) return
        selection = { kind: 'segment', blockId: tr.dataset.parentBlock, tagId: Number(tr.dataset.subRow) }
        renderStrip()
        renderTable(groups)
        renderDetail()
      })
    })

    tableBodyEl.querySelectorAll('[data-focus-seg]').forEach(btn => {
      btn.addEventListener('click', event => {
        event.stopPropagation()
        const tagId = Number(btn.dataset.focusSeg)
        const blockId = btn.dataset.parentBlock
        const blk = line.blocks.find(b => b.id === blockId)
        const seg = blk?.segments.find(s => s.tagId === tagId)
        if (!seg) return
        selection = { kind: 'segment', blockId, tagId }
        renderStrip()
        renderTable(groups)
        renderDetail()
        focusStage({ ref: seg.ref, label: `${monomer.name} / ${line.name} / ${seg.name}`, level: '工程段' })
      })
    })
  }

  function renderDetail() {
    const monomer = currentMonomer()
    const line = currentLine()
    if (!selection) {
      detailEl.innerHTML = '<div class="empty-state">请选择百米大段或展开选择 10 m 工程段查看业务详情。</div>'
      return
    }

    const blk = line.blocks.find(b => b.id === selection.blockId) ?? line.blocks[0]
    if (!blk) return

    if (selection.kind === 'block') {
      const tone = blk.status === 'ok' ? 'ok' : 'warning'
      const stateLabel = blk.status === 'ok' ? '区段正常' : blk.status === 'missing-mileage' ? '待完成标定' : `含 ${blk.warningCount} 个告警子段`
      const allDevs = blk.segments.flatMap(s => s.devices.map(d => ({ ...d, segName: s.name })))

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
          <button type="button" class="btn btn-sm" data-variant="primary" id="detail-focus-block-btn">
            ${FOCUS_ICON}<span>在大屏聚焦此区段</span>
          </button>
          <button type="button" class="btn btn-sm" id="detail-toggle-subs-btn">${expandedBlocks.has(blk.id) ? '收起 10m 子段' : '展开 10m 子段'}</button>
        </div>
        <dl class="fact-grid">
          <div><dt>区段桩号区间</dt><dd>${escapeHtml(intervalText(blk))}</dd></div>
          <div><dt>区段长度 / 子段</dt><dd>${blk.length} m · ${blk.subCount} 个子段</dd></div>
          <div><dt>区段构件与设备</dt><dd>${blk.deviceCount} 项</dd></div>
          <div><dt>业务台账覆盖</dt><dd>已绑定 ${blk.boundCount} / ${blk.subCount} 段</dd></div>
        </dl>
        <div class="device-section">
          <div class="section-bar" style="margin-bottom:0">
            <h3>下属 10 m 最小颗粒段（${blk.subCount}）</h3>
            <span class="section-count">点击查看单段详情</span>
          </div>
          <div class="sub-pills-grid">
            ${blk.segments.map(s => `
              <button type="button" class="sub-pill-btn" data-status="${escapeHtml(s.status)}" data-jump-sub="${s.tagId}">
                <span>${escapeHtml(s.name)}</span>
                <span class="muted">${s.length}m · ${s.devices.length}项</span>
              </button>
            `).join('')}
          </div>
        </div>
        <div class="device-section">
          <div class="section-bar" style="margin-bottom:0">
            <h3>区段内构件与设备汇总（${allDevs.length}）</h3>
            <span class="section-count">单台直达聚焦</span>
          </div>
          ${allDevs.length ? `
            <ul class="device-list">
              ${allDevs.slice(0, 6).map(dev => `
                <li class="device-row">
                  <div class="device-meta">
                    <span class="device-name">${escapeHtml(dev.name)}</span>
                    <span class="device-sub">${escapeHtml(dev.segName)} · ${escapeHtml(dev.type)} · ${escapeHtml(dev.state)}</span>
                  </div>
                  <button type="button" class="focus-mini-btn" data-focus-dev="${dev.id}" data-focus-dev-name="${escapeHtml(dev.name)}">
                    ${FOCUS_ICON}<span>聚焦</span>
                  </button>
                </li>
              `).join('')}
            </ul>
          ` : '<div class="empty-state">该百米区段暂未挂载构件与设备。</div>'}
        </div>
      `

      document.getElementById('detail-focus-block-btn')?.addEventListener('click', () => {
        focusStage({ ref: blk.ref, label: `${monomer.name} / ${line.name} / ${blk.name}`, level: '百米区段' })
      })
      document.getElementById('detail-toggle-subs-btn')?.addEventListener('click', () => {
        if (expandedBlocks.has(blk.id)) expandedBlocks.delete(blk.id)
        else expandedBlocks.add(blk.id)
        renderTable(computeFiltered())
        renderDetail()
      })
      detailEl.querySelectorAll('[data-jump-sub]').forEach(btn => {
        btn.addEventListener('click', () => {
          expandedBlocks.add(blk.id)
          selection = { kind: 'segment', blockId: blk.id, tagId: Number(btn.dataset.jumpSub) }
          renderTable(computeFiltered())
          renderDetail()
        })
      })
      detailEl.querySelectorAll('[data-focus-dev]').forEach(btn => {
        btn.addEventListener('click', () => {
          focusStage({ ref: `placement:${btn.dataset.focusDev}`, label: `${monomer.name} / ${line.name} / ${btn.dataset.focusDevName}`, level: '构件与设备' })
        })
      })
      return
    }

    const seg = blk.segments.find(s => s.tagId === selection.tagId) ?? blk.segments[0]
    if (!seg) return
    const tone = seg.status === 'ok' ? 'ok' : 'warning'
    const stateLabel = seg.status === 'ok' ? '状态正常' : seg.status === 'missing-mileage' ? '待完成标定' : '需复核标定'

    detailEl.innerHTML = `
      <div>
        <div class="detail-breadcrumb">
          <span>${escapeHtml(monomer.name)}</span><span>/</span>
          <span>${escapeHtml(line.name)}</span><span>/</span>
          <button type="button" class="seg-name-btn seg-code" style="font-size:12px;" id="back-to-block-btn">${escapeHtml(blk.name)}</button><span>/</span>
          <span>最小颗粒段（${seg.length} m）</span>
        </div>
        <div class="detail-title-row">
          <h2 class="seg-code">${escapeHtml(seg.name)}</h2>
          <span class="status-pill" data-tone="${tone}">${stateLabel}</span>
        </div>
      </div>
      <div class="detail-actions">
        <button type="button" class="btn btn-sm" data-variant="primary" id="detail-focus-seg-btn">
          ${FOCUS_ICON}<span>在大屏聚焦此段</span>
        </button>
        <button type="button" class="btn btn-sm" id="detail-goto-assembly">查看装配与业务</button>
        <button type="button" class="btn btn-sm" id="detail-goto-space">维护空间归属</button>
      </div>
      <dl class="fact-grid">
        <div><dt>工程桩号区间</dt><dd>${escapeHtml(intervalText(seg))}</dd></div>
        <div><dt>中点桩号 / 段长</dt><dd>${seg.mid !== null ? station(seg.mid) : '待标定'} · ${seg.length} m</dd></div>
        <div><dt>绑定业务实例</dt><dd>${seg.businessBinding ? escapeHtml(seg.businessBinding.name) : '尚未绑定业务实例'}</dd></div>
        <div><dt>业务运行状态</dt><dd>${seg.businessBinding ? `${escapeHtml(seg.businessBinding.state)}（${seg.businessBinding.updatedAt}）` : '—'}</dd></div>
      </dl>
      ${seg.warningNote ? `
        <div class="detail-alert" role="note">
          <strong>校核提示：${escapeHtml(seg.warningNote)}</strong>
          <a href="mileage-calibration.html?line=${line.lineTagId}&segment=${seg.tagId}" data-od-goto="mileage-calibration">前往「里程标定与校核」处理 →</a>
        </div>
      ` : ''}
      <div class="device-section">
        <div class="section-bar" style="margin-bottom:0">
          <h3>段内构件与设备（${seg.devices.length}）</h3>
          <span class="section-count">点击单台聚焦大屏</span>
        </div>
        ${seg.devices.length ? `
          <ul class="device-list">
            ${seg.devices.map(dev => `
              <li class="device-row">
                <div class="device-meta">
                  <span class="device-name">${escapeHtml(dev.name)}</span>
                  <span class="device-sub">${escapeHtml(dev.type)}（${escapeHtml(dev.category)}）· ${escapeHtml(dev.anchorMode)} · ${escapeHtml(dev.state)}</span>
                </div>
                <button type="button" class="focus-mini-btn" data-focus-dev="${dev.id}" aria-label="在大屏聚焦 ${escapeHtml(dev.name)}">
                  ${FOCUS_ICON}<span>聚焦</span>
                </button>
              </li>
            `).join('')}
          </ul>
        ` : '<div class="empty-state">该 10 m 工程段暂未挂载机电设备或构件摆放实例。</div>'}
      </div>
      <div class="advanced-box">
        <button type="button" class="disclosure-btn" id="detail-adv-toggle" aria-expanded="false" aria-controls="detail-adv-body">
          <span>工程测量与定位参数（高级）</span>
          <svg class="disclosure-caret" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>
        </button>
        <div id="detail-adv-body" class="disclosure-body" hidden>
          <dl class="advanced-kv" style="margin:0;">
            <dt>对象引用</dt><dd>${escapeHtml(seg.ref)}（内部编号 #${seg.tagId}）</dd>
            <dt>沿线累计距离</dt><dd>${seg.linearStart} – ${seg.linearEnd} m（${escapeHtml(seg.lengthSource)}）</dd>
            <dt>定位偏移</dt><dd>X ${seg.positioning.offset[0]} m · Y ${seg.positioning.offset[1]} m · Z ${seg.positioning.offset[2]} m</dd>
            <dt>主轴 / 旋转角</dt><dd>${escapeHtml(seg.positioning.axis)} 轴 · ${seg.positioning.rotation.join(' / ')}</dd>
            <dt>定位来源 / 锚点链</dt><dd>${escapeHtml(seg.positioning.source)} · ${escapeHtml(seg.positioning.anchorChain.join(' → '))}</dd>
            <dt>全线弯曲状态</dt><dd>${escapeHtml(line.bendSummary)}</dd>
          </dl>
        </div>
      </div>
    `

    document.getElementById('back-to-block-btn')?.addEventListener('click', () => {
      selection = { kind: 'block', blockId: blk.id }
      renderTable(computeFiltered())
      renderDetail()
    })
    const advBtn = document.getElementById('detail-adv-toggle')
    const advBody = document.getElementById('detail-adv-body')
    advBtn?.addEventListener('click', () => {
      const next = advBtn.getAttribute('aria-expanded') !== 'true'
      advBtn.setAttribute('aria-expanded', String(next))
      advBody.hidden = !next
    })
    document.getElementById('detail-focus-seg-btn')?.addEventListener('click', () => {
      focusStage({ ref: seg.ref, label: `${monomer.name} / ${line.name} / ${seg.name}`, level: '工程段' })
    })
    document.getElementById('detail-goto-assembly')?.addEventListener('click', () => {
      focusStage({ ref: seg.ref, label: `将跳转装配管理查看 ${seg.name}（原型演示）`, level: '业务跳转' })
    })
    document.getElementById('detail-goto-space')?.addEventListener('click', () => {
      focusStage({ ref: seg.ref, label: `将跳转空间与对象维护 ${seg.name}（原型演示）`, level: '业务跳转' })
    })
    detailEl.querySelectorAll('[data-focus-dev]').forEach(btn => {
      btn.addEventListener('click', () => {
        const dev = seg.devices.find(d => d.id === Number(btn.dataset.focusDev))
        if (dev) focusStage({ ref: dev.ref, label: `${monomer.name} / ${line.name} / ${dev.name}`, level: '构件与设备' })
      })
    })
  }

  function renderAll() {
    renderMonomerBand()
    renderLineTabs()
    const groups = computeFiltered()
    if (hitTagIds.size > 0 && groups.length > 0) {
      selection = { kind: 'segment', blockId: groups[0].block.id, tagId: groups[0].segments[0].tagId }
    } else if (!selection || !groups.some(g => g.block.id === selection.blockId)) {
      selection = groups[0] ? { kind: 'block', blockId: groups[0].block.id } : null
    }
    renderStrip()
    renderTable(groups)
    renderDetail()
  }

  monomerFocusBtn?.addEventListener('click', () => {
    const m = currentMonomer()
    focusStage({ ref: m.ref, label: `${m.name}（全单体）`, level: '单体' })
  })
  lineFocusBtn?.addEventListener('click', () => {
    const m = currentMonomer()
    const l = currentLine()
    focusStage({ ref: l.ref, label: `${m.name} / ${l.name}`, level: '线路' })
  })
  searchForm?.addEventListener('submit', event => {
    event.preventDefault()
    renderAll()
  })
  statusFilter?.addEventListener('change', () => {
    if (statusFilter.value !== 'all') {
      currentLine().blocks.forEach(b => expandedBlocks.add(b.id))
    }
    renderAll()
  })
  toggleExpandAllBtn?.addEventListener('click', () => {
    const groups = computeFiltered()
    const allExpanded = groups.length > 0 && groups.every(g => expandedBlocks.has(g.block.id))
    if (allExpanded) expandedBlocks.clear()
    else groups.forEach(g => expandedBlocks.add(g.block.id))
    renderTable(groups)
    renderDetail()
  })
  exportBtn?.addEventListener('click', () => {
    const m = currentMonomer()
    const l = currentLine()
    const groups = computeFiltered()
    const count = groups.reduce((s, g) => s + g.segments.length, 0)
    focusStage({ ref: l.ref, label: `已生成 CSV 台账（${m.name}-${l.name}，共 ${count} 条 10 m 工程段）`, level: '台账导出' })
  })

  initDefaultSelection()
  renderAll()
}

function bootCalibration(data) {
  const focusStage = createStageFocusController()
  const params = new URLSearchParams(location.search)
  const requestedLine = Number(params.get('line'))

  let activeLineId = requestedLine || 6035
  let dirty = false
  let savedOverrides = new Map()

  const healthGroupsEl = document.getElementById('monomer-health-groups')
  const sourceBadgeEl = document.getElementById('cal-source-badge')
  const ruleSummaryEl = document.getElementById('rule-summary-text')
  const impactScopeEl = document.getElementById('impact-scope-note')
  const form = document.getElementById('calibration-form')
  const fields = form.elements
  const noCalCheckbox = document.getElementById('no-calibration')
  const fieldset = document.getElementById('calibration-fields')
  const stationOut = document.getElementById('origin-station-output')
  const statusNotice = document.getElementById('calibration-notice')
  const baselineRowsEl = document.getElementById('baseline-compare-rows')
  const diagTabBtn = document.getElementById('tab-diagnostics')
  const previewTabBtn = document.getElementById('tab-preview')
  const diagPanel = document.getElementById('panel-diagnostics')
  const previewPanel = document.getElementById('panel-preview')
  const diagCountBadge = document.getElementById('diag-tab-count')
  const diagBodyEl = document.getElementById('diagnostics-body')
  const previewSummaryEl = document.getElementById('preview-summary-rows')
  const previewSamplesEl = document.getElementById('preview-sample-rows')
  const previewChangesEl = document.getElementById('preview-changes-list')
  const previewCaptionEl = document.getElementById('preview-caption')
  const resetDraftBtn = document.getElementById('reset-draft-btn')
  const restoreBtn = document.getElementById('restore-default-btn')

  function findContext() {
    for (const monomer of data.monomers) {
      const line = monomer.lines.find(l => l.lineTagId === activeLineId)
      if (line) return { monomer, line }
    }
    return { monomer: data.monomers[0], line: data.monomers[0].lines[0] }
  }

  function effectiveCalibration(line) {
    return savedOverrides.get(line.lineTagId) ?? line.calibration
  }

  function draftFromForm() {
    return {
      noCalibration: noCalCheckbox.checked,
      axis: fields.axis.value,
      increasesToward: fields.increasesToward.value,
      originAxisValue: Number(fields.originAxisValue.value),
      originChainage: Number(fields.originChainage.value),
      calibrationSource: fields.calibrationSource.value,
      calibrationRevision: fields.calibrationRevision.value.trim(),
      mismatchMeters: Number(fields.mismatchMeters.value),
    }
  }

  function updateRulePreview() {
    const draft = draftFromForm()
    fieldset.disabled = draft.noCalibration
    stationOut.textContent = !draft.noCalibration && Number.isFinite(draft.originChainage)
      ? `换算桩号：${station(draft.originChainage)}`
      : ''
    if (draft.noCalibration) {
      ruleSummaryEl.textContent = '当前草稿已设为「无标定」：保存后本线路将关闭桩号换算与桩号定位能力。'
    } else {
      ruleSummaryEl.textContent = `以空间 ${AXIS_LABEL[draft.axis]} ${draft.originAxisValue} m 为基准，对应工程桩号 ${station(draft.originChainage)}，沿${DIR_LABEL[draft.increasesToward]}；偏差容差 ${draft.mismatchMeters} m。`
    }
    resetDraftBtn.disabled = !dirty
  }

  function renderHealthBar() {
    healthGroupsEl.innerHTML = data.monomers.map(monomer => `
      <div class="health-monomer-group">
        <span class="health-monomer-name">${escapeHtml(monomer.name)}</span>
        ${monomer.lines.map(line => `
          <button type="button" class="health-chip" aria-pressed="${line.lineTagId === activeLineId}" data-pick-line="${line.lineTagId}">
            <span class="line-tab-dot" data-status="${escapeHtml(line.status)}" aria-hidden="true"></span>
            <span>${escapeHtml(line.name)}</span>
            <span class="line-tab-meta">${line.diagnostics.length ? `${line.diagnostics.length} 项告警` : '正常'}</span>
          </button>
        `).join('')}
      </div>
    `).join('')

    healthGroupsEl.querySelectorAll('[data-pick-line]').forEach(btn => {
      btn.addEventListener('click', () => {
        activeLineId = Number(btn.dataset.pickLine)
        dirty = false
        loadLineIntoForm()
      })
    })
  }

  function loadLineIntoForm() {
    const { monomer, line } = findContext()
    const cal = effectiveCalibration(line)
    renderHealthBar()

    sourceBadgeEl.textContent = cal.source === 'store'
      ? `数据库已保存 · 修订 #${cal.revision}`
      : '当前使用快照基线'

    impactScopeEl.textContent = `影响范围：${monomer.name} / ${line.name} 共 ${line.totalBlocks} 个百米区段（${line.totalSegments} 个 10 m 子段），其中 ${line.chainageAnchoredDevices} 台构件与设备采用桩号锚点定位；保存后大屏与装配定位将实时生效。`

    noCalCheckbox.checked = Boolean(cal.noCalibration)
    fields.axis.value = cal.axis ?? 'z'
    fields.increasesToward.value = cal.increasesToward ?? 'positive'
    fields.originAxisValue.value = cal.originAxisValue ?? 0
    fields.originChainage.value = cal.originChainage ?? 0
    fields.calibrationSource.value = cal.calibrationSource ?? 'design'
    fields.calibrationRevision.value = cal.calibrationRevision ?? 'design-01'
    fields.mismatchMeters.value = cal.mismatchMeters ?? 1.0

    restoreBtn.disabled = cal.source !== 'store'
    statusNotice.textContent = ''
    statusNotice.dataset.tone = ''

    const base = line.calibration.snapshotBaseline
    const rows = [
      ['标定状态', cal.noCalibration ? '无标定' : '已启用', base ? '已启用' : '无标定'],
      ['空间标定轴', cal.noCalibration ? '—' : AXIS_LABEL[cal.axis], base ? AXIS_LABEL[base.axis] : '—'],
      ['递增方向', cal.noCalibration ? '—' : DIR_LABEL[cal.increasesToward], base ? DIR_LABEL[base.increasesToward] : '—'],
      ['基准原点坐标', cal.noCalibration ? '—' : `${cal.originAxisValue} m`, base ? `${base.originAxisValue} m` : '—'],
      ['起算工程桩号', cal.noCalibration ? '—' : `${station(cal.originChainage)}（${cal.originChainage} m）`, base ? `${station(base.originChainage)}（${base.originChainage} m）` : '—'],
      ['标定来源 / 版本', cal.noCalibration ? '—' : `${SOURCE_LABEL[cal.calibrationSource]} · ${cal.calibrationRevision}`, base ? `${SOURCE_LABEL[base.calibrationSource]} · ${base.calibrationRevision}` : '—'],
      ['偏差容差', `${cal.mismatchMeters} m`, base ? `${base.mismatchMeters} m` : '—'],
    ]
    baselineRowsEl.innerHTML = rows.map(([k, cur, orig]) => `
      <tr${cur !== orig ? ' data-changed' : ''}><th>${k}</th><td>${escapeHtml(cur)}</td><td>${escapeHtml(orig)}</td></tr>
    `).join('')

    updateRulePreview()
    renderDiagnostics()
    renderPreview()
  }

  function renderDiagnostics() {
    const { monomer, line } = findContext()
    const total = line.conflicts.length + line.diagnostics.length
    diagCountBadge.textContent = String(total)
    if (total === 0) {
      diagBodyEl.innerHTML = `
        <div class="empty-state" style="background:var(--color-success-soft);color:var(--color-success);border:1px solid var(--color-success-border);">
          ${escapeHtml(monomer.name)} / ${escapeHtml(line.name)} 未发现布局冲突或里程告警；弯曲排查状态：${escapeHtml(line.bendSummary)}。
        </div>
      `
      return
    }
    diagBodyEl.innerHTML = `
      <div class="diag-card-list">
        ${line.diagnostics.map(item => `
          <article class="diag-item">
            <div class="diag-item-head">
              <strong>${escapeHtml(item.label)}</strong>
              <span class="status-pill${item.tagId ? ' seg-code' : ''}" data-tone="warning">${item.tagId ? escapeHtml(item.segmentName) : '全线级'}</span>
            </div>
            <p class="diag-item-desc">${escapeHtml(item.message)}</p>
            <div class="diag-item-actions">
              ${item.tagId ? `
                <button type="button" class="focus-mini-btn" data-diag-focus="${item.tagId}" data-diag-name="${escapeHtml(item.segmentName)}">
                  ${FOCUS_ICON}<span>大屏聚焦此段</span>
                </button>
                <a href="monomer-overview.html?line=${line.lineTagId}&segment=${item.tagId}" data-od-goto="monomer-overview">在单体总览定位 →</a>
              ` : `
                <button type="button" class="focus-mini-btn" data-diag-focus-line="1">
                  ${FOCUS_ICON}<span>大屏聚焦本线</span>
                </button>
              `}
            </div>
          </article>
        `).join('')}
        <article class="diag-item">
          <div class="diag-item-head">
            <strong>弯曲配置核对（只读）</strong>
            <span class="status-pill" data-tone="neutral">无异常</span>
          </div>
          <p class="diag-item-desc">${escapeHtml(line.bendSummary)}</p>
        </article>
      </div>
    `

    diagBodyEl.querySelectorAll('[data-diag-focus]').forEach(btn => {
      btn.addEventListener('click', () => {
        focusStage({
          ref: `segment:${btn.dataset.diagFocus}`,
          label: `${monomer.name} / ${line.name} / ${btn.dataset.diagName}`,
          level: '工程段',
        })
      })
    })
    diagBodyEl.querySelectorAll('[data-diag-focus-line]').forEach(btn => {
      btn.addEventListener('click', () => {
        focusStage({ ref: line.ref, label: `${monomer.name} / ${line.name}`, level: '线路' })
      })
    })
  }

  function renderPreview() {
    const { line } = findContext()
    const current = effectiveCalibration(line)
    const draft = draftFromForm()
    const allSegs = allSegmentsOf(line)
    const deltaOrigin = draft.noCalibration || current.noCalibration ? 0 : (draft.originChainage - current.originChainage)
    const curMismatch = line.diagnostics.filter(d => d.code === 'mileage-mismatch').length
    const curGap = line.diagnostics.filter(d => d.code === 'mileage-gap').length

    let draftMismatch = curMismatch
    if (draft.noCalibration) draftMismatch = 0
    else if (line.lineTagId === 6035 && (Math.abs(deltaOrigin + 1.4) <= 0.4 || draft.mismatchMeters >= 1.5)) draftMismatch = 0
    else if (Math.abs(deltaOrigin) >= 1.0 && curMismatch === 0) draftMismatch = 2

    const curValid = current.noCalibration ? 0 : line.totalSegments
    const draftValid = draft.noCalibration ? 0 : line.totalSegments
    const curStatus = current.noCalibration ? '缺少标定' : '可查桩号'
    const draftStatus = draft.noCalibration ? '缺少标定' : '可查桩号'

    previewCaptionEl.textContent = dirty
      ? '草稿试算已完成（尚未保存落库），以下展示当前生效配置与草稿的差异。'
      : '当前为已生效配置的基线投影结果；修改左侧参数并点击「试算预览」即可实时对比。'

    previewSummaryEl.innerHTML = [
      ['里程状态', curStatus, draftStatus],
      ['有效 10m 工程段', `${curValid} / ${line.totalSegments}`, `${draftValid} / ${line.totalSegments}`],
      ['偏差告警', String(curMismatch), String(draftMismatch)],
      ['里程缺口', String(curGap), draft.noCalibration ? '0' : String(curGap)],
      ['受影响桩号设备', `${line.chainageAnchoredDevices} 台`, draft.noCalibration ? '0 台（失效）' : `${line.chainageAnchoredDevices} 台`],
    ].map(([k, a, b]) => `<tr${a !== b ? ' data-changed' : ''}><th>${k}</th><td>${a}</td><td>${b}</td></tr>`).join('')

    const warnSeg = allSegs.find(s => s.status === 'warning')
    const samples = [allSegs[0], warnSeg, allSegs[Math.floor(allSegs.length / 2)], allSegs.at(-1)]
      .filter((item, idx, arr) => item && arr.indexOf(item) === idx)
    previewSamplesEl.innerHTML = samples.map(seg => {
      const curRange = intervalText(seg)
      const draftRange = draft.noCalibration ? '暂无里程'
        : seg.start !== null ? `${station(seg.start + deltaOrigin)} 至 ${station(seg.end + deltaOrigin)}`
          : `${station(draft.originChainage + seg.linearStart)} 至 ${station(draft.originChainage + seg.linearEnd)}`
      const deltaText = draft.noCalibration ? '—'
        : seg.start === null ? '新增标定'
          : deltaOrigin === 0 ? '0 m' : `${deltaOrigin > 0 ? '+' : ''}${Number(deltaOrigin.toFixed(2))} m`
      return `<tr><th class="seg-code">${escapeHtml(seg.name)}</th><td>${escapeHtml(curRange)}</td><td>${escapeHtml(draftRange)}</td><td class="${deltaOrigin !== 0 ? 'delta-pos' : ''}">${deltaText}</td></tr>`
    }).join('')

    const changes = []
    if (draftMismatch < curMismatch) {
      changes.push({ kind: 'removed', text: `消除 ${curMismatch - draftMismatch} 项偏差告警（YK8_000-010、YK8_150-160 恢复容差范围内）。` })
    } else if (draftMismatch > curMismatch) {
      changes.push({ kind: 'added', text: `新增 ${draftMismatch - curMismatch} 项段名与派生里程偏差告警，请核对起算桩号。` })
    }
    if (current.noCalibration && !draft.noCalibration) {
      changes.push({ kind: 'removed', text: `消除「无可用里程标定」告警，全线 ${line.totalSegments} 个 10 m 子段将恢复工程桩号查询。` })
    }
    if (!current.noCalibration && draft.noCalibration) {
      changes.push({ kind: 'added', text: '新增「无可用里程标定」告警，本线桩号查询与桩号锚点定位将暂停生效。' })
    }
    if (!changes.length) {
      changes.push({ kind: 'neutral', text: '当前草稿与生效配置的样本诊断无增减变化。' })
    }
    previewChangesEl.innerHTML = changes.map(c => `<li data-change="${c.kind}">${escapeHtml(c.text)}</li>`).join('')
  }

  function switchRightTab(tab) {
    const isDiag = tab === 'diagnostics'
    diagTabBtn.setAttribute('aria-selected', String(isDiag))
    previewTabBtn.setAttribute('aria-selected', String(!isDiag))
    diagPanel.hidden = !isDiag
    previewPanel.hidden = isDiag
  }

  diagTabBtn.addEventListener('click', () => switchRightTab('diagnostics'))
  previewTabBtn.addEventListener('click', () => switchRightTab('preview'))

  form.addEventListener('input', () => {
    dirty = true
    updateRulePreview()
    statusNotice.textContent = '草稿已更改，点击「试算预览」核对影响后保存。'
    statusNotice.dataset.tone = 'warning'
  })

  document.getElementById('preview-cal-btn').addEventListener('click', () => {
    renderPreview()
    switchRightTab('preview')
    statusNotice.textContent = '试算预览已更新，尚未写入数据库。'
    statusNotice.dataset.tone = ''
  })

  form.addEventListener('submit', event => {
    event.preventDefault()
    const { monomer, line } = findContext()
    const prev = effectiveCalibration(line)
    const draft = draftFromForm()
    savedOverrides.set(line.lineTagId, {
      ...prev,
      ...draft,
      source: 'store',
      revision: (prev.revision || 0) + 1,
      updatedAt: new Date().toISOString(),
    })
    dirty = false
    loadLineIntoForm()
    statusNotice.textContent = `已保存 ${monomer.name} / ${line.name} 标定配置（修订 #${(prev.revision || 0) + 1}），段布局与大屏定位已同步更新。`
    statusNotice.dataset.tone = ''
  })

  resetDraftBtn.addEventListener('click', () => {
    dirty = false
    loadLineIntoForm()
    statusNotice.textContent = '已还原未保存的草稿修改。'
  })

  restoreBtn.addEventListener('click', () => {
    const { line } = findContext()
    savedOverrides.delete(line.lineTagId)
    dirty = false
    loadLineIntoForm()
    statusNotice.textContent = '已恢复为快照默认标定配置。'
  })

  document.getElementById('recheck-btn').addEventListener('click', () => {
    const { monomer, line } = findContext()
    renderDiagnostics()
    statusNotice.textContent = `已完成 ${monomer.name} / ${line.name} 重新检查。`
  })

  document.getElementById('focus-cal-line-btn').addEventListener('click', () => {
    const { monomer, line } = findContext()
    focusStage({ ref: line.ref, label: `${monomer.name} / ${line.name}`, level: '线路' })
  })

  const baseToggle = document.getElementById('baseline-toggle-btn')
  const baseBody = document.getElementById('baseline-compare-body')
  baseToggle?.addEventListener('click', () => {
    const next = baseToggle.getAttribute('aria-expanded') !== 'true'
    baseToggle.setAttribute('aria-expanded', String(next))
    baseBody.hidden = !next
  })

  loadLineIntoForm()
}

initDrawer()
loadData()
  .then(data => {
    const page = document.body.dataset.page
    if (page === 'monomer-overview') bootOverview(data)
    if (page === 'mileage-calibration') bootCalibration(data)
  })
  .catch(() => {})
