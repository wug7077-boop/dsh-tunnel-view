import type { ModelTagAssignment } from '@shared/types/model'

type ModelTagRow = { tag?: { id?: number; metaModelInstance?: unknown } }

export interface ModelTagAssignmentSource {
  tagAssignment?: ModelTagAssignment | null
  isInstance?: boolean
  tags?: ModelTagRow[]
  currentVersion?: { tags?: ModelTagRow[] } | null
  versions?: Array<{ isCurrent?: boolean; tags?: ModelTagRow[] }>
}

export interface ModelTagAssignmentProjection {
  mode: ModelTagAssignment['mode']
  /** legacy-unknown 保持 null；其 tagIds 仅用于旧运行兼容。 */
  directTagIds: number[] | null
  /** 当前消费者用于容器精确/递归匹配的标签，不包含祖先闭包。 */
  tagIds: number[]
}

function uniquePositiveIds(ids: readonly number[]): number[] {
  return [...new Set(ids.filter(id => Number.isSafeInteger(id) && id > 0))].sort((a, b) => a - b)
}

function idsOf(rows: readonly ModelTagRow[] | undefined, instance: boolean): number[] {
  return uniquePositiveIds(
    (rows ?? []).flatMap(row => {
      if ((row.tag?.metaModelInstance != null) !== instance) return []
      return typeof row.tag?.id === 'number' ? [row.tag.id] : []
    }),
  )
}

/**
 * 将REST/工具DTO投影为统一匹配来源。
 * 真实实例关系优先；direct-v2 只使用 directTagIds；legacy-unknown 保留旧有效标签作兼容读取，
 * 但其 directTagIds 始终为 null，不能成为编辑器的已确认选择。
 */
export function projectModelTagAssignment(
  source: ModelTagAssignmentSource | null | undefined,
): ModelTagAssignmentProjection {
  const value = source ?? {}
  const assignment = value.tagAssignment ?? undefined
  const allRows =
    value.tags ??
    value.currentVersion?.tags ??
    value.versions?.find(version => version.isCurrent)?.tags ??
    (value.versions?.length ? value.versions[value.versions.length - 1].tags : undefined) ??
    []
  if (value.isInstance === true || assignment?.mode === 'instance-managed') {
    const ids =
      assignment?.mode === 'instance-managed'
        ? uniquePositiveIds(assignment.directTagIds)
        : idsOf(allRows, true)
    return { mode: 'instance-managed', directTagIds: ids, tagIds: ids }
  }

  if (assignment?.mode === 'direct-v2') {
    const ids = uniquePositiveIds(assignment.directTagIds)
    return { mode: 'direct-v2', directTagIds: ids, tagIds: ids }
  }

  return {
    mode: 'legacy-unknown',
    directTagIds: null,
    tagIds: idsOf(allRows, false),
  }
}

/**
 * 普通模型兼容读面：优先direct-v2直接选择，否则保留旧有效标签集合。
 * 调用方需要区分可编辑direct行与legacy未知来源时同时检查 projection.mode。
 */
export function modelTagIdsForMatching(
  source: ModelTagAssignmentSource | null | undefined,
): number[] {
  return projectModelTagAssignment(source).tagIds
}

/** 实例容器匹配使用实例标签及其组织祖先；普通直接赋值由容器规则决定是否递归。 */
export function expandTagAncestorIds(
  tagIds: readonly number[],
  parentById: ReadonlyMap<number, number | null>,
): number[] {
  const out = new Set<number>()
  for (const id of tagIds) {
    let current: number | null = id
    let depth = 0
    while (current != null && depth++ < 64 && !out.has(current)) {
      out.add(current)
      current = parentById.get(current) ?? null
    }
  }
  return [...out].sort((a, b) => a - b)
}
