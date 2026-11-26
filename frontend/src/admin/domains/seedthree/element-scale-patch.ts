/**
 * SeedThree 元素尺寸范围联动（2026-09-04）：
 * 把用户对 scale 单侧的调整落成合法区间，并按拖动方向**顺推**另一侧——
 * - 调最小值超过最大值 → 同步抬高最大值（放大方向，区间整体上移）；
 * - 调最大值低于最小值 → 同步拉低最小值（缩小方向，区间整体下移）。
 * 不能用「交换 min/max」：那会把「拖最大滑条缩小」变成 min 被拉低而 max 保持原值
 * → 最大滑条视觉不动、界面看似无响应（放大正常 / 缩小不实时 bug 根因）。
 * 纯函数（独立文件供组件引用与单测守护联动语义；react-refresh 要求组件文件只导出组件）。
 */
export interface ElementScaleRange {
  min: number
  max: number
}

export function resolveElementScalePatch(
  cur: ElementScaleRange,
  patch: Partial<ElementScaleRange>,
): ElementScaleRange {
  let min = patch.min ?? cur.min
  let max = patch.max ?? cur.max
  if (patch.min !== undefined && min > max) max = min // 调小值超过大值 → 大值跟随抬升
  if (patch.max !== undefined && max < min) min = max // 调大值低于小值 → 小值跟随拉低
  return { min, max }
}
