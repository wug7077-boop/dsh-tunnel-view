import { lookupChainage, parseChainageExpression } from './chainage.js'
import { HttpDomainError } from './domain-error.js'
import type { EngineeringObjectDetail, EngineeringObjectRef, EngineeringObjects } from './engineering-objects-contract.js'
import type { TunnelLineSnapshots } from './line-snapshots-contract.js'
import { projectLinearSpans } from './linear-span.js'

export const objectKinds = ['tunnel', 'line', 'segment', 'placement'] as const
export const normalizeName = (text: string) => text.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase()
export const refText = ({ kind, id }: EngineeringObjectRef) => `${kind}:${id}`

export type AssemblyQuery = { target: string; kind?: EngineeringObjectRef['kind']; line?: string }
export type AssemblyCandidate = ReturnType<typeof candidateOf> & { mileage?: { start: number; end: number } }
type Resolution =
  | { status: 'resolved'; candidate: AssemblyCandidate }
  | { status: 'ambiguous'; message: string; candidates: AssemblyCandidate[] }
  | { status: 'not-found' | 'unavailable' | 'invalid-request'; message: string }

function candidateOf({ object, ancestors }: EngineeringObjectDetail) {
  return {
    ref: object.ref,
    name: object.name,
    path: ancestors.map(parent => parent.name),
    ...(object.ref.kind === 'placement' && 'businessType' in object ? { businessType: object.businessType } : {}),
  }
}

function resolved(candidates: AssemblyCandidate[], message: string): Resolution {
  if (candidates.length === 1) return { status: 'resolved', candidate: candidates[0] }
  if (candidates.length > 1) return { status: 'ambiguous', message, candidates }
  return { status: 'not-found', message: '没有匹配的工程对象。请核对名称、对象身份或线路桩号。' }
}

function sideOf(name: string) {
  const left = /左线|左洞|^zk/.test(name)
  const right = /右线|右洞|^yk/.test(name)
  if (left !== right) return left ? 'zk' : 'yk'
}

function sideOfLine(row: EngineeringObjectDetail, rows: EngineeringObjectDetail[]) {
  const namedSide = sideOf(normalizeName(row.object.name))
  if (namedSide) return namedSide
  const prefixes = new Set(rows.flatMap(({ object, ancestors }) => {
    if (object.ref.kind !== 'segment' || ancestors.at(-1)?.ref.id !== row.object.ref.id) return []
    return [normalizeName(object.name).match(/^(zk|yk)\d/)?.[1]]
  }).filter(Boolean))
  if (prefixes.size === 1) return [...prefixes][0]
}

function matchLines(rows: EngineeringObjectDetail[], text?: string) {
  const lines = rows.filter(row => row.object.ref.kind === 'line')
  if (!text) return lines
  const exact = lines.filter(({ object }) => normalizeName(object.name) === text || refText(object.ref) === text)
  if (exact.length) return exact
  if (/^(左[线洞]|右[线洞]|zk|yk)$/.test(text)) return lines.filter(row => sideOfLine(row, rows) === sideOf(text))
  return []
}

async function resolveMileage(rows: EngineeringObjectDetail[], snapshots: TunnelLineSnapshots | undefined,
  prefix: string, metres: number, lineName?: string): Promise<Resolution> {
  if (!lineName && prefix === 'k') {
    return { status: 'invalid-request', message: '请给出桩号对应的线路，或使用 ZK（左线）或 YK（右线）。' }
  }
  const lines = matchLines(rows, lineName)
    .filter(row => prefix === 'k' || sideOfLine(row, rows) === prefix)
  if (lines.length > 1) {
    return { status: 'invalid-request',
      message: '桩号对应多条线路，请指定线路名称或身份：' +
        lines.map(({ object }) => `${object.name}（${refText(object.ref)}）`).join('、') }
  }
  if (!lines.length) return { status: 'not-found', message: '未找到与该桩号及线路条件相符的工程线路。' }
  const line = lines[0].object
  const snapshot = await snapshots?.read(line.ref.id)
  if (!snapshot) return { status: 'unavailable', message: `${line.name}没有可用的线路快照。` }
  const projection = projectLinearSpans(snapshot)
  if (!projection.ok) return { status: 'unavailable', message: `${line.name}的线路布局存在冲突。` }
  const { ready, data: { hits } } = lookupChainage(projection, metres)
  if (!ready) return { status: 'unavailable', message: `${line.name}没有可用的段里程。` }
  if (!hits.length) return { status: 'not-found', message: `桩号未命中${line.name}的任何工程段。` }

  const members = new Map(rows.filter(({ object, ancestors }) =>
    object.ref.kind === 'segment' && ancestors.at(-1)?.ref.id === line.ref.id)
    .map(row => [row.object.ref.id, row]))
  const candidates: AssemblyCandidate[] = []
  for (const { tagId, mileage } of hits) {
    const member = members.get(tagId)
    if (!member || !mileage) {
      return { status: 'unavailable', message: `段 #${tagId} 的工程对象和线路快照不一致，请先核对装配目录。` }
    }
    candidates.push({ ...candidateOf(member), mileage: { start: mileage.start, end: mileage.end } })
  }
  return resolved(candidates, '该桩号位于下列工程段的重叠处，请回复一个段名或身份。区间单位为米。')
}

export async function resolveAssembly(objects: EngineeringObjects, snapshots: TunnelLineSnapshots | undefined,
  query: AssemblyQuery): Promise<Resolution> {
  const target = normalizeName(query.target)
  const lineName = query.line && normalizeName(query.line)
  const identity = target.match(/^(tunnel|line|segment|placement):\s*(\d+)$/)
  let explicitRef: EngineeringObjectRef | undefined
  if (identity) {
    const kind = identity[1] as EngineeringObjectRef['kind']
    const id = Number(identity[2])
    if (!Number.isSafeInteger(id) || id <= 0 || (query.kind && query.kind !== kind)) {
      return { status: 'invalid-request', message: '工程对象身份无效或与指定种类冲突。' }
    }
    explicitRef = { kind, id }
  }
  if (explicitRef && !lineName) {
    try {
      return { status: 'resolved', candidate: candidateOf(await objects.get(explicitRef)) }
    } catch (error) {
      if (error instanceof HttpDomainError) {
        return { status: error.status === 404 ? 'not-found' : 'unavailable', message: error.message }
      }
      throw error
    }
  }

  const rows = await objects.listObjects()
  const chainage = target.replace(/\s+/g, '').match(/^(zk|yk|k)(\d+(?:\+\d{1,3})?)$/)
  if (chainage && (!query.kind || query.kind === 'segment')) {
    const metres = parseChainageExpression(chainage[2])
    if (metres === null) return { status: 'invalid-request', message: '桩号数值无效。' }
    return resolveMileage(rows, snapshots, chainage[1], metres, lineName)
  }

  const lineIds = lineName && new Set(matchLines(rows, lineName).map(row => row.object.ref.id))
  const scope = rows.filter(({ object, ancestors }) => (!query.kind || object.ref.kind === query.kind) &&
    (!lineIds || [object, ...ancestors].some(parent => parent.ref.kind === 'line' && lineIds.has(parent.ref.id))))
  const exact = scope.filter(({ object }) => explicitRef
    ? refText(object.ref) === refText(explicitRef)
    : normalizeName(object.name) === target)
  const matches = exact.length || explicitRef || (query.kind && query.kind !== 'line') ? exact
    : matchLines(rows, target).filter(row => !lineIds || lineIds.has(row.object.ref.id))
  return resolved(matches.map(candidateOf), '多个工程对象匹配该名称，请回复一个对象身份。')
}

export function matchesCandidate(target: string, candidate: AssemblyCandidate) {
  const text = normalizeName(target)
  return text === refText(candidate.ref) || text === normalizeName(candidate.name)
}
