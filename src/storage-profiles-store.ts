import { access, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { dirname, isAbsolute, join } from 'node:path'
import { HttpDomainError } from './domain-error.js'
import { serializeFileWrite } from './scene-config-write.js'
import {
  activeStoragePointerFile,
  dshHomeDir,
  readPersistedActiveStorageOverride,
  readStorageSettings,
  writePersistedActiveStorageOverride,
  type ActiveStorageOverride,
  type StorageSettings,
} from './storage-settings.js'
import type {
  ActiveStorageBadge,
  StorageProfileInput,
  StorageProfileMode,
  StorageProfileRole,
  StorageProfileSummary,
} from './storage-profiles-contract.js'
import {
  redactDatabaseUrl,
  redactObjectStore,
  validateProfileId,
  validateProfileInput,
} from './storage-profiles-rules.js'

export interface StoredProfileRecord {
  id: string
  name: string
  role: StorageProfileRole
  mode: StorageProfileMode
  storageConfigFile: string | null
  description: string
  revision: number
  updatedAt: string
}

interface CatalogDocument {
  schemaVersion: 1
  activeProfileId: string | null
  profiles: StoredProfileRecord[]
}

export interface StorageProfilesStoreConfig {
  /** 持久化数据源目录的 JSON 文件绝对路径，或 :memory:（测试隔离）。 */
  stateFile: string
  /** 可选：激活数据源指针文件路径（非 :memory: 模式默认 ${DSH_HOME}/active-storage-profile.json）。 */
  pointerFile?: string
  /** 可选：首次启动时预置的命名数据源列表。 */
  profiles?: StorageProfileInput[]
  /** 可选：首次启动时默认激活的数据源 ID。 */
  defaultActiveId?: string
}

export interface StorageProfilesStore {
  readonly ephemeral: boolean
  list(): Promise<{ activeProfileId: string | null; profiles: StorageProfileSummary[] }>
  getRecord(id: string): Promise<StoredProfileRecord | undefined>
  getSummary(id: string): Promise<StorageProfileSummary | undefined>
  activeBadge(): Promise<ActiveStorageBadge | null>
  activeOverride(): Promise<ActiveStorageOverride | null>
  resolveSettings(id: string): Promise<{ record: StoredProfileRecord; settings: StorageSettings }>
  create(raw: Record<string, unknown>): Promise<StorageProfileSummary>
  update(id: string, raw: Record<string, unknown>, expectRevision: number): Promise<StorageProfileSummary>
  remove(id: string, expectRevision: number): Promise<void>
  setActive(id: string | null): Promise<{ previousProfileId: string | null; override: ActiveStorageOverride | null; badge: ActiveStorageBadge | null }>
}

function nowIso(): string {
  return new Date().toISOString()
}

function parseExpectRevision(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new HttpDomainError(400, '请提供有效的 expectRevision。')
  }
  return value
}

async function inspectRecord(record: StoredProfileRecord): Promise<StorageProfileSummary> {
  if (record.mode === 'local-fallback') {
    return {
      ...record,
      databaseSummary: '本地 SQLite / JSON 文件',
      objectStoreSummary: '本地资产目录',
      configValid: true,
      configError: null,
    }
  }
  if (!record.storageConfigFile) {
    return {
      ...record,
      databaseSummary: null,
      objectStoreSummary: null,
      configValid: false,
      configError: '未配置 storageConfigFile 路径。',
    }
  }
  try {
    const settings = await readStorageSettings(record.storageConfigFile)
    return {
      ...record,
      databaseSummary: redactDatabaseUrl(settings.databaseUrl),
      objectStoreSummary: redactObjectStore(settings.objectStore),
      configValid: true,
      configError: null,
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : '无法读取存储配置文件。'
    return {
      ...record,
      databaseSummary: null,
      objectStoreSummary: null,
      configValid: false,
      configError: message,
    }
  }
}

function toOverride(record: StoredProfileRecord | undefined): ActiveStorageOverride | null {
  if (!record) return null
  return {
    profileId: record.id,
    mode: record.mode,
    storageConfigFile: record.mode === 'postgres-minio' ? record.storageConfigFile : null,
  }
}

async function toBadge(record: StoredProfileRecord | undefined): Promise<ActiveStorageBadge | null> {
  if (!record) return null
  const summary = await inspectRecord(record)
  return {
    profileId: summary.id,
    name: summary.name,
    role: summary.role,
    mode: summary.mode,
    databaseSummary: summary.databaseSummary,
    objectStoreSummary: summary.objectStoreSummary,
  }
}

async function fileExists(path: string | undefined): Promise<string | undefined> {
  if (!path || !isAbsolute(path)) return undefined
  try {
    await access(path)
    return path
  } catch {
    return undefined
  }
}

function validateCatalog(raw: unknown): CatalogDocument {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpDomainError(503, '数据源目录文件格式无效。')
  }
  const doc = raw as Record<string, unknown>
  if (doc.schemaVersion !== 1 || !Array.isArray(doc.profiles)) {
    throw new HttpDomainError(503, '数据源目录版本或字段不受支持。')
  }
  const seen = new Set<string>()
  const profiles: StoredProfileRecord[] = []
  for (const item of doc.profiles) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new HttpDomainError(503, '数据源条目损坏。')
    }
    const row = item as Record<string, unknown>
    const validated = validateProfileInput(row)
    if (seen.has(validated.id)) throw new HttpDomainError(503, `数据源目录存在重复 ID：${validated.id}`)
    seen.add(validated.id)
    const revision = typeof row.revision === 'number' && Number.isInteger(row.revision) && row.revision >= 1 ? row.revision : 1
    const updatedAt = typeof row.updatedAt === 'string' && row.updatedAt ? row.updatedAt : nowIso()
    profiles.push({
      id: validated.id,
      name: validated.name,
      role: validated.role,
      mode: validated.mode,
      storageConfigFile: validated.storageConfigFile,
      description: validated.description ?? '',
      revision,
      updatedAt,
    })
  }
  const activeProfileId = typeof doc.activeProfileId === 'string' && seen.has(doc.activeProfileId) ? doc.activeProfileId : null
  return { schemaVersion: 1, activeProfileId, profiles }
}

async function atomicWriteJson(file: string, value: unknown): Promise<void> {
  await mkdir(dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 })
  await rename(temp, file)
}

export async function openStorageProfilesStore(config: StorageProfilesStoreConfig): Promise<StorageProfilesStore> {
  const ephemeral = config.stateFile === ':memory:'
  if (!ephemeral && !isAbsolute(config.stateFile)) {
    throw new Error('storage-profiles.stateFile 必须是绝对路径或 :memory:。')
  }
  const pointerFile = ephemeral ? undefined : (config.pointerFile ?? activeStoragePointerFile())
  const queueKey = ephemeral ? ':memory:#storage-profiles#' + randomUUID() : config.stateFile

  let memoryDoc: CatalogDocument | null = null

  async function buildSeedCatalog(): Promise<CatalogDocument> {
    const timestamp = nowIso()
    const profiles: StoredProfileRecord[] = []
    const seen = new Set<string>()
    for (const seed of config.profiles ?? []) {
      const validated = validateProfileInput(seed as unknown as Record<string, unknown>)
      if (seen.has(validated.id)) throw new HttpDomainError(400, `预置数据源 ID 重复：${validated.id}`)
      seen.add(validated.id)
      profiles.push({
        id: validated.id,
        name: validated.name,
        role: validated.role,
        mode: validated.mode,
        storageConfigFile: validated.storageConfigFile,
        description: validated.description ?? '',
        revision: 1,
        updatedAt: timestamp,
      })
    }
    if (!profiles.length && !ephemeral) {
      const discovered = await fileExists(process.env.DSH_TUNNEL_STORAGE_CONFIG)
        ?? await fileExists(join(dshHomeDir(), 'storage-config.json'))
      if (discovered) {
        profiles.push({
          id: 'default-pg',
          name: '默认外部库',
          role: 'local',
          mode: 'postgres-minio',
          storageConfigFile: discovered,
          description: '首次装配自动发现的现有存储配置。',
          revision: 1,
          updatedAt: timestamp,
        })
      }
      profiles.push({
        id: 'local-fallback',
        name: '本地内置文件/SQLite',
        role: 'local',
        mode: 'local-fallback',
        storageConfigFile: null,
        description: '各插件使用本地 SQLite 与 JSON 文件，无需 PostgreSQL 和对象库。',
        revision: 1,
        updatedAt: timestamp,
      })
    }
    const persisted = pointerFile ? await readPersistedActiveStorageOverride(pointerFile).catch(() => undefined) : undefined
    let activeProfileId: string | null = null
    if (persisted && profiles.some(p => p.id === persisted.profileId)) {
      activeProfileId = persisted.profileId
    } else if (config.defaultActiveId && profiles.some(p => p.id === config.defaultActiveId)) {
      activeProfileId = config.defaultActiveId
    }
    return { schemaVersion: 1, activeProfileId, profiles }
  }

  async function readDoc(): Promise<CatalogDocument> {
    if (ephemeral) {
      if (!memoryDoc) memoryDoc = await buildSeedCatalog()
      return structuredClone(memoryDoc)
    }
    try {
      const text = await readFile(config.stateFile, 'utf8')
      return validateCatalog(JSON.parse(text))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      const initial = await buildSeedCatalog()
      await atomicWriteJson(config.stateFile, initial)
      return initial
    }
  }

  async function writeDoc(doc: CatalogDocument): Promise<void> {
    if (ephemeral) {
      memoryDoc = structuredClone(doc)
      return
    }
    await atomicWriteJson(config.stateFile, doc)
  }

  // 初始化目录并确保指针与激活源一致（不自动覆盖已有独立配置，除非显式切库或存在预置）。
  await serializeFileWrite(queueKey, async () => {
    const doc = await readDoc()
    if (ephemeral) memoryDoc = doc
    if (pointerFile && doc.activeProfileId) {
      const existingPointer = await readPersistedActiveStorageOverride(pointerFile).catch(() => undefined)
      if (!existingPointer) {
        const active = doc.profiles.find(p => p.id === doc.activeProfileId)
        if (active && config.defaultActiveId) {
          await writePersistedActiveStorageOverride(toOverride(active), pointerFile)
        }
      }
    }
  })

  const getRecord = async (id: string) => {
    const doc = await readDoc()
    return doc.profiles.find(p => p.id === id)
  }

  return {
    ephemeral,
    async list() {
      const doc = await readDoc()
      const profiles = await Promise.all(doc.profiles.map(inspectRecord))
      return { activeProfileId: doc.activeProfileId, profiles }
    },
    getRecord,
    async getSummary(id) {
      const record = await getRecord(id)
      return record ? inspectRecord(record) : undefined
    },
    async activeBadge() {
      const doc = await readDoc()
      const active = doc.activeProfileId ? doc.profiles.find(p => p.id === doc.activeProfileId) : undefined
      return toBadge(active)
    },
    async activeOverride() {
      const doc = await readDoc()
      const active = doc.activeProfileId ? doc.profiles.find(p => p.id === doc.activeProfileId) : undefined
      return toOverride(active)
    },
    async resolveSettings(id) {
      const record = await getRecord(id)
      if (!record) throw new HttpDomainError(404, `找不到数据源「${id}」。`)
      if (record.mode !== 'postgres-minio' || !record.storageConfigFile) {
        throw new HttpDomainError(400, `数据源「${record.name}」为本地回退模式，不支持 PostgreSQL / 对象库直连校验或同步。`)
      }
      const settings = await readStorageSettings(record.storageConfigFile)
      return { record, settings }
    },
    create(raw) {
      return serializeFileWrite(queueKey, async () => {
        const input = validateProfileInput(raw)
        const doc = await readDoc()
        if (doc.profiles.some(p => p.id === input.id)) {
          throw new HttpDomainError(409, `数据源 ID「${input.id}」已存在。`)
        }
        const record: StoredProfileRecord = {
          id: input.id,
          name: input.name,
          role: input.role,
          mode: input.mode,
          storageConfigFile: input.storageConfigFile,
          description: input.description ?? '',
          revision: 1,
          updatedAt: nowIso(),
        }
        doc.profiles.push(record)
        await writeDoc(doc)
        return inspectRecord(record)
      })
    },
    update(id, raw, expectRevision) {
      return serializeFileWrite(queueKey, async () => {
        const targetId = validateProfileId(id)
        const revision = parseExpectRevision(expectRevision)
        const input = validateProfileInput(raw, targetId)
        const doc = await readDoc()
        const index = doc.profiles.findIndex(p => p.id === targetId)
        if (index < 0) throw new HttpDomainError(404, `找不到数据源「${targetId}」。`)
        const current = doc.profiles[index]
        if (current.revision !== revision) {
          throw new HttpDomainError(409, `数据源「${targetId}」已被修改（当前修订 ${current.revision}），请刷新后再提交。`)
        }
        const updated: StoredProfileRecord = {
          id: targetId,
          name: input.name,
          role: input.role,
          mode: input.mode,
          storageConfigFile: input.storageConfigFile,
          description: input.description ?? '',
          revision: current.revision + 1,
          updatedAt: nowIso(),
        }
        doc.profiles[index] = updated
        await writeDoc(doc)
        if (pointerFile && doc.activeProfileId === targetId) {
          await writePersistedActiveStorageOverride(toOverride(updated), pointerFile)
        }
        return inspectRecord(updated)
      })
    },
    remove(id, expectRevision) {
      return serializeFileWrite(queueKey, async () => {
        const targetId = validateProfileId(id)
        const revision = parseExpectRevision(expectRevision)
        const doc = await readDoc()
        const index = doc.profiles.findIndex(p => p.id === targetId)
        if (index < 0) throw new HttpDomainError(404, `找不到数据源「${targetId}」。`)
        if (doc.activeProfileId === targetId) {
          throw new HttpDomainError(409, `数据源「${targetId}」为当前激活源，请先切换到其他数据源后再删除。`)
        }
        const current = doc.profiles[index]
        if (current.revision !== revision) {
          throw new HttpDomainError(409, `数据源「${targetId}」修订已变更（当前修订 ${current.revision}），请刷新后再删除。`)
        }
        doc.profiles.splice(index, 1)
        await writeDoc(doc)
      })
    },
    setActive(id) {
      return serializeFileWrite(queueKey, async () => {
        const doc = await readDoc()
        const previousProfileId = doc.activeProfileId
        const nextRecord = id === null ? undefined : doc.profiles.find(p => p.id === id)
        if (id !== null && !nextRecord) throw new HttpDomainError(404, `找不到数据源「${id}」。`)
        doc.activeProfileId = id
        await writeDoc(doc)
        const override = toOverride(nextRecord)
        if (pointerFile) {
          await writePersistedActiveStorageOverride(override, pointerFile)
        }
        return { previousProfileId, override, badge: await toBadge(nextRecord) }
      })
    },
  }
}
