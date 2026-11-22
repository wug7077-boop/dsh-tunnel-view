/**
 * 容器标签组引用工具（2026-08-30 方案 docs/归档/plans/2026-08-30-container-tagrefs-plan.md）。
 * 纯函数（零 UI/React 依赖，边界 = shared/utils 最底层）：
 * - expandTagIds：标签子树闭包（tagRefs recursive 解析）；
 * - containerRefsModelId：容器是否引用某模型（modelRefs 显式 或 tagRefs 标签组命中）。
 * 供 scene-runtime assetResolver / admin 引用反查 / user-cockpit 归属判定共用。
 */
import type { SceneContainerRecord } from '@shared/types'
import type { AssetResolutionIndexSnapshot } from './AssetResolutionIndex'
import { modelTagIdsForMatching, type ModelTagAssignmentSource } from './model-tag-assignment'

/** 标签 → 父标签 map（父链；tagRefs 子树闭包用；缺失 = 不递归） */
export type TagParentById = ReadonlyMap<number, number | null>

/**
 * 标签子树闭包：rootTagIds + 全部后代标签 id。
 * recursive=false 时仅返回 rootTagIds 本身；parentById 缺失/为空时仅按 rootTagIds 处理。
 */
export function expandTagIds(
  rootTagIds: number[],
  parentById?: TagParentById,
  recursive = true,
  index?: Pick<AssetResolutionIndexSnapshot, 'childrenFor'>,
): Set<number> {
  const out = new Set<number>(rootTagIds.filter((v): v is number => v != null))
  if (!recursive || !parentById || parentById.size === 0) return out
  const stack = [...out]

  if (index) {
    while (stack.length) {
      const id = stack.pop()!
      for (const child of index.childrenFor(id)) {
        if (out.has(child)) continue
        out.add(child)
        stack.push(child)
      }
    }
    return out
  }

  const childrenByParent = new Map<number, number[]>()
  for (const [childId, parentId] of parentById) {
    if (parentId == null) continue
    const arr = childrenByParent.get(parentId) ?? []
    arr.push(childId)
    childrenByParent.set(parentId, arr)
  }
  while (stack.length) {
    const id = stack.pop()!
    const children = childrenByParent.get(id)
    if (!children) continue
    for (const child of children) {
      if (out.has(child)) continue
      out.add(child)
      stack.push(child)
    }
  }
  return out
}

/** 由标签树列表构建 TagParentById（tagsApi.list / ['tags'] 缓存数据可直接用） */
export function buildTagParentById(
  tags: Array<{ id: number; parentId?: number | null }>,
): TagParentById {
  return new Map(tags.map(t => [t.id, t.parentId ?? null]))
}

/**
 * 模型标签集（反查口径 = resolver 目录：当前版本 tags 优先，其次模型级 tags；
 * 跳过实例标签 metaModelInstance）。
 */
export function modelTagIdsOf(model: ModelTagAssignmentSource | null | undefined): number[] {
  return modelTagIdsForMatching(model)
}

/**
 * 容器是否引用该模型（引用反查）：modelRefs 显式含 modelId，
 * 或任一 tagRefs 的标签组（含子树闭包）命中模型标签集。
 */
export function containerRefsModelId(
  modelId: number,
  modelTagIds: number[],
  containers: Array<Pick<SceneContainerRecord, 'id' | 'level' | 'definition'>>,
  parentById?: TagParentById,
): Array<{ id: string; level: string }> {
  const tagSet = new Set(modelTagIds)
  return containers
    .filter(c => {
      const assetRefs = c.definition?.assetRefs
      if ((assetRefs?.modelRefs ?? []).some(r => r.modelId === modelId)) return true
      return (assetRefs?.tagRefs ?? []).some(tref => {
        const expanded = expandTagIds(tref.tagIds ?? [], parentById, tref.recursive !== false)
        return [...expanded].some(t => tagSet.has(t))
      })
    })
    .map(c => ({ id: c.id, level: c.level }))
}

/**
 * 预展开引用索引：每 (容器 × tagRef) 的子树闭包只算一次，
 * 查询时每模型只做集合命中，不再随模型数重复重建逆索引。
 * 行为与 containerRefsModelId 等价；模型数量级大（千级）时用这组 API。
 */
export interface ContainerRefIndex {
  entries: Array<{
    id: string
    level: string
    modelIds: Set<number>
    expandedTagSets: Array<Set<number>>
  }>
}

export function buildContainerRefIndex(
  containers: Array<Pick<SceneContainerRecord, 'id' | 'level' | 'definition'>>,
  parentById?: TagParentById,
): ContainerRefIndex {
  return {
    entries: containers.map(c => ({
      id: c.id,
      level: c.level,
      // pinned 版本引用（仅 modelVersionId）没有模型业务 id：缺失即不索引，
      // 不把版本号补成模型身份（与 resourceIdentity 边界一致）。
      modelIds: new Set(
        (c.definition?.assetRefs?.modelRefs ?? [])
          .map(r => r.modelId)
          .filter((id): id is number => id != null),
      ),
      expandedTagSets: (c.definition?.assetRefs?.tagRefs ?? []).map(tref =>
        expandTagIds(tref.tagIds ?? [], parentById, tref.recursive !== false),
      ),
    })),
  }
}

export function containerRefsModelIdIndexed(
  modelId: number,
  modelTagIds: number[],
  index: ContainerRefIndex,
): Array<{ id: string; level: string }> {
  const tagSet = new Set(modelTagIds)
  return index.entries
    .filter(e => {
      if (e.modelIds.has(modelId)) return true
      return e.expandedTagSets.some(expanded => {
        // 展开集通常远小于模型标签集，遍历小的一侧
        if (expanded.size <= tagSet.size) {
          for (const t of expanded) if (tagSet.has(t)) return true
          return false
        }
        for (const t of tagSet) if (expanded.has(t)) return true
        return false
      })
    })
    .map(e => ({ id: e.id, level: e.level }))
}
