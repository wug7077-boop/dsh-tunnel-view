import type { ReactNode } from 'react'

/** 行数超过它才显示检索工具；更少的行一眼能看完，不占版面。 */
export const denseRows = 12
/** 成员表与业务实例目录的每页行数。 */
export const pageSize = 50

export function TableSearch({ label, keyword, change, children }: {
  label: string
  keyword: string
  change: (keyword: string) => void
  children?: ReactNode
}) {
  return <div className="assembly-table-tools" role="search" aria-label={label}>
    <label>搜索<input data-control-kind="input" type="search" placeholder="名称或编号" value={keyword}
      onChange={event => change(event.target.value)} /></label>
    {children}
  </div>
}

export function TablePager({ label, page, pages, total, turn }: {
  label: string
  page: number
  pages: number
  total: number
  turn: (page: number) => void
}) {
  if (pages <= 1) return null
  return <nav className="assembly-table-pager" aria-label={label}>
    <button type="button" className="btn" disabled={page <= 1} onClick={() => turn(page - 1)}>上一页</button>
    <span>第 {page} / {pages} 页 · 共 {total} 条</span>
    <button type="button" className="btn" disabled={page >= pages} onClick={() => turn(page + 1)}>下一页</button>
  </nav>
}
