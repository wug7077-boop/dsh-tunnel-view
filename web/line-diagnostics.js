import { lineHref, loadLineSelect, query, station } from '/twin/admin-assets/query.js'

const select = document.getElementById('diagnostic-line')
const notice = document.getElementById('diagnostic-status')
const conflictList = document.getElementById('diagnostic-conflicts')
const warningList = document.getElementById('diagnostic-warnings')
const conflictPanel = document.getElementById('conflict-panel')
const warningPanel = document.getElementById('warning-panel')
const overview = document.getElementById('line-overview')
const overviewText = document.getElementById('line-overview-text')
const overviewButtons = document.getElementById('line-buttons')
const bendBox = document.getElementById('bend-config')
const bendText = document.getElementById('bend-config-text')
const statusNames = { ready: '可查桩号', 'mileage-unavailable': '缺少可用里程', 'layout-conflict': '布局冲突' }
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
  ['anchor-unknown', '定位锚点引用未知对象'],
  ['anchor-cycle', '定位锚点存在循环依赖'],
  ['duplicate-anchor', '定位锚点重复定义'],
])
const bendHints = {
  'bend-partial-coverage': '排查：确认缺少曲线的段是否在弯曲作用范围内。',
  'bend-degenerate': '排查：核对弯曲参数取值是否过小或控制点是否与线路重合。',
  'bend-params-unrecognized': '排查：对照当前模式的参数名修正拼写。',
}
let request
/** 本线各段工程段名，用于把诊断写成业务可读的描述。 */
let names = new Map()

function feedback(message, tone = '') {
  notice.textContent = message
  notice.dataset.tone = tone
}

function sanitize(text) {
  return String(text ?? '')
    .replaceAll(/tw_segment_layout_\w*/g, '段布局')
    .replaceAll(/tw_linear_bend_preview/g, '弯曲预览')
    .replaceAll(/Config\.mileage\.calibration/g, '里程标定')
}

// 用业务语言重写诊断说明，不直接展示含内部标识符的原始消息。
function describe(issue, order) {
  const segment = tagId => `段 #${tagId}${names.has(tagId) ? `（${names.get(tagId)}）` : ''}`
  const keys = (issue.keys ?? []).join('、')
  const meters = value => Number(value.toFixed(3))
  switch (issue.code) {
    case 'layout-absent': return '本线还没有段布局，逐段桩号与沿线距离都未计算。'
    case 'layout-disabled': return '本线的段布局已停用，逐段桩号与沿线距离都未计算；重新启用布局后恢复。'
    case 'layout-params-legacy': return `弯曲配置里残留旧版布局参数（${keys}），它们已不再生效，段序与段长以段布局为准。`
    case 'bend-partial-coverage':
      return `弯曲中心线只覆盖 ${issue.coveredSegments} / ${issue.totalSegments} 个段，其余 `
        + `${issue.totalSegments - issue.coveredSegments} 个段按直线姿态排布。${bendHints[issue.code]}`
    case 'bend-degenerate': return `弯曲已启用，但中心线采样点近似在一条直线上，线路实际没有产生弯曲。${bendHints[issue.code]}`
    case 'bend-params-unrecognized':
      return `弯曲配置里有 ${issue.keys.length} 个参数不被当前弯曲模式读取（${keys}），填写后不会生效。${bendHints[issue.code]}`
    case 'mileage-source-absent': return '本线没有有效的里程标定，坐标无法换算成工程桩号，各段桩号为空。'
    case 'mileage-name-unparsed': return `${segment(issue.tagId)} 的段名不是可识别的桩号格式（如 ZK6_690-700），该段桩号为空。`
    case 'mileage-mismatch':
      return `${segment(issue.tagId)} 的派生里程中点 ${issue.actual} 与段名编码中点 ${issue.expected} 相差 `
        + `${meters(Math.abs(issue.actual - issue.expected))} m，超过容差 ${issue.threshold} m。`
        + '该段仍按派生里程返回，请核对标定或该段的参考点偏移。'
    case 'mileage-gap':
      return `${segment(order[order.indexOf(issue.tagId) - 1])} 与 ${segment(issue.tagId)} 的桩号区间不连续，缺口 `
        + `${meters(issue.gap)} m（${station(issue.previous)} → ${station(issue.next)}），超过容差 ${issue.threshold} m。两段里程仍各自返回。`
    case 'segment-missing': return `布局遗漏了段，段序暂不可用。`
    case 'segment-duplicate': return '有段在布局中重复出现，段序暂不可用。'
    case 'segment-unknown': return '布局引用了不存在的段，段序暂不可用。'
    case 'segment-multi-owner': return '有段同时归属多个活动布局，段序暂不可用。'
    case 'anchor-unknown': return '定位锚点指向不存在的对象，相关段的定位不可用。'
    case 'anchor-cycle': return '定位锚点之间形成循环引用，相关段的定位不可用。'
    case 'duplicate-anchor': return '定位锚点被重复定义，相关段的定位不可用。'
    default: return sanitize(issue.message)
  }
}

// 布局与锚点类冲突补充涉及的段和锚点编号。
function describeConflict(issue) {
  const text = describe(issue, [])
  const involved = [
    issue.tagId === undefined ? '' : `涉及段 #${issue.tagId}`,
    issue.anchorTagId === undefined ? '' : `锚点 #${issue.anchorTagId}`,
  ].filter(Boolean)
  return involved.length ? `${text}（${involved.join('，')}）` : text
}

/** 同一诊断码归入一个可折叠分组并显示计数；段级问题提供「查看段详情」下钻。 */
function renderIssues(panel, list, issues, order, destination, describeIssue) {
  const groups = new Map()
  for (const issue of issues) {
    if (!groups.has(issue.code)) groups.set(issue.code, [])
    groups.get(issue.code).push(issue)
  }
  list.replaceChildren(...[...groups].map(([code, items]) => {
    const group = document.createElement('details')
    group.className = 'diagnostic-group'
    group.dataset.code = code
    group.open = true
    const heading = document.createElement('summary')
    heading.textContent = `${labels.get(code) ?? '线路诊断'}（${items.length}）`
    group.append(heading)
    const target = destination(code)
    if (target) {
      const link = document.createElement('a')
      link.className = 'diagnostic-link'
      link.dataset.controlKind = 'flat'
      link.href = lineHref(target.path, select.value)
      link.textContent = target.label
      group.append(link)
    }
    const entries = document.createElement('ul')
    entries.replaceChildren(...items.map(issue => {
      const item = document.createElement('li')
      const detail = document.createElement('p')
      detail.textContent = describeIssue(issue)
      item.append(detail)
      if (names.has(issue.tagId)) {
        const link = document.createElement('a')
        link.className = 'diagnostic-link'
        link.dataset.controlKind = 'flat'
        link.href = lineHref(`/twin/line-query?tagId=${issue.tagId}`, select.value)
        link.textContent = `查看段详情（${names.get(issue.tagId)} · #${issue.tagId}）`
        item.append(link)
      }
      return item
    }))
    group.append(entries)
    return group
  }))
  panel.hidden = issues.length === 0
}

const layoutPage = { path: '/twin/segment-layout', label: '查看段布局' }
const calibrationPage = { path: '/twin/mileage-calibration', label: '查看里程标定' }

// 全线健康概览条：汇总线路目录状态，点击线路即切换检查对象。
async function showOverview(signal) {
  try {
    const result = await query('lines', {}, signal)
    if (signal.aborted) return
    if (result.code !== 0) throw new Error(result.message)
    const lines = result.data
    const counts = new Map()
    for (const line of lines) counts.set(line.status, (counts.get(line.status) ?? 0) + 1)
    overviewText.textContent = `全线健康概览：已接入 ${lines.length} 条线路`
      + [...counts].map(([status, count]) => ` · ${statusNames[status] ?? '状态未知'} ${count}`).join('')
    overviewButtons.replaceChildren(...lines.map(line => {
      const button = document.createElement('button')
      button.type = 'button'
      button.className = 'line-chip'
      button.dataset.controlKind = 'button'
      button.dataset.status = line.status
      button.setAttribute('aria-pressed', String(String(line.lineTagId) === select.value))
      button.textContent = `${line.name} · ${statusNames[line.status] ?? '状态未知'}`
      button.addEventListener('click', () => {
        if (String(line.lineTagId) === select.value) {
          void showDiagnostics()
        } else {
          select.value = String(line.lineTagId)
          select.dispatchEvent(new Event('change'))
        }
      })
      return button
    }))
    overview.hidden = false
  } catch {
    // 概览条只是辅助信息，目录读不到时留空。
    overview.hidden = true
  }
}

// 弯曲类告警附上只读的弯曲配置，便于对照参数排查。
async function showBendConfig(signal) {
  try {
    const result = await query('linear-bend-config', { lineTagId: select.value }, signal)
    if (signal.aborted) return
    const config = result.code === 0 ? result.data.config : null
    const params = Object.entries(config?.params ?? {})
      .map(([key, value]) => `${key}=${Array.isArray(value) ? `（${value.length} 项）` : JSON.stringify(value)}`)
    bendText.textContent = result.code === 503 ? '弯曲配置尚未采集，暂时无法核对。'
      : result.code !== 0 ? result.message || '弯曲配置读取失败。'
      : !config ? '本线没有弯曲配置，线路按直线姿态排布。'
      : `模式 ${config.mode} · ${config.enabled ? '已启用' : '已停用'}${params.length ? '：' + params.join('，') : ''}。本页只读。`
    bendBox.hidden = false
  } catch (error) {
    if (!signal.aborted) {
      bendText.textContent = error.message || '弯曲配置读取失败。'
      bendBox.hidden = false
    }
  }
}

async function showDiagnostics() {
  request?.abort()
  request = new AbortController()
  const { signal } = request
  conflictPanel.hidden = warningPanel.hidden = bendBox.hidden = true
  feedback('正在检查线路…')
  void showOverview(signal)
  try {
    const result = await query('linear-spans', { lineTagId: select.value }, signal)
    if (signal.aborted) return
    const conflicted = result.status === 409 && Array.isArray(result.data?.conflicts)
    if (result.code !== 0 && !conflicted) throw new Error(result.message)
    const { conflicts, diagnostics, spans = [], order = [] } = conflicted
      ? { conflicts: result.data.conflicts, diagnostics: [] } : result.data
    names = new Map(spans.map(span => [span.tagId, span.name]))
    renderIssues(conflictPanel, conflictList, conflicts, order, () => layoutPage, describeConflict)
    renderIssues(warningPanel, warningList, diagnostics, order, code => {
      if (code.startsWith('layout-')) return layoutPage
      if (code.startsWith('mileage-')) return calibrationPage
      return null
    }, issue => describe(issue, order))
    if (diagnostics.some(issue => issue.code.startsWith('bend-'))) await showBendConfig(signal)
    if (conflicts.length) {
      feedback(
        `发现 ${conflicts.length} 项布局冲突（因布局冲突，逐段里程与弯曲检查暂未执行，请先修复段布局）。`,
        'danger',
      )
    } else if (diagnostics.length) {
      feedback(`发现 0 项布局冲突，${diagnostics.length} 项线路告警。`, 'warning')
    } else {
      feedback('当前线路未发现布局冲突或里程告警。')
    }
  } catch (error) {
    if (!signal.aborted) feedback(error.message || '线路诊断读取失败。', 'danger')
  }
}

document.getElementById('recheck').addEventListener('click', () => showDiagnostics())

try {
  if (!await loadLineSelect(select, showDiagnostics)) {
    feedback('没有已接入的线路。', 'warning')
  }
} catch (error) {
  feedback(error.message || '线路目录加载失败。', 'danger')
}
