import type { PersistedAnimationTarget } from '@twin/dsh-plugin/animation-contract'
import { pipelineReturnTarget, withPipelineReturn } from './pipelineReturn'

export interface PipelineRootObjectRef {
  kind: 'assembly' | 'instance'
  id: number
}

/** HashRouter 搜索参数里只接受唯一且安全的配置线回跳值。 */
export function pipelineReturnFromSearch(search: URLSearchParams | string): string | null {
  const params =
    typeof search === 'string'
      ? new URLSearchParams(search.startsWith('?') ? search.slice(1) : search)
      : search
  const values = params.getAll('pipelineReturnTo')
  return values.length === 1 ? pipelineReturnTarget(values[0]) : null
}

/**
 * 动画目录持久目标到数据绑定页目前支持的根对象定位。
 * memberId/moduleKey 是更细的动画目标，但数据绑定页当前只消费根对象，因此不伪称精确成员定位。
 */
export function animationTargetRootObjectRef(
  target: PersistedAnimationTarget | null | undefined,
): PipelineRootObjectRef | null {
  if (!target) return null
  switch (target.kind) {
    case 'instanceMeshes':
    case 'instanceModule':
      return { kind: 'instance', id: target.instanceId }
    case 'assemblyMember':
      return { kind: 'assembly', id: target.assemblyId }
    case 'modelMeshes':
      return null
  }
}

/** 构造明确身份的应用内对象上下文，并附加经白名单验证的配置线回跳。 */
export function buildPipelineObjectHref(
  path: string,
  ref: PipelineRootObjectRef | null | undefined,
  returnTo?: string | null,
  provider: 'http' | 'mock' = 'http',
): string | null {
  if (
    !ref ||
    !path.startsWith('/') ||
    path.startsWith('//') ||
    !Number.isSafeInteger(ref.id) ||
    ref.id < 1
  )
    return null
  const params = new URLSearchParams({ objectKind: ref.kind, objectId: String(ref.id) })
  if (provider === 'mock') params.set('provider', 'mock')
  return withPipelineReturn(`${path}?${params.toString()}`, returnTo ?? undefined)
}
