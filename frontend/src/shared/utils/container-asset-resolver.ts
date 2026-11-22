/**
 * 场景容器资产解析纯函数（M3，2026-08-27；无 React/three 依赖，纯类型 + 纯函数可测）。
 * 分层（方案 scene-container-asset-resolution §1 结论）：
 * - modelId：稳定业务身份；modelVersionId：文件/版本身份；assetKey：物理资源缓存键；
 * - 容器只保存引用（assetRefs）+ 实例策略；resolver 输出 ResolvedAssetGraph（唯一解析结果）。
 * - 共享只读资源（文件/纹理/只读 geometry）可跨容器共享；可变（弯曲/蒙皮/容器级材质）走
 *   runtimePolicy 区分——本层只出策略声明，RuntimeAssetFactory（M3.5）兑现实例化。
 * 依赖边界：本文件 → @shared/types 允许；→ react/three 禁止（纯函数可测、Host 运行时复用）。
 */
import type {
  ContainerModelRef,
  ContainerMeshOverride,
  ContainerTagRef,
  SceneContainerDefinition,
  SceneContainerRecord,
  TagTreeAvailability,
} from '@shared/types'
// 标签子树闭包（与 admin 反查/user-cockpit 判定共用；shared/utils 底层纯函数）
import { expandTagIds, type TagParentById } from '@shared/utils/container-tag-refs'
import { tagModelRefId } from '@shared/utils/container-ref-identity'
import { resolveModelId } from '@shared/utils/modelIdentity'
import type { VersionResourceRef, ResourceIdentityIssue } from '@shared/types/asset-resource'
import { isValidVersionResource } from '@shared/utils/version-resource'
import type {
  AssetAssignmentMode,
  AssetBindingRelation,
  AssetProvenance,
  AssetResolutionTagTree,
} from '@shared/types/asset-resolution'
import type {
  AssetResolutionIndexScope,
  AssetResolutionIndexSnapshot,
} from './AssetResolutionIndex'

export { expandTagIds }

/** 解析后的模型条目（resolver 输出；modelId/modelVersionId 解析自 ref） */
export interface ResolvedModel {
  resource: VersionResourceRef
  modelId: number
  modelVersionId: number
  assetKey: string
  /** 实例策略：shared-readonly 可跨容器共享；container-mutable/instance-clone 需容器级实例 */
  runtimePolicy: 'shared-readonly' | 'container-mutable' | 'instance-clone'
  /** versionPolicy 解析结果：current → 取当前版本；pinned → 保持 ref 指定版本 */
  versionPolicy: 'current' | 'pinned'
  ref: ContainerModelRef
  /** 仅作显式 v1 升级对照，索引指向 definition.assetRefs.tagRefs。 */
  sourceTagRuleIndex?: number
  /** CLOSE-CT-03-B2：该模型在容器下的 Mesh 覆盖（按 refId 匹配 definition.meshOverrides；
   *  以 modelRefId+meshNodeId 为键；运行时实例据此应用 visible/pickable/hover/interaction） */
  meshOverrides?: ContainerMeshOverride[]
}

/** 解析后的 mesh 角色目标（terrain/vegetation-host 等角色目标解析结果） */
export interface ResolvedMeshTarget {
  /** 仅角色标注，不参与 meshRanges 收窄。 */
  scope?: 'role'
  /** 最终可见链的读数；隐藏目标不作为首屏必要成员。 */
  visible?: boolean
  meshKey: string
  /** 权威目录明确绑定的原始 GLB 路径；只用于绘制身份桥接。 */
  glbNodePath?: string | null
  modelId: number
  /** 版本身份（真版本 id；无版本信息 ⇒ null——不以模型 id 冒充，P0 防御垫层）。
   *  无身份匹配消费（g4/instanceSourceKey 只读 meshNodeIds/meshKey/modelId）。 */
  modelVersionId: number | null
  role?: string
  /** G4（t30）：经 meshCatalog 解析出的持久 mesh 身份（唯一桥）。
   *  未解析（无权威目录/不可归属）时缺省 ⇒ 不声称精确范围，由装配层显式失败。 */
  meshNodeIds?: number[]
}

/** G4（t30）范围外 mesh：渲染面合成 `visible:false` 覆盖项的**唯一来源** */
export interface ResolvedMeshRangeExclusion {
  meshNodeId: number
  /** 权威 nodePath（= 运行期覆盖匹配键 `meshKey`，与 MeshNode.nodePath 同源） */
  nodePath: string
  /** 容器 ref 持久键；缺省时装配层填可诊断的构造键（运行期合成项，不落库） */
  modelRefId: string
}

/**
 * G4（t30）某模型在本挂载内的精确显示范围：**资源已加载 ≠ 显示其中全部几何**。
 * 由 `meshRefs` 经唯一 meshCatalog 解析而来；整模型引用（modelRefs/tagRefs）不产生本范围
 * （旧引用来源语义保留）。
 */
export interface ResolvedMeshRange {
  modelId: number
  /** 显示范围内的持久 mesh id（去重升序；引用顺序不构成身份） */
  includedMeshNodeIds: number[]
  /** 范围外 mesh（空数组 = 该模型全部几何都在范围内） */
  excluded: ResolvedMeshRangeExclusion[]
}

/** 容器资产解析结果（唯一输出；AssetRegistry 按 assetKey 缓存/引用计数，M3.5 运行时兑现） */
export interface ResolvedAssetGraph {
  containerId: string
  models: ResolvedModel[]
  meshTargets: ResolvedMeshTarget[]
  revision: number
  /** G4（t30）：精确几何显示范围（按模型；缺省 = 未窄化） */
  meshRanges?: ResolvedMeshRange[]
}

/** 模型解析输入（resolver 纯函数参数；调用方从服务端模型列表产生） */
export interface ModelCatalogEntry {
  /** 资源身份必填；数字别名只能投影同一资源，不能再选择下载协议。 */
  resource: VersionResourceRef
  modelId: number
  modelVersionId: number
  isCurrent: boolean
  assetKey: string
  /** 模型当前版本归属的标签 id（模型级标签，不含实例标签；供 tagRefs 命中） */
  tagIds?: number[]
  /** 实例模型业务分类，不参与资源版本或下载端点选择。 */
  isInstanceModel?: boolean
  /** 赋值权威；旧目录生产者未提供事实时保持未知。 */
  tagAssignmentMode?: AssetAssignmentMode
  /** null表示该来源不能证明直接标签选择。 */
  directTagIds?: number[] | null
}

export interface CatalogResourceIssue extends ResourceIdentityIssue {
  modelId?: number
  versionId?: number
  isCurrent?: boolean
  tagIds: number[]
}
/** 目录保留被拒绝行的诊断；不能把非法资源删成合法空规则。 */
export type ModelCatalog = ModelCatalogEntry[] & { issues?: CatalogResourceIssue[] }

export function recordCatalogResourceIssue(
  catalog: ModelCatalog,
  row: unknown,
  issue: ResourceIdentityIssue,
): void {
  const value = (row ?? {}) as {
    id?: number
    isCurrent?: boolean
    modelId?: number
    model?: { id?: number }
    tags?: Array<{ tag?: { id?: number } }>
  }
  const modelId = value.model?.id ?? value.modelId
  ;(catalog.issues ??= []).push({
    ...issue,
    modelId,
    versionId: Number.isSafeInteger(value.id) && value.id! > 0 ? value.id : undefined,
    isCurrent:
      typeof value.isCurrent === 'boolean'
        ? value.isCurrent
        : issue.origin === 'instance'
          ? true
          : undefined,
    tagIds: (value.tags ?? []).flatMap(t => (typeof t.tag?.id === 'number' ? [t.tag.id] : [])),
  })
}

/** 两个公开读面可能返回同一版本；只合并完全相同的资源，保留历史及冲突行供解析器诊断。 */
export function mergeModelCatalogs(...catalogs: ModelCatalog[]): ModelCatalog {
  const entries = new Map<string, ModelCatalogEntry>()
  for (const entry of catalogs.flat()) {
    const key = JSON.stringify([
      entry.modelId,
      entry.modelVersionId,
      entry.assetKey,
      entry.isCurrent,
      entry.resource,
    ])
    const previous = entries.get(key)
    entries.set(
      key,
      previous
        ? {
            ...previous,
            isInstanceModel: previous.isInstanceModel || entry.isInstanceModel,
            tagIds: [...new Set([...(previous.tagIds ?? []), ...(entry.tagIds ?? [])])],
            ...mergeAssignmentFacts(previous, entry),
          }
        : entry,
    )
  }
  const out: ModelCatalog = [...entries.values()]
  const issues = catalogs.flatMap(c => c.issues ?? [])
  if (issues.length) out.issues = issues
  return out
}

function mergeAssignmentFacts(
  left: ModelCatalogEntry,
  right: ModelCatalogEntry,
): Pick<ModelCatalogEntry, 'tagAssignmentMode' | 'directTagIds'> {
  const leftIsInstance =
    left.isInstanceModel === true || left.tagAssignmentMode === 'instance-managed'
  const rightIsInstance =
    right.isInstanceModel === true || right.tagAssignmentMode === 'instance-managed'
  if (leftIsInstance || rightIsInstance) {
    const instanceRows = [
      leftIsInstance ? left : undefined,
      rightIsInstance ? right : undefined,
    ].filter((entry): entry is ModelCatalogEntry => entry != null)
    const first = instanceRows[0]?.directTagIds
    const consistent =
      first != null &&
      instanceRows.every(entry => entry.directTagIds != null && sameIds(first, entry.directTagIds))
    return {
      tagAssignmentMode: 'instance-managed',
      directTagIds: consistent ? [...first] : null,
    }
  }
  const leftMode = left.tagAssignmentMode ?? 'unknown'
  const rightMode = right.tagAssignmentMode ?? 'unknown'
  if (leftMode !== rightMode || leftMode === 'unknown' || rightMode === 'unknown')
    return { tagAssignmentMode: 'unknown', directTagIds: null }
  if (leftMode === 'legacy-unknown') return { tagAssignmentMode: leftMode, directTagIds: null }
  if (leftMode === 'instance-managed') {
    const a = left.directTagIds
    const b = right.directTagIds
    if (!a || !b || !sameIds(a, b)) return { tagAssignmentMode: 'unknown', directTagIds: null }
    return { tagAssignmentMode: leftMode, directTagIds: [...a] }
  }
  const a = left.directTagIds
  const b = right.directTagIds
  return a && b && sameIds(a, b)
    ? { tagAssignmentMode: leftMode, directTagIds: [...a] }
    : { tagAssignmentMode: 'unknown', directTagIds: null }
}

function sameIds(left: readonly number[], right: readonly number[]): boolean {
  if (left.length !== right.length) return false
  const sortedLeft = [...left].sort((a, b) => a - b)
  const sortedRight = [...right].sort((a, b) => a - b)
  return sortedLeft.every((id, i) => id === sortedRight[i])
}

/** 缺失引用（modelRefs 显式引用或 tagRefs 标签组引用均可） */
export type ContainerRefLike = ContainerModelRef | ContainerTagRef

/** resolver 输出上下文（记录 + 模型目录） */
export interface ResolveContainerAssetsInput {
  record: SceneContainerRecord
  modelCatalog: ModelCatalog

  /** 标签 → 父标签 map（expandTagIds 子树闭包；调用方由标签树构建；缺失 = 不递归） */
  parentById?: TagParentById
  /** 查询状态优先于Map内容：失败/加载中不能伪装已知空树。 */
  tagTree?: TagTreeAvailability
  /** 可选的有界目录/组织索引所有者；只复用查找结构，不缓存解析结果。 */
  resolutionIndex?: AssetResolutionIndexScope
}

/** 解析结果：graph（成功条目）+ missing（缺失引用；调用方决定报错/容忍） */
export interface ResolveContainerAssetsResult {
  graph: ResolvedAssetGraph
  missing: { ref: ContainerRefLike; reason: string }[]
  issues: AssetResolutionIssue[]
  provenance: AssetProvenance[]
  tagTree: AssetResolutionTagTree
}

export interface AssetResolutionIssue {
  code: string
  severity: 'error' | 'incomplete' | 'info'
  ref: ContainerRefLike
  modelId?: number
  field: string
  reason: string
  stage?: 'resolver'
  sourceRefId?: string
}

/** 保留逐点读取的时机与receiver，统一可变输入的属性读取边界。 */
function readResolverInput<K extends keyof ResolveContainerAssetsInput>(
  input: ResolveContainerAssetsInput,
  key: K,
): ResolveContainerAssetsInput[K] {
  return Reflect.get(input, key) as ResolveContainerAssetsInput[K]
}

/** 回退行源共享的空桶（只读；调用点仅过滤，不修改）。 */
const EMPTY_MODEL_ROWS: readonly ModelCatalogEntry[] = []

/**
 * 回退（无索引快照）路径的按次 modelId 桶（C053）：
 * - 桶在**单次解析内**构建复用，跨调用不缓存——原地增删改目录后，下一次解析重读新内容；
 * - 构建只读行上的 `modelId`，不触发行上其他可枚举 getter；
 * - 洞不入桶（与 `Array.prototype.filter` 的洞跳过语义一致）；
 * - NaN 键经 SameValueZero 命中后仍由调用点的严格相等谓词复检，
 *   保持「NaN 模型 id ⇒ 当前版本缺失」的旧口径。
 */
function buildModelIdBuckets(
  catalog: ModelCatalog,
): ReadonlyMap<number, readonly ModelCatalogEntry[]> {
  const buckets = new Map<number, ModelCatalogEntry[]>()
  const length = Reflect.get(catalog, 'length') as number
  for (let index = 0; index < length; index += 1) {
    if (!(index in catalog)) continue
    const entry = catalog[index]
    // 每行只读一次 modelId（桶键）；其余字段一概不读。
    const key = entry.modelId
    const rows = buckets.get(key)
    if (rows) rows.push(entry)
    else buckets.set(key, [entry])
  }
  return buckets
}

/**
 * 解析容器资产：modelRefs（显式引用）∪ tagRefs（标签组引用）→ ResolvedModel[]。
 * 纯函数（可测）：已知模型目录中按 ref 匹配；缺失 → 跳过并收集 missing（调用方决定报错/容忍）。
 */
export function resolveContainerAssets(
  input: ResolveContainerAssetsInput,
): ResolveContainerAssetsResult {
  // 同次纯解析绑定目录值，兼容普通目录与认证冻结目录的读取形态。
  const modelCatalog = Reflect.get(input, 'modelCatalog') as ModelCatalog
  const def = (readResolverInput(input, 'record').definition ?? {}) as SceneContainerDefinition
  const refs = def.assetRefs?.modelRefs ?? []
  const tagRefs = def.assetRefs?.tagRefs ?? []
  const models: ResolvedModel[] = []
  const missing: { ref: ContainerRefLike; reason: string }[] = []
  const issues: AssetResolutionIssue[] = []
  const provenance: AssetProvenance[] = []
  const tagTree = snapshotTagTree(
    readResolverInput(input, 'parentById'),
    readResolverInput(input, 'tagTree'),
  )
  const resolutionIndex = shouldUseResolutionIndex(input, modelCatalog)
    ? readResolverInput(input, 'resolutionIndex')
    : undefined
  const indexSnapshot: AssetResolutionIndexSnapshot | undefined = resolutionIndex?.get({
    modelCatalog: modelCatalog,
    parentById: readResolverInput(input, 'parentById'),
    tagTree: readResolverInput(input, 'tagTree'),
  })
  // 回退（无索引快照）时按本次解析构建的 modelId 桶取行：多 ref 的 current/pinned 选择
  // 只查本模型行，不逐 ref 扫描全目录（C053 二次方回归）。桶内行引用原目录行（与回退
  // filter 行为一致，不做投影）；只在本函数作用域内存活，绝不跨调用缓存。
  let fallbackModelBuckets: ReadonlyMap<number, readonly ModelCatalogEntry[]> | undefined
  const rowsForModel = (modelId: number): readonly ModelCatalogEntry[] => {
    if (indexSnapshot) {
      return indexSnapshot
        .entriesForModel(modelId)
        .map(position => projectLookupRow(modelCatalog[position]!))
    }
    fallbackModelBuckets ??= buildModelIdBuckets(modelCatalog)
    return fallbackModelBuckets.get(modelId) ?? EMPTY_MODEL_ROWS
  }
  const issue = (
    code: string,
    severity: AssetResolutionIssue['severity'],
    ref: ContainerRefLike,
    reason: string,
    field: string,
    modelId?: number,
  ) => {
    issues.push({
      code,
      severity,
      ref,
      reason,
      field,
      ...(modelId === undefined ? {} : { modelId }),
    })
    if (severity !== 'info') missing.push({ ref, reason: `${code}：${reason}` })
  }
  const currentVersion = (
    modelId: number,
    ref: ContainerRefLike,
  ): ModelCatalogEntry | undefined => {
    const rows = indexSnapshot
      ? indexSnapshot
          .currentEntriesForModel(modelId)
          .map(position => projectLookupRow(modelCatalog[position]!))
      : rowsForModel(modelId)
    const candidates = rows.filter(m => m.modelId === modelId && m.isCurrent)
    if (candidates.length !== 1) {
      issue(
        candidates.length === 0 ? 'current-version-missing' : 'current-version-ambiguous',
        'error',
        ref,
        candidates.length === 0 ? `模型 #${modelId} 无当前版本` : `模型 #${modelId} 有多个当前版本`,
        'versionPolicy',
        modelId,
      )
      return undefined
    }
    return candidates[0]
  }
  const validResource = (version: ModelCatalogEntry, ref: ContainerRefLike): boolean => {
    const r = version.resource
    if (
      !isValidVersionResource(r) ||
      r.modelId !== version.modelId ||
      r.versionId !== version.modelVersionId ||
      r.assetKey !== version.assetKey
    ) {
      issue(
        'resource-identity-invalid',
        'error',
        ref,
        '目录资源缺失或数字别名与真实资源冲突',
        'resource',
        version.modelId,
      )
      return false
    }
    return true
  }
  const mutableRoles = ['terrain', 'vegetation-host', 'structure']

  for (const invalid of (Reflect.get(modelCatalog, 'issues') as ModelCatalog['issues']) ?? []) {
    const affectedModels = refs.filter(ref => {
      if (invalid.modelId != null && ref.modelId !== invalid.modelId) return false
      if (ref.versionPolicy === 'pinned')
        return invalid.versionId == null || ref.modelVersionId === invalid.versionId
      return invalid.isCurrent !== false
    })
    const affectedTags = tagRefs.filter(
      ref =>
        invalid.isCurrent !== false &&
        (!invalid.tagIds.length ||
          !readResolverInput(input, 'parentById') ||
          invalid.tagIds.some(id =>
            expandTagIds(
              ref.tagIds ?? [],
              readResolverInput(input, 'parentById'),
              ref.recursive !== false,
              indexSnapshot,
            ).has(id),
          )),
    )
    for (const ref of [...affectedModels, ...affectedTags])
      issue(invalid.code, 'error', ref, invalid.reason, invalid.field, invalid.modelId)
  }

  for (const ref of refs) {
    // P0 防御垫层（M2）：模型 id 只认 ref.modelId——缺 ⇒ 显式 missing（诊断在
    // resolveModelId 内），不以 pinned 语境的 ref.modelVersionId（真版本 id）冒充模型 id
    const modelId = resolveModelId(ref, 'assetResolver.modelRefs')
    if (modelId == null) {
      missing.push({
        ref,
        reason: 'modelRefs 引用缺模型 id（modelId 缺失，不以 modelVersionId 冒充）',
      })
      continue
    }
    const byModel = rowsForModel(modelId).filter(m => m.modelId === modelId)
    if (byModel.length === 0) {
      missing.push({ ref, reason: `模型 #${modelId} 不在目录` })
      continue
    }
    // versionPolicy：pinned 指定 modelVersionId；current 取 isCurrent
    let version: ModelCatalogEntry | undefined
    if (ref.versionPolicy === 'pinned') {
      version = byModel.find(m => m.modelVersionId === ref.modelVersionId)
      if (!version)
        issue(
          'pinned-version-missing',
          'error',
          ref,
          `模型 #${modelId} 固定版本 #${ref.modelVersionId} 不存在`,
          'modelVersionId',
          modelId,
        )
    } else {
      version = currentVersion(modelId, ref)
    }
    if (!version || !validResource(version, ref)) continue
    // runtimePolicy：默认共享只读；role 提及弯曲/材质修改进容器 mutable
    const runtimePolicy =
      ref.role && mutableRoles.includes(ref.role) ? 'container-mutable' : 'shared-readonly'
    models.push({
      resource: version.resource,
      modelId: version.modelId,
      modelVersionId: version.modelVersionId,
      assetKey: version.assetKey,
      runtimePolicy,
      versionPolicy: ref.versionPolicy ?? 'current',
      ref,
      // CT-03-B2：该模型在容器下的覆盖（refId 匹配；meshKey/meshName 不参与写入匹配）
      ...(ref.refId
        ? {
            meshOverrides: (def.meshOverrides ?? []).filter(o => o.modelRefId === ref.refId),
          }
        : {}),
    })
    const assignment = assignmentFor(
      byModel.find(m => m.modelVersionId === version!.modelVersionId)!,
    )
    provenance.push(
      makeProvenance({
        sourceKind: 'model-ref',
        sourceRefId: ref.refId,
        modelRefId: ref.refId,
        location: `model-ref:${refs.indexOf(ref)}`,
        modelId,
        role: ref.role,
        assignment,
        matchedTagIds: [],
        ruleTagIds: [],
        bindingRelation: 'explicit',
        resource: version.resource,
        versionPolicy: ref.versionPolicy ?? 'current',
      }),
    )
  }

  // tagRefs：标签组 → 标签子树闭包 → 目录中标签集命中模型并集（按 modelId 去重）
  for (const [tagRuleIndex, tref] of tagRefs.entries()) {
    if (def.assetRefFormatVersion === 2 && (!tref.refId || !tref.refId.trim())) {
      issue('tag-ref-id-required', 'error', tref, 'v2 标签规则缺少稳定 refId', 'refId')
      continue
    }
    const rootIds = (tref.tagIds ?? []).filter((v): v is number => v != null)
    if (rootIds.length === 0) {
      issue('tag-rule-empty', 'error', tref, '标签组为空（tagIds 缺失）', 'tagIds')
      continue
    }
    if (
      !readResolverInput(input, 'parentById') ||
      (readResolverInput(input, 'tagTree') &&
        readResolverInput(input, 'tagTree')!.state !== 'ready')
    ) {
      issue(
        'tag-tree-unavailable',
        'incomplete',
        tref,
        '标签树尚未就绪，不能确认标签范围',
        'tagIds',
      )
      continue
    }
    if (rootIds.some(id => !readResolverInput(input, 'parentById')!.has(id))) {
      issue('tag-not-found', 'error', tref, '标签引用不在当前标签树', 'tagIds')
      continue
    }
    const expanded = expandTagIds(
      rootIds,
      readResolverInput(input, 'parentById'),
      tref.recursive !== false,
      indexSnapshot,
    )
    const hits = new Map<number, Set<number>>()
    const candidates = indexSnapshot
      ? indexSnapshot
          .entriesForTags(expanded)
          .map(position => projectLookupRow(modelCatalog[position]!))
      : modelCatalog
    for (const c of candidates) {
      const matched = (c.tagIds ?? []).filter(t => expanded.has(t))
      if (!matched.length) continue
      const set = hits.get(c.modelId) ?? new Set<number>()
      matched.forEach(id => set.add(id))
      hits.set(c.modelId, set)
    }
    if (hits.size === 0)
      issue('tag-rule-no-models', 'info', tref, '标签规则合法但未命中模型', 'tagIds')
    for (const [modelId, matchedIds] of hits) {
      const version = currentVersion(modelId, tref)
      if (!version || !validResource(version, tref)) continue
      const ref: ContainerModelRef = {
        refId:
          def.assetRefFormatVersion === 2 && tref.refId
            ? tagModelRefId(tref.refId, modelId)
            : (tref.refId ?? `ref-tag-${rootIds[0] ?? '0'}-${modelId}`),
        modelId,
        versionPolicy: 'current',
        role: tref.role,
        visible: tref.visible,
      }
      const runtimePolicy =
        tref.role && mutableRoles.includes(tref.role) ? 'container-mutable' : 'shared-readonly'
      models.push({
        resource: version.resource,
        modelId: version.modelId,
        modelVersionId: version.modelVersionId,
        assetKey: version.assetKey,
        runtimePolicy,
        versionPolicy: 'current',
        ref,
        sourceTagRuleIndex: tagRuleIndex,
        // CT-03-C4：tagRefs 展开模型同样携带容器级覆盖（按派生 refId 匹配；无 refId 不携带）
        ...(ref.refId
          ? { meshOverrides: (def.meshOverrides ?? []).filter(o => o.modelRefId === ref.refId) }
          : {}),
      })
      const facts = rowsForModel(modelId).filter(
        c => c.modelId === modelId && (c.tagIds ?? []).some(id => matchedIds.has(id)),
      )
      const assignment = mergedAssignment(facts)
      const matchedTagIds = [...matchedIds].sort((a, b) => a - b)
      const confirmedMatch =
        (assignment.mode === 'direct-v2' || assignment.mode === 'instance-managed') &&
        assignment.directTagIds !== null &&
        matchedTagIds.every(id => assignment.directTagIds!.includes(id))
      const bindingRelation: AssetBindingRelation =
        assignment.mode === 'legacy-unknown'
          ? 'legacy-unknown'
          : !confirmedMatch
            ? 'unknown'
            : matchedTagIds.some(id => rootIds.includes(id))
              ? 'direct'
              : 'inherited'
      provenance.push(
        makeProvenance({
          sourceKind: 'tag-ref',
          sourceRefId: tref.refId,
          modelRefId: ref.refId,
          location: `tag-ref:${tagRuleIndex}`,
          modelId,
          role: tref.role,
          assignment,
          matchedTagIds,
          ruleTagIds: rootIds,
          bindingRelation,
          resource: version.resource,
          versionPolicy: 'current',
        }),
      )
    }
  }

  // mesh 角色目标：meshRefs（若定义）→ 相对模型解析为 meshTargets（找不到 base 跳过）
  const meshTargets: ResolvedMeshTarget[] = []
  for (const m of def.assetRefs?.meshRefs ?? []) {
    // pattern 条目（meshrefs-dynamic-scope 01，2026-10-19）：本层无权威目录 ⇒ 不声称范围，
    // 跳过、不落逐名 target、不进 missing；求值在装配期（RuntimeAssetFactory 经
    // meshRange.resolveMeshPatternEntries 按当前目录展开），0 匹配由装配层显式失败
    // mesh-pattern-empty（服务端只做 schema 校验，求值结果不落库）。
    if (m.scope === 'pattern' || 'meshPattern' in m) continue
    const base = models.find(x => x.modelId === m.modelId)
    if (base) {
      meshTargets.push({
        meshKey: m.meshKey,
        modelId: base.modelId,
        modelVersionId: base.modelVersionId,
        role: m.role,
        ...(m.scope === 'role' ? { scope: m.scope } : {}),
      })
    }
  }

  return {
    graph: {
      containerId: readResolverInput(input, 'record').id,
      models,
      meshTargets,
      revision: readResolverInput(input, 'record').revision,
    },
    missing,
    issues,
    provenance,
    tagTree,
  }
}

/** 小输入保留旧线性路径，避免规范化和建索引成本超过查找工作。 */
function shouldUseResolutionIndex(
  input: ResolveContainerAssetsInput,
  modelCatalog: ModelCatalog,
): boolean {
  if (!readResolverInput(input, 'resolutionIndex')) return false
  const refs = readResolverInput(input, 'record').definition?.assetRefs
  const modelRefCount = refs?.modelRefs?.length ?? 0
  const tagRuleCount = refs?.tagRefs?.length ?? 0
  const catalogLength = Reflect.get(modelCatalog, 'length') as number
  const parentCount = readResolverInput(input, 'parentById')?.size ?? 0
  const estimatedLinearWork =
    catalogLength * (modelRefCount + tagRuleCount) + parentCount * tagRuleCount
  return estimatedLinearWork > 50_000
}

/** 创建本次读取的普通标签数组，保留数值与洞，不修改只读目录。 */
function copyLookupTags(tags: number[]): number[] {
  const out: number[] = []
  for (let i = 0; i < tags.length; i += 1) {
    if (i in tags) out[i] = tags[i]!
    else out.length = i + 1
  }
  return out
}

/** 认证和失效始终使用原目录；仅为本次索引命中的只读行建立普通DTO读取视图。 */
/** 只投影标准只读数据行；访问器、非枚举扩展、特殊原型及稀疏标签原样读取。 */
function isLookupDataRecord(value: unknown): value is Record<string, unknown> {
  if (
    value === null ||
    typeof value !== 'object' ||
    Object.getPrototypeOf(value) !== Object.prototype
  )
    return false
  if (!Object.isFrozen(value)) return false
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string') return false
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) return false
  }
  return true
}

function isLookupTagArray(value: unknown): boolean {
  if (value == null) return true
  if (
    !Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Array.prototype ||
    !Object.isFrozen(value)
  )
    return false
  const keys = Reflect.ownKeys(value)
  if (keys.length !== value.length + 1) return false
  for (let i = 0; i < value.length; i += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(i))
    if (!descriptor || !descriptor.enumerable || !('value' in descriptor)) return false
  }
  return true
}

function canProjectLookupEntry(entry: ModelCatalogEntry): boolean {
  if (!isLookupDataRecord(entry)) return false
  for (const key of ['resource', 'modelId', 'modelVersionId', 'isCurrent', 'assetKey'])
    if (!Object.hasOwn(entry, key)) return false
  for (const key of ['tagIds', 'tagAssignmentMode', 'directTagIds', 'isInstanceModel'])
    if (!Object.hasOwn(entry, key) && key in entry) return false
  if (!isLookupDataRecord(entry.resource)) return false
  for (const key of ['kind', 'modelId', 'versionId', 'assetKey'])
    if (!Object.hasOwn(entry.resource, key)) return false
  return isLookupTagArray(entry.tagIds) && isLookupTagArray(entry.directTagIds)
}

function projectLookupRow(entry: ModelCatalogEntry): ModelCatalogEntry {
  if (!canProjectLookupEntry(entry)) return entry
  const projected: ModelCatalogEntry = {
    resource: { ...entry.resource },
    modelId: entry.modelId,
    modelVersionId: entry.modelVersionId,
    isCurrent: entry.isCurrent,
    assetKey: entry.assetKey,
    tagIds: entry.tagIds == null ? entry.tagIds : copyLookupTags(entry.tagIds),
    tagAssignmentMode: entry.tagAssignmentMode,
    directTagIds:
      entry.directTagIds == null ? entry.directTagIds : copyLookupTags(entry.directTagIds),
  }
  for (const key of Object.keys(entry)) {
    if (!Object.hasOwn(projected, key))
      Object.defineProperty(projected, key, Object.getOwnPropertyDescriptor(entry, key)!)
  }
  return projected
}

function assignmentFor(entry: ModelCatalogEntry): {
  mode: AssetAssignmentMode
  directTagIds: readonly number[] | null
} {
  if (entry.isInstanceModel || entry.tagAssignmentMode === 'instance-managed')
    return { mode: 'instance-managed', directTagIds: entry.directTagIds ?? null }
  const mode = entry.tagAssignmentMode ?? 'unknown'
  return {
    mode,
    directTagIds:
      mode === 'legacy-unknown' || mode === 'unknown' ? null : (entry.directTagIds ?? null),
  }
}

function mergedAssignment(entries: ModelCatalogEntry[]): {
  mode: AssetAssignmentMode
  directTagIds: readonly number[] | null
} {
  if (!entries.length) return { mode: 'unknown', directTagIds: null }
  const merged = entries.slice(1).reduce(
    (result, entry) => ({
      ...result,
      ...mergeAssignmentFacts(result, entry),
      isInstanceModel: result.isInstanceModel || entry.isInstanceModel,
    }),
    entries[0],
  )
  return assignmentFor(merged)
}

function snapshotTagTree(
  parentById: TagParentById | undefined,
  availability: TagTreeAvailability | undefined,
): AssetResolutionTagTree {
  if (!parentById || availability?.state === 'unavailable' || availability?.state === 'loading')
    return { state: 'unavailable', key: null, parents: [] }
  const parents = [...parentById.entries()]
    .sort(([a], [b]) => a - b)
    .map(([id, parent]) => [id, parent] as const)
  const content = JSON.stringify(parents)
  let hash = 2166136261
  for (let i = 0; i < content.length; i++) hash = Math.imul(hash ^ content.charCodeAt(i), 16777619)
  return { state: 'ready', key: `tag-tree-${(hash >>> 0).toString(16)}`, parents }
}

function makeProvenance(input: {
  sourceKind: AssetProvenance['sourceKind']
  sourceRefId?: string
  modelRefId?: string
  location: string
  modelId: number
  role?: string
  assignment: { mode: AssetAssignmentMode; directTagIds: readonly number[] | null }
  matchedTagIds: readonly number[]
  ruleTagIds: readonly number[]
  bindingRelation: AssetBindingRelation
  resource: VersionResourceRef
  versionPolicy: 'current' | 'pinned'
}): AssetProvenance {
  const identity = `${input.sourceKind}:${input.sourceRefId ?? input.location}:model:${input.modelId}:version:${input.resource.versionId}`
  return {
    key: identity,
    sourceKind: input.sourceKind,
    ...(input.sourceRefId ? { sourceRefId: input.sourceRefId } : {}),
    ...(input.modelRefId ? { modelRefId: input.modelRefId } : {}),
    modelId: input.modelId,
    ...(input.role ? { role: input.role } : {}),
    assignmentMode: input.assignment.mode,
    directTagIds:
      input.assignment.directTagIds === null ? null : [...input.assignment.directTagIds],
    matchedTagIds: [...input.matchedTagIds],
    ruleTagIds: [...input.ruleTagIds],
    bindingRelation: input.bindingRelation,
    resource: { ...input.resource },
    versionPolicy: input.versionPolicy,
    filters: [
      {
        stage: 'resolver',
        outcome: 'included',
        code: 'asset-selected',
        reason: '资源通过当前解析规则选中。',
      },
    ],
  }
}
