export const statusLabels = {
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
  const km = Math.floor(normalized / 1000)
  const [meters, fraction] = (normalized - km * 1000).toFixed(3).split('.')
  const decimal = fraction.replace(/0+$/, '')
  return `K${km}+${meters.padStart(3, '0')}${decimal ? `.${decimal}` : ''}`
}

export function interval(range) {
  return range ? `${station(range.start)} 至 ${station(range.end)}` : '暂无里程'
}
