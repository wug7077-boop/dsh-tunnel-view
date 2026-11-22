import type { TagWithCount } from '@shared/types'
import { ancestorChain, type TagKindFilter, type TagTreeView } from '../tagKind'
import { memberDetailKind } from '../tagIdentity'

export const WORKBENCH_TREE_FILTERS: Record<TagTreeView, TagKindFilter[]> = {
  space: ['all', 'space'],
  organization: ['all', 'group', 'object'],
}

export function isOrganizationNode(tag: TagWithCount): boolean {
  return (
    memberDetailKind(tag) === 'persistent-node' &&
    (tag.nodeKind === 'group' || tag.nodeKind === 'object')
  )
}

export function workbenchPageOf(tag: TagWithCount): TagTreeView {
  return memberDetailKind(tag) === 'member-detail' || tag.nodeKind === 'space'
    ? 'space'
    : 'organization'
}

export function workbenchScopeForNode(
  tag: TagWithCount,
  projectedTags: TagWithCount[],
): number | null | undefined {
  if (memberDetailKind(tag) === 'member-detail') return undefined
  if (tag.nodeKind !== 'object') return tag.id
  return projectedTags.find(node => node.id === tag.id)?.parentId ?? null
}

/** 只重接树的显示父级。范围、详情、写入和空间归属始终读取原父链。 */
export function projectWorkbenchTree(tags: TagWithCount[], view: TagTreeView): TagWithCount[] {
  const byId = new Map(tags.map(tag => [tag.id, tag]))
  const visible = tags.filter(tag =>
    view === 'organization'
      ? isOrganizationNode(tag)
      : tag.nodeKind === 'space' && memberDetailKind(tag) === 'persistent-node',
  )
  const parentIds = new Set(visible.filter(tag => tag.nodeKind !== 'object').map(tag => tag.id))
  return visible.map(tag => {
    const chain = ancestorChain(tags, tag.id, byId)
    const parentId =
      chain.cycleAtId === undefined
        ? (chain.ancestorIds.find(id => parentIds.has(id)) ?? null)
        : null
    return parentId === tag.parentId ? tag : { ...tag, parentId }
  })
}
