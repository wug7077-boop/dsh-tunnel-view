export const storageProfilesService = 'tunnelStorageProfiles'
export const storageProfilesApiPrefix = '/twin/api/storage-profiles'
export const storageProfilesConfigModuleUrl = '/twin/storage-profiles/assets/config-panel.js'

export type StorageProfileRole = 'local' | 'remote'
export type StorageProfileMode = 'postgres-minio' | 'local-fallback'
export type StorageSyncScope = 'all' | 'database' | 'objects'

export interface StorageProfileInput {
  id: string
  name: string
  role: StorageProfileRole
  mode: StorageProfileMode
  /** 仓库外 storage-config.*.json 的绝对路径；local-fallback 模式为 null。 */
  storageConfigFile: string | null
  description?: string
}

export interface StorageProfileSummary {
  id: string
  name: string
  role: StorageProfileRole
  mode: StorageProfileMode
  storageConfigFile: string | null
  description: string
  /** 脱敏后的 PostgreSQL 摘要（不含用户名与密码）。 */
  databaseSummary: string | null
  /** 脱敏后的对象库摘要（不含 accessKey 与 secretKey）。 */
  objectStoreSummary: string | null
  configValid: boolean
  configError: string | null
  revision: number
  updatedAt: string
}

export interface ActiveStorageBadge {
  profileId: string
  name: string
  role: StorageProfileRole
  mode: StorageProfileMode
  databaseSummary: string | null
  objectStoreSummary: string | null
}

export interface StorageTableSummary {
  name: string
  rows: number
  maxRevision: number | null
  digest: string | null
}

export interface StorageHealthReport {
  profileId: string
  mode: StorageProfileMode
  ok: boolean
  checkedAt: string
  postgres: {
    ok: boolean
    latencyMs: number
    summary: string | null
    schemaExists: boolean
    tables: StorageTableSummary[]
    error: string | null
  }
  objectStore: {
    ok: boolean
    latencyMs: number
    summary: string | null
    bucketExists: boolean
    objectCount: number
    totalBytes: number
    error: string | null
  }
}

export interface StorageTableDiffEntry {
  name: string
  status: 'matched' | 'source-only' | 'target-only' | 'differs'
  sourceRows: number | null
  targetRows: number | null
  sourceMaxRevision: number | null
  targetMaxRevision: number | null
  sourceDigest: string | null
  targetDigest: string | null
}

export interface StorageObjectDiffEntry {
  key: string
  sourceSize: number | null
  targetSize: number | null
  sourceEtag?: string | null
  targetEtag?: string | null
  sourceSha256?: string | null
  targetSha256?: string | null
}

export interface StorageDiffReport {
  sourceId: string
  targetId: string
  direction: string
  comparedAt: string
  inSync: boolean
  database: {
    inSync: boolean
    sourceOnlyTables: string[]
    targetOnlyTables: string[]
    differingTables: string[]
    matchedTables: string[]
    tables: StorageTableDiffEntry[]
  }
  objectStore: {
    inSync: boolean
    verifySha256: boolean
    sourceCount: number
    targetCount: number
    sourceBytes: number
    targetBytes: number
    matchedCount: number
    sourceOnly: StorageObjectDiffEntry[]
    targetOnly: StorageObjectDiffEntry[]
    differing: StorageObjectDiffEntry[]
  }
}

export interface StorageSyncRequest {
  sourceId: string
  targetId: string
  scope: StorageSyncScope
  deleteExtraObjects?: boolean
  verifySha256?: boolean
  /** 写入 role=remote 的目标库时必须传入与 targetId 一致的确认值。 */
  confirmTargetId?: string
}

export interface StorageSyncReport {
  sourceId: string
  targetId: string
  direction: string
  scope: StorageSyncScope
  startedAt: string
  finishedAt: string
  database: {
    tablesCreated: string[]
    tablesSynced: string[]
    rowsSynced: number
  } | null
  objectStore: {
    copied: number
    skipped: number
    deleted: number
    bytesCopied: number
    verifiedSha256: boolean
  } | null
  reloadedPlugins: string[]
}

export interface StorageSwitchResult {
  activeProfileId: string
  previousProfileId: string | null
  badge: ActiveStorageBadge
  health: StorageHealthReport
  reloadedPlugins: string[]
}

export interface StorageProfilesOverview {
  activeProfileId: string | null
  badge: ActiveStorageBadge | null
  profiles: StorageProfileSummary[]
  operation: { kind: 'switch' | 'sync'; detail: string } | null
}

export interface StorageProfilesService {
  overview(): Promise<StorageProfilesOverview>
  activeBadge(): Promise<ActiveStorageBadge | null>
  verify(profileId: string): Promise<StorageHealthReport>
  switchTo(profileId: string, options?: { confirmRemote?: boolean }): Promise<StorageSwitchResult>
  compare(sourceId: string, targetId: string, options?: { verifySha256?: boolean }): Promise<StorageDiffReport>
  sync(request: StorageSyncRequest): Promise<StorageSyncReport>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    tunnelStorageProfiles: StorageProfilesService
  }
}
