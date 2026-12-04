import { access, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { asRecord, HttpDomainError } from './domain-error.js'

export interface StorageSettings {
  databaseUrl: string
  objectStore: { endPoint: string; port: number; useSSL: boolean; accessKey: string; secretKey: string; bucket: string }
}

export interface ActiveStorageOverride {
  profileId: string
  mode: 'postgres-minio' | 'local-fallback'
  storageConfigFile: string | null
}

const runtimeOverrides = new WeakMap<object, ActiveStorageOverride>()

export function dshHomeDir(): string {
  return process.env.DSH_HOME ?? join(homedir(), '.local', 'state', 'dsh-tunnel-view')
}

export function activeStoragePointerFile(): string {
  return join(dshHomeDir(), 'active-storage-profile.json')
}

export function setActiveStorageOverride(root: object, override: ActiveStorageOverride | null): void {
  if (override) runtimeOverrides.set(root, override)
  else runtimeOverrides.delete(root)
}

export function getActiveStorageOverride(root: object | undefined): ActiveStorageOverride | undefined {
  return root ? runtimeOverrides.get(root) : undefined
}

function parseActiveOverride(raw: unknown): ActiveStorageOverride {
  const value = asRecord(raw)
  const { profileId, mode, storageConfigFile } = value
  if (typeof profileId !== 'string' || !profileId.trim()) {
    throw new HttpDomainError(503, '激活数据源指针文件损坏：缺少 profileId。')
  }
  if (mode !== 'postgres-minio' && mode !== 'local-fallback') {
    throw new HttpDomainError(503, '激活数据源指针文件损坏：mode 无效。')
  }
  if (mode === 'local-fallback') {
    return { profileId, mode, storageConfigFile: null }
  }
  if (typeof storageConfigFile !== 'string' || !isAbsolute(storageConfigFile)) {
    throw new HttpDomainError(503, '激活数据源指针文件损坏：storageConfigFile 须为绝对路径。')
  }
  return { profileId, mode, storageConfigFile }
}

export async function readPersistedActiveStorageOverride(file = activeStoragePointerFile()): Promise<ActiveStorageOverride | undefined> {
  try {
    const content = await readFile(file, 'utf8')
    return parseActiveOverride(JSON.parse(content))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

export async function writePersistedActiveStorageOverride(
  override: ActiveStorageOverride | null,
  file = activeStoragePointerFile(),
): Promise<void> {
  if (!override) {
    await rm(file, { force: true })
    return
  }
  await mkdir(dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(temp, JSON.stringify(override, null, 2) + '\n', { mode: 0o600 })
  await rename(temp, file)
}

export interface ResolveStorageFileOptions {
  root?: object
  explicitFile?: string
  /** 为 true（如 :memory: 单测）时不读取磁盘上的 active-storage-profile.json，仅识别本根作用域的运行时覆盖。 */
  ephemeral?: boolean
  /** 未激活切库插件时，是否回退查找 DSH_TUNNEL_STORAGE_CONFIG 与 ${DSH_HOME}/storage-config.json（默认 true）。 */
  fallbackToEnvAndHome?: boolean
  /** 路径校验失败时的错误文案，默认“存储配置须使用绝对路径。” */
  pathErrorMessage?: string
}

async function resolveOverrideTarget(override: ActiveStorageOverride, pathErrorMessage: string): Promise<string | undefined> {
  if (override.mode === 'local-fallback') return undefined
  const file = override.storageConfigFile
  if (!file || !isAbsolute(file)) throw new HttpDomainError(503, pathErrorMessage)
  try {
    await access(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new HttpDomainError(503, `当前激活数据源「${override.profileId}」的配置文件不存在：${file}`)
    }
    throw error
  }
  return file
}

export async function resolveEffectiveStorageConfigFile(options: ResolveStorageFileOptions): Promise<string | undefined> {
  const pathErrorMessage = options.pathErrorMessage ?? '存储配置须使用绝对路径。'
  const runtime = getActiveStorageOverride(options.root)
  if (runtime) return resolveOverrideTarget(runtime, pathErrorMessage)

  if (!options.ephemeral) {
    const persisted = await readPersistedActiveStorageOverride()
    if (persisted) return resolveOverrideTarget(persisted, pathErrorMessage)
  }

  if (options.fallbackToEnvAndHome === false) {
    return options.explicitFile
  }

  const candidates = [options.explicitFile, process.env.DSH_TUNNEL_STORAGE_CONFIG, join(dshHomeDir(), 'storage-config.json')]
  for (const candidate of candidates) {
    if (candidate === undefined) continue
    if (!isAbsolute(candidate)) throw new Error(pathErrorMessage)
    try {
      await access(candidate)
      return candidate
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  return undefined
}

export async function readStorageSettings(file: string): Promise<StorageSettings> {
  if (!isAbsolute(file)) throw new HttpDomainError(503, '存储配置须使用绝对路径。')
  const value = asRecord(JSON.parse(await readFile(file, 'utf8')))
  const objects = asRecord(value.objectStore)
  const { databaseUrl } = value
  const { endPoint, port, useSSL, accessKey, secretKey, bucket } = objects
  if (typeof databaseUrl !== 'string' || !/^postgres(?:ql)?:\/\//.test(databaseUrl) ||
      typeof endPoint !== 'string' || typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535 ||
      typeof useSSL !== 'boolean' || typeof accessKey !== 'string' || typeof secretKey !== 'string' ||
      typeof bucket !== 'string' || !bucket.trim()) throw new HttpDomainError(503, '数据库或对象库配置不完整。')
  return { databaseUrl, objectStore: { endPoint, port, useSSL, accessKey, secretKey, bucket } }
}
