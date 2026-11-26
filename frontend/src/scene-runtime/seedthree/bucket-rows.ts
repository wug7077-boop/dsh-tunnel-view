/** 保留活跃前缀中的存量行；尾部存量树和新增树填空位，缩短count后不再绘制尾行。 */
export function planTreeBucketRows(previous: readonly number[], desired: readonly number[]) {
  const wanted = new Set(desired)
  const rows = previous.slice(0, desired.length)
  while (rows.length < desired.length) rows.push(-1)
  const present = new Set<number>()
  for (let row = 0; row < rows.length; row++) {
    const slot = rows[row]!
    if (slot >= 0 && wanted.has(slot) && !present.has(slot)) present.add(slot)
    else rows[row] = -1
  }
  const remaining = [...previous.slice(desired.length), ...desired].filter(slot => {
    if (slot < 0 || !wanted.has(slot) || present.has(slot)) return false
    present.add(slot)
    return true
  })
  let next = 0
  const changedRows: number[] = []
  for (let row = 0; row < rows.length; row++) {
    if (rows[row] === -1) rows[row] = remaining[next++]!
    if (rows[row] !== previous[row]) changedRows.push(row)
  }
  const sourceOf = new Map<number, number>()
  previous.forEach((slot, row) => {
    if (slot >= 0) sourceOf.set(slot, row)
  })
  return { rows, changedRows, sourceRows: rows.map(slot => sourceOf.get(slot) ?? -1) }
}
