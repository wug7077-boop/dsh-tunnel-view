import { randomUUID } from 'node:crypto'
import { asRecord } from '../domain-error.js'
import type { DictionariesService } from '../dictionaries-contract.js'
import {
  businessTypeKey, type BusinessBindingSummary, type BusinessCatalogType, type BusinessInstance, type BusinessInstanceSummary,
  type BusinessTypeRef, type BusinessTypeSummary, type BusinessWriteReceipt, type EngineeringBusiness,
  type EngineeringBusinessSummary, type EngineeringObjectRef, type EngineeringSpaceKind,
} from '../engineering-objects-contract.js'
import { objectKey, type BusinessRecord, type openBusinessStore } from './business-store.js'
import { engineeringSpaces } from './engineering-spaces.js'
import { failure, label, now, positiveId, requireRevision, type Catalog, type State } from './store.js'

const spaceNames = { tunnel: '隧道单体', line: '线路', segment: '工程段' }
const isSpaceKind = (kind: unknown): kind is EngineeringSpaceKind => typeof kind === 'string' && Object.hasOwn(spaceNames, kind)

function objectRef(kind: unknown, id: unknown): EngineeringObjectRef {
  if (kind !== 'placement' && !isSpaceKind(kind)) return failure(400, '工程对象类型无效。')
  return { kind, id: positiveId(id) }
}

function targetRef(input: unknown) {
  const { kind, id } = asRecord(input)
  return objectRef(kind, id)
}

function instanceId(value: string) {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(value)) return failure(400, '业务实例标识无效。')
  return value
}

function typeFilter(value: string): BusinessTypeRef {
  const [kind, key, extra] = value.split(':')
  if (extra === undefined) {
    if (kind === 'space' && isSpaceKind(key)) return { kind, spaceKind: key }
    if (kind === 'catalog') return { kind, id: positiveId(key) }
    if (kind === 'meta-model') return { kind, metaModelId: positiveId(key) }
  }
  return failure(400, '业务对象类型无效。')
}

function assemblyView(state: State) {
  const spaces = engineeringSpaces(state.spaces, undefined)
  const placements = new Map(state.placements.map(row => [row.id, row]))
  const templates = new Map(state.templates.map(row => [row.id, row]))
  function object(ref: EngineeringObjectRef): { name: string; type: BusinessTypeSummary | null } | undefined {
    if (ref.kind === 'placement') {
      const placement = placements.get(ref.id)
      if (placement) {
        const metaModelId = placement.metaModelId
        const type = metaModelId == null ? null : {
          kind: 'meta-model' as const, metaModelId, name: templates.get(metaModelId)?.name ?? null,
        }
        return { name: placement.name, type }
      }
      return
    }
    const row = spaces.find(ref.id)
    if (row?.kind === ref.kind && spaces.pathOf(row)) {
      return { name: row.name, type: { kind: 'space', spaceKind: ref.kind, name: spaceNames[ref.kind] } }
    }
  }
  function bindingTarget(ref: EngineeringObjectRef, selection?: BusinessCatalogType) {
    const current = object(ref)
    if (!current) return failure(404, ref.kind === 'placement' ? '目标摆放已失效或不存在。' : '目标空间已失效或不存在。')
    const type = current.type ?? selection
    if (!type) return failure(409, '请先设置摆放的业务对象类型。')
    if (type.kind === 'meta-model' && type.name === null) return failure(409, '摆放引用的元模型已失效。')
    return { name: current.name, type }
  }
  function binding(row: BusinessRecord): BusinessBindingSummary | null {
    if (!row.target) return null
    const current = object(row.target.ref)
    return {
      object: row.target.ref, objectName: current?.name ?? row.target.name,
      business: { id: row.id, name: row.name }, status: current ? 'bound' : 'invalid',
    }
  }
  function summary(row: BusinessRecord): BusinessInstanceSummary {
    const { id, name, businessType, revision } = row
    // 空间类型名按现名现算：早期实例落库的是改名前的「工程单体 / 工程线路」。
    const type = businessType.kind === 'space'
      ? { ...businessType, name: spaceNames[businessType.spaceKind] ?? businessType.name }
      : businessType
    return { id, name, businessType: type, revision, binding: binding(row) }
  }
  return { object, bindingTarget, binding, summary }
}

function documentReference(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 2048) {
    return failure(400, '资料链接或文件引用须为 1 至 2048 个字符。')
  }
  return value.trim()
}

export function engineeringBusiness(
  catalog: Catalog, store: ReturnType<typeof openBusinessStore>, subscribe: EngineeringBusiness['subscribe'],
  onBusinessChange: (placementId?: number) => void,
  dictionaries?: () => DictionariesService | undefined,
) {
  /**
   * 类型目录：字典在线时先保证启用的字典条目各有一条稳定 id 的类型行，
   * 再并入名称不属于任何字典条目的自定义类型；字典离线时退回自身类型表。
   */
  async function typeDirectory(): Promise<BusinessCatalogType[]> {
    const provider = dictionaries?.()
    if (!provider) return store.listTypes()
    const all = await provider.listPlacementObjectTypes({ enabledOnly: false })
    const known = new Set<string>()
    const enabled: string[] = []
    for (const item of all) {
      known.add(item.label)
      if (item.enabled && !enabled.includes(item.label)) enabled.push(item.label)
    }
    const types: BusinessCatalogType[] = []
    for (const name of enabled) types.push({ ...(await store.ensureType(name)), source: 'dictionary' })
    const custom = (await store.listTypes()).filter(row => !known.has(row.name))
    return [...types, ...custom]
  }
  async function readView() {
    const state = await catalog.read()
    if (await store.registerMetaInstances(state)) onBusinessChange()
    return assemblyView(state)
  }
  async function listSummaries(refs: EngineeringObjectRef[]): Promise<EngineeringBusinessSummary[]> {
    if (!refs.length) return []
    const view = await readView()
    const unique = new Map(refs.map(ref => [objectKey(ref), ref]))
    const [bound, selections] = await Promise.all([
      store.bindings(refs),
      store.placementTypes([...unique.values()].filter(ref => ref.kind === 'placement').map(ref => ref.id)),
    ])
    const records = new Map<string, BusinessRecord>()
    for (const row of bound) {
      if (row.target) records.set(objectKey(row.target.ref), row)
    }
    const placementTypes = new Map(selections.map(row => [row.placementId, row]))
    const summaries: EngineeringBusinessSummary[] = []
    for (const [key, ref] of unique) {
      const row = records.get(key)
      const object = view.object(ref)
      const ordinary = ref.kind === 'placement' && object?.type === null
      const selection = ordinary ? placementTypes.get(ref.id) : undefined
      if (object || row) summaries.push({
        object: ref, businessType: object ? object.type ?? selection?.type ?? null : row?.businessType ?? null,
        ...(ordinary ? { typeRevision: selection?.revision ?? 0 } : {}),
        binding: row ? view.binding(row) : null,
      })
    }
    return summaries
  }

  const service: EngineeringBusiness = {
    listSummaries, subscribe,
    async listInstances(filter) {
      const view = await readView()
      const type = typeof filter === 'string' ? { kind: 'space' as const, spaceKind: filter }
        : filter && typeFilter(businessTypeKey(filter))
      const rows = await store.list(type)
      return rows.map(view.summary).sort((a, b) => a.name.localeCompare(b.name, 'zh-CN') || a.id.localeCompare(b.id))
    },
    async getInstance(id): Promise<BusinessInstance> {
      const key = instanceId(id)
      const view = await readView()
      const row = requireInstance(await store.get(key))
      return { ...view.summary(row), status: row.status, documents: row.documents }
    },
  }

  async function write(
    id: string, target: EngineeringObjectRef | null, plan: Parameters<typeof store.write>[2],
  ): Promise<BusinessWriteReceipt> {
    if (!target && /^\d+$/.test(id)) await readView()
    const row = await store.write(id, target, plan)
    onBusinessChange()
    return { id: row.id, revision: row.revision }
  }

  function requireInstance(row: BusinessRecord | undefined) {
    return row ?? failure(404, '找不到业务实例。')
  }

  /**
   * 删除业务实例：只允许未绑定或引用失效的记录；有效绑定必须先解除。
   * store.delete 在同一事务内复核修订，显式删除的元模型实例身份不会在重启后自动重建。
   */
  async function remove(id: string, input: Record<string, unknown>) {
    const key = instanceId(id)
    const { expectRevision } = input
    if (typeof expectRevision !== 'number' || !Number.isSafeInteger(expectRevision) || expectRevision < 0) {
      return failure(400, '业务实例修订无效。')
    }
    const view = await readView()
    const row = requireInstance(await store.get(key))
    requireRevision(expectRevision, row.revision)
    if (view.binding(row)?.status === 'bound') return failure(409, '请先解除有效绑定后再删除业务实例。')
    await store.delete(key, row.revision)
    onBusinessChange()
    return { id: key }
  }

  function create(input: Record<string, unknown>) {
    const target = targetRef(input.object)
    const name = label(input.name, '实例名称')
    const id = randomUUID()
    return write(id, target, (current, state, selection) => {
      if (current) return failure(409, '业务实例已存在，请重新提交。')
      const object = assemblyView(state!).bindingTarget(target, selection)
      return { id, name, businessType: object.type, target: { ref: target, name: object.name },
        revision: 1, status: null, documents: [] }
    })
  }

  function bind(id: string, input: Record<string, unknown>) {
    const target = input.object === null ? null : targetRef(input.object)
    return write(id, target, (current, state, selection) => {
      const row = requireInstance(current)
      requireRevision(input.expectRevision, row.revision)
      if (!target) return { ...row, target: null, revision: row.revision + 1 }
      const view = assemblyView(state!)
      const object = view.bindingTarget(target, selection)
      if (businessTypeKey(row.businessType) !== businessTypeKey(object.type)) {
        const targetLabel = target.kind === 'placement' ? '目标摆放的业务对象类型' : '目标空间类型'
        return failure(409, '业务实例类型与' + targetLabel + '不匹配。')
      }
      const previous = view.binding(row)
      if (previous?.status === 'bound') {
        return failure(409, '该业务实例已绑定「' + previous.objectName + '」（' + objectKey(previous.object) + '）。')
      }
      return { ...row, target: { ref: target, name: object.name }, revision: row.revision + 1 }
    })
  }

  async function createType(input: Record<string, unknown>) {
    const type = await store.createType(label(input.name, '业务对象类型名称'))
    onBusinessChange()
    return type
  }

  async function setPlacementType(id: number, input: Record<string, unknown>) {
    const typeId = positiveId(input.typeId)
    const { expectRevision } = input
    if (typeof expectRevision !== 'number' || !Number.isSafeInteger(expectRevision) || expectRevision < 0) {
      return failure(400, '业务对象类型修订无效。')
    }
    const result = await store.setPlacementType(id, { typeId, expectRevision })
    onBusinessChange(id)
    return result
  }

  function update(id: string, input: Record<string, unknown>) {
    const status = input.status === undefined || input.status === null ? input.status : label(input.status, '当前状态')
    let documents: BusinessInstance['documents'] | undefined
    if (input.documents !== undefined) {
      if (!Array.isArray(input.documents)) return failure(400, '请提交资料列表。')
      documents = input.documents.map(value => {
        const row = asRecord(value)
        return { title: label(row.title, '资料标题'), reference: documentReference(row.reference) }
      })
    }
    if (status === undefined && documents === undefined) return failure(400, '请提交业务状态或资料。')
    return write(id, null, current => {
      const row = requireInstance(current)
      requireRevision(input.expectRevision, row.revision)
      return {
        ...row, revision: row.revision + 1, documents: documents ?? row.documents,
        status: status === undefined ? row.status : status === null ? null : { text: status, updatedAt: now() },
      }
    })
  }

  async function request(route: string, method: string, query: URLSearchParams, input: Record<string, unknown>) {
    if (!route) {
      if (method === 'POST') return create(input)
      if (method !== 'GET') return failure(405, '业务实例目录不支持该操作。')
      const kind = query.get('spaceKind')
      if (kind !== null && !isSpaceKind(kind)) return failure(400, '空间类型无效。')
      const type = query.get('type')
      if (type !== null && kind !== null) return failure(400, '请选择一种类型筛选方式。')
      return service.listInstances(type === null ? kind ?? undefined : typeFilter(type))
    }
    if (route === '/types') {
      if (method === 'POST') return createType(input)
      if (method === 'GET') return typeDirectory()
      return failure(405, '类型目录不支持该操作。')
    }
    const placementType = /^\/placements\/(\d+)\/type$/.exec(route)
    if (placementType) {
      if (method !== 'PUT') return failure(405, '摆放类型接口只支持设置类型。')
      return setPlacementType(positiveId(placementType[1]), input)
    }
    if (route === '/bindings') {
      if (method !== 'GET') return failure(405, '绑定摘要接口只支持读取。')
      const values = query.getAll('ref')
      if (values.length > 200) return failure(400, '每次最多可查询 200 个对象。')
      return service.listSummaries(values.map(value => {
        const [kind, id, extra] = value.split(':')
        if (extra !== undefined) return failure(400, '工程对象引用无效。')
        return objectRef(kind, id)
      }))
    }
    const [, key, action, extra] = route.split('/')
    if (extra !== undefined || (action !== undefined && action !== 'binding')) return failure(404, '业务实例接口不存在。')
    const id = instanceId(key)
    if (action === 'binding' && method === 'PUT') return bind(id, input)
    if (!action && method === 'PATCH') return update(id, input)
    if (!action && method === 'DELETE') return remove(id, input)
    if (!action && method === 'GET') return service.getInstance(id)
    return failure(405, '业务实例不支持该操作。')
  }
  return { service, request }
}
