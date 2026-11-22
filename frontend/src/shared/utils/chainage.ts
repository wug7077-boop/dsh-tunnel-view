/**
 * 隧道行业“桩号”工具（P4 后由行业层解释）。
 * 通用线性参考/轴偏移能力见 `./linearReference.ts`；scene-runtime 不应 import 本文件。
 * 以下旧导出保留为行业/兼容调用方使用。
 */
/**
 * 桩号沿指定轴转换为世界坐标。
 * 非 x/y 的轴均按 z（默认）处理。
 */
export function chainageToWorld(
  m: number,
  ox: number,
  oy: number,
  oz: number,
  axis: string,
): [number, number, number] {
  if (axis === 'x') return [ox + m, oy, oz]
  if (axis === 'y') return [ox, oy + m, oz]
  return [ox, oy, oz + m]
}

/** 格式化桩号显示：12200.5 → "K12+200.5" */
export function formatChainage(m: number): string {
  const km = Math.floor(m / 1000)
  const remainder = (m % 1000).toFixed(1)
  return `K${km}+${remainder.padStart(6, '0')}`
}

/** 相对桩号格式化：K 段号 + 偏移后完整桩号的剩余米数 */
export function formatChainageLabel(relativeChainage: number, offsetZ: number): string {
  const full = offsetZ + relativeChainage
  const km = Math.floor(full / 1000)
  const remainder = (full % 1000).toFixed(0).padStart(3, '0')
  return `${km}+${remainder}`
}

/**
 * 桩号相对于参考点的偏移百分比
 * TODO: 用于 L3 场景内设备沿轴向的定位比例计算，当前暂未使用
 */
export function chainageRatio(chainage: number, start: number, end: number): number {
  if (end === start) return 0
  return (chainage - start) / (end - start)
}

/** 解析桩号字符串："K12+200.5" → 12200.5 */
export function parseChainage(str: string): number {
  const match = str.match(/K(\d+)\+(\d+\.?\d*)/i)
  if (!match) throw new Error(`无效的桩号格式: ${str}`)
  return parseInt(match[1]) * 1000 + parseFloat(match[2])
}
