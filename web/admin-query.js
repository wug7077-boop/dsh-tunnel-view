export const formalSpaceChannel = 'tunnel-formal-space-bindings'
export const formalFocusChannel = 'tunnel-formal-focus'

const statusLabels = {
  ready: '可查桩号',
  'mileage-unavailable': '缺少可用里程',
  'layout-conflict': '布局冲突',
}
export const lengthSources = { override: '人工设置', spacing: '相邻段距', name: '段名推导', default: '默认段长' }
export async function query(route, params = {}, signal) {
  const url = new URL(`/twin/api/${route}`, location.origin)
  url.search = new URLSearchParams(params)
  const response = await fetch(url, { signal })
  if (!response.headers.get('content-type')?.includes('application/json')) {
    throw new Error(`服务返回 HTTP ${response.status}，请检查登录或服务状态。`)
  }
  return { status: response.status, ...(await response.json()) }
}

export function station(value) {
  const normalized = Math.round(value * 1000) / 1000
  const sign = normalized < 0 ? '-' : ''
  const abs = Math.abs(normalized)
  const km = Math.floor(abs / 1000)
  const [meters, fraction] = (abs - km * 1000).toFixed(3).split('.')
  const decimal = fraction.replace(/0+$/, '')
  return `${sign}K${km}+${meters.padStart(3, '0')}${decimal ? `.${decimal}` : ''}`
}

export function interval(range) {
  return range ? `${station(range.start)} 至 ${station(range.end)}` : '暂无里程'
}

export function lineHref(path, lineTagId) {
  const url = new URL(path, location.origin)
  url.searchParams.set('lineTagId', lineTagId)
  return `${url.pathname}${url.search}${url.hash}`
}

export async function loadLineSelect(select, onChange, { preferReady = false } = {}) {
  const result = await query('lines')
  if (result.code !== 0) throw new Error(result.message)
  const lines = result.data
  if (lines.length === 0) return false

  select.replaceChildren(...lines.map(line => {
    const option = new Option(`${line.name} · ${statusLabels[line.status] ?? '状态未知'}`, String(line.lineTagId))
    option.dataset.status = line.status
    option.dataset.name = line.name
    return option
  }))
  const requested = new URL(location.href).searchParams.get('lineTagId')
  const selected = lines.find(line => String(line.lineTagId) === requested)
    ?? (preferReady ? lines.find(line => line.status === 'ready') : undefined)
    ?? lines[0]
  select.value = String(selected.lineTagId)
  select.disabled = false

  const linePages = new Set(['/twin/monomer-overview', '/twin/mileage-calibration'])
  const syncLine = () => {
    history.replaceState(history.state, '', lineHref(location.href, select.value))
    for (const link of document.querySelectorAll('.admin-menu-link')) {
      const target = new URL(link.href, location.origin)
      if (linePages.has(target.pathname)) link.href = lineHref(link.href, select.value)
    }
    return onChange()
  }
  select.addEventListener('change', syncLine)
  await syncLine()
  return true
}
