export function layoutCsv(data) {
  if (!data.ok || data.order.length === 0) return null

  const mileageByTag = new Map(data.spans.map(span => [span.tagId, span.mileage]))
  const header = ['段序', '段ID', '段长(米)', '段长来源', '起点桩号(米)', '中点桩号(米)', '终点桩号(米)']
  const rows = data.order.map((tagId, index) => {
    const length = data.lengths[tagId]
    const mileage = mileageByTag.get(tagId)
    return [index + 1, tagId, length?.length, length?.source, mileage?.start, mileage?.mid, mileage?.end]
  })
  // UTF-8 BOM 让直接打开 CSV 的表格应用识别中文列名。
  return '\uFEFF' + [header, ...rows].map(row => row.join(',')).join('\r\n') + '\r\n'
}
