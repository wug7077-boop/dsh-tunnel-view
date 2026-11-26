import type { SeedthreeTreeGroup } from './seedthreeWorkbenchModel'

/**
 * ⭐ P-01 确认点①迁移登记：`showLeaves` / `tileWorldSize` 的词表组仍为 `global`，
 * 渲染组按方案 §3 迁入 `lod`。I-04 导航接线解析分组时**先查本表再取索引 treeGroup**：
 * `const group = TREE_CONTROL_GROUP_OVERRIDES[target.fieldPath] ?? target.treeGroup`。
 */
export const TREE_CONTROL_GROUP_OVERRIDES: Readonly<Record<string, SeedthreeTreeGroup>> = {
  'trees.controls.showLeaves': 'lod',
  'trees.controls.tileWorldSize': 'lod',
}

/**
 * ⭐ focusField 共用落点：在锚点行内优先聚焦可用控件，控件全部禁用时聚焦行容器本身
 * （行带 tabIndex={-1}）；不聚焦任何其他字段（不定位假行）。
 */
export function focusSeedthreeAnchor(anchor: HTMLElement): void {
  const control = anchor.querySelector<HTMLElement>(
    [
      'input:not(:disabled)',
      'select:not(:disabled)',
      'button:not(:disabled)',
      'textarea:not(:disabled)',
      '[role="switch"]:not([aria-disabled="true"])',
    ].join(','),
  )
  if (control) {
    control.focus()
  } else {
    anchor.focus()
  }
  if (typeof anchor.scrollIntoView === 'function') {
    anchor.scrollIntoView({ block: 'center' })
  }
}

/**
 * ⭐ focusField 锚点查找：取**当前可见**的锚点（隐藏分组面板中的同路径锚点不参与，
 * 兼容「面板常驻 DOM、hidden 显隐切换」结构）；无可见锚点 = not-found。
 */
export function findVisibleSeedthreeAnchor(
  root: HTMLElement,
  fieldPath: string,
): HTMLElement | null {
  const selector = `[data-st3-field="${fieldPath.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"]`
  const matches = Array.from(root.querySelectorAll<HTMLElement>(selector))
  return matches.find(el => el.closest('[hidden]') === null) ?? null
}
