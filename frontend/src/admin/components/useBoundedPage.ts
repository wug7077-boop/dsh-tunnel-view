/**
 * 表格分页页码受控 + 数据收缩时收敛页码（P2 复审 P2 项的通用修法）。
 *
 * 问题形态：非受控 `current` + `hideOnSinglePage: true` 下，用户翻到第 N 页后
 * 重新查询/筛选使数据变短（不足 N 页）⇒ antd 不自动收敛页码，表格切片为空，
 * 且分页器整个隐藏 ⇒ 用户看到「暂无数据」却无翻页入口，误读为查询无结果。
 *
 * 用法：`const page = useBoundedPage(rows.length, pageSize)`，
 * `pagination={{ current: page.current, onChange: page.set, ... }}`。
 * 只收敛越界页码（current > maxPage），不干预正常翻页与刷新。
 */
import { useEffect, useState } from 'react'

export function useBoundedPage(total: number, pageSize: number) {
  const [page, setPage] = useState(1)
  const maxPage = Math.max(1, Math.ceil(total / (pageSize || 1)))
  useEffect(() => {
    if (page > maxPage) setPage(maxPage)
  }, [page, maxPage])
  return { current: page, set: setPage }
}
