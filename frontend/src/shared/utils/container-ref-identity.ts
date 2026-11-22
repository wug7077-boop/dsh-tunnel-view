/** 标签规则的组身份与具体模型引用身份分离；只在作者创建/显式升级时生成组ID。 */
export function createTagRuleRefId(idFactory: () => string = () => crypto.randomUUID()): string {
  const id = idFactory()
  if (typeof id !== 'string' || !id.trim()) throw new Error('标签规则ID不能为空')
  return `tag-ref-${id}`
}

export function tagModelRefId(ruleRefId: string, modelId: number): string {
  if (typeof ruleRefId !== 'string' || !ruleRefId.trim()) throw new Error('标签规则缺少稳定ID')
  if (!Number.isSafeInteger(modelId) || modelId <= 0) throw new Error('模型ID必须为正整数')
  return `tagref:${encodeURIComponent(ruleRefId)}:model:${modelId}`
}

/** 移除一条标签规则及其稳定组 ID 派生的网格覆盖；无稳定ID时不猜测归属。 */
export function removeTagRuleAndOverrides<
  TRule extends { refId?: string },
  TOverride extends { modelRefId: string },
>(
  tagRefs: readonly TRule[],
  meshOverrides: readonly TOverride[],
  ruleIndex: number,
): { tagRefs: TRule[]; meshOverrides: TOverride[] } {
  const rule = tagRefs[ruleIndex]
  const refPrefix = rule?.refId ? `tagref:${encodeURIComponent(rule.refId)}:model:` : null
  return {
    tagRefs: tagRefs.filter((_, index) => index !== ruleIndex),
    meshOverrides: meshOverrides.filter(override => {
      if (!refPrefix || !override.modelRefId.startsWith(refPrefix)) return true
      return !/^[1-9]\d*$/.test(override.modelRefId.slice(refPrefix.length))
    }),
  }
}

export interface TagRefUpgradeModel {
  modelId: number
  ruleIndex: number
}

export interface TagRefUpgradeMeshOwner {
  meshNodeId: number
  modelId: number
}

export type TagRefUpgradeResult =
  | { ok: true; nextDefinition: Record<string, unknown>; mapping: Record<string, string> }
  | { ok: false; reason: string }

/**
 * 显式把 v1 容器升级为 v2。覆盖迁移要求目录明确给出 meshNodeId 的模型归属；
 * 找不到唯一的规则、模型或 mesh 所有者时整次拒绝，不猜测、不丢弃覆盖。
 */
export function prepareTagRefUpgrade(args: {
  definition: unknown
  /** 逐规则命中结果由resolveContainerAssets提供，此处不另写标签匹配逻辑。 */
  ruleModelIds: readonly TagRefUpgradeModel[]
  meshOwners: readonly TagRefUpgradeMeshOwner[]
  idFactory?: () => string
}): TagRefUpgradeResult {
  const source = record(args.definition)
  if (!source) return { ok: false, reason: '容器定义必须为对象' }
  const version = source.assetRefFormatVersion
  if (version !== undefined && version !== 1 && version !== 2) {
    return { ok: false, reason: `未知资产引用格式版本：${String(version)}` }
  }
  const assetRefs = record(source.assetRefs) ?? {}
  const modelRefs = arrayOfRecords(assetRefs.modelRefs)
  const tagRefs = arrayOfRecords(assetRefs.tagRefs)
  const overrides = arrayOfRecords(source.meshOverrides)
  if (!modelRefs || !tagRefs || !overrides) {
    return { ok: false, reason: 'modelRefs、tagRefs 或 meshOverrides 结构非法' }
  }
  const ids = new Set<string>()
  const nextModelRefs = modelRefs.map(ref => {
    let refId = nonEmptyString(ref.refId)
    if (!refId) refId = createTagRuleRefId(args.idFactory)
    if (ids.has(refId)) return null
    ids.add(refId)
    return { ...ref, refId }
  })
  if (nextModelRefs.some(ref => ref === null))
    return { ok: false, reason: '显式模型引用 refId 重复' }

  const nextTagRefs: Record<string, unknown>[] = []
  const mapping: Record<string, string> = {}
  const candidatesByOldId = new Map<string, Array<{ modelId: number; nextId: string }>>()
  for (const raw of tagRefs) {
    const tagIds = Array.isArray(raw.tagIds)
      ? raw.tagIds.filter((id): id is number => Number.isSafeInteger(id) && id > 0)
      : []
    if (tagIds.length === 0) return { ok: false, reason: '标签规则缺少有效 tagIds' }
    let refId = nonEmptyString(raw.refId)
    if (!refId) refId = createTagRuleRefId(args.idFactory)
    if (ids.has(refId)) return { ok: false, reason: `引用 refId 重复：${refId}` }
    ids.add(refId)
    const nextRule = { ...raw, refId, tagIds }
    nextTagRefs.push(nextRule)
    for (const match of args.ruleModelIds) {
      if (match.ruleIndex !== nextTagRefs.length - 1) continue
      if (!Number.isSafeInteger(match.modelId) || match.modelId <= 0) continue
      const nextId = tagModelRefId(refId, match.modelId)
      const oldId = nonEmptyString(raw.refId) ?? `ref-tag-${tagIds[0]}-${match.modelId}`
      const candidates = candidatesByOldId.get(oldId) ?? []
      candidates.push({ modelId: match.modelId, nextId })
      candidatesByOldId.set(oldId, candidates)
      const modelKey = `${oldId}#${match.modelId}`
      mapping[modelKey] = nextId
    }
  }

  const ownerIdsByMesh = new Map<number, Set<number>>()
  for (const owner of args.meshOwners) {
    if (!Number.isSafeInteger(owner.meshNodeId) || !Number.isSafeInteger(owner.modelId)) continue
    const ownerIds = ownerIdsByMesh.get(owner.meshNodeId) ?? new Set<number>()
    ownerIds.add(owner.modelId)
    ownerIdsByMesh.set(owner.meshNodeId, ownerIds)
  }
  const explicitRefIds = new Set(nextModelRefs.flatMap(ref => (ref ? [String(ref.refId)] : [])))
  const nextOverrides: Record<string, unknown>[] = []
  for (const override of overrides) {
    const oldId = nonEmptyString(override.modelRefId)
    const meshNodeId = override.meshNodeId
    if (!oldId || !Number.isSafeInteger(meshNodeId) || Number(meshNodeId) <= 0) {
      return { ok: false, reason: 'mesh 覆盖缺少有效 modelRefId 或 meshNodeId' }
    }
    if (explicitRefIds.has(oldId) || oldId.startsWith('tagref:')) {
      nextOverrides.push({ ...override })
      continue
    }
    const owners = ownerIdsByMesh.get(Number(meshNodeId))
    if (!owners || owners.size !== 1) {
      return {
        ok: false,
        reason: `meshNodeId ${meshNodeId} 的模型归属${owners ? '存在歧义' : '不可用'}`,
      }
    }
    const modelId = [...owners][0]!
    const candidates = (candidatesByOldId.get(oldId) ?? []).filter(c => c.modelId === modelId)
    if (candidates.length !== 1) {
      return { ok: false, reason: `覆盖 ${oldId}/${meshNodeId} 无法唯一映射到标签规则` }
    }
    nextOverrides.push({ ...override, modelRefId: candidates[0]!.nextId })
  }
  const nextDefinition = {
    ...source,
    assetRefFormatVersion: 2,
    assetRefs: { ...assetRefs, modelRefs: nextModelRefs, tagRefs: nextTagRefs },
    meshOverrides: nextOverrides,
  }
  return { ok: true, nextDefinition, mapping }
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function arrayOfRecords(value: unknown): Record<string, unknown>[] | null {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) return null
  const rows = value.map(record)
  return rows.every((item): item is Record<string, unknown> => item !== null) ? rows : null
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null
}
