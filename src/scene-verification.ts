import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage } from 'node:http'
import { randomUUID } from 'node:crypto'
import { link, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { readBaseline, readSceneModel, record, VerificationError, type SceneBaseline } from './scene-baseline.js'
import { registerProtectedHandler, registerProtectedResource } from './web-resource.js'
import { readScenePresets } from './scene-presets.js'

export interface SceneVerificationConfig {
  baselineFile: string
  runsDir: string
  presetCatalogFile?: string
}

const steps = ['layout-ready', 'model-mounted', 'focus-requested', 'focus-landed'] as const
type Step = typeof steps[number] | 'failed'
type Mode = 'normal' | 'missing-model'
interface SceneEvent {
  step: Step
  at: string
  requestId?: string
  detail?: string
}
interface SavedRun {
  id: string
  createdAt: string
  mode: Mode
  baseline: SceneBaseline
  assetRoot: string
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { 'cache-control': 'no-store' } })
const fileError = (error: unknown, code: string) => (error as NodeJS.ErrnoException).code === code

function runId(value: unknown): string {
  if (typeof value !== 'string' || !uuid.test(value)) throw new VerificationError(400, '请指定有效的验证运行编号。')
  return value
}

function allowOrigin(request: IncomingMessage) {
  const origin = request.headers.origin
  const site = request.headers['sec-fetch-site']
  if (!origin && site !== 'cross-site' && site !== 'same-site') return
  if (typeof origin === 'string' && URL.canParse(origin) && site !== 'cross-site' && site !== 'same-site') {
    const url = new URL(origin)
    if (['http:', 'https:'].includes(url.protocol) && url.host === request.headers.host) return
  }
  throw new VerificationError(403, '请从当前 DSH 页面提交验证操作。')
}

async function readInput(request: IncomingMessage) {
  allowOrigin(request)
  if (request.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
    throw new VerificationError(415, '请使用 JSON 格式提交验证请求。')
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > 8192) {
      request.resume()
      throw new VerificationError(413, '验证请求内容过长，请精简事件说明。')
    }
    chunks.push(chunk)
  }
  try {
    return record(JSON.parse(Buffer.concat(chunks).toString('utf8')))
  } catch {
    throw new VerificationError(400, '验证请求的 JSON 格式错误。')
  }
}

function parseEvent(input: Record<string, unknown>): Omit<SceneEvent, 'at'> {
  const step = input.step as Step
  if (step !== 'failed' && !steps.includes(step)) throw new VerificationError(400, '未知的场景验证步骤。')
  const requestId = input.requestId
  if (requestId !== undefined && (typeof requestId !== 'string' || !requestId.trim() || requestId.length > 128)) {
    throw new VerificationError(400, '聚焦请求编号无效。')
  }
  if ((step === 'focus-requested' || step === 'focus-landed') && !requestId) {
    throw new VerificationError(400, '请提供目标视口使用的聚焦请求编号。')
  }
  const detail = input.detail
  if (detail !== undefined && (typeof detail !== 'string' || detail.length > 1024)) {
    throw new VerificationError(400, '步骤说明应为不超过 1024 字的文本。')
  }
  if (step === 'failed' && !detail?.trim()) throw new VerificationError(400, '失败记录缺少原因。')
  return { step, requestId, detail }
}

async function createRun(config: SceneVerificationConfig, { mode, presetId, presetRevision }: Record<string, unknown>) {
  if (mode !== 'normal' && mode !== 'missing-model') throw new VerificationError(400, '请选择正常验证或模型缺失验证。')
  const baseline = await readBaseline(config.baselineFile)
  const { defaultId, presets } = await readScenePresets(config.presetCatalogFile)
  const selection = presetId ?? defaultId
  if (selection !== null || presetRevision !== undefined) {
    const chosen = typeof selection === 'string' ? presets.get(selection) : undefined
    if (!chosen) throw new VerificationError(400, '找不到所选环境预设，请刷新列表。')
    if (presetRevision !== undefined && chosen.identity.revision !== presetRevision) {
      throw new VerificationError(409, '环境预设修订已变更，请刷新列表后重试。')
    }
    baseline.environmentPreset = chosen.identity
    baseline.lighting = chosen.lighting
    baseline.background = chosen.background
  }
  const id = randomUUID()
  const run: SavedRun = {
    id, mode, createdAt: new Date().toISOString(), baseline, assetRoot: dirname(resolve(config.baselineFile)),
  }
  await mkdir(config.runsDir, { recursive: true, mode: 0o700 })
  const pending = join(config.runsDir, '.pending-' + id)
  await mkdir(pending, { mode: 0o700 })
  await writeFile(join(pending, 'run.json'), JSON.stringify(run), { mode: 0o600 })
  await rename(pending, join(config.runsDir, id))
  return publicRun(run, [])
}

async function readRun(root: string, id: string): Promise<SavedRun> {
  try {
    return JSON.parse(await readFile(join(root, id, 'run.json'), 'utf8'))
  } catch (error) {
    if (fileError(error, 'ENOENT')) throw new VerificationError(404, '找不到这次验证记录，请重新选择运行。')
    throw error
  }
}

async function readEvents(dir: string) {
  const events: SceneEvent[] = []
  for (let index = 0; index < steps.length; index++) {
    try {
      events.push(JSON.parse(await readFile(join(dir, index + '.json'), 'utf8')))
    } catch (error) {
      if (fileError(error, 'ENOENT')) break
      throw error
    }
  }
  return events
}

function publicRun(run: SavedRun, events: SceneEvent[]) {
  const { file, ...model } = run.baseline.model
  const last = events.at(-1)?.step
  const status = last === 'failed' ? 'failed' : last === 'focus-landed' ? 'passed' : 'running'
  return {
    id: run.id, mode: run.mode, createdAt: run.createdAt, status,
    baseline: { ...run.baseline, model }, events,
  }
}

async function listRuns(root: string) {
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch (error) {
    if (fileError(error, 'ENOENT')) return []
    throw error
  }
  const runs = []
  for (const entry of entries) {
    if (!entry.isDirectory() || !uuid.test(entry.name)) continue
    const run = await readRun(root, entry.name)
    runs.push(publicRun(run, await readEvents(join(root, entry.name))))
  }
  return runs.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
}

async function appendEvent(root: string, input: Record<string, unknown>) {
  const id = runId(input.runId)
  const run = await readRun(root, id)
  const dir = join(root, id)
  const event = parseEvent(input)
  while (true) {
    const events = await readEvents(dir)
    const duplicate = events.find(e => e.step === event.step)
    if (duplicate?.step === event.step && duplicate.requestId === event.requestId && duplicate.detail === event.detail) {
      return publicRun(run, events)
    }
    if (events.some(e => e.step === 'failed' || e.step === 'focus-landed')) {
      throw new VerificationError(409, '本轮验证已结束，请开始新的验证。')
    }
    if (event.step !== 'failed' && steps[events.length] !== event.step) {
      throw new VerificationError(409, '回执顺序不符，请检查本次运行已完成的步骤。')
    }
    if (run.mode === 'missing-model' && event.step === 'model-mounted') {
      throw new VerificationError(409, '本轮缺少模型，无法登记模型已挂载。')
    }
    const focus = events.find(e => e.step === 'focus-requested')
    if (focus && event.requestId !== focus.requestId) {
      throw new VerificationError(409, '回执的聚焦请求编号与本次视口请求不匹配。')
    }
    const next = { ...event, at: new Date().toISOString() }
    const pending = join(dir, '.event-' + randomUUID())
    await writeFile(pending, JSON.stringify(next), { mode: 0o600, flag: 'wx' })
    try {
      // 发布到唯一序号；其他写者先落盘时，重新读取其结果再判定回执。
      await link(pending, join(dir, events.length + '.json'))
      return publicRun(run, [...events, next])
    } catch (error) {
      if (!fileError(error, 'EEXIST')) throw error
    } finally {
      await unlink(pending)
    }
  }
}

function requireConfig(config?: SceneVerificationConfig) {
  if (typeof config?.baselineFile !== 'string' || !config.baselineFile.trim() ||
      typeof config.runsDir !== 'string' || !config.runsDir.trim()) {
    throw new VerificationError(503, '请先配置场景验证基线文件和独立的运行记录目录。')
  }
  return config
}

function errorResponse(error: unknown) {
  return error instanceof VerificationError ? json({ error: error.message }, error.status)
    : json({ error: '无法读取或保存场景验证记录，请检查基线、存储目录和读写权限。' }, 500)
}

export function registerSceneVerification(ctx: Context, config?: SceneVerificationConfig) {
  const prefix = '/twin/api/scene-verification/'
  ctx.effect(() => registerProtectedResource(ctx, prefix + 'presets', async () => {
    try {
      const { defaultId, presets } = await readScenePresets(requireConfig(config).presetCatalogFile)
      return json({ defaultId, presets: [...presets.values()].map(preset => preset.identity) })
    } catch (error) {
      return errorResponse(error)
    }
  }))
  ctx.effect(() => registerProtectedResource(ctx, prefix + 'model', async request => {
    try {
      const { runsDir } = requireConfig(config)
      const id = runId(new URL(request.url).searchParams.get('runId'))
      const run = await readRun(runsDir, id)
      const missing = run.mode === 'missing-model' ? join(runsDir, id, 'missing.glb') : undefined
      const bytes = await readSceneModel(run.assetRoot, run.baseline.model, missing)
      return new Response(new Uint8Array(bytes), {
        headers: { 'content-type': 'model/gltf-binary', 'cache-control': 'no-store' },
      })
    } catch (error) {
      return errorResponse(error)
    }
  }))
  for (const endpoint of ['runs', 'events'] as const) {
    ctx.effect(() => registerProtectedHandler(ctx, prefix + endpoint, async (req, res) => {
      let result: Response
      try {
        const settings = requireConfig(config)
        if (endpoint === 'runs' && req.method === 'GET') result = json(await listRuns(settings.runsDir))
        else if (endpoint === 'runs' && req.method === 'POST') result = json(await createRun(settings, await readInput(req)), 201)
        else if (endpoint === 'events' && req.method === 'POST') result = json(await appendEvent(settings.runsDir, await readInput(req)))
        else result = json({ error: '该场景验证接口不支持此请求方法。' }, 405)
      } catch (error) {
        result = errorResponse(error)
      }
      res.writeHead(result.status, Object.fromEntries(result.headers))
      res.end(await result.text())
    }))
  }
}
