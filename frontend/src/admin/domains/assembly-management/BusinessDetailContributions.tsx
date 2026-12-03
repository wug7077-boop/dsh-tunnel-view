import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { readBusinessCards } from '@shared/api/businessDetail'
import { businessKey } from './assembly-api'

export default function BusinessDetailContributions({ businessId }: { businessId: string }) {
  const [visible, setVisible] = useState(!document.hidden)
  useEffect(() => {
    const update = () => setVisible(!document.hidden)
    document.addEventListener('visibilitychange', update)
    return () => document.removeEventListener('visibilitychange', update)
  }, [])
  const query = useQuery({
    queryKey: [...businessKey, 'contributions', businessId],
    queryFn: ({ signal }) => readBusinessCards(businessId, signal),
    enabled: visible,
    retry: false,
    refetchInterval: visible ? 5000 : false,
    staleTime: 0,
    refetchOnWindowFocus: false,
  })
  if (!query.data?.length && query.isError) return <p role="status">详情贡献连接中断。</p>
  return (
    <>
      {query.data?.map((card) => (
        <section className="assembly-contribution" key={card.title} aria-label={card.title}>
          <div className="assembly-object-head">
            <h3>{card.title}</h3>
            <strong className="contribution-badge" data-tone={query.isError ? 'warning' : card.tone}>
              {query.isError ? '连接中断' : (card.badgeLabel ?? card.badge)}
            </strong>
          </div>
          <dl>
            {card.fields.map((field) => (
              <div key={field.label}>
                <dt>{field.label}</dt>
                <dd>{field.value}</dd>
              </div>
            ))}
          </dl>
          <p className="assembly-message">
            数据截至{' '}
            <time dateTime={new Date(card.asOf).toISOString()}>
              {new Date(card.asOf).toLocaleString('zh-CN')}
            </time>
            <br />每 5 秒自动刷新（页面可见时）
          </p>
          {/^\/twin\/[\w/-]+(?:\?[^\\]*)?$/.test(card.href) && (
            <a href={card.href}>{card.linkLabel ?? '查看详情'}</a>
          )}
        </section>
      ))}
    </>
  )
}
