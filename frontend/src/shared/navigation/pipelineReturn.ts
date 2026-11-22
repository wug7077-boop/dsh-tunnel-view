const PAGE_KEYS = new Set([
  'axis',
  'objectKind',
  'objectId',
  'modelId',
  'q',
  'kind',
  'status',
  'sort',
  'page',
  'pageSize',
])

/** 回跳只接受对象配置线的应用内路由，不携目录、外链或凭据。 */
export function pipelineReturnTarget(raw: string | null | undefined): string | null {
  if (!raw || !raw.startsWith('/config-pipeline') || raw.length > 2048) return null
  try {
    const url = new URL(raw, 'https://internal.invalid')
    if (
      url.origin !== 'https://internal.invalid' ||
      url.pathname !== '/config-pipeline' ||
      url.hash ||
      url.username ||
      url.password
    )
      return null
    for (const key of url.searchParams.keys())
      if (!PAGE_KEYS.has(key) || url.searchParams.getAll(key).length !== 1) return null
    return `${url.pathname}${url.search}`
  } catch {
    return null
  }
}

export function withPipelineReturn(href: string, returnTo?: string): string {
  const target = pipelineReturnTarget(returnTo)
  if (!href || !target) return href
  const [route, query = ''] = href.split('?')
  const params = new URLSearchParams(query)
  params.set('pipelineReturnTo', target)
  return `${route}?${params.toString()}`
}
