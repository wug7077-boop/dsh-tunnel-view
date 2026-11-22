import type { TagTreeAvailability } from '@shared/types'
import type {
  CatalogResourceIssue,
  ModelCatalog,
  ModelCatalogEntry,
} from './container-asset-resolver'
import type { TagParentById } from './container-tag-refs'
import { getImmutableCatalogSnapshotIdentity } from './AssetResolutionCatalogSnapshot'

export { createImmutableCatalogSnapshot } from './AssetResolutionCatalogSnapshot'

export interface AssetResolutionIndexInput {
  /** 生产调用方提供普通数据DTO；行为性Proxy不属于此接口的支持范围。 */
  modelCatalog: ModelCatalog
  parentById?: TagParentById
  tagTree?: TagTreeAvailability
}

/** 基于目录原始位置的只读查找快照，不包含任何解析结果。 */
export interface AssetResolutionIndexSnapshot {
  readonly catalogLength: number
  entriesForModel(modelId: number): readonly number[]
  currentEntriesForModel(modelId: number): readonly number[]
  entriesForTags(tagIds: Iterable<number>): readonly number[]
  childrenFor(parentId: number): readonly number[]
  readonly catalogIssues: readonly (Omit<CatalogResourceIssue, 'tagIds'> & {
    readonly tagIds: readonly number[]
  })[]
}

/** 一个调用者/Factory 持有的单快照索引所有者；不跨所有者共享。 */
export class AssetResolutionIndexScope {
  private lastFingerprint: InputFingerprint | null = null
  private lastSnapshot: AssetResolutionIndexSnapshot | null = null

  get(input: AssetResolutionIndexInput): AssetResolutionIndexSnapshot {
    const fingerprint = canonicalizeInput(input, this.lastFingerprint)
    if (
      fingerprint !== null &&
      this.lastFingerprint !== null &&
      fingerprintsEqual(fingerprint, this.lastFingerprint) &&
      this.lastSnapshot
    ) {
      // 内容相同的新不可变目录接替当前证明引用。
      this.lastFingerprint = fingerprint
      return this.lastSnapshot
    }
    const snapshot = buildIndex(input)
    this.lastFingerprint = fingerprint
    this.lastSnapshot = snapshot
    return snapshot
  }

  dispose(): void {
    this.lastFingerprint = null
    this.lastSnapshot = null
  }
}

type FingerprintValue = number | string | boolean | null
type CatalogFingerprint =
  | {
      readonly kind: 'values'
      readonly values: readonly FingerprintValue[]
      readonly issues: string
      readonly proof: object | null
    }
  | { readonly kind: 'generic'; readonly value: string; readonly proof: object | null }
type ParentFingerprint =
  | { readonly kind: 'values'; readonly values: readonly FingerprintValue[] }
  | { readonly kind: 'generic'; readonly value: string }
interface InputFingerprint {
  readonly kind: 'data-v3'
  readonly catalog: CatalogFingerprint
  readonly parent: ParentFingerprint
  readonly tree: string
}

function fingerprintsEqual(left: InputFingerprint, right: InputFingerprint): boolean {
  return (
    left.kind === right.kind &&
    left.tree === right.tree &&
    catalogFingerprintsEqual(left.catalog, right.catalog) &&
    parentFingerprintsEqual(left.parent, right.parent)
  )
}

function catalogFingerprintsEqual(left: CatalogFingerprint, right: CatalogFingerprint): boolean {
  if (left.kind !== right.kind) return false
  if (left.kind === 'generic' && right.kind === 'generic') return left.value === right.value
  if (left.kind !== 'values' || right.kind !== 'values' || left.issues !== right.issues)
    return false
  return primitiveValuesEqual(left.values, right.values)
}

function parentFingerprintsEqual(left: ParentFingerprint, right: ParentFingerprint): boolean {
  if (left.kind !== right.kind) return false
  if (left.kind === 'generic' && right.kind === 'generic') return left.value === right.value
  return (
    left.kind === 'values' &&
    right.kind === 'values' &&
    primitiveValuesEqual(left.values, right.values)
  )
}

function primitiveValuesEqual(
  left: readonly FingerprintValue[],
  right: readonly FingerprintValue[],
): boolean {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index++) {
    if (!Object.is(left[index], right[index])) return false
  }
  return true
}

/** 不支持的对象形态返回 null，由调用方安全重建而不是影响原解析路径。 */
function canonicalizeInput(
  input: AssetResolutionIndexInput,
  previous: InputFingerprint | null,
): InputFingerprint | null {
  try {
    if (hasInheritedCatalogFields()) return null
    const catalogDescriptor = Object.getOwnPropertyDescriptor(input, 'modelCatalog')
    const parentDescriptor = Object.getOwnPropertyDescriptor(input, 'parentById')
    const treeDescriptor = Object.getOwnPropertyDescriptor(input, 'tagTree')
    if (
      !catalogDescriptor ||
      !('value' in catalogDescriptor) ||
      (parentDescriptor && !('value' in parentDescriptor)) ||
      (treeDescriptor && !('value' in treeDescriptor))
    )
      return null

    const catalog = catalogDescriptor.value as ModelCatalog
    const parentById = parentDescriptor?.value as TagParentById | undefined
    const treeValue = treeDescriptor?.value ?? null
    const proof = getImmutableCatalogSnapshotIdentity(catalog)

    const parents = parentEntriesForFastPath(parentById)
    if (parents === null) return null
    const tree = canonicalizeValue(treeValue)
    if (tree === null) return null
    const canReuseCatalog = proof !== null && previous?.catalog.proof === proof
    const catalogFingerprint = canReuseCatalog
      ? previous.catalog
      : canonicalizeCatalog(catalog, proof, treeValue)
    if (catalogFingerprint === null) return null
    const parentFingerprint = canonicalizeParent(parents, parentById)
    if (parentFingerprint === null) return null
    return { kind: 'data-v3', catalog: catalogFingerprint, parent: parentFingerprint, tree }
  } catch {
    return null
  }
}

function canonicalizeCatalog(
  catalog: ModelCatalog,
  proof: object | null,
  treeValue: unknown,
): CatalogFingerprint | null {
  const issuesDescriptor = Object.getOwnPropertyDescriptor(catalog, 'issues')
  if (issuesDescriptor && !('value' in issuesDescriptor)) return null
  const issuesValue = issuesDescriptor?.value ?? []
  const rows = catalogRowsForFastPath(catalog, proof !== null)
  if (rows === UNSAFE) return null
  const issues = canonicalizeValue(issuesValue)
  if (issues === null) return null

  if (isJsonSafeValue(issuesValue) && isJsonSafeValue(treeValue) && !hasInheritedJsonHook()) {
    const values: FingerprintValue[] = [rows.length]
    let safe = true
    for (const entry of rows) {
      if (!appendJsonSafeCatalogEntry(entry, values)) {
        safe = false
        break
      }
    }
    if (safe) return { kind: 'values', values, issues, proof }
  }

  const encodedRows = rows.map(entry => canonicalizeValue(entry))
  if (encodedRows.some(value => value === null)) return null
  return { kind: 'generic', value: `catalog:[${encodedRows.join(',')}];issues:${issues}`, proof }
}

function canonicalizeParent(
  parents:
    { kind: 'map'; value: TagParentById | undefined } | { kind: 'entries'; value: unknown[][] },
  parentById: TagParentById | undefined,
): ParentFingerprint | null {
  if (parents.kind === 'map') {
    const values: FingerprintValue[] = []
    if (parents.value === undefined) values.push(null)
    else {
      values.push(parents.value.size)
      for (const [childId, parentId] of Map.prototype.entries.call(parents.value) as Iterable<
        [unknown, unknown]
      >) {
        if (!isSafeNumber(childId) || !(parentId === null || isSafeNumber(parentId))) break
        values.push(childId, parentId)
      }
      if (values.length === parents.value.size * 2 + 1) return { kind: 'values', values }
    }
  }
  const entries =
    parentById === undefined
      ? null
      : parents.kind === 'entries'
        ? parents.value
        : Array.from(Map.prototype.entries.call(parentById))
  const encoded = canonicalizeValue(entries)
  return encoded === null ? null : { kind: 'generic', value: encoded }
}

const UNSAFE = Symbol('unsafe-resolution-index-input')

function parentEntriesForFastPath(
  parentById: TagParentById | undefined,
):
  | { kind: 'map'; value: TagParentById | undefined }
  | { kind: 'entries'; value: unknown[][] }
  | null {
  if (parentById === undefined) return { kind: 'map', value: undefined }
  if (
    !(parentById instanceof Map) ||
    Object.getPrototypeOf(parentById) !== Map.prototype ||
    Reflect.ownKeys(parentById).length !== 0
  )
    return null

  return { kind: 'map', value: parentById }
}

function catalogRowsForFastPath(
  catalog: ModelCatalog,
  hasProof = false,
): ModelCatalogEntry[] | typeof UNSAFE {
  if (!Array.isArray(catalog) || Object.getPrototypeOf(catalog) !== Array.prototype) return UNSAFE
  const issuesDescriptor = Object.getOwnPropertyDescriptor(catalog, 'issues')
  const keys = Reflect.ownKeys(catalog)
  if (keys.length !== catalog.length + 1 + (issuesDescriptor ? 1 : 0) + (hasProof ? 1 : 0))
    return UNSAFE
  const rows: ModelCatalogEntry[] = new Array(catalog.length)
  for (let index = 0; index < catalog.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(catalog, String(index))
    if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) return UNSAFE
    rows[index] = descriptor.value as ModelCatalogEntry
  }
  return rows
}

const ENTRY_KEYS = new Set([
  'resource',
  'modelId',
  'modelVersionId',
  'isCurrent',
  'assetKey',
  'tagIds',
  'isInstanceModel',
  'tagAssignmentMode',
  'directTagIds',
])
const RESOURCE_KEYS = new Set(['kind', 'modelId', 'versionId', 'assetKey'])
const ASSIGNMENT_MODES = new Set(['direct-v2', 'legacy-unknown', 'instance-managed', 'unknown'])

function hasInheritedCatalogFields(): boolean {
  for (const prototype of [Object.prototype, Array.prototype]) {
    for (const key of [...ENTRY_KEYS, ...RESOURCE_KEYS, 'issues']) {
      if (Object.getOwnPropertyDescriptor(prototype, key)) return true
    }
  }
  return false
}

function isSafeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0)
}

function appendJsonSafeCatalogEntry(value: ModelCatalogEntry, values: FingerprintValue[]): boolean {
  let present = 0
  if (!value || typeof value !== 'object') return false
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return false
  let modelId: unknown
  let modelVersionId: unknown
  let isCurrent: unknown
  let assetKey: unknown
  let resource: unknown
  let tagIds: unknown
  let directTagIds: unknown
  let isInstanceModel: unknown
  let tagAssignmentMode: unknown
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string') return false
    let slot: number
    switch (key) {
      case 'modelId':
        slot = 0
        break
      case 'modelVersionId':
        slot = 1
        break
      case 'isCurrent':
        slot = 2
        break
      case 'assetKey':
        slot = 3
        break
      case 'resource':
        slot = 4
        break
      case 'tagIds':
        slot = 5
        break
      case 'directTagIds':
        slot = 6
        break
      case 'isInstanceModel':
        slot = 7
        break
      case 'tagAssignmentMode':
        slot = 8
        break
      default:
        return false
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) return false
    switch (slot) {
      case 0:
        modelId = descriptor.value
        break
      case 1:
        modelVersionId = descriptor.value
        break
      case 2:
        isCurrent = descriptor.value
        break
      case 3:
        assetKey = descriptor.value
        break
      case 4:
        resource = descriptor.value
        break
      case 5:
        tagIds = descriptor.value
        break
      case 6:
        directTagIds = descriptor.value
        break
      case 7:
        isInstanceModel = descriptor.value
        break
      case 8:
        tagAssignmentMode = descriptor.value
        break
    }
    present |= 1 << slot
  }
  if ((present & 0b1_1111) !== 0b1_1111) return false
  if (
    !isSafeNumber(modelId) ||
    !isSafeNumber(modelVersionId) ||
    typeof isCurrent !== 'boolean' ||
    typeof assetKey !== 'string'
  )
    return false
  values.push(modelId, modelVersionId, isCurrent, assetKey)
  if (!appendJsonSafeVersionResource(resource, values)) return false
  const hasTagIds = (present & (1 << 5)) !== 0
  const hasDirectTagIds = (present & (1 << 6)) !== 0
  const hasInstanceModel = (present & (1 << 7)) !== 0
  const hasAssignmentMode = (present & (1 << 8)) !== 0
  if (hasInstanceModel && (isInstanceModel === undefined || typeof isInstanceModel !== 'boolean'))
    return false
  if (
    hasAssignmentMode &&
    (typeof tagAssignmentMode !== 'string' || !ASSIGNMENT_MODES.has(tagAssignmentMode))
  )
    return false
  // 每个变长字段都包含独立的长度边界和缺省/空值标记。
  if (hasTagIds) {
    if (!appendJsonSafeNumberArray(tagIds, values)) return false
  } else values.push(null)
  if (!hasDirectTagIds) values.push(false)
  else if (directTagIds === null) values.push(null)
  else if (!appendJsonSafeNumberArray(directTagIds, values)) return false
  if (!hasInstanceModel) values.push(null)
  else values.push(isInstanceModel as boolean)
  if (!hasAssignmentMode) values.push(null)
  else values.push(tagAssignmentMode as string)
  return true
}

function appendJsonSafeVersionResource(value: unknown, values: FingerprintValue[]): boolean {
  if (value === null || typeof value !== 'object') return false
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return false
  let present = 0
  let kind: unknown
  let modelId: unknown
  let versionId: unknown
  let assetKey: unknown
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string') return false
    let slot: number
    switch (key) {
      case 'kind':
        slot = 0
        break
      case 'modelId':
        slot = 1
        break
      case 'versionId':
        slot = 2
        break
      case 'assetKey':
        slot = 3
        break
      default:
        return false
    }
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) return false
    switch (slot) {
      case 0:
        kind = descriptor.value
        break
      case 1:
        modelId = descriptor.value
        break
      case 2:
        versionId = descriptor.value
        break
      case 3:
        assetKey = descriptor.value
        break
    }
    present |= 1 << slot
  }
  if (present !== 0b1111) return false
  if (
    kind !== 'model-version' ||
    !isSafeNumber(modelId) ||
    !isSafeNumber(versionId) ||
    typeof assetKey !== 'string'
  )
    return false
  values.push(kind, modelId, versionId, assetKey)
  return true
}

function appendJsonSafeNumberArray(value: unknown, values: FingerprintValue[]): boolean {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return false
  if (Reflect.ownKeys(value).length !== value.length + 1) return false
  values.push(value.length)
  for (let index = 0; index < value.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index))
    if (
      !descriptor ||
      !('value' in descriptor) ||
      !descriptor.enumerable ||
      !isSafeNumber(descriptor.value)
    )
      return false
    values.push(descriptor.value)
  }
  return true
}

function hasInheritedJsonHook(): boolean {
  return (
    Object.getOwnPropertyDescriptor(Object.prototype, 'toJSON') !== undefined ||
    Object.getOwnPropertyDescriptor(Array.prototype, 'toJSON') !== undefined
  )
}

/** 仅准入 JSON 能无损表示的纯数据；不触发 getter，也不信任对象身份缓存。 */
function isJsonSafeValue(value: unknown, ancestors = new Set<object>()): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value) && !Object.is(value, -0)
  if (typeof value !== 'object') return false
  if (ancestors.has(value)) return false
  ancestors.add(value)
  try {
    if (Array.isArray(value)) {
      if (Object.getPrototypeOf(value) !== Array.prototype) return false
      const keys = Reflect.ownKeys(value)
      if (keys.length !== value.length + 1) return false
      for (let index = 0; index < value.length; index++) {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index))
        if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) return false
        if (!isJsonSafeValue(descriptor.value, ancestors)) return false
      }
      return true
    }

    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) return false
    const keys = Reflect.ownKeys(value)
    for (const key of keys) {
      if (typeof key !== 'string') return false
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (!descriptor || !('value' in descriptor) || !descriptor.enumerable) return false
      if (!isJsonSafeValue(descriptor.value, ancestors)) return false
    }
    return true
  } finally {
    ancestors.delete(value)
  }
}

function canonicalizeValue(value: unknown, ancestors = new Set<object>()): string | null {
  if (value === null) return 'null'
  if (value === undefined) return 'undefined'
  if (typeof value === 'string') return `string:${JSON.stringify(value)}`
  if (typeof value === 'boolean') return value ? 'boolean:true' : 'boolean:false'
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return 'number:NaN'
    if (value === Infinity) return 'number:+Infinity'
    if (value === -Infinity) return 'number:-Infinity'
    if (Object.is(value, -0)) return 'number:-0'
    return `number:${value}`
  }
  if (typeof value === 'bigint') return `bigint:${value.toString()}`
  if (typeof value !== 'object') return null
  if (ancestors.has(value)) return null
  ancestors.add(value)
  try {
    if (Array.isArray(value)) {
      const ownKeys = Reflect.ownKeys(value).filter(key => key !== 'length')
      if (ownKeys.some(key => typeof key !== 'string' || !/^(0|[1-9]\d*)$/.test(key))) return null
      const items: string[] = []
      for (let i = 0; i < value.length; i++) {
        if (!Object.prototype.hasOwnProperty.call(value, i)) items.push('hole')
        else {
          const descriptor = Object.getOwnPropertyDescriptor(value, String(i))
          if (!descriptor || !('value' in descriptor)) return null
          const item = canonicalizeValue(descriptor.value, ancestors)
          if (item === null) return null
          items.push(item)
        }
      }
      return `array:[${items.join(',')}]`
    }
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) return null
    if (Object.getOwnPropertySymbols(value).length) return null
    const parts: string[] = []
    for (const key of Object.getOwnPropertyNames(value).sort()) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (!descriptor || !('value' in descriptor)) return null
      const item = canonicalizeValue(descriptor.value, ancestors)
      if (item === null) return null
      parts.push(`${JSON.stringify(key)}:${item}`)
    }
    return `object:{${parts.join(',')}}`
  } finally {
    ancestors.delete(value)
  }
}

function buildIndex(input: AssetResolutionIndexInput): AssetResolutionIndexSnapshot {
  const byModel = new Map<number, number[]>()
  const currentByModel = new Map<number, number[]>()
  const byTag = new Map<number, number[]>()
  input.modelCatalog.forEach((entry, position) => {
    const modelRows = byModel.get(entry.modelId) ?? []
    modelRows.push(position)
    byModel.set(entry.modelId, modelRows)
    if (entry.isCurrent) {
      const currentRows = currentByModel.get(entry.modelId) ?? []
      currentRows.push(position)
      currentByModel.set(entry.modelId, currentRows)
    }
    for (const tagId of new Set(entry.tagIds ?? [])) {
      const tagRows = byTag.get(tagId) ?? []
      tagRows.push(position)
      byTag.set(tagId, tagRows)
    }
  })
  const childrenByParent = new Map<number, number[]>()
  input.parentById?.forEach((parentId, childId) => {
    if (parentId == null) return
    const children = childrenByParent.get(parentId) ?? []
    children.push(childId)
    childrenByParent.set(parentId, children)
  })
  const frozenMap = (map: Map<number, number[]>): ReadonlyMap<number, readonly number[]> =>
    new Map<number, readonly number[]>(
      [...map].map(([key, values]) => [key, Object.freeze(values)] as const),
    )
  const modelRows = frozenMap(byModel)
  const currentRows = frozenMap(currentByModel)
  const tagRows = frozenMap(byTag)
  const childRows = frozenMap(childrenByParent)
  return Object.freeze({
    catalogLength: input.modelCatalog.length,
    // 旧 filter 使用 ===；NaN 从不等于 NaN，不能继承 Map 的 SameValueZero 命中行为。
    entriesForModel: (modelId: number) =>
      Number.isNaN(modelId) ? EMPTY : (modelRows.get(modelId) ?? EMPTY),
    currentEntriesForModel: (modelId: number) =>
      Number.isNaN(modelId) ? EMPTY : (currentRows.get(modelId) ?? EMPTY),
    entriesForTags: (tagIds: Iterable<number>) => {
      const positions = new Set<number>()
      for (const tagId of tagIds)
        for (const position of tagRows.get(tagId) ?? EMPTY) positions.add(position)
      return Object.freeze([...positions].sort((a, b) => a - b))
    },
    childrenFor: (parentId: number) => childRows.get(parentId) ?? EMPTY,
    catalogIssues: Object.freeze(
      (input.modelCatalog.issues ?? []).map(issue =>
        Object.freeze({ ...issue, tagIds: Object.freeze([...issue.tagIds]) }),
      ),
    ),
  })
}

const EMPTY: readonly number[] = Object.freeze([])
