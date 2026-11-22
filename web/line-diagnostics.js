import { lineHref, loadLineSelect, query } from '/twin/admin-assets/query.js'

const select = document.getElementById('diagnostic-line')
const notice = document.getElementById('diagnostic-status')
const conflictList = document.getElementById('diagnostic-conflicts')
const warningList = document.getElementById('diagnostic-warnings')
const conflictPanel = document.getElementById('conflict-panel')
const warningPanel = document.getElementById('warning-panel')
const labels = new Map([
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
])
let request

function feedback(message, tone = '') {
  notice.textContent = message
  notice.dataset.tone = tone
}

function renderIssues(panel, list, issues, destination) {
  list.replaceChildren(...issues.map(issue => {
    const item = document.createElement('li')
    const label = document.createElement('strong')
    const detail = document.createElement('p')
    label.textContent = labels.get(issue.code) ?? '线路诊断'
    detail.textContent = issue.message
    item.append(label, detail)
    const target = destination(issue.code)
    if (target) {
      const link = document.createElement('a')
      link.className = 'diagnostic-link'
      link.dataset.controlKind = 'flat'
      link.href = lineHref(target.path, select.value)
      link.textContent = target.label
      item.append(link)
    }
    return item
  }))
  panel.hidden = issues.length === 0
}

const layoutPage = { path: '/twin/segment-layout', label: '查看段布局' }
const calibrationPage = { path: '/twin/mileage-calibration', label: '查看里程标定' }

async function showDiagnostics() {
  request?.abort()
  request = new AbortController()
  const { signal } = request
  conflictPanel.hidden = warningPanel.hidden = true
  feedback('正在检查线路…')
  try {
    const result = await query('linear-spans', { lineTagId: select.value }, signal)
    if (signal.aborted) return
    if (result.code !== 0) throw new Error(result.message)
    const { conflicts, diagnostics } = result.data
    renderIssues(conflictPanel, conflictList, conflicts, () => layoutPage)
    renderIssues(warningPanel, warningList, diagnostics, code => {
      if (code.startsWith('layout-')) return layoutPage
      if (code.startsWith('mileage-')) return calibrationPage
      return null
    })
    if (conflicts.length || diagnostics.length) {
      feedback(`发现 ${conflicts.length} 项布局冲突，${diagnostics.length} 项线路告警。`, conflicts.length ? 'danger' : 'warning')
    } else {
      feedback('当前线路未发现布局冲突或里程告警。')
    }
  } catch (error) {
    if (!signal.aborted) feedback(error.message || '线路诊断读取失败。', 'danger')
  }
}

try {
  if (!await loadLineSelect(select, showDiagnostics)) {
    feedback('没有已接入的线路。', 'warning')
  }
} catch (error) {
  feedback(error.message || '线路目录加载失败。', 'danger')
}
