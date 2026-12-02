import { readFile } from 'node:fs/promises'
import type { ContainerAssetSelection } from './scene-assets-contract.js'
import { asRecord, HttpDomainError } from './domain-error.js'
import { replaceSceneJson, serializeFileWrite } from './scene-config-write.js'

const ruleKeys = ['excludeSpaceIds', 'excludeModelIds', 'excludePlacementIds', 'includeModelIds', 'includePlacementIds'] as const
type Rules = Pick<ContainerAssetSelection, typeof ruleKeys[number]>
/** 没有微调规则时的五组空编号，供接口回显省略的条目。 */
export const noRules: Rules = { excludeSpaceIds: [], excludeModelIds: [], excludePlacementIds: [], includeModelIds: [], includePlacementIds: [] }

/** 资产目录里现存的编号；保存和预览据此校验选择引用的空间、模型与摆放都存在。 */
export interface AssetDirectory { spaces: Set<number>; models: Set<number>; placements: Set<number> }

function validIds(value: unknown): value is number[] {
  return Array.isArray(value) && value.length <= 1000 && value.every(id => Number.isSafeInteger(id) && id > 0) &&
    new Set(value).size === value.length
}

function validSpaceIds(value: unknown): value is number[] {
  return Array.isArray(value) && value.length > 0 && validIds(value)
}

/** 取出五组规则编号；省略的按空处理，格式不合法时返回 null。 */
function readRules(record: Record<string, unknown>): Rules | null {
  const rules = {} as Rules
  for (const key of ruleKeys) {
    if (record[key] !== undefined && !validIds(record[key])) return null
    rules[key] = (record[key] ?? []) as number[]
  }
  return rules
}

function ruleConflict(rules: Rules) {
  if (rules.excludeModelIds.some(id => rules.includeModelIds.includes(id))) return '同一模型不能既排除又追加。'
  if (rules.excludePlacementIds.some(id => rules.includePlacementIds.includes(id))) return '同一摆放不能既排除又追加。'
}

const hasRules = (selection: ContainerAssetSelection) => ruleKeys.some(key => selection[key].length > 0)

/** 校验提交的选择并补全省略的规则：`spaceIds` 为 null 表示沿用原场景范围；不合法时给出 400。 */
export function checkedSelection(input: Record<string, unknown>, directory: AssetDirectory): ContainerAssetSelection {
  if (input.spaceIds !== null && !validSpaceIds(input.spaceIds)) throw new HttpDomainError(400, '请选择不重复的空间节点。')
  const rules = readRules(input)
  if (!rules) throw new HttpDomainError(400, '微调规则须为不重复的编号列表。')
  const selection: ContainerAssetSelection = { usesOriginal: input.spaceIds === null, spaceIds: input.spaceIds ?? [], ...rules }
  const conflict = ruleConflict(rules)
  if (conflict) throw new HttpDomainError(400, conflict)
  if (selection.spaceIds.some(id => !directory.spaces.has(id))) throw new HttpDomainError(400, '所选空间节点已不存在。')
  if (selection.excludeSpaceIds.some(id => !directory.spaces.has(id))) throw new HttpDomainError(400, '排除的空间节点已不存在。')
  if ([...selection.excludeModelIds, ...selection.includeModelIds].some(id => !directory.models.has(id))) {
    throw new HttpDomainError(400, '排除或追加的模型不存在。')
  }
  if ([...selection.excludePlacementIds, ...selection.includePlacementIds].some(id => !directory.placements.has(id))) {
    throw new HttpDomainError(400, '排除或追加的摆放不存在。')
  }
  return selection
}

// 文件里的条目：旧格式是只绑定了空间的编号数组，新格式是完整选择。
type SavedSelection = number[] | ContainerAssetSelection

function readSelection(value: unknown): ContainerAssetSelection | null {
  if (validSpaceIds(value)) return { usesOriginal: false, spaceIds: value, ...noRules }
  const row = asRecord(value)
  const rules = row === value ? readRules(row) : null
  if (!rules || ruleConflict(rules) || typeof row.usesOriginal !== 'boolean' || !validIds(row.spaceIds) || (!row.usesOriginal && !row.spaceIds.length)) {
    return null
  }
  return { usesOriginal: row.usesOriginal, spaceIds: row.spaceIds, ...rules }
}

/** 没有微调规则的显式空间绑定仍写成纯编号数组，旧版本代码可以继续读取。 */
const stored = (selection: ContainerAssetSelection): SavedSelection =>
  selection.usesOriginal || hasRules(selection) ? selection : selection.spaceIds

export function sceneSpaceBindings(containerIds: readonly string[], file?: string) {
  const known = new Set(containerIds)
  const read = async () => {
    if (file) {
      try {
        const saved = asRecord(JSON.parse(await readFile(file, 'utf8')))
        const revision = saved.revision
        const entries = Object.entries(asRecord(saved.byContainer)).map(([id, entry]) => [id, readSelection(entry)] as const)
        if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1 || !saved.byContainer ||
            saved.byContainer !== asRecord(saved.byContainer) || entries.some(([id, entry]) => !known.has(id) || !entry)) {
          throw new Error('空间绑定格式无效。')
        }
        return { revision, byContainer: Object.fromEntries(entries) as Record<string, ContainerAssetSelection> }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw new HttpDomainError(503, '无法读取场景容器的空间绑定。')
        }
      }
    }
    return { revision: 1, byContainer: {} as Record<string, ContainerAssetSelection> }
  }
  return {
    read,
    editable: Boolean(file),
    async save(id: unknown, input: Record<string, unknown>, expectRevision: unknown, directory: () => Promise<AssetDirectory>) {
      if (!file) throw new HttpDomainError(503, '当前实例的空间绑定为只读。')
      return serializeFileWrite(file, async () => {
        if (typeof id !== 'string' || !known.has(id)) throw new HttpDomainError(404, '找不到正式场景容器。')
        const current = await read()
        if (current.revision !== expectRevision) throw new HttpDomainError(409, '空间绑定已更新，请重新加载后保存。')
        const selection = checkedSelection(input, await directory())
        const next = { revision: current.revision + 1, byContainer: { ...current.byContainer } }
        if (selection.usesOriginal && !hasRules(selection)) delete next.byContainer[id]
        else next.byContainer[id] = selection
        await replaceSceneJson(file, { ...next,
          byContainer: Object.fromEntries(Object.entries(next.byContainer).map(([key, entry]) => [key, stored(entry)])) })
        return next
      })
    },
  }
}
