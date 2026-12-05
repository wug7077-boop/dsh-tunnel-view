import type { IncomingMessage, ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { readFile } from 'node:fs/promises'
import type { Context } from '@deepseek-ai/cordis'
import { registerAdminPages } from './admin-pages.js'
import { asRecord, HttpDomainError } from './domain-error.js'
import {
  dictionariesPath, dictionariesService, type DictionaryCategory, type DictionaryItem, type DictionariesService,
} from './dictionaries-contract.js'
import { openDictionaryStore, type DictionaryStore } from './dictionaries-store.js'
import { resolveEffectiveStorageConfigFile } from './storage-settings.js'
import { readInput, registerProtectedHandler } from './web-resource.js'

export const name = 'dsh-tunnel-dictionaries'
export const inject = ['webServer']

export interface Config {
  /** 本地 JSON 数据文件，默认落在 DSH_HOME 的 data 目录；测试可用 :memory:。 */
  stateFile?: string
  /** 指向含 databaseUrl 的存储配置时改用 PostgreSQL 独立表。 */
  storageConfigFile?: string
}

const categoryCodePattern = /^[a-z][a-z0-9_]{0,63}$/
const itemKeyPattern = /^[a-z0-9][a-z0-9_-]{0,63}$/

function fail(status: number, message: string): never {
  throw new HttpDomainError(status, message)
}

function text(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string') return fail(400, field + '须为文本。')
  const trimmed = value.trim()
  if (!trimmed) return fail(400, field + '不能为空。')
  if (trimmed.length > max) return fail(400, field + '不能超过 ' + max + ' 个字符。')
  return trimmed
}

function optionalText(value: unknown, field: string, max: number): string {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') return fail(400, field + '须为文本。')
  const trimmed = value.trim()
  if (trimmed.length > max) return fail(400, field + '不能超过 ' + max + ' 个字符。')
  return trimmed
}

function revisionOf(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return fail(400, '修订号无效。')
  return value
}

function integerOf(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) return fail(400, field + '须为整数。')
  return value
}

function booleanOf(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') return fail(400, field + '须为布尔值。')
  return value
}

function idOf(value: string): number {
  const id = /^\d+$/.test(value) ? Number(value) : NaN
  return Number.isSafeInteger(id) && id > 0 ? id : fail(404, '数据字典接口不存在。')
}

function categoryInput(input: Record<string, unknown>) {
  if (typeof input.code !== 'string' || !categoryCodePattern.test(input.code)) {
    fail(400, '类别编码须以小写字母开头，仅含小写字母、数字和下划线，最长 64 位。')
  }
  return { code: input.code, name: text(input.name, '类别名称', 80), remark: optionalText(input.remark, '备注', 500) }
}

function itemInput(input: Record<string, unknown>) {
  if (typeof input.key !== 'string' || !itemKeyPattern.test(input.key)) {
    fail(400, '条目键须以小写字母或数字开头，仅含小写字母、数字、下划线和连字符，最长 64 位。')
  }
  return {
    key: input.key, label: text(input.label, '条目名称', 80),
    sortOrder: input.sortOrder === undefined ? 0 : integerOf(input.sortOrder, '排序'),
    enabled: input.enabled === undefined ? true : booleanOf(input.enabled, '启用状态'),
  }
}

async function request(
  store: DictionaryStore, path: string, method: string, query: URLSearchParams, input: Record<string, unknown>,
): Promise<DictionaryCategory | DictionaryCategory[] | DictionaryItem | DictionaryItem[] | void> {
  const parts = path.split('/').filter(Boolean)
  if (!parts.length) {
    if (method === 'GET') return store.categories()
    if (method === 'POST') return store.createCategory(categoryInput(input))
    return fail(405, '字典类别目录不支持该操作。')
  }
  if (parts.length === 1) {
    const id = idOf(parts[0])
    if (method === 'PUT') {
      return store.updateCategory(id, {
        name: text(input.name, '类别名称', 80), remark: optionalText(input.remark, '备注', 500),
        expectRevision: revisionOf(input.expectRevision),
      })
    }
    if (method === 'DELETE') return store.deleteCategory(id, revisionOf(input.expectRevision))
    return fail(405, '字典类别不支持该操作。')
  }
  if (parts.length === 2 && parts[1] === 'items') {
    if (method === 'GET') return store.items(parts[0], query.get('enabledOnly') === 'true')
    if (method === 'POST') return store.createItem(parts[0], itemInput(input))
    return fail(405, '字典条目目录不支持该操作。')
  }
  if (parts.length === 3 && parts[1] === 'items') {
    const code = parts[0]
    const id = idOf(parts[2])
    if (method === 'PUT') {
      return store.updateItem(code, id, {
        label: text(input.label, '条目名称', 80),
        sortOrder: integerOf(input.sortOrder, '排序'),
        enabled: booleanOf(input.enabled, '启用状态'),
        expectRevision: revisionOf(input.expectRevision),
      })
    }
    if (method === 'DELETE') return store.deleteItem(code, id, revisionOf(input.expectRevision))
    return fail(405, '字典条目不支持该操作。')
  }
  return fail(404, '数据字典接口不存在。')
}

async function databaseUrlOf(file: string): Promise<string> {
  if (!isAbsolute(file)) return fail(503, '数据字典的存储配置须使用绝对路径。')
  let value: unknown
  try {
    value = JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return fail(503, '无法读取数据字典的存储配置。')
  }
  const { databaseUrl } = asRecord(value)
  if (typeof databaseUrl !== 'string' || !/^postgres(?:ql)?:\/\//.test(databaseUrl)) {
    return fail(503, '数据字典的数据库配置不完整。')
  }
  return databaseUrl
}

export async function registerDictionaries(ctx: Context, config: { stateFile: string; storageConfigFile?: string }):
Promise<DictionariesService> {
  const storageFile = await resolveEffectiveStorageConfigFile({
    root: ctx.root,
    explicitFile: config.storageConfigFile,
    ephemeral: config.stateFile === ':memory:',
    fallbackToEnvAndHome: false,
    pathErrorMessage: '数据字典的存储配置须使用绝对路径。',
  })
  const connectionString = storageFile ? await databaseUrlOf(storageFile) : undefined
  const store = openDictionaryStore(config.stateFile, connectionString)
  const lifetime = new AbortController()
  ctx.effect(() => () => {
    lifetime.abort()
    void store.close()
  })
  await store.init()
  const listeners = new Set<() => void>()
  ctx.effect(() => () => listeners.clear())
  const notify = () => {
    for (const listener of [...listeners]) {
      try { listener() } catch { /* 订阅方不能改变已提交的结果。 */ }
    }
  }
  ctx.effect(() => registerProtectedHandler(ctx, dictionariesPath, async (req: IncomingMessage, res: ServerResponse) => {
    const json = (status: number, message: string, data?: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ code: status < 300 ? 0 : status, data: data ?? null, message }))
    }
    try {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const path = url.pathname.slice(dictionariesPath.length).replace(/\/$/, '')
      const method = req.method ?? 'GET'
      if (!['GET', 'POST', 'PUT', 'DELETE'].includes(method)) return json(405, '数据字典接口不支持该操作。')
      const input = method === 'GET' ? {} : await readInput(req, 64 * 1024)
      const data = await request(store, path, method, url.searchParams, input)
      if (method !== 'GET') notify()
      json(200, 'ok', data)
    } catch (error) {
      if (res.headersSent) { res.end(); return }
      if (error instanceof HttpDomainError) return json(error.status, error.message)
      json(500, '无法完成数据字典操作，请检查数据目录及其访问权限。')
    }
  }, 'prefix'))
  return {
    signal: lifetime.signal,
    listCategories: () => store.categories(),
    listItems: (code, options) => store.items(code, options?.enabledOnly === true,
      options?.timeoutMs !== undefined || options?.signal ? {
        timeoutMs: options.timeoutMs,
        signal: options.signal ? AbortSignal.any([lifetime.signal, options.signal]) : lifetime.signal,
      } : undefined),
    listPlacementObjectTypes: options => store.placementObjectTypes(options?.enabledOnly !== false),
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}

/** 可选装配的数据字典插件：独立存储词表，供装配管理与物理工作台读取。 */
export async function apply(ctx: Context, config?: Config): Promise<void> {
  if (ctx.get(dictionariesService, false)) throw new Error('数据字典插件已在当前作用域装配，请勿重复挂载。')
  const home = process.env.DSH_HOME ?? join(homedir(), '.local', 'state', 'dsh-tunnel-view')
  const stateFile = config?.stateFile ?? join(home, 'data', 'dictionaries.json')
  const service = await registerDictionaries(ctx, { stateFile, storageConfigFile: config?.storageConfigFile })
  ctx.provide(dictionariesService, service)
  await registerAdminPages(ctx, 'dictionaries')
}
