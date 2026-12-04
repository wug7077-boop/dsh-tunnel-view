import type { Context } from '@deepseek-ai/cordis'
import { randomUUID } from 'node:crypto'
import { link, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { readBaseline, readSceneModel, record, snapshotEnvironmentOverride, VerificationError, type SceneBaseline, type ScenePreset } from './scene-baseline.js'
import { readInput, registerProtectedHandler, registerProtectedResource } from './web-resource.js'
import { readScenePresets } from './scene-presets.js'
import { environmentService, type SceneEnvironmentService } from './scene-environment-contract.js'
import { stageCatalogService, stageSelection, type SceneStageCatalogReader } from './scene-stage-catalog.js'

export interface SceneVerificationConfig {
  baselineFile: string
  runsDir: string
  presetCatalogFile?: string
  environmentOverride?: Record<string, unknown>
}

const steps = ['layout-ready', 'model-mounted', 'focus-requested', 'focus-landed'] as const
type Step = typeof steps[number] | 'failed' | 'cancelled'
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
  environmentView?: SceneBaseline['environmentView']
  environmentOverride?: Record<string, unknown>
}
interface EnvironmentReceipt {
  id: string
  at: string
  preset: ScenePreset | null
  lighting?: SceneBaseline['lighting']
  background?: SceneBaseline['background']
  shadow?: SceneBaseline['shadow']
  fog?: SceneBaseline['fog']
  sky?: SceneBaseline['sky']
  vignette?: SceneBaseline['vignette']
  ambience?: SceneBaseline['ambience']
  cloud?: SceneBaseline['cloud']
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const viewOf = (zone: unknown, theme: unknown) => ({
  zone: zone === 'detail' ? 'detail' : 'overview',
  theme: theme === 'dark' ? 'dark' : 'light',
}) as const
const json = (value: unknown, status = 200) => Response.json(value, { status, headers: { 'cache-control': 'no-store' } })
const fileError = (error: unknown, code: string) => (error as NodeJS.ErrnoException).code === code

function runId(value: unknown): string {
  if (typeof value !== 'string' || !uuid.test(value)) throw new VerificationError(400, '请指定有效的验证运行编号。')
  return value
}

function parseEvent(input: Record<string, unknown>): Omit<SceneEvent, 'at'> {
  const step = input.step as Step
  if (step !== 'failed' && step !== 'cancelled' && !steps.includes(step)) {
    throw new VerificationError(400, '未知的场景验证步骤。')
  }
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

async function verificationSource(config: SceneVerificationConfig, { layoutId, slotId, containerId }: Record<string, unknown>,
  stage?: SceneStageCatalogReader) {
  if (layoutId === undefined && slotId === undefined) return { baselineFile: config.baselineFile }
  if (!stage) throw new VerificationError(503, '当前实例未配置场景展示。')
  const selection = stageSelection(await stage(), layoutId, slotId, typeof containerId === 'string' ? containerId : undefined)
  return { baselineFile: stage.baselineFile ?? config.baselineFile, selection }
}

async function createRun(config: SceneVerificationConfig, { mode, presetId, presetRevision, zone, theme, layoutId, slotId, containerId }: Record<string, unknown>,
  provider?: SceneEnvironmentService, stage?: SceneStageCatalogReader) {
  if (mode !== 'normal' && mode !== 'missing-model') throw new VerificationError(400, '请选择正常验证或模型缺失验证。')
  const { baselineFile, selection } = await verificationSource(config, { layoutId, slotId, containerId }, stage)
  const baseline = await readBaseline(baselineFile)
  let environmentView = baseline.environmentView
  let environmentOverride: Record<string, unknown> | undefined
  if (selection) {
    const { container, slot } = selection
    baseline.container = { id: container.id, name: container.name }
    baseline.slot = slot
    baseline.camera = container.camera
    baseline.lighting = undefined
    environmentOverride = container.environmentOverride
    zone ??= container.zone
    if (presetId === undefined && container.presetId !== null) presetId = container.presetId
    if (presetId === undefined && container.presetId === null) presetId = null
  } else if (provider) {
    environmentOverride = snapshotEnvironmentOverride(config.environmentOverride)
  }
  if (provider && presetId !== null) {
    const chosen = await provider.resolve(presetId, presetRevision, zone, theme, environmentOverride)
    baseline.environmentPreset = chosen.identity
    baseline.lighting = chosen.lighting
    baseline.background = chosen.background
    baseline.shadow = chosen.shadow
    baseline.fog = chosen.fog
    baseline.sky = chosen.sky
    baseline.vignette = chosen.vignette
    baseline.ambience = chosen.ambience
    baseline.cloud = chosen.cloud
    environmentView = chosen.view
    if (chosen.view.zone !== 'overview' || chosen.view.theme !== 'light') baseline.environmentView = chosen.view
  } else if (presetId !== null) {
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
  }
  environmentView ??= {
    zone: zone === 'detail' ? 'detail' : 'overview',
    theme: theme === 'dark' ? 'dark' : 'light',
  }
  const id = randomUUID()
  const run: SavedRun = {
    id, mode, createdAt: new Date().toISOString(), baseline, assetRoot: dirname(resolve(baselineFile)),
    environmentView,
    environmentOverride,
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

async function readSequence<T>(dir: string, prefix = '', max: number = steps.length) {
  const events: T[] = []
  for (let index = 0; index < max; index++) {
    try {
      events.push(JSON.parse(await readFile(join(dir, prefix + index + '.json'), 'utf8')))
    } catch (error) {
      if (fileError(error, 'ENOENT')) break
      throw error
    }
  }
  return events
}

function environmentOverrideSummary(override?: Record<string, unknown>) {
  return { enabled: Boolean(override), fields: Object.keys(override ?? {}) }
}

function publicRun(run: SavedRun, events: SceneEvent[], environmentReceipts: EnvironmentReceipt[] = []) {
  const { file, ...model } = run.baseline.model
  const last = events.at(-1)?.step
  const status = last === 'failed' ? 'failed' : last === 'cancelled' ? 'cancelled'
    : last === 'focus-landed' ? 'passed' : 'running'
  const environmentView = run.environmentView ?? run.baseline.environmentView ?? { zone: 'overview', theme: 'light' }
  return {
    id: run.id, mode: run.mode, createdAt: run.createdAt, status,
    baseline: { ...run.baseline, model }, events, environmentReceipts,
    environmentView, environmentOverrideSummary: environmentOverrideSummary(run.environmentOverride),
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
    const dir = join(root, entry.name)
    runs.push(publicRun(run, await readSequence<SceneEvent>(dir), await readEnvironmentReceipts(dir)))
  }
  return runs.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
}

const readEnvironmentReceipts = (dir: string) => readSequence<EnvironmentReceipt>(dir, 'environment-', Infinity)

async function publishEvent(dir: string, filename: string, value: SceneEvent | EnvironmentReceipt) {
  const pending = join(dir, '.event-' + randomUUID())
  await writeFile(pending, JSON.stringify(value), { mode: 0o600, flag: 'wx' })
  try {
    await link(pending, join(dir, filename))
    return true
  } catch (error) {
    if (!fileError(error, 'EEXIST')) throw error
    return false
  } finally {
    await unlink(pending)
  }
}

async function appendEnvironmentReceipt(root: string, input: Record<string, unknown>, provider?: SceneEnvironmentService) {
  const id = runId(input.runId)
  const receiptId = runId(input.receiptId)
  const dir = join(root, id)
  const run = await readRun(root, id)
  const events = await readSequence<SceneEvent>(dir)
  if (events.at(-1)?.step === 'focus-landed') {
    throw new VerificationError(409, '本次验证已通过并定格，请开始新验证后再切换环境。')
  }
  if (!events.some(event => event.step === 'model-mounted') ||
      events.at(-1)?.step === 'failed' || events.at(-1)?.step === 'cancelled') {
    throw new VerificationError(409, '请在模型成功挂载后验证环境。')
  }
  const intent = input.presetId
  if (intent !== null && (typeof intent !== 'string' || typeof input.presetRevision !== 'number')) {
    throw new VerificationError(400, '环境回执须包含所选预设及其修订，或明确解绑。')
  }
  while (true) {
    const receipts = await readEnvironmentReceipts(dir)
    const existing = receipts.find(receipt => receipt.id === receiptId)
    if (existing) {
      if ((existing.preset?.id ?? null) !== intent ||
          (existing.preset && existing.preset.revision !== input.presetRevision)) {
        throw new VerificationError(409, '环境回执编号已用于其他操作。')
      }
      return publicRun(run, events, receipts)
    }
    if (intent !== null && !provider) throw new VerificationError(503, '环境插件未启用。')
    const view = run.baseline.environmentView
    const resolved = intent === null ? null : await provider!.resolve(intent, input.presetRevision,
      view?.zone, view?.theme, run.environmentOverride)
    const receipt = {
      id: receiptId, at: new Date().toISOString(), preset: resolved?.identity ?? null,
      lighting: resolved?.lighting, background: resolved?.background, shadow: resolved?.shadow, fog: resolved?.fog,
      sky: resolved?.sky,
      vignette: resolved?.vignette,
      ambience: resolved?.ambience,
      cloud: resolved?.cloud,
    }
    if (await publishEvent(dir, 'environment-' + receipts.length + '.json', receipt)) {
      return publicRun(run, events, [...receipts, receipt])
    }
  }
}

async function appendEvent(root: string, input: Record<string, unknown>) {
  const id = runId(input.runId)
  const run = await readRun(root, id)
  const dir = join(root, id)
  const event = parseEvent(input)
  while (true) {
    const events = await readSequence<SceneEvent>(dir)
    const duplicate = events.find(e => e.step === event.step)
    if (duplicate?.step === event.step && duplicate.requestId === event.requestId && duplicate.detail === event.detail) {
      return publicRun(run, events, await readEnvironmentReceipts(dir))
    }
    if (events.some(e => e.step === 'failed' || e.step === 'focus-landed' || e.step === 'cancelled')) {
      throw new VerificationError(409, '本轮验证已结束，请开始新的验证。')
    }
    if (event.step !== 'failed' && event.step !== 'cancelled' && steps[events.length] !== event.step) {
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
    if (await publishEvent(dir, events.length + '.json', next)) {
      return publicRun(run, [...events, next], await readEnvironmentReceipts(dir))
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
  const provider = () => ctx.get(environmentService)
  const stage = () => ctx.get(stageCatalogService)
  ctx.effect(() => registerProtectedResource(ctx, prefix + 'source', async request => {
    try {
      const params = new URL(request.url).searchParams
      const { baselineFile, selection } = await verificationSource(requireConfig(config), {
        layoutId: params.get('layoutId') ?? undefined,
        slotId: params.get('slotId') ?? undefined,
        containerId: params.get('containerId') ?? undefined,
      }, stage())
      if (selection) {
        const { id, name, zone, environmentOverride } = selection.container
        return json({
          kind: 'stage', container: { id, name }, slot: selection.slot,
          environmentView: viewOf(params.get('zone') ?? zone, params.get('theme')),
          environmentOverrideSummary: environmentOverrideSummary(environmentOverride),
        })
      }
      const baseline = await readBaseline(baselineFile)
      return json({
        kind: 'dedicated', container: baseline.container, slot: baseline.slot,
        environmentView: baseline.environmentView ?? viewOf(params.get('zone'), params.get('theme')),
        environmentOverrideSummary: environmentOverrideSummary(snapshotEnvironmentOverride(config?.environmentOverride)),
      })
    } catch (error) {
      return errorResponse(error)
    }
  }))
  ctx.effect(() => registerProtectedResource(ctx, prefix + 'ambient-audio', async request => {
    try {
      requireConfig(config)
      const environment = provider()
      if (!environment) throw new VerificationError(503, '环境插件未启用。')
      const bytes = await environment.readAudio(new URL(request.url).searchParams.get('biome'))
      return new Response(new Uint8Array(bytes), { headers: { 'content-type': 'audio/wav', 'cache-control': 'no-store' } })
    } catch (error) {
      return errorResponse(error)
    }
  }))
  ctx.effect(() => registerProtectedResource(ctx, prefix + 'presets', async request => {
    try {
      const settings = requireConfig(config)
      const environment = provider()
      const params = new URL(request.url).searchParams
      if (params.has('presetId')) {
        if (!environment) throw new VerificationError(503, '环境插件未启用。')
        if (params.has('runId')) {
          const run = await readRun(settings.runsDir, runId(params.get('runId')))
          const view = run.baseline.environmentView
          return json(await environment.resolve(params.get('presetId'), Number(params.get('presetRevision')),
            view?.zone, view?.theme, run.environmentOverride))
        }
        return json(await environment.resolve(params.get('presetId'), Number(params.get('presetRevision')),
          params.get('zone') ?? undefined, params.get('theme') ?? undefined))
      }
      if (environment) return json({ ...await environment.list(), live: true })
      const { defaultId, presets } = await readScenePresets(settings.presetCatalogFile)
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
  for (const endpoint of ['runs', 'events', 'environment'] as const) {
    ctx.effect(() => registerProtectedHandler(ctx, prefix + endpoint, async (req, res) => {
      let result: Response
      try {
        const settings = requireConfig(config)
        if (endpoint === 'runs' && req.method === 'GET') result = json(await listRuns(settings.runsDir))
        else if (endpoint === 'runs' && req.method === 'POST') result = json(await createRun(settings, await readInput(req), provider(), stage()), 201)
        else if (endpoint === 'events' && req.method === 'POST') result = json(await appendEvent(settings.runsDir, await readInput(req)))
        else if (endpoint === 'environment' && req.method === 'POST') result = json(await appendEnvironmentReceipt(settings.runsDir, await readInput(req), provider()))
        else result = json({ error: '该场景验证接口不支持此请求方法。' }, 405)
      } catch (error) {
        result = errorResponse(error)
      }
      res.writeHead(result.status, Object.fromEntries(result.headers))
      res.end(await result.text())
    }))
  }
}
