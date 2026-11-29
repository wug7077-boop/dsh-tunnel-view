import { randomUUID } from 'node:crypto'
import { asRecord } from '../domain-error.js'
import type {
  BusinessBindingSummary, BusinessInstance, BusinessInstanceSummary, BusinessTypeSummary, BusinessWriteReceipt,
  EngineeringBusiness, EngineeringBusinessSummary, EngineeringObjectRef, EngineeringSpaceKind,
} from '../engineering-objects-contract.js'
import { objectKey, type BusinessRecord, type openBusinessStore } from './business-store.js'
import { engineeringSpaces } from './engineering-spaces.js'
import { failure, label, now, positiveId, requireRevision, type Catalog, type State } from './store.js'

const spaceNames = { tunnel: '工程单体', line: '工程线路', segment: '工程段' }
const isSpaceKind = (kind: unknown): kind is EngineeringSpaceKind => typeof kind === 'string' && Object.hasOwn(spaceNames, kind)

function objectRef(kind: unknown, id: unknown): EngineeringObjectRef {
  if (kind !== 'placement' && !isSpaceKind(kind)) return failure(400, '工程对象类型无效。')
  return { kind, id: positiveId(id) }
}

function targetRef(input: unknown) {
  const { kind, id } = asRecord(input)
  const ref = objectRef(kind, id)
  if (ref.kind === 'placement') return failure(400, '当前只支持绑定单体、线路和段。')
  return ref
}

function instanceId(value: string) {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(value)) return failure(400, '业务实例标识无效。')
  return value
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
    return { id, name, businessType, revision, binding: binding(row) }
  }
  return { object, binding, summary }
}

function documentReference(value: unknown) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 2048) {
    return failure(400, '资料链接或文件引用须为 1 至 2048 个字符。')
  }
  return value.trim()
}

export function engineeringBusiness(
  catalog: Catalog, store: ReturnType<typeof openBusinessStore>, subscribe: EngineeringBusiness['subscribe'],
  onBusinessChange: () => void,
) {
  const readView = async () => assemblyView(await catalog.read())
  async function listSummaries(refs: EngineeringObjectRef[]): Promise<EngineeringBusinessSummary[]> {
    if (!refs.length) return []
    const records = new Map<string, BusinessRecord>()
    for (const row of await store.bindings(refs)) {
      if (row.target) records.set(objectKey(row.target.ref), row)
    }
    const view = await readView()
    const unique = new Map(refs.map(ref => [objectKey(ref), ref]))
    const summaries: EngineeringBusinessSummary[] = []
    for (const [key, ref] of unique) {
      const row = records.get(key)
      const object = view.object(ref)
      if (object || row) summaries.push({
        object: ref, businessType: object?.type ?? row?.businessType ?? null, binding: row ? view.binding(row) : null,
      })
    }
    return summaries
  }

  const service: EngineeringBusiness = {
    listSummaries, subscribe,
    async listInstances(spaceKind) {
      const rows = await store.list(spaceKind)
      const view = await readView()
      return rows.map(view.summary).sort((a, b) => a.name.localeCompare(b.name, 'zh-CN') || a.id.localeCompare(b.id))
    },
    async getInstance(id): Promise<BusinessInstance> {
      const row = requireInstance(await store.get(instanceId(id)))
      return { ...(await readView()).summary(row), status: row.status, documents: row.documents }
    },
  }

  async function write(
    id: string, target: EngineeringObjectRef | null, plan: Parameters<typeof store.write>[2],
  ): Promise<BusinessWriteReceipt> {
    const row = await store.write(id, target, plan)
    onBusinessChange()
    return { id: row.id, revision: row.revision }
  }

  function requireInstance(row: BusinessRecord | undefined) {
    return row ?? failure(404, '找不到业务实例。')
  }

  function create(input: Record<string, unknown>) {
    const target = targetRef(input.object)
    const name = label(input.name, '实例名称')
    const id = randomUUID()
    return write(id, target, (current, state) => {
      if (current) return failure(409, '业务实例已存在，请重新提交。')
      const object = assemblyView(state!).object(target)
      if (object?.type?.kind !== 'space') return failure(404, '目标空间已失效或不存在。')
      return { id, name, businessType: object.type, target: { ref: target, name: object.name },
        revision: 1, status: null, documents: [] }
    })
  }

  function bind(id: string, input: Record<string, unknown>) {
    const target = input.object === null ? null : targetRef(input.object)
    return write(id, target, (current, state) => {
      const row = requireInstance(current)
      requireRevision(input.expectRevision, row.revision)
      if (!target) return { ...row, target: null, revision: row.revision + 1 }
      const view = assemblyView(state!)
      const object = view.object(target)
      if (object?.type?.kind !== 'space') return failure(404, '目标空间已失效或不存在。')
      if (row.businessType.kind !== 'space' || row.businessType.spaceKind !== target.kind) {
        return failure(409, '业务实例类型与目标空间类型不匹配。')
      }
      const previous = view.binding(row)
      if (previous?.status === 'bound') {
        return failure(409, '该业务实例已绑定「' + previous.objectName + '」（' + objectKey(previous.object) + '）。')
      }
      return { ...row, target: { ref: target, name: object.name }, revision: row.revision + 1 }
    })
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
      return service.listInstances(kind ?? undefined)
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
    if (!action && method === 'GET') return service.getInstance(id)
    return failure(405, '业务实例不支持该操作。')
  }
  return { service, request }
}
