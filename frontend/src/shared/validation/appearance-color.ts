/** 外观颜色词法：沿用项目 #rgb/#rrggbb/rgb()/rgba()，并检查通道与 alpha 范围。 */
export function isAppearanceColor(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const text = value.trim()
  if (/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(text)) return true
  const match =
    /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*(0|1|0?\.\d+))?\s*\)$/i.exec(
      text,
    )
  return !!match && match.slice(1, 4).every(channel => Number(channel) <= 255)
}
