import { useInRouterContext, useSearchParams } from 'react-router-dom'
import type { ReactNode } from 'react'

interface Props {
  search?: string
  children: (search: string) => ReactNode
}

/** 正式 HashRouter 消费 router 查询，独立测试仍可显式传 search。 */
export default function RouteSearchBridge({ search, children }: Props) {
  const routed = useInRouterContext()
  return routed ? (
    <RouterSearch search={search}>{children}</RouterSearch>
  ) : (
    children(search ?? (typeof window === 'undefined' ? '' : window.location.search))
  )
}

function RouterSearch({ search, children }: Props) {
  const [params] = useSearchParams()
  const effective = search ?? `?${params.toString()}`
  return <>{children(effective)}</>
}
