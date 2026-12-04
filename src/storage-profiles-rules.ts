import { HttpDomainError } from './domain-error.js'
import type {
  StorageDiffReport,
  StorageObjectDiffEntry,
  StorageProfileInput,
  StorageProfileMode,
  StorageProfileRole,
  StorageSyncScope,
  StorageTableDiffEntry,
  StorageTableSummary,
} from './storage-profiles-contract.js'

const profileIdPattern = /^[a-z0-9][a-z0-9_-]{0,63}$/

export function validateProfileId(value: unknown): string {
  if (typeof value !== 'string' || !profileIdPattern.test(value.trim())) {
    throw new HttpDomainError(400, '数据源 ID 须由小写字母或数字开头，长度 1～64，仅含小写字母、数字、- 和 _。')
  }
  return value.trim()
}

export function validateProfileName(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 100) {
    throw new HttpDomainError(400, '数据源名称不能为空且不超过 100 个字符。')
  }
  return value.trim()
}

export function validateProfileRole(value: unknown): StorageProfileRole {
  if (value !== 'local' && value !== 'remote') {
    throw new HttpDomainError(400, '数据源角色仅支持 local（本地库）或 remote（远程库）。')
  }
  return value
}

export function validateProfileMode(value: unknown): StorageProfileMode {
  if (value !== 'postgres-minio' && value !== 'local-fallback') {
    throw new HttpDomainError(400, '存储模式仅支持 postgres-minio 或 local-fallback。')
  }
  return value
}

export function validateSyncScope(value: unknown): StorageSyncScope {
  if (value === undefined) return 'all'
  if (value !== 'all' && value !== 'database' && value !== 'objects') {
    throw new HttpDomainError(400, '同步范围仅支持 all、database 或 objects。')
  }
  return value
}

export function validateStorageConfigPath(mode: StorageProfileMode, value: unknown): string | null {
  if (mode === 'local-fallback') {
    if (value !== undefined && value !== null && value !== '') {
      throw new HttpDomainError(400, 'local-fallback 模式不应填写外部存储配置文件路径。')
    }
    return null
  }
  if (typeof value !== 'string' || !value.trim()) {
    throw new HttpDomainError(400, 'postgres-minio 模式必须指定仓库外 storage-config.*.json 的绝对路径。')
  }
  const normalized = value.trim()
  const isAbsoluteUnix = normalized.startsWith('/')
  const isAbsoluteWin = /^[a-zA-Z]:[\\/]/.test(normalized)
  if (!isAbsoluteUnix && !isAbsoluteWin) {
    throw new HttpDomainError(400, '存储配置文件路径必须是绝对路径。')
  }
  if (normalized.length > 512) {
    throw new HttpDomainError(400, '存储配置文件路径过长。')
  }
  return normalized
}

export function validateDescription(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw new HttpDomainError(400, '说明必须为文本。')
  const trimmed = value.trim()
  if (trimmed.length > 300) throw new HttpDomainError(400, '说明不能超过 300 个字符。')
  return trimmed
}

export function validateProfileInput(raw: Record<string, unknown>, fixedId?: string): StorageProfileInput {
  const id = fixedId !== undefined ? validateProfileId(fixedId) : validateProfileId(raw.id)
  const name = validateProfileName(raw.name)
  const role = validateProfileRole(raw.role)
  const mode = validateProfileMode(raw.mode ?? 'postgres-minio')
  const storageConfigFile = validateStorageConfigPath(mode, raw.storageConfigFile)
  const description = validateDescription(raw.description)
  return { id, name, role, mode, storageConfigFile, description }
}

/** 仅提取主机、端口和库名，彻底剥离用户名、密码和查询参数。 */
export function redactDatabaseUrl(databaseUrl: string): string {
  try {
    const parsed = new URL(databaseUrl)
    const host = parsed.hostname || 'unknown-host'
    const port = parsed.port || '5432'
    const db = parsed.pathname.replace(/^\/+/, '') || 'postgres'
    return `${host}:${port}/${db}`
  } catch {
    return '[无效连接串]'
  }
}

/** 仅提取对象库端点、端口、桶名与 SSL 标记，不暴露任何访问密钥。 */
export function redactObjectStore(objectStore: { endPoint: string; port: number; useSSL: boolean; bucket: string }): string {
  const scheme = objectStore.useSSL ? 'https' : 'http'
  return `${scheme}://${objectStore.endPoint}:${objectStore.port}/${objectStore.bucket}`
}

export interface TableForeignKeyEdge {
  /** 子表（引用方） */
  child: string
  /** 父表（被引用方） */
  parent: string
}

/**
 * 按外键依赖对表做拓扑排序，返回「父表在前、子表在后」的插入顺序。
 * 同一层级按字母序稳定排列；存在外键环路时抛出错误。
 */
export function topologicalSortTables(tables: readonly string[], edges: readonly TableForeignKeyEdge[]): string[] {
  const unique = [...new Set(tables)].sort((a, b) => a.localeCompare(b))
  const known = new Set(unique)
  const inDegree = new Map<string, number>(unique.map(t => [t, 0]))
  const children = new Map<string, Set<string>>(unique.map(t => [t, new Set()]))

  for (const { child, parent } of edges) {
    if (!known.has(child) || !known.has(parent) || child === parent) continue
    const set = children.get(parent)!
    if (!set.has(child)) {
      set.add(child)
      inDegree.set(child, (inDegree.get(child) ?? 0) + 1)
    }
  }

  const ready = unique.filter(t => inDegree.get(t) === 0)
  const ordered: string[] = []
  while (ready.length) {
    ready.sort((a, b) => a.localeCompare(b))
    const next = ready.shift()!
    ordered.push(next)
    for (const child of children.get(next) ?? []) {
      const remaining = (inDegree.get(child) ?? 0) - 1
      inDegree.set(child, remaining)
      if (remaining === 0) ready.push(child)
    }
  }

  if (ordered.length !== unique.length) {
    const cycle = unique.filter(t => !ordered.includes(t))
    throw new HttpDomainError(409, `数据库表存在循环外键依赖，无法确定同步顺序：${cycle.join('、')}。`)
  }
  return ordered
}

export interface ObjectRecord {
  key: string
  size: number
  etag?: string | null
  sha256?: string | null
  /** 标准化内容 MD5（单段 ETag 或从对象元数据/内容摘要核验得到），用于消除多段上传 ETag 差异 */
  contentMd5?: string | null
  /** 同步写入时记录的源对象 ETag（x-amz-meta-dtv-source-etag） */
  sourceEtag?: string | null
}

export function isMultipartEtag(etag: string | null | undefined): boolean {
  return Boolean(etag && /-\d+$/.test(etag))
}

export function isPlainMd5Etag(etag: string | null | undefined): boolean {
  return Boolean(etag && /^[a-f0-9]{32}$/i.test(etag))
}

export function areObjectsEquivalent(
  a: ObjectRecord,
  b: ObjectRecord,
  verifySha256: boolean,
  requireEtag = false,
): boolean {
  if (a.size !== b.size) return false
  if (verifySha256) return Boolean(a.sha256 && b.sha256 && a.sha256 === b.sha256)
  if (!a.etag || !b.etag) return !requireEtag
  if (a.etag === b.etag) return true
  if (a.contentMd5 && b.contentMd5) return a.contentMd5.toLowerCase() === b.contentMd5.toLowerCase()
  if ((a.sourceEtag && a.sourceEtag === b.etag) || (b.sourceEtag && b.sourceEtag === a.etag)) return true
  return false
}

export function describeSyncDirection(
  source: { id: string; name: string; role: StorageProfileRole },
  target: { id: string; name: string; role: StorageProfileRole },
): string {
  const arrow = `${source.name} (${source.id}) → ${target.name} (${target.id})`
  if (source.role === 'remote' && target.role === 'local') return `远程拉取到本地 · ${arrow}`
  if (source.role === 'local' && target.role === 'remote') return `本地上传到远程 · ${arrow}`
  return `同级同步 · ${arrow}`
}

export function compareInventories(
  source: { id: string; name: string; role: StorageProfileRole },
  target: { id: string; name: string; role: StorageProfileRole },
  sourceTables: readonly StorageTableSummary[],
  targetTables: readonly StorageTableSummary[],
  sourceObjects: readonly ObjectRecord[],
  targetObjects: readonly ObjectRecord[],
  verifySha256: boolean,
  comparedAt = new Date().toISOString(),
): StorageDiffReport {
  const srcTableMap = new Map(sourceTables.map(t => [t.name, t]))
  const dstTableMap = new Map(targetTables.map(t => [t.name, t]))
  const allTableNames = [...new Set([...srcTableMap.keys(), ...dstTableMap.keys()])].sort((a, b) => a.localeCompare(b))

  const sourceOnlyTables: string[] = []
  const targetOnlyTables: string[] = []
  const differingTables: string[] = []
  const matchedTables: string[] = []
  const tables: StorageTableDiffEntry[] = []

  for (const name of allTableNames) {
    const s = srcTableMap.get(name)
    const d = dstTableMap.get(name)
    if (s && !d) {
      sourceOnlyTables.push(name)
      tables.push({
        name, status: 'source-only', sourceRows: s.rows, targetRows: null,
        sourceMaxRevision: s.maxRevision, targetMaxRevision: null,
        sourceDigest: s.digest, targetDigest: null,
      })
    } else if (!s && d) {
      targetOnlyTables.push(name)
      tables.push({
        name, status: 'target-only', sourceRows: null, targetRows: d.rows,
        sourceMaxRevision: null, targetMaxRevision: d.maxRevision,
        sourceDigest: null, targetDigest: d.digest,
      })
    } else if (s && d) {
      const same = s.rows === d.rows &&
        s.maxRevision === d.maxRevision &&
        (s.digest === null || d.digest === null || s.digest === d.digest)
      if (same) matchedTables.push(name)
      else differingTables.push(name)
      tables.push({
        name, status: same ? 'matched' : 'differs',
        sourceRows: s.rows, targetRows: d.rows,
        sourceMaxRevision: s.maxRevision, targetMaxRevision: d.maxRevision,
        sourceDigest: s.digest, targetDigest: d.digest,
      })
    }
  }

  const srcObjMap = new Map(sourceObjects.map(o => [o.key, o]))
  const dstObjMap = new Map(targetObjects.map(o => [o.key, o]))
  const allKeys = [...new Set([...srcObjMap.keys(), ...dstObjMap.keys()])].sort((a, b) => a.localeCompare(b))

  const sourceOnly: StorageObjectDiffEntry[] = []
  const targetOnly: StorageObjectDiffEntry[] = []
  const differing: StorageObjectDiffEntry[] = []
  let matchedCount = 0

  for (const key of allKeys) {
    const s = srcObjMap.get(key)
    const d = dstObjMap.get(key)
    if (s && !d) {
      sourceOnly.push({
        key, sourceSize: s.size, targetSize: null,
        sourceEtag: s.etag ?? null, targetEtag: null,
        sourceSha256: s.sha256 ?? null, targetSha256: null,
      })
    } else if (!s && d) {
      targetOnly.push({
        key, sourceSize: null, targetSize: d.size,
        sourceEtag: null, targetEtag: d.etag ?? null,
        sourceSha256: null, targetSha256: d.sha256 ?? null,
      })
    } else if (s && d) {
      const same = areObjectsEquivalent(s, d, verifySha256, false)
      if (same) {
        matchedCount++
      } else {
        differing.push({
          key, sourceSize: s.size, targetSize: d.size,
          sourceEtag: s.etag ?? null, targetEtag: d.etag ?? null,
          sourceSha256: s.sha256 ?? null, targetSha256: d.sha256 ?? null,
        })
      }
    }
  }

  const databaseInSync = sourceOnlyTables.length === 0 && targetOnlyTables.length === 0 && differingTables.length === 0
  const objectsInSync = sourceOnly.length === 0 && targetOnly.length === 0 && differing.length === 0

  return {
    sourceId: source.id,
    targetId: target.id,
    direction: describeSyncDirection(source, target),
    comparedAt,
    inSync: databaseInSync && objectsInSync,
    database: {
      inSync: databaseInSync,
      sourceOnlyTables,
      targetOnlyTables,
      differingTables,
      matchedTables,
      tables,
    },
    objectStore: {
      inSync: objectsInSync,
      verifySha256,
      sourceCount: sourceObjects.length,
      targetCount: targetObjects.length,
      sourceBytes: sourceObjects.reduce((sum, o) => sum + o.size, 0),
      targetBytes: targetObjects.reduce((sum, o) => sum + o.size, 0),
      matchedCount,
      sourceOnly,
      targetOnly,
      differing,
    },
  }
}
