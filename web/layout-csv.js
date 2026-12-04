// 桩号格式与 admin-query.js 的 station 一致；本模块同时被 Node 测试直接引入，不能引用浏览器绝对路径。
function station(value) {
  const normalized = Math.round(value * 1000) / 1000
  const sign = normalized < 0 ? '-' : ''
  const abs = Math.abs(normalized)
  const km = Math.floor(abs / 1000)
  const [meters, fraction] = (abs - km * 1000).toFixed(3).split('.')
  const decimal = fraction.replace(/0+$/, '')
  return `${sign}K${km}+${meters.padStart(3, '0')}${decimal ? `.${decimal}` : ''}`
}

const lengthSourceLabels = { override: '人工设置', spacing: '相邻段距', name: '段名推导', default: '默认段长' }
const header = ['段序', '段名', '段ID', '段长(米)', '段长来源', '起点桩号', '中点桩号', '终点桩号', '沿线起点(米)', '沿线终点(米)']

// RFC 4180：含逗号、双引号或换行的值整体加引号，内部双引号写成两个。
function cell(value) {
  const text = value === null || value === undefined ? '' : String(value)
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}

const linear = value => (value === null || value === undefined ? '' : value.toFixed(3))

/** 按生效段序导出；传入 tagIds 时只导出这些段，段序仍按全线顺序编号。 */
export function layoutCsv(data, { tagIds } = {}) {
  if (!data.ok || data.order.length === 0) return null
  const spans = new Map(data.spans.map(span => [span.tagId, span]))
  const sequence = new Map(data.order.map((tagId, index) => [tagId, index + 1]))
  const rows = data.order
    .filter(tagId => !tagIds || tagIds.includes(tagId))
    .map(tagId => {
      const span = spans.get(tagId)
      const info = data.lengths[tagId]
      const mileage = span?.mileage
      return [
        sequence.get(tagId),
        span?.name ?? `段 #${tagId}`,
        tagId,
        info?.length,
        info ? lengthSourceLabels[info.source] ?? '来源未记录' : '',
        mileage ? station(mileage.start) : '',
        mileage ? station(mileage.mid) : '',
        mileage ? station(mileage.end) : '',
        linear(span?.linearStart),
        linear(span?.linearEnd),
      ]
    })
  if (rows.length === 0) return null
  // UTF-8 BOM 让直接打开 CSV 的表格应用识别中文列名。
  return '﻿' + [header, ...rows].map(row => row.map(cell).join(',')).join('\r\n') + '\r\n'
}
