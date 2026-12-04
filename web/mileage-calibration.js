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

let config
let dirty = false
let conflict = false
let saving = false
let loadRequest
let previewRequest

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
    const result = await send('POST', currentDraft(), signal)
    if (signal.aborted) return
    renderPreview(result)
    previewStatus.textContent = dirty ? '草稿试算完成，尚未保存。' : '当前配置的试算结果。'
  } catch (error) {
    if (!signal.aborted) {
      byId('preview-details').hidden = true
      previewStatus.textContent = error.message || '试算失败。'
    }
  }
}

function displayConfig(data, message = '') {
  config = data
  dirty = conflict = false
  noCalibration.checked = !config.calibration
  const calibration = config.calibration ?? config.snapshotBaseline.calibration
  fields.axis.value = calibration?.axis ?? 'z'
  fields.increasesToward.value = calibration?.increasesToward ?? 'positive'
  fields.source.value = calibration?.source ?? 'design'
  fields.originAxisValue.value = calibration?.originAxisValue ?? ''
  fields.originChainage.value = calibration?.originChainage ?? ''
  fields.revision.value = calibration?.revision ?? ''
  fields.mismatchMeters.value = config.thresholds?.mismatchMeters ?? 0
  let source = config.source === 'store' ? `数据库已保存 · rev ${config.revision}` : '只读快照基线'
  if (!config.available) source += ' · 无有效标定'
  byId('config-source').textContent = source
  for (const link of related.querySelectorAll('a')) link.setAttribute('href', lineHref(link.href, select.value))
  related.hidden = form.hidden = false
  updateControls()
  feedback(config.editable ? message : '写仓储未启用，可修改草稿并试算。', config.editable ? '' : 'warning')
  void showPreview()
}

async function showCalibration() {
  loadRequest?.abort()
  previewRequest?.abort()
  loadRequest = new AbortController()
  const { signal } = loadRequest
  config = null
  dirty = conflict = false
  updateControls()
  related.hidden = form.hidden = byId('preview-details').hidden = true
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
  if (method === 'DELETE' && !confirm('恢复快照默认将删除此线路的数据库标定和当前草稿。继续吗？')) return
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
  if (!conflict) {
    if (!config?.editable) {
      feedback('只读模式：写仓储未启用，当前草稿仅支持试算预览，无法保存。', 'warning')
    } else if (noCalibration.checked) {
      feedback('已勾选「显式设为无标定」：保存后将清除该线路桩号能力（尚未保存）。', 'warning')
    } else {
      feedback('草稿尚未保存。')
    }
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

try {
  if (!await loadLineSelect(select, showCalibration)) {
    byId('config-source').textContent = '无可用线路'
    feedback('没有已接入的线路。', 'warning')
  }
} catch (error) {
  byId('config-source').textContent = '未读取线路'
  feedback(error.message || '线路目录加载失败。', 'danger')
}
