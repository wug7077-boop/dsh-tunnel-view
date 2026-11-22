import { query, station, statusLabels } from '/twin/admin-assets/query.js'

const select = document.getElementById('calibration-line')
const notice = document.getElementById('calibration-status')
const fields = document.getElementById('calibration-fields')
const sources = { design: '设计', 'as-built': '竣工', surveyed: '实测', 'derived-arc': '推导弧长' }
let request

function feedback(message, tone = '') {
  notice.textContent = message
  notice.dataset.tone = tone
}

function renderCalibration(calibration, thresholds) {
  const axis = calibration.axis.toUpperCase()
  const cells = [
    ['标定轴', axis],
    ['原点坐标', `${calibration.originAxisValue} m`],
    ['起算桩号', station(calibration.originChainage)],
    ['递增方向', `${axis} 轴${calibration.increasesToward === 'positive' ? '正' : '负'}方向`],
    ['来源', sources[calibration.source] ?? calibration.source],
    ['标定版本', calibration.revision],
    ['偏差容差', thresholds ? `${thresholds.mismatchMeters} m` : '未记录'],
  ]
  fields.replaceChildren(...cells.flatMap(([label, value]) => {
    const key = document.createElement('dt')
    const text = document.createElement('dd')
    key.textContent = label
    text.textContent = value
    return [key, text]
  }))
  fields.hidden = false
}

async function showCalibration() {
  request?.abort()
  request = new AbortController()
  const { signal } = request
  fields.hidden = true
  feedback('正在读取线路标定…')
  try {
    const result = await query('mileage-calibration', { lineTagId: select.value }, signal)
    if (signal.aborted) return
    if (result.code !== 0) throw new Error(result.message)
    const { calibration, thresholds } = result.data
    if (!calibration) {
      feedback('该线路暂无有效的里程标定。', 'warning')
      return
    }
    renderCalibration(calibration, thresholds)
    feedback(select.selectedOptions[0].dataset.status === 'layout-conflict'
      ? '标定可查看，线路布局存在冲突。'
      : '', 'warning')
  } catch (error) {
    if (!signal.aborted) feedback(error.message || '线路标定读取失败。', 'danger')
  }
}

select.addEventListener('change', showCalibration)
try {
  const result = await query('lines')
  if (result.code !== 0) throw new Error(result.message)
  select.replaceChildren(...result.data.map(line => {
    const option = new Option(`${line.name} · ${statusLabels[line.status] ?? '状态未知'}`, String(line.lineTagId))
    option.dataset.status = line.status
    return option
  }))
  if (select.options.length) {
    select.disabled = false
    await showCalibration()
  } else {
    feedback('没有已接入的线路。', 'warning')
  }
} catch (error) {
  feedback(error.message || '线路目录加载失败。', 'danger')
}
