import { interval, lineHref, loadLineSelect, query, station } from '/twin/admin-assets/query.js'

const byId = id => document.getElementById(id)
const select = byId('calibration-line')
const form = byId('calibration-form')
const fields = form.elements
const noCalibration = byId('no-calibration')
const status = byId('calibration-status')
const previewStatus = byId('preview-status')
const related = document.querySelector('.related-lines')
const statusNames = { ready: '可查桩号', 'mileage-unavailable': '缺少可用里程', 'layout-conflict': '布局冲突' }
const fieldNames = {
  axis: { x: 'X 轴', y: 'Y 轴', z: 'Z 轴' },
  increasesToward: { positive: '正方向', negative: '负方向' },
  source: { design: '设计', 'as-built': '竣工', surveyed: '实测', 'derived-arc': '推导弧长' },
}

let config
let dirty = false
let conflict = false
let saving = false
let loadRequest
let previewRequest
let compareRequest
let serverConfig
// 最近一次成功试算的草稿；刚载入配置时先以载入值为基准，用来判断当前改动是否已经试算。
let previewedDraft
// 改动这几项会改变全线桩号的推导，保存前更需要先试算。
const geometricFields = ['axis', 'increasesToward', 'originAxisValue', 'originChainage']

function feedback(message, tone = '') {
  status.textContent = message
  status.dataset.tone = tone
}

function updateControls() {
  byId('calibration-fields').disabled = noCalibration.checked
  byId('station-label').textContent = !noCalibration.checked && Number.isFinite(fields.originChainage.valueAsNumber)
    ? station(fields.originChainage.valueAsNumber) : ''
  byId('save-calibration').disabled = !config?.editable || conflict || saving
  byId('restore-calibration').disabled = !config?.editable || config.source !== 'store' || conflict || saving
  byId('reset-draft').disabled = !dirty || saving
  byId('reload-calibration').hidden = !conflict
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
  return geometricFields.some(key => draft.calibration[key] !== previewedDraft.calibration?.[key])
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

// 把标定参数逐项展开成「参数 / 取值」行，基线对照与冲突对照共用。
function calibrationRows({ calibration, thresholds }) {
  const name = (key, value) => fieldNames[key][value] ?? value
  return [
    ['标定', calibration ? '有标定' : '无标定'],
    ['标定轴', calibration ? name('axis', calibration.axis) : '—'],
    ['递增方向', calibration ? name('increasesToward', calibration.increasesToward) : '—'],
    ['原点坐标（m）', calibration ? calibration.originAxisValue : '—'],
    ['起算桩号', calibration ? `${station(calibration.originChainage)}（${calibration.originChainage} m）` : '—'],
    ['标定来源', calibration ? name('source', calibration.source) : '—'],
    ['标定版本', calibration?.revision ?? '—'],
    ['偏差容差（m）', thresholds?.mismatchMeters ?? 0],
  ]
}

// 两列取值不同的行标记 data-changed，便于一眼看到差异。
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

// 修订冲突后拉取服务端最新配置，与本机草稿逐项对照；读取失败不影响已保留的草稿。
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

function renderPreview({ currentSummary, draftSummary, sampleSpans, diagnosticChanges }) {
  const option = select.selectedOptions[0]
  option.dataset.status = currentSummary.status
  option.textContent = `${option.dataset.name} · ${statusNames[currentSummary.status]}`
  const metrics = [
    ['有效里程段', 'validSpanCount'], ['全部段数', 'totalSpanCount'],
    ['偏差告警', 'mismatchCount'], ['里程缺口', 'gapCount'],
    ['未识别段名', 'unparsedCount'], ['缺少标定', 'absentCount'],
  ]
  byId('preview-summary').replaceChildren(
    tableRow('里程状态', statusNames[currentSummary.status], statusNames[draftSummary.status]),
    ...metrics.map(([label, key]) => tableRow(label, currentSummary[key], draftSummary[key])),
  )
  const sampleRows = sampleSpans.map(({ name, currentRange, draftRange, deltaMidMeters }) => {
    const delta = deltaMidMeters == null ? '—' : `${deltaMidMeters > 0 ? '+' : ''}${Number(deltaMidMeters.toFixed(3))} m`
    return tableRow(name, interval(currentRange), interval(draftRange), delta)
  })
  byId('sample-spans').replaceChildren(...(sampleRows.length ? sampleRows : [tableRow('无可对比样本', '—', '—', '—')]))

  const changes = []
  if (diagnosticChanges) {
    for (const issue of diagnosticChanges.added) changes.push(`新增 · ${issue.code} · ${issue.message}`)
    if (diagnosticChanges.addedTotal > diagnosticChanges.added.length) {
      changes.push(`新增告警共 ${diagnosticChanges.addedTotal} 项（已展示前 ${diagnosticChanges.added.length} 项）。`)
    }
    for (const issue of diagnosticChanges.removed) changes.push(`移除 · ${issue.code} · ${issue.message}`)
    if (diagnosticChanges.removedTotal > diagnosticChanges.removed.length) {
      changes.push(`移除告警共 ${diagnosticChanges.removedTotal} 项（已展示前 ${diagnosticChanges.removed.length} 项）。`)
    }
  } else {
    function addDifferences(label, issues, compared) {
      const existing = new Set(compared.map(item => JSON.stringify(item)))
      for (const issue of issues) {
        if (!existing.has(JSON.stringify(issue))) changes.push(`${label} · ${issue.code} · ${issue.message}`)
      }
    }
    addDifferences('新增', draftSummary.diagnostics, currentSummary.diagnostics)
    addDifferences('移除', currentSummary.diagnostics, draftSummary.diagnostics)
  }
  if (!changes.length) changes.push(currentSummary.status === 'layout-conflict' ? '当前线路存在布局冲突，逐段诊断暂未执行。' : '样本诊断无变化。')
  byId('diagnostic-changes').replaceChildren(...changes.map(text => {
    const item = document.createElement('li')
    item.textContent = text
    return item
  }))
  byId('preview-details').hidden = false
}

async function showPreview() {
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
    previewStatus.textContent = dirty ? '草稿试算完成，尚未保存。' : '当前配置的试算结果。'
    // 试算成功后撤下未试算提醒；只读、冲突和「显式设为无标定」的状态提示保持不动。
    if (dirty && config.editable && !conflict && !noCalibration.checked) draftFeedback()
  } catch (error) {
    if (!signal.aborted) {
      byId('preview-details').hidden = true
      previewStatus.textContent = error.message || '试算失败。'
    }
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
  byId('config-source').textContent = `里程标定管理（${config.editable ? '可编辑' : '只读试算'}）`
    + (config.available ? '' : ' · 无有效标定')
  byId('config-meta').textContent = `${config.source === 'store'
    ? `数据库已保存 · rev ${config.revision}` : '只读快照基线'} · 更新于 ${formatTime(config.updatedAt)}`
  const rows = comparisonRows(calibrationRows(config), calibrationRows(config.snapshotBaseline))
  byId('baseline-rows').replaceChildren(...rows)
  // 与快照基线有差异时默认展开，便于确认覆写内容。
  byId('baseline-compare').open = rows.some(row => row.hasAttribute('data-changed'))
  byId('baseline-compare').hidden = byId('conflict-compare').hidden = true
  for (const link of related.querySelectorAll('a')) link.setAttribute('href', lineHref(link.href, select.value))
  related.hidden = byId('config-meta').hidden = form.hidden = false
  updateControls()
  feedback(config.editable ? message : '写仓储未启用，可修改草稿并试算。', config.editable ? '' : 'warning')
  void showPreview()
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
  related.hidden = form.hidden = byId('preview-details').hidden = true
  byId('config-meta').hidden = byId('baseline-compare').hidden = byId('conflict-compare').hidden = true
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
byId('preview-calibration').addEventListener('click', showPreview)
form.addEventListener('submit', event => {
  event.preventDefault()
  void persist('PUT')
})
byId('restore-calibration').addEventListener('click', () => persist('DELETE'))
byId('reload-calibration').addEventListener('click', showCalibration)
// 还原草稿只把表单恢复到上次加载的值，不向服务端写入。
byId('reset-draft').addEventListener('click', () => {
  if (!config || !dirty || saving) return
  applyConfigValues()
  dirty = false
  updateControls()
  feedback(config.editable ? '已还原为上次加载的配置，未保存的修改已放弃。' : '写仓储未启用，可修改草稿并试算。', config.editable ? '' : 'warning')
  void showPreview()
})

try {
  if (!await loadLineSelect(select, showCalibration)) {
    byId('config-source').textContent = '无可用线路'
    feedback('没有已接入的线路。', 'warning')
  }
} catch (error) {
  byId('config-source').textContent = '未读取线路'
  feedback(error.message || '线路目录加载失败。', 'danger')
}
