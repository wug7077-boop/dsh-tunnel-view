import { formalFocusChannel, interval, lineHref, loadLineSelect, query, station } from '/twin/admin-assets/query.js'
import { buildMonomerCatalog, createStageFocusBridge, extractSegmentCode, groupSegmentsIntoBlocks } from '/twin/monomer-overview/monomer-blocks.js'

const FOCUS_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M12 2v4m0 12v4M2 12h4m12 0h4"/></svg>'

const byId = id => document.getElementById(id)
const select = byId('calibration-line')
const form = byId('calibration-form')
const fields = form.elements
const noCalibration = byId('no-calibration')
const status = byId('calibration-status')
const previewStatus = byId('preview-status')
const diagStatus = byId('diagnostic-status')
const backOverview = byId('back-to-overview')
const healthGroupsEl = byId('monomer-health-groups')
const overviewTextEl = byId('line-overview-text')
const focusLineBtn = byId('focus-cal-line-btn')
const diagTabBtn = byId('tab-diagnostics')
const previewTabBtn = byId('tab-preview')
const diagPanel = byId('panel-diagnostics')
const previewPanel = byId('panel-preview')
const diagTabCount = byId('diag-tab-count')
const conflictPanel = byId('conflict-panel')
const warningPanel = byId('warning-panel')
const conflictList = byId('diagnostic-conflicts')
const warningList = byId('diagnostic-warnings')
const bendBox = byId('bend-config')
const bendText = byId('bend-config-text')
const ruleSummaryCard = byId('rule-summary-card')
const ruleSummaryText = byId('rule-summary-text')
const impactScopeNote = byId('impact-scope-note')

const statusNames = { ready: '可查桩号', 'mileage-unavailable': '缺少可用里程', 'layout-conflict': '布局冲突' }
const fieldNames = {
  axis: { x: 'X 轴', y: 'Y 轴', z: 'Z 轴' },
  increasesToward: { positive: '正方向递增', negative: '负方向递增' },
  source: { design: '设计', 'as-built': '竣工', surveyed: '实测', 'derived-arc': '推导弧长' },
}
const diagnosticLabels = new Map([
  ['segment-missing', '布局遗漏段'],
  ['segment-duplicate', '段在布局中重复'],
  ['segment-unknown', '布局引用了未知段'],
  ['segment-multi-owner', '段归属冲突'],
  ['mileage-source-absent', '无可用里程标定'],
  ['mileage-name-unparsed', '段名无法识别为桩号'],
  ['mileage-mismatch', '段名桩号与派生里程有偏差'],
  ['mileage-gap', '相邻段里程存在缺口'],
  ['layout-absent', '缺少段布局'],
  ['layout-disabled', '段布局已停用'],
  ['layout-params-legacy', '存在旧版布局参数'],
  ['bend-partial-coverage', '部分段缺少曲线'],
  ['bend-degenerate', '线路弯曲未生效'],
  ['bend-params-unrecognized', '存在未识别的弯曲参数'],
  ['anchor-unknown', '定位锚点引用未知对象'],
  ['anchor-cycle', '定位锚点存在循环依赖'],
  ['duplicate-anchor', '定位锚点重复定义'],
])
const bendHints = {
  'bend-partial-coverage': '排查：确认缺少曲线的段是否在弯曲作用范围内。',
  'bend-degenerate': '排查：核对弯曲参数取值是否过小或控制点是否与线路重合。',
  'bend-params-unrecognized': '排查：对照当前模式的参数名修正拼写。',
}

const escapeHtml = text => String(text ?? '').replace(/[&<>"']/g, ch => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[ch])

const focusBridge = createStageFocusBridge({
  channelName: formalFocusChannel,
  targetSelect: null,
  syncPill: byId('stage-sync-pill'),
  feedbackBar: byId('stage-feedback-bar'),
  feedbackText: byId('stage-feedback-text'),
  feedbackRef: byId('stage-feedback-ref'),
  openBoardLink: byId('stage-open-board'),
  dismissBtn: byId('stage-feedback-dismiss'),
})

let monomerCatalog = []
let config
let dirty = false
let conflict = false
let saving = false
let loadRequest
let previewRequest
let compareRequest
let diagRequest
let serverConfig
// 最近一次成功试算的草稿；刚载入配置时先以载入值为基准，用来判断当前改动是否已经试算。
let previewedDraft
// 改动这几项会改变全线桩号的推导，保存前更需要先试算。
const geometricFields = ['axis', 'increasesToward', 'originAxisValue', 'originChainage']
let codeNames = new Map()

const hasAssetsMenu = () => Boolean(document.querySelector('#admin-menu a[href^="/twin/assembly-management"]'))
const currentLineMeta = () => {
  const id = Number(select.value)
  for (const m of monomerCatalog) {
    const line = m.lines.find(l => l.lineTagId === id)
    if (line) return line
  }
  return null
}
const lineHasAssets = () => Boolean(currentLineMeta()?.hasEngineeringObject)

function feedback(message, tone = '') {
  status.textContent = message
  status.dataset.tone = tone
}

function sanitize(text) {
  return String(text ?? '')
    .replaceAll(/tw_segment_layout_\w*/g, '段布局')
    .replaceAll(/tw_linear_bend_preview/g, '弯曲预览')
    .replaceAll(/Config\.mileage\.calibration/g, '里程标定')
}

function switchTab(tab) {
  const isDiag = tab === 'diagnostics'
  diagTabBtn.setAttribute('aria-selected', String(isDiag))
  previewTabBtn.setAttribute('aria-selected', String(!isDiag))
  diagPanel.hidden = !isDiag
  previewPanel.hidden = isDiag
}

function currentLineLabel() {
  const id = Number(select.value)
  for (const m of monomerCatalog) {
    const line = m.lines.find(l => l.lineTagId === id)
    if (line) return `${m.name} / ${line.name}`
  }
  return select.selectedOptions[0]?.dataset.name ?? `线路 #${select.value}`
}

function updateRuleSummary() {
  if (!config) return
  ruleSummaryCard.hidden = false
  if (noCalibration.checked) {
    ruleSummaryText.textContent = '已设为无标定：保存后本线路将暂停工程桩号换算与桩号锚点定位。'
    return
  }
  const axis = fieldNames.axis[fields.axis.value] ?? fields.axis.value
  const dir = fieldNames.increasesToward[fields.increasesToward.value] ?? fields.increasesToward.value
  const originVal = Number.isFinite(fields.originAxisValue.valueAsNumber) ? `${fields.originAxisValue.valueAsNumber} m` : '未填'
  const originSt = Number.isFinite(fields.originChainage.valueAsNumber) ? station(fields.originChainage.valueAsNumber) : '未填'
  const tol = Number.isFinite(fields.mismatchMeters.valueAsNumber) ? `${fields.mismatchMeters.valueAsNumber} m` : '0 m'
  ruleSummaryText.textContent = `以空间 ${axis} ${originVal} 为基准，对应工程桩号 ${originSt}，沿${dir}；允许偏差容差 ${tol}。`
}

function updateControls() {
  byId('calibration-fields').disabled = noCalibration.checked
  byId('station-label').textContent = !noCalibration.checked && Number.isFinite(fields.originChainage.valueAsNumber)
    ? `换算桩号：${station(fields.originChainage.valueAsNumber)}` : ''
  byId('save-calibration').disabled = !config?.editable || conflict || saving
  byId('restore-calibration').disabled = !config?.editable || config.source !== 'store' || conflict || saving
  byId('reset-draft').disabled = !dirty || saving
  byId('reload-calibration').hidden = !conflict
  updateRuleSummary()
}

function currentDraft() {
  const calibration = noCalibration.checked ? null : {
    axis: fields.axis.value,
    increasesToward: fields.increasesToward.value,
    originAxisValue: fields.originAxisValue.valueAsNumber,
    originChainage: fields.originChainage.valueAsNumber,
    source: fields.source.value,
    revision: fields.revision.value.trim(),
  }
  return { calibration, thresholds: { mismatchMeters: fields.mismatchMeters.valueAsNumber } }
}

// 未试算提醒：草稿与最近一次成功试算不一致就提示先试算，改动轴、方向或原点时加重。
// E2E 的保存流程不先试算也不监听确认框，所以只在状态区提示，不拦截保存。
function unpreviewedNote() {
  const draft = currentDraft()
  if (JSON.stringify(draft) === JSON.stringify(previewedDraft)) return ['', '']
  return geometricFields.some(key => draft.calibration?.[key] !== previewedDraft?.calibration?.[key])
    ? ['当前改动涉及标定轴、递增方向或原点，将改变全线桩号推导，建议先点击「试算预览」核对桩号与诊断变化再保存。', 'warning']
    : ['当前参数已修改，建议先点击「试算预览」核对桩号与诊断变化。', '']
}

// 草稿变更后的常规提示；只读、冲突和「显式设为无标定」各有专属提示，不在此列。
function draftFeedback() {
  const [note, tone] = unpreviewedNote()
  feedback('草稿尚未保存。' + note, tone)
}

// 时间戳按 UTC 解析（数据库默认 CURRENT_TIMESTAMP 为 UTC），无法识别时原样展示。
function formatTime(raw) {
  if (!raw) return '尚未写入数据库'
  const text = String(raw)
  const date = new Date(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(text) ? text.replace(' ', 'T') + 'Z' : text)
  return Number.isNaN(date.getTime()) ? text : date.toLocaleString('zh-CN', { hour12: false })
}

function calibrationRows({ calibration, thresholds }) {
  const name = (key, value) => fieldNames[key][value] ?? value
  return [
    ['标定状态', calibration ? '已启用' : '无标定'],
    ['空间标定轴', calibration ? name('axis', calibration.axis) : '—'],
    ['递增方向', calibration ? name('increasesToward', calibration.increasesToward) : '—'],
    ['基准原点坐标（m）', calibration ? calibration.originAxisValue : '—'],
    ['起算桩号', calibration ? `${station(calibration.originChainage)}（${calibration.originChainage} m）` : '—'],
    ['标定来源', calibration ? name('source', calibration.source) : '—'],
    ['标定版本', calibration?.revision ?? '—'],
    ['允许偏差容差（m）', thresholds?.mismatchMeters ?? 0],
  ]
}

function tableRow(label, ...values) {
  const row = document.createElement('tr')
  const title = document.createElement('th')
  title.scope = 'row'
  title.textContent = label
  row.append(title)
  for (const value of values) {
    const cell = document.createElement('td')
    cell.textContent = value
    row.append(cell)
  }
  return row
}

function comparisonRows(current, other) {
  return current.map(([label, value], index) => {
    const row = tableRow(label, value, other[index][1])
    row.toggleAttribute('data-changed', String(value) !== String(other[index][1]))
    return row
  })
}

function renderConflict() {
  if (!serverConfig || !config) return
  byId('conflict-rows').replaceChildren(
    tableRow('修订', `rev ${serverConfig.revision}`, `rev ${config.revision}`),
    ...comparisonRows(calibrationRows(serverConfig), calibrationRows(currentDraft())),
  )
  byId('conflict-compare').hidden = false
}

async function showConflict() {
  compareRequest?.abort()
  const controller = new AbortController()
  compareRequest = controller
  try {
    const result = await query('mileage-config', { lineTagId: select.value }, controller.signal)
    if (controller.signal.aborted) return
    if (result.code !== 0) throw new Error(result.message)
    serverConfig = result.data
    renderConflict()
  } catch (error) {
    if (controller.signal.aborted) return
    byId('conflict-rows').replaceChildren(tableRow('服务端最新配置', `读取失败：${error.message || '未知错误'}`, '—'))
    byId('conflict-compare').hidden = false
  }
}

async function send(method, body, signal) {
  const path = method === 'POST' ? 'mileage-config/preview' : 'mileage-config'
  const response = await fetch(lineHref('/twin/api/' + path, select.value), {
    method, signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  if (!response.headers.get('content-type')?.includes('application/json')) {
    throw new Error(`服务返回 HTTP ${response.status}，请检查登录或服务状态。`)
  }
  const result = await response.json()
  if (!response.ok || result.code !== 0) {
    throw Object.assign(new Error(result.message), { status: response.status, currentRevision: result.data?.currentRevision })
  }
  return result.data
}

function renderPreview({ currentSummary, draftSummary, sampleSpans, diagnosticChanges }) {
  const option = select.selectedOptions[0]
  if (option) {
    option.dataset.status = currentSummary.status
    option.textContent = `${option.dataset.name} · ${statusNames[currentSummary.status]}`
  }
  const metrics = [
    ['有效里程段', 'validSpanCount'], ['全部段数', 'totalSpanCount'],
    ['偏差告警', 'mismatchCount'], ['里程缺口', 'gapCount'],
    ['未识别段名', 'unparsedCount'], ['缺少标定', 'absentCount'],
  ]
  byId('preview-summary').replaceChildren(
    tableRow('里程状态', statusNames[currentSummary.status], statusNames[draftSummary.status]),
    ...metrics.map(([label, key]) => {
      const row = tableRow(label, currentSummary[key], draftSummary[key])
      row.toggleAttribute('data-changed', currentSummary[key] !== draftSummary[key])
      return row
    }),
  )
  const sampleRows = sampleSpans.map(({ tagId, name, currentRange, draftRange, deltaMidMeters }) => {
    const delta = deltaMidMeters == null ? '—' : `${deltaMidMeters > 0 ? '+' : ''}${Number(deltaMidMeters.toFixed(3))} m`
    const code = extractSegmentCode(name, { tagId, mileage: currentRange ?? draftRange })
    const row = tableRow(code, interval(currentRange), interval(draftRange), delta)
    row.querySelector('th').className = 'seg-code'
    if (deltaMidMeters) row.lastElementChild.className = 'delta-pos'
    return row
  })
  byId('sample-spans').replaceChildren(...(sampleRows.length ? sampleRows : [tableRow('无可对比样本', '—', '—', '—')]))

  const changes = []
  if (diagnosticChanges) {
    for (const issue of diagnosticChanges.added) changes.push(['added', `新增 · ${issue.code} · ${sanitize(issue.message)}`])
    if (diagnosticChanges.addedTotal > diagnosticChanges.added.length) {
      changes.push(['added', `新增告警共 ${diagnosticChanges.addedTotal} 项（已展示前 ${diagnosticChanges.added.length} 项）。`])
    }
    for (const issue of diagnosticChanges.removed) changes.push(['removed', `消除 · ${issue.code} · ${sanitize(issue.message)}`])
    if (diagnosticChanges.removedTotal > diagnosticChanges.removed.length) {
      changes.push(['removed', `消除告警共 ${diagnosticChanges.removedTotal} 项（已展示前 ${diagnosticChanges.removed.length} 项）。`])
    }
  } else {
    const diff = (kind, label, issues, compared) => {
      const existing = new Set(compared.map(item => JSON.stringify(item)))
      for (const issue of issues) {
        if (!existing.has(JSON.stringify(issue))) changes.push([kind, `${label} · ${issue.code} · ${sanitize(issue.message)}`])
      }
    }
    diff('added', '新增', draftSummary.diagnostics, currentSummary.diagnostics)
    diff('removed', '消除', currentSummary.diagnostics, draftSummary.diagnostics)
  }
  if (!changes.length) {
    changes.push(['neutral', currentSummary.status === 'layout-conflict' ? '当前线路存在布局冲突，逐段诊断暂未执行。' : '样本诊断无增减变化。'])
  }
  byId('diagnostic-changes').replaceChildren(...changes.map(([kind, text]) => {
    const item = document.createElement('li')
    item.dataset.change = kind
    item.textContent = text
    return item
  }))
  byId('preview-details').hidden = false
}

async function showPreview({ focusTab = false } = {}) {
  if (!config || !form.reportValidity()) return
  previewRequest?.abort()
  previewRequest = new AbortController()
  const { signal } = previewRequest
  previewStatus.textContent = '正在试算…'
  try {
    const draft = currentDraft()
    const result = await send('POST', draft, signal)
    if (signal.aborted) return
    previewedDraft = draft
    renderPreview(result)
    previewStatus.textContent = dirty ? '草稿试算完成，尚未保存。' : '当前生效配置的试算结果。'
    // 试算成功后撤下未试算提醒；只读、冲突和「显式设为无标定」的状态提示保持不动。
    if (dirty && config.editable && !conflict && !noCalibration.checked) draftFeedback()
    if (focusTab) switchTab('preview')
  } catch (error) {
    if (!signal.aborted) {
      byId('preview-details').hidden = true
      previewStatus.textContent = error.message || '试算失败。'
    }
  }
}

function describeIssue(issue, order) {
  const seg = tagId => codeNames.get(tagId) ?? `SEG_${tagId}`
  const keys = (issue.keys ?? []).join('、')
  const m = value => Number(value.toFixed(3))
  switch (issue.code) {
    case 'layout-absent': return '本线还没有段布局，逐段桩号与沿线距离都未计算。'
    case 'layout-disabled': return '本线的段布局已停用，逐段桩号与沿线距离都未计算；重新启用布局后恢复。'
    case 'layout-params-legacy': return `弯曲配置里残留旧版布局参数（${keys}），它们已不再生效，段序与段长以段布局为准。`
    case 'bend-partial-coverage':
      return `弯曲中心线只覆盖 ${issue.coveredSegments} / ${issue.totalSegments} 个段，其余 ${issue.totalSegments - issue.coveredSegments} 个段按直线姿态排布。${bendHints[issue.code]}`
    case 'bend-degenerate': return `弯曲已启用，但中心线采样点近似在一条直线上，线路实际没有产生弯曲。${bendHints[issue.code]}`
    case 'bend-params-unrecognized':
      return `弯曲配置里有 ${issue.keys.length} 个参数不被当前弯曲模式读取（${keys}）。${bendHints[issue.code]}`
    case 'mileage-source-absent': return '本线没有有效的里程标定，坐标无法换算成工程桩号；请在左侧取消「显式设为无标定」并配置参数。'
    case 'mileage-name-unparsed': return `段 ${seg(issue.tagId)} 的段名不是可识别的桩号格式，该段桩号为空。`
    case 'mileage-mismatch':
      return `段 ${seg(issue.tagId)} 的派生里程中点 ${issue.actual} m 与段名编码中点 ${issue.expected} m 相差 ${m(Math.abs(issue.actual - issue.expected))} m，超过容差 ${issue.threshold} m。`
    case 'mileage-gap':
      return `${seg(order[order.indexOf(issue.tagId) - 1])} 与 ${seg(issue.tagId)} 桩号区间不连续，缺口 ${m(issue.gap)} m（${station(issue.previous)} → ${station(issue.next)}），超过容差 ${issue.threshold} m。`
    case 'segment-missing': return '布局遗漏了段，段序暂不可用。'
    case 'segment-duplicate': return '有段在布局中重复出现，段序暂不可用。'
    case 'segment-unknown': return '布局引用了不存在的段，段序暂不可用。'
    case 'segment-multi-owner': return '有段同时归属多个活动布局，段序暂不可用。'
    case 'anchor-unknown': return '定位锚点指向不存在的对象，相关段的定位不可用。'
    case 'anchor-cycle': return '定位锚点之间形成循环引用，相关段的定位不可用。'
    case 'duplicate-anchor': return '定位锚点被重复定义，相关段的定位不可用。'
    default: return sanitize(issue.message)
  }
}

function renderDiagnosticItems(panel, container, issues, order, isConflict) {
  if (!issues.length) {
    panel.hidden = true
    container.replaceChildren()
    return
  }
  panel.hidden = false
  const lineTagId = select.value
  const labelPrefix = currentLineLabel()
  container.innerHTML = issues.map(issue => {
    const title = diagnosticLabels.get(issue.code) ?? '线路诊断'
    const hasSeg = issue.tagId != null && codeNames.has(issue.tagId)
    const segCode = hasSeg ? codeNames.get(issue.tagId) : null
    const desc = describeIssue(issue, order)
    const overviewUrl = hasSeg
      ? lineHref(`/twin/monomer-overview?tagId=${issue.tagId}`, lineTagId)
      : lineHref('/twin/monomer-overview', lineTagId)
    return `
      <article class="diag-item" data-code="${escapeHtml(issue.code)}" data-tone="${isConflict ? 'danger' : 'warning'}">
        <div class="diag-item-head">
          <strong>${escapeHtml(title)}</strong>
          <span class="status-pill${segCode ? ' seg-code' : ''}" data-tone="${isConflict ? 'danger' : 'warning'}">${segCode ? escapeHtml(segCode) : '全线级'}</span>
        </div>
        <p class="diag-item-desc">${escapeHtml(desc)}</p>
        <div class="diag-item-actions">
          ${hasSeg && lineHasAssets() ? `<button type="button" class="focus-mini-btn" data-diag-focus="${issue.tagId}" data-diag-code="${escapeHtml(segCode)}">${FOCUS_ICON}<span>大屏聚焦此段</span></button>` : ''}
          <a href="${overviewUrl}">${hasSeg ? '在单体总览定位 →' : '查看单体总览 →'}</a>
        </div>
      </article>
    `
  }).join('')

  container.querySelectorAll('[data-diag-focus]').forEach(btn => {
    btn.addEventListener('click', () => {
      focusBridge.focus({
        object: { kind: 'segment', id: Number(btn.dataset.diagFocus) },
        refText: `segment:${btn.dataset.diagFocus}`,
        label: `${labelPrefix} / ${btn.dataset.diagCode}`,
        level: '工程段',
      })
    })
  })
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

async function refreshMonomerHealthBar(signal) {
  const [linesRes, roots] = await Promise.all([
    query('lines', {}, signal),
    hasAssetsMenu() ? fetchOptionalJson('/twin/api/engineering-objects', signal) : Promise.resolve(null),
  ])
  if (signal?.aborted || linesRes.code !== 0) return
  const lines = linesRes.data ?? []
  const membersByRoot = new Map()
  if (Array.isArray(roots)) {
    await Promise.all(roots.filter(r => r?.ref?.kind === 'tunnel').map(async root => {
      const members = await fetchOptionalJson(`/twin/api/engineering-objects/tunnel/${root.ref.id}/members`, signal)
      if (Array.isArray(members)) membersByRoot.set(root.ref.id, members)
    }))
  }
  monomerCatalog = buildMonomerCatalog({ lines, roots, membersByRoot })
  focusLineBtn.hidden = !lineHasAssets()

  const counts = new Map()
  for (const line of lines) counts.set(line.status, (counts.get(line.status) ?? 0) + 1)
  overviewTextEl.textContent = `已接入 ${lines.length} 条线路`
    + [...counts].map(([st, n]) => ` · ${statusNames[st] ?? st} ${n}`).join('')

  healthGroupsEl.innerHTML = monomerCatalog.map(monomer => `
    <div class="health-monomer-group">
      <span class="health-monomer-name">${escapeHtml(monomer.name)}</span>
      ${monomer.lines.map(line => `
        <button type="button" class="health-chip" aria-pressed="${String(line.lineTagId) === select.value}" data-pick-line="${line.lineTagId}">
          <span class="line-tab-dot" data-status="${escapeHtml(line.status)}" aria-hidden="true"></span>
          <span>${escapeHtml(line.name)}</span>
          <span class="line-tab-meta">${escapeHtml(statusNames[line.status] ?? '未知')}</span>
        </button>
      `).join('')}
    </div>
  `).join('')

  healthGroupsEl.querySelectorAll('[data-pick-line]').forEach(btn => {
    btn.addEventListener('click', () => {
      if (btn.dataset.pickLine === select.value) {
        void showDiagnostics()
        return
      }
      if (dirty && !confirm('切换线路将放弃未保存的草稿。继续吗？')) return
      dirty = false
      select.value = btn.dataset.pickLine
      select.dispatchEvent(new Event('change'))
    })
  })
}

async function showBendConfig(signal) {
  try {
    const bendRes = await query('linear-bend-config', { lineTagId: select.value }, signal)
    if (signal.aborted) return
    const bendCfg = bendRes.code === 0 ? bendRes.data?.config : null
    if (bendRes.code === 503) {
      bendText.textContent = '弯曲配置尚未采集。'
      bendBox.hidden = false
    } else if (bendRes.code === 0) {
      bendText.textContent = !bendCfg
        ? '本线没有弯曲配置，线路按直线姿态排布。'
        : `模式 ${bendCfg.mode} · ${bendCfg.enabled ? '已启用' : '已停用'}（本页只读）。`
      bendBox.hidden = false
    }
  } catch (error) {
    if (!signal.aborted) {
      bendText.textContent = error.message || '弯曲配置读取失败。'
      bendBox.hidden = false
    }
  }
}

async function showDiagnostics() {
  diagRequest?.abort()
  const controller = new AbortController()
  diagRequest = controller
  const { signal } = controller
  conflictPanel.hidden = warningPanel.hidden = bendBox.hidden = true
  diagStatus.textContent = '正在检查线路…'

  try {
    const [spansRes] = await Promise.all([
      query('linear-spans', { lineTagId: select.value }, signal),
      refreshMonomerHealthBar(signal),
    ])
    if (signal.aborted) return
    const placements = lineHasAssets()
      ? await fetchOptionalJson(`/twin/api/engineering-objects/line/${select.value}/placements`, signal)
      : null
    if (signal.aborted) return
    const conflicted = spansRes.status === 409 && Array.isArray(spansRes.data?.conflicts)
    if (spansRes.code !== 0 && !conflicted) throw new Error(spansRes.message)
    const { conflicts = [], diagnostics = [], spans = [], order = [], lengths = {} } = conflicted
      ? { conflicts: spansRes.data.conflicts, diagnostics: [] }
      : spansRes.data

    const blocks = groupSegmentsIntoBlocks(spans, {
      blockMeters: 100,
      lineTagId: Number(select.value),
      lineName: select.selectedOptions[0]?.dataset.name ?? '',
      lengths,
      diagnostics,
    })
    codeNames = new Map(blocks.flatMap(b => b.segments).map(s => [s.tagId, s.codeName]))

    const anchoredCount = Array.isArray(placements)
      ? placements.filter(p => p.anchor?.kind === 'chainage').length
      : null
    impactScopeNote.textContent = `影响范围：${currentLineLabel()} 共 ${blocks.length} 个百米区段（${order.length} 个子段）${anchoredCount !== null ? `，其中 ${anchoredCount} 台构件与设备采用桩号锚点定位` : ''}；保存后段布局与大屏定位将实时生效。`
    impactScopeNote.hidden = false

    const totalIssues = conflicts.length + diagnostics.length
    diagTabCount.textContent = String(totalIssues)
    diagTabCount.dataset.tone = conflicts.length ? 'danger' : totalIssues ? 'warning' : 'ok'

    renderDiagnosticItems(conflictPanel, conflictList, conflicts, order, true)
    renderDiagnosticItems(warningPanel, warningList, diagnostics, order, false)

    if (diagnostics.some(issue => issue.code.startsWith('bend-'))) await showBendConfig(signal)

    if (conflicts.length) {
      diagStatus.textContent = `发现 ${conflicts.length} 项布局冲突（因布局冲突，逐段里程与弯曲检查暂未执行）。`
    } else if (diagnostics.length) {
      diagStatus.textContent = `发现 0 项布局冲突，${diagnostics.length} 项线路告警；可在左侧调整标定参数后试算消除。`
    } else {
      diagStatus.textContent = '当前线路未发现布局冲突或里程告警。'
    }
  } catch (error) {
    if (!signal.aborted) diagStatus.textContent = error.message || '线路诊断读取失败。'
  }
}

function applyConfigValues() {
  noCalibration.checked = !config.calibration
  const calibration = config.calibration ?? config.snapshotBaseline.calibration
  fields.axis.value = calibration?.axis ?? 'z'
  fields.increasesToward.value = calibration?.increasesToward ?? 'positive'
  fields.source.value = calibration?.source ?? 'design'
  fields.originAxisValue.value = calibration?.originAxisValue ?? ''
  fields.originChainage.value = calibration?.originChainage ?? ''
  fields.revision.value = calibration?.revision ?? ''
  fields.mismatchMeters.value = config.thresholds?.mismatchMeters ?? 0
}

function displayConfig(data, message = '') {
  config = data
  dirty = conflict = false
  serverConfig = undefined
  compareRequest?.abort()
  applyConfigValues()
  // 刚载入的配置先充当比较基准，随后的自动试算成功后由试算结果取代。
  previewedDraft = currentDraft()
  byId('config-source').textContent = `${config.source === 'store' ? `数据库已保存 · rev ${config.revision}` : '只读快照基线'}${config.editable ? '' : '（只读试算）'}`
  byId('config-meta').textContent = `更新于 ${formatTime(config.updatedAt)}`
  const rows = comparisonRows(calibrationRows(config), calibrationRows(config.snapshotBaseline))
  byId('baseline-rows').replaceChildren(...rows)
  const hasDiff = rows.some(row => row.hasAttribute('data-changed'))
  byId('baseline-toggle-btn').setAttribute('aria-expanded', String(hasDiff))
  byId('baseline-compare-body').hidden = !hasDiff
  byId('baseline-compare').hidden = false
  byId('conflict-compare').hidden = true
  backOverview.href = lineHref('/twin/monomer-overview', select.value)
  byId('config-meta').hidden = form.hidden = false
  updateControls()
  feedback(config.editable ? message : '写仓储未启用，可修改草稿并试算。', config.editable ? '' : 'warning')
  void showPreview()
  void showDiagnostics()
}

async function showCalibration() {
  loadRequest?.abort()
  previewRequest?.abort()
  compareRequest?.abort()
  serverConfig = undefined
  loadRequest = new AbortController()
  const { signal } = loadRequest
  config = null
  dirty = conflict = false
  updateControls()
  form.hidden = byId('preview-details').hidden = byId('baseline-compare').hidden = byId('conflict-compare').hidden = true
  byId('config-meta').hidden = true
  ruleSummaryCard.hidden = true
  byId('config-source').textContent = '正在加载…'
  previewStatus.textContent = '加载配置后可试算当前草稿。'
  feedback('正在读取线路标定…')
  try {
    const result = await query('mileage-config', { lineTagId: select.value }, signal)
    if (signal.aborted) return
    if (result.code !== 0) throw new Error(result.message)
    displayConfig(result.data)
  } catch (error) {
    if (!signal.aborted) {
      byId('config-source').textContent = '未读取配置'
      feedback(error.message || '线路标定读取失败。', 'danger')
    }
  }
}

async function persist(method) {
  if (saving || !config?.editable || conflict) return
  if (method === 'PUT' && !form.reportValidity()) return
  if (method === 'DELETE') {
    const base = config.snapshotBaseline
    const summary = base.calibration
      ? `${fieldNames.axis[base.calibration.axis]} · 起算桩号 ${station(base.calibration.originChainage)} · ${fieldNames.source[base.calibration.source]}`
      : '快照基线没有有效标定，恢复后该线路将失去桩号能力'
    if (!confirm(`恢复快照默认将删除此线路的数据库标定和当前草稿，改用快照基线。\n快照基线：${summary}。\n继续吗？`)) return
  }
  const body = { expectRevision: config.revision }
  if (method === 'PUT') Object.assign(body, currentDraft())
  previewRequest?.abort()
  saving = true
  select.disabled = form.inert = true
  updateControls()
  feedback(method === 'PUT' ? '正在保存标定…' : '正在恢复快照默认…')
  try {
    displayConfig(await send(method, body), method === 'PUT' ? '标定已保存。' : '已恢复快照默认。')
  } catch (error) {
    if (error.status === 409) {
      conflict = true
      feedback(`修订冲突，服务端修订已变化${error.currentRevision == null ? '' : '（rev ' + error.currentRevision + '）'}。已保留当前草稿。`, 'warning')
      void showConflict()
    } else {
      feedback(error.message || '标定写入失败。', 'danger')
    }
  } finally {
    saving = false
    select.disabled = form.inert = false
    updateControls()
  }
}

diagTabBtn.addEventListener('click', () => switchTab('diagnostics'))
previewTabBtn.addEventListener('click', () => switchTab('preview'))

byId('baseline-toggle-btn').addEventListener('click', () => {
  const btn = byId('baseline-toggle-btn')
  const body = byId('baseline-compare-body')
  const open = btn.getAttribute('aria-expanded') !== 'true'
  btn.setAttribute('aria-expanded', String(open))
  body.hidden = !open
})

select.addEventListener('change', event => {
  if (dirty && !confirm('切换线路将放弃未保存的草稿。继续吗？')) {
    select.value = String(config.lineTagId)
    event.stopImmediatePropagation()
  }
})

form.addEventListener('input', () => {
  dirty = true
  previewRequest?.abort()
  byId('preview-details').hidden = true
  previewStatus.textContent = '草稿已更改，点击「试算预览」更新对比。'
  if (conflict) {
    renderConflict()
  } else if (!config?.editable) {
    feedback('只读模式：写仓储未启用，当前草稿仅支持试算预览，无法保存。', 'warning')
  } else if (noCalibration.checked) {
    feedback('已勾选「显式设为无标定」：保存后将清除该线路桩号能力（尚未保存）。', 'warning')
  } else {
    draftFeedback()
  }
  updateControls()
})

window.addEventListener('beforeunload', event => {
  if (!dirty) return
  event.preventDefault()
  event.returnValue = ''
})

byId('preview-calibration').addEventListener('click', () => showPreview({ focusTab: true }))
form.addEventListener('submit', event => {
  event.preventDefault()
  void persist('PUT')
})
byId('restore-calibration').addEventListener('click', () => persist('DELETE'))
byId('reload-calibration').addEventListener('click', showCalibration)
byId('recheck').addEventListener('click', () => showDiagnostics())
focusLineBtn.addEventListener('click', () => {
  focusBridge.focus({
    object: { kind: 'line', id: Number(select.value) },
    refText: `line:${select.value}`,
    label: currentLineLabel(),
    level: '线路',
  })
})
byId('reset-draft').addEventListener('click', () => {
  if (!config || !dirty || saving) return
  applyConfigValues()
  dirty = false
  updateControls()
  feedback(config.editable ? '已还原为上次加载的配置，未保存的修改已放弃。' : '写仓储未启用，可修改草稿并试算。', config.editable ? '' : 'warning')
  void showPreview()
})

const initialTab = new URLSearchParams(location.search).get('tab')
if (initialTab === 'preview') switchTab('preview')
else switchTab('diagnostics')

try {
  if (!await loadLineSelect(select, showCalibration)) {
    byId('config-source').textContent = '无可用线路'
    feedback('没有已接入的线路。', 'warning')
  }
} catch (error) {
  byId('config-source').textContent = '未读取线路'
  feedback(error.message || '线路目录加载失败。', 'danger')
}
