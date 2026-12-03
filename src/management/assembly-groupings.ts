import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import pg, { type PoolClient } from 'pg'
import { assemblyGroupingsPath, type AssemblyGrouping, type AssemblyGroupingDetail,
  type AssemblyGroupingInput, type AssemblyGroupingNode, type AssemblyGroupingNodeInput,
  type EngineeringObjects } from '../engineering-objects-contract.js'
import { replaceSceneJson, serializeFileWrite } from '../scene-config-write.js'
import { failure, label, positiveId, requireRevision, unique } from './store.js'

interface GroupingState {
  schemaVersion: 1
  revision: number
  nextId: number
  nextNodeId: number
  groupings: AssemblyGrouping[]
}

const emptyState = (): GroupingState => ({ schemaVersion: 1, revision: 1, nextId: 1, nextNodeId: 1, groupings: [] })
type Objects = Pick<EngineeringObjects, 'listObjects'>

function validate(input: AssemblyGroupingInput, current: AssemblyGrouping | undefined, state: GroupingState) {
  if (!input || typeof input !== 'object') return failure(400, '请提交分组定义。')
  const name = label(input.name, '分组名称')
  if (!Array.isArray(input.levels) || input.levels.length < 2 || input.levels.length > 6) {
    return failure(400, '分组至少需要两层，最多六层。')
  }
  const levels = input.levels.map(value => label(value, '层级名称'))
  if (!Array.isArray(input.nodes) || !input.nodes.length) return failure(400, '请提交节点列表。')
  if (input.expectRevision !== undefined) requireRevision(input.expectRevision, current?.revision ?? 0)
  const ownIds = new Set(current?.nodes.map(node => node.id) ?? [])
  const usedIds = new Set(state.groupings.filter(row => row.id !== current?.id).flatMap(row => row.nodes.map(node => node.id)))
  const remap = new Map<number, number>()
  const nodes: AssemblyGroupingNode[] = []
  for (const raw of input.nodes as AssemblyGroupingNodeInput[]) {
    if (!raw || typeof raw !== 'object') return failure(400, '节点定义无效。')
    const requested = Number(raw.id ?? 0)
    const id = requested > 0 && ownIds.has(requested) ? requested : state.nextNodeId++
    if (requested > 0 && usedIds.has(requested)) return failure(400, '节点编号已被其它分组占用。')
    if (requested !== id) remap.set(requested, id)
    const nodeName = label(raw.name, '节点名称')
    const parent = Number(raw.parentId ?? 0)
    if (parent > 0 && usedIds.has(parent)) return failure(400, '上级节点不属于本分组。')
    if (!Array.isArray(raw.devices)) return failure(400, '请提交设备清单。')
    const devices = raw.devices.map(positiveId)
    if (new Set(devices).size !== devices.length) return failure(400, '同一节点不能重复勾选设备。')
    nodes.push({ id, parentId: parent === 0 ? null : remap.get(parent) ?? parent, name: nodeName, devices })
  }
  const ids = new Set(nodes.map(node => node.id))
  if (ids.size !== nodes.length) return failure(400, '节点编号重复。')
  if (nodes.filter(node => node.parentId === null).length !== 1) return failure(400, '分组须有且只有一个根节点。')
  const byId = new Map(nodes.map(node => [node.id, node]))
  const depths = nodes.map(node => {
    let level = 1
    for (let parentId = node.parentId; parentId !== null;) {
      const parent = byId.get(parentId)
      if (!parent || parent === node || level >= nodes.length) return failure(400, '节点层级不完整或存在循环。')
      parentId = parent.parentId
      level++
    }
    return level
  })
  const holderLevel = levels.length - 1
  if (Math.max(...depths) > holderLevel) return failure(400, '节点层级超过定义的层数。')
  if (nodes.some((node, index) => node.devices.length && depths[index] !== holderLevel)) {
    return failure(400, '设备只能勾选到倒数第二层的节点下。')
  }
  const grouping: AssemblyGrouping = { id: current?.id ?? state.nextId++, name, levels, nodes,
    revision: (current?.revision ?? 0) + 1 }
  return grouping
}

function nodesAsTree(nodes: AssemblyGroupingNode[]): AssemblyGroupingDetail['nodes'] {
  const children = new Map<number | null, AssemblyGroupingNode[]>()
  for (const node of nodes) {
    const list = children.get(node.parentId) ?? []
    list.push(node)
    children.set(node.parentId, list)
  }
  const walk = (parentId: number | null, seen: Set<number>): AssemblyGroupingDetail['nodes'] =>
    (children.get(parentId) ?? []).filter(node => !seen.has(node.id)).map(node => {
      const next = new Set(seen)
      next.add(node.id)
      return { ...node, children: walk(node.id, next) }
    })
  return walk(null, new Set())
}

async function groupingDetail(grouping: AssemblyGrouping | undefined, objects: Objects): Promise<AssemblyGroupingDetail | undefined> {
  if (!grouping) return undefined
  const rows = await objects.listObjects()
  const byId = new Map(rows.filter(row => 'ref' in row.object && row.object.ref.kind === 'placement').map(row => [row.object.ref.id, row.object.name]))
  const devices = [...new Set(grouping.nodes.flatMap(node => node.devices))].map(id =>
    ({ id, name: byId.get(id) ?? '#' + id, missing: !byId.has(id) }))
  return { ...grouping, nodes: nodesAsTree(grouping.nodes), devices }
}

interface GroupingStore {
  init(): Promise<void>
  close(): Promise<void>
  list(): Promise<AssemblyGrouping[]>
  get(id: number): Promise<AssemblyGrouping | undefined>
  create(input: AssemblyGroupingInput): Promise<AssemblyGrouping>
  update(id: number, input: AssemblyGroupingInput): Promise<AssemblyGrouping>
  remove(id: number, expectRevision: unknown): Promise<void>
}

function localStore(directory: string | undefined): GroupingStore {
  const file = () => join(directory ?? failure(503, '请在独立 DSH 配置中设置 management.dataDir。'), 'assembly-groupings.json')
  async function read(): Promise<GroupingState> {
    try {
      const saved = JSON.parse(await readFile(file(), 'utf8')) as GroupingState
      if (saved?.schemaVersion !== 1 || !Array.isArray(saved.groupings)) return failure(503, '装配分组目录格式无法识别。')
      return { ...emptyState(), ...saved }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyState()
      throw error
    }
  }
  const save = (data: GroupingState) => replaceSceneJson(file(), data)
  function write<T>(operation: (data: GroupingState) => T | Promise<T>): Promise<T> {
    return serializeFileWrite(file(), async () => {
      const data = await read()
      const result = await operation(data)
      data.revision++
      await save(data)
      return result
    })
  }
  return {
    async init() {}, async close() {},
    async list() { return (await read()).groupings },
    async get(id) { return (await read()).groupings.find(row => row.id === id) },
    create(input) {
      return write(data => {
        const grouping = validate(input, undefined, data)
        data.groupings.push(grouping)
        return grouping
      })
    },
    update(id, input) {
      return write(data => {
        const current = unique(data.groupings, id, '装配分组')
        const grouping = validate(input, current, data)
        data.groupings[data.groupings.indexOf(current)] = grouping
        return grouping
      })
    },
    remove(id, expectRevision) {
      return write(data => {
        const current = unique(data.groupings, id, '装配分组')
        requireRevision(expectRevision, current.revision)
        data.groupings.splice(data.groupings.indexOf(current), 1)
      })
    },
  }
}

function postgresStore(connectionString: string): GroupingStore {
  const pool = new pg.Pool({ connectionString, max: 4, connectionTimeoutMillis: 5000 })
  pool.on('error', () => {})
  async function inTransaction<T>(operation: (transaction: PoolClient) => Promise<T>) {
    const transaction = await pool.connect()
    try {
      await transaction.query('BEGIN')
      const value = await operation(transaction)
      await transaction.query('COMMIT')
      return value
    } catch (error) {
      await transaction.query('ROLLBACK').catch(() => undefined)
      throw error
    } finally {
      transaction.release()
    }
  }
  async function readState(transaction: PoolClient): Promise<GroupingState> {
    const { rows } = await transaction.query('SELECT revision, body FROM tunnel_view.assembly_groupings WHERE id = 1')
    if (!rows.length) return emptyState()
    return { ...(rows[0].body as GroupingState), revision: Number(rows[0].revision) }
  }
  async function save(transaction: PoolClient, data: GroupingState, previousRevision: number) {
    const result = await transaction.query(`UPDATE tunnel_view.assembly_groupings SET revision = $1, body = $2
      WHERE id = 1 AND revision = $3`, [data.revision, data, previousRevision])
    if (!result.rowCount) return failure(409, '装配分组已更新，请刷新后重新编辑。')
  }
  return {
    async init() {
      const { rows } = await pool.query("SELECT to_regclass('tunnel_view.assembly_groupings') IS NOT NULL AS ready")
      if (rows[0]?.ready) return
      await pool.query(`CREATE TABLE IF NOT EXISTS tunnel_view.assembly_groupings (
        id smallint PRIMARY KEY CHECK (id = 1),
        revision bigint NOT NULL,
        body jsonb NOT NULL
      )`)
    },
    async close() { await pool.end() },
    async list() {
      const { rows } = await pool.query('SELECT body FROM tunnel_view.assembly_groupings WHERE id = 1')
      return rows.length ? (rows[0].body as GroupingState).groupings : []
    },
    async get(id) { return (await this.list()).find(row => row.id === id) },
    create(input) {
      return inTransaction(async transaction => {
        const data = await readState(transaction)
        const grouping = validate(input, undefined, data)
        data.groupings.push(grouping)
        data.revision++
        const result = await transaction.query(`INSERT INTO tunnel_view.assembly_groupings (id, revision, body) VALUES (1, $1, $2)
          ON CONFLICT (id) DO UPDATE SET revision = EXCLUDED.revision, body = EXCLUDED.body
          WHERE tunnel_view.assembly_groupings.revision = $3`, [data.revision, data, data.revision - 1])
        if (!result.rowCount) return failure(409, '装配分组已更新，请刷新后重新编辑。')
        return grouping
      })
    },
    update(id, input) {
      return inTransaction(async transaction => {
        const data = await readState(transaction)
        const current = unique(data.groupings, id, '装配分组')
        const grouping = validate(input, current, data)
        data.groupings[data.groupings.indexOf(current)] = grouping
        data.revision++
        await save(transaction, data, data.revision - 1)
        return grouping
      })
    },
    remove(id, expectRevision) {
      return inTransaction(async transaction => {
        const data = await readState(transaction)
        const current = unique(data.groupings, id, '装配分组')
        requireRevision(expectRevision, current.revision)
        data.groupings.splice(data.groupings.indexOf(current), 1)
        data.revision++
        await save(transaction, data, data.revision - 1)
      })
    },
  }
}

export function openAssemblyGroupingStore(directory: string | undefined, connectionString: string | undefined, objects: Objects) {
  const store = connectionString ? postgresStore(connectionString) : localStore(directory)
  const list = () => store.list()
  return {
    init: () => store.init(),
    close: () => store.close(),
    async request(path: string, method: string, input: AssemblyGroupingInput & { expectRevision?: number }) {
      if (!path) {
        if (method === 'GET') return list()
        if (method === 'POST') return store.create(input)
        return failure(405, '该分组接口不支持此操作。')
      }
      const id = positiveId(path.slice(1))
      if (method === 'GET') return await groupingDetail(await store.get(id), objects) ?? failure(404, '找不到装配分组。')
      if (method === 'DELETE') {
        await store.remove(id, input?.expectRevision)
        return { id }
      }
      if (method === 'PUT') return store.update(id, input)
      return failure(405, '该分组接口不支持此操作。')
    },
  }
}

export const assemblyGroupingPrefix = assemblyGroupingsPath
