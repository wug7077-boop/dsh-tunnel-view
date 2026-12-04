import type { QueryClient, QueryFilters } from '@tanstack/react-query'

export async function refreshQueries(client: QueryClient, filters: QueryFilters, refetchType: 'active' | 'all' = 'active') {
  // invalidateQueries 会复用尚无数据的首次请求。先取消它，避免事件前的响应覆盖新状态。
  await client.cancelQueries({
    ...filters, type: refetchType, fetchStatus: 'fetching',
    predicate: query => query.state.data === undefined && (filters.predicate?.(query) ?? true),
  })
  return client.invalidateQueries({ ...filters, refetchType })
}
