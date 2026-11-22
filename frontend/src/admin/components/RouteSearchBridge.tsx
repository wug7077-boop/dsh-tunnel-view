import { useInRouterContext, useSearchParams } from 'react-router-dom'
import type { ReactNode } from 'react'
import { pipelineReturnTarget } from '@shared/navigation/pipelineReturn'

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
  const target = pipelineReturnTarget(new URLSearchParams(effective).get('pipelineReturnTo'))
  return (
    <>
      {target ? (
        <div data-surface="group">
          <a className="btn" data-variant="secondary" href={`#${target}`}>
            返回对象配置线
          </a>
        </div>
      ) : null}
      {children(effective)}
    </>
  )
}
