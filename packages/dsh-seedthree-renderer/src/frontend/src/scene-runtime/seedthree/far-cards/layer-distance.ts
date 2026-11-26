/**
 * 从复用缓冲的前 count 项平方距离选择标准距离中位数。
 * 移动帧只做原地选择，不全量排序；偶数必须平均两项的距离，不能平均平方再开根。
 * 会重排缓冲内容，不改树位；尾部闲置容量不参与选择。
 */
export function medianDistanceFromSquared(values: Float64Array, count: number): number {
  if (count === 0) return 0
  const middle = Math.floor(count / 2)
  let left = 0
  let right = count - 1
  while (left < right) {
    const pivot = values[(left + right) >>> 1]!
    let low = left
    let high = right
    while (low <= high) {
      while (values[low]! < pivot) low++
      while (values[high]! > pivot) high--
      if (low <= high) {
        const value = values[low]!
        values[low++] = values[high]!
        values[high--] = value
      }
    }
    if (middle <= high) right = high
    else if (middle >= low) left = low
    else break
  }
  const upper = Math.sqrt(values[middle]!)
  if (count % 2 === 1) return upper
  let lowerSquared = values[0]!
  for (let i = 1; i < middle; i++) lowerSquared = Math.max(lowerSquared, values[i]!)
  return (Math.sqrt(lowerSquared) + upper) / 2
}
