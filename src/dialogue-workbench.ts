import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import { HttpDomainError } from './domain-error.js'
import {
  dialogueRunJobProtocol,
  dialogueWorkbenchPage,
  dialogueWorkbenchPath,
  dialogueWorkbenchService,
  type DialogueCase,
  type DialogueCaseResult,
  type DialogueCaseVersion,
  type DialogueCapabilityRegistry,
  type DialogueJobRound,
  type DialogueRound,
  type DialogueRoundResult,
  type DialogueRun,
  type DialogueRunJob,
  type DialogueRunnerResponse,
  type DialogueSuiteJob,
  type DialogueWorkbenchService,
  type RegisteredDialogueCapability,
} from './dialogue-workbench-contract.js'
import { ensureDialogueCapabilityRegistry } from './dialogue-capability-registry.js'
import { caseResult, parseCaseInput, parseRunnerResponse } from './dialogue-workbench-rules.js'
import { openWorkbenchStore, type WorkbenchState } from './dialogue-workbench-store.js'
import { engineeringObjectsService } from './engineering-objects-contract.js'
import { readInput, registerProtectedHandler } from './web-resource.js'

export interface WorkbenchConfig {
  /** 用例与运行记录的 JSON 数据文件；测试可用 :memory:。 */
  stateFile: string
  /** 隔离实包运行器地址；未配置时不能执行回归。 */
  runnerUrl?: string
  /** 单次运行器调用超时，默认 15 分钟。 */
  runnerTimeoutMs?: number
  /** 页面展示与运行记录使用的隔离 profile 名。 */
  profile?: string
  /** 页面展示与运行记录使用的种子版本。 */
  seed?: string
}

const idOf = (value: string | undefined) => {
  if (!value || !/^\d+$/.test(value)) throw new HttpDomainError(400, '标识无效。')
  const id = Number(value)
  if (!Number.isSafeInteger(id) || id < 1) throw new HttpDomainError(400, '标识无效。')
  return id
}
const now = () => new Date().toISOString()
interface CaseToRun {
  caseId: number
  caseName: string
  capability: string
  version: DialogueCaseVersion
}

/** 回归集任务的推进钩子：同步接口不传，行为与以往一致。 */
interface RunControl {
  /** 每条用例执行前后各回调一次，带 result 的那次表示该条已执行完。 */
  onProgress?: (progress: { item: CaseToRun; result?: DialogueCaseResult }) => void
  /** 每条用例开始前检查；返回 true 时不再执行后续用例，本次运行收敛为 cancelled。 */
  isCancelled?: () => boolean
  /** 中止正在进行的运行器调用。 */
  signal?: AbortSignal
}

/** 内存中的回归集任务；view 是返回给页面的进度快照。 */
interface SuiteJob {
  view: DialogueSuiteJob
  cancelRequested: boolean
  /** 插件停用时中止正在执行的运行器调用。 */
  controller: AbortController
}

const currentVersion = (row: DialogueCase): DialogueCaseVersion => row.versions[row.versions.length - 1]
const versionOf = (row: DialogueCase, revision: number) => {
  const version = row.versions.find(item => item.revision === revision)
  if (!version) throw new HttpDomainError(404, '找不到该用例版本。')
  return version
}
const caseOf = (state: WorkbenchState, id: number) => {
  const row = state.cases.find(item => item.id === id)
  if (!row) throw new HttpDomainError(404, '找不到该用例。')
  return row
}
const runOf = (state: WorkbenchState, id: number) => {
  const row = state.runs.find(item => item.id === id)
  if (!row) throw new HttpDomainError(404, '找不到该次运行记录。')
  return row
}

/** 运行记录只保留判定所需字段；页面、证据与逐轮差异都能从结果里取到。 */
function runSummary(run: DialogueRun) {
  return {
    id: run.id, kind: run.kind, status: run.status, createdAt: run.createdAt, finishedAt: run.finishedAt,
    environment: run.environment, ...(run.sourceRunId ? { sourceRunId: run.sourceRunId } : {}),
    ...(run.error ? { error: run.error } : {}),
    cases: run.cases.map(row => ({ caseId: row.caseId, caseName: row.caseName, capability: row.capability,
      version: row.version, passed: row.passed })),
  }
}

function caseSummary(state: WorkbenchState, row: DialogueCase) {
  const version = currentVersion(row)
  const runs = state.runs.filter(run => run.cases.some(item => item.caseId === row.id))
  const latest = runs.at(-1)
  const lastCase = latest?.cases.find(item => item.caseId === row.id)
  const canPublish = !row.archived && passedTrial(runs, row.id, version.revision)
  return {
    id: row.id, name: row.name, capability: row.capability, createdAt: row.createdAt, updatedAt: row.updatedAt,
    revision: version.revision, roundCount: version.rounds.length, versions: row.versions.map(item => item.revision),
    suiteRevision: row.suiteRevision, canPublish, archived: Boolean(row.archived),
    ...(latest && lastCase ? { lastRun: { id: latest.id, passed: lastCase.passed, version: lastCase.version,
      createdAt: latest.createdAt } } : {}),
  }
}

function passedTrial(runs: DialogueRun[], caseId: number, revision: number) {
  return runs.some(run => run.kind === 'trial' &&
    run.cases.some(item => item.caseId === caseId && item.version === revision && item.passed))
}

function executionOf(row: DialogueCase, revision: number): CaseToRun {
  const version = versionOf(row, revision)
  return { caseId: row.id, caseName: version.name ?? row.name, capability: row.capability, version }
}

/** latest-suite 失败项复跑的执行清单：取失败用例当前入组且未归档的版本，其余失败项跳过。 */
function suiteRetry(state: WorkbenchState, failed: DialogueCaseResult[]) {
  const picked: CaseToRun[] = []
  const skippedCaseIds: number[] = []
  for (const row of failed) {
    const current = state.cases.find(item => item.id === row.caseId)
    if (current && current.suiteRevision !== null && !current.archived) {
      picked.push(executionOf(current, current.suiteRevision))
    } else {
      skippedCaseIds.push(row.caseId)
    }
  }
  return { picked, skippedCaseIds }
}

function comparedRound(row?: DialogueRoundResult) {
  if (!row) return null
  return { phrase: row.phrase, expected: row.expected, actual: row.actual, pass: row.pass }
}

function roundDifferences(before?: DialogueRoundResult, after?: DialogueRoundResult) {
  if (!before || !after) return [before ? '移除轮次' : '新增轮次']
  const argumentsOf = (row: DialogueRoundResult) => Object.fromEntries(Object.entries(
    (row.arguments ?? {}) as Record<string, unknown>,
  ).filter(([name]) => name !== 'continuationId'))
  const viewportOf = (row: DialogueRoundResult) => {
    const view = row.viewport
    if (!view) return null
    const stateOf = (state: typeof view.before) => state && { camera: state.camera, selected: state.selected }
    return { path: view.path, layoutId: view.layoutId, slotId: view.slotId,
      before: stateOf(view.before), after: stateOf(view.after) }
  }
  return [
    before.phrase !== after.phrase && '用户原话',
    before.expected !== after.expected && '预期',
    before.actual !== after.actual && '实际工具结果',
    (before.tool !== after.tool || !isDeepStrictEqual(argumentsOf(before), argumentsOf(after))) && '实际工具参数',
    !isDeepStrictEqual(viewportOf(before), viewportOf(after)) && '浏览器视口',
    (before.pass !== after.pass || !isDeepStrictEqual(before.failures, after.failures)) && '判定',
  ].filter(Boolean)
}

function roundOf(result: DialogueCaseResult['rounds'][number]): DialogueRound {
  return {
    phrase: result.phrase, action: result.action, target: result.target, page: result.page,
    ...(result.slot ? { slot: result.slot } : {}), expect: result.expect,
  }
}

function runnerFailure(caseId: number, caseName: string, capability: string, version: number,
  rounds: DialogueRound[], message: string): DialogueCaseResult {
  const evaluated = caseResult(caseId, caseName, capability, version, rounds, [])
  return {
    ...evaluated, passed: false,
    rounds: evaluated.rounds.map(row => ({
      ...row, pass: false, actual: `运行器错误：${message}`,
      failures: ['runner-error', ...row.failures.filter(reason => reason !== 'runner-error')],
      detail: message,
    })),
  }
}

export function registerDialogueWorkbench(ctx: Context, config: WorkbenchConfig): DialogueWorkbenchService {
  if (typeof config.stateFile !== 'string' || !config.stateFile) {
    throw new Error('dialogue-workbench.stateFile 需要绝对路径，或使用 :memory:。')
  }
  if (config.runnerUrl !== undefined) {
    let url: URL
    try { url = new URL(config.runnerUrl) } catch { throw new Error('dialogue-workbench.runnerUrl 不是合法的地址。') }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error('dialogue-workbench.runnerUrl 只支持 http 或 https。')
    }
  }
  const timeout = config.runnerTimeoutMs ?? 15 * 60_000
  if (!Number.isSafeInteger(timeout) || timeout < 1_000) {
    throw new Error('dialogue-workbench.runnerTimeoutMs 须为不小于 1000 的整数。')
  }
  const registry: DialogueCapabilityRegistry = ensureDialogueCapabilityRegistry(ctx)
  const store = openWorkbenchStore(config.stateFile)
  const service: DialogueWorkbenchService = {
    path: dialogueWorkbenchPath,
    page: dialogueWorkbenchPage,
    runnerConfigured: Boolean(config.runnerUrl),
  }
  ctx.provide(dialogueWorkbenchService, service)

  const capabilityOf = (id: string): RegisteredDialogueCapability => {
    const capability = registry.list().find(row => row.id === id)
    if (!capability) throw new HttpDomainError(400, `能力 ${id} 当前未登记，请确认对应业务插件已装配。`)
    if (!capability.available) {
      throw new HttpDomainError(409, `能力 ${id} 当前不可用：缺少 ${capability.missing.join('、') || '依赖'}。`)
    }
    return capability
  }

  async function callRunner(job: DialogueRunJob, signal?: AbortSignal): Promise<DialogueRunnerResponse> {
    if (!config.runnerUrl) throw new HttpDomainError(503, '当前 profile 没有装配隔离运行器，暂不能执行回归。')
    let response: Response
    try {
      response = await fetch(config.runnerUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(job),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout),
        redirect: 'error',
      })
    } catch (error) {
      const name = (error as Error).name
      if (name === 'TimeoutError' || name === 'AbortError') {
        throw new HttpDomainError(504, `隔离运行器在 ${Math.round(timeout / 1000)} 秒内没有返回结果。`)
      }
      throw new HttpDomainError(502, '无法连接隔离运行器。')
    }
    if (!response.ok) {
      const detail = await response.text().catch(() => '')
      throw new HttpDomainError(502, `隔离运行器返回 ${response.status}${detail ? '：' + detail.slice(0, 200) : ''}。`)
    }
    return parseRunnerResponse(await response.json().catch(() => {
      throw new HttpDomainError(502, '隔离运行器没有返回 JSON 结果。')
    }), job.jobId)
  }

  function jobOf({ caseId, caseName, capability, version }: CaseToRun): DialogueRunJob {
    const rounds: DialogueJobRound[] = version.rounds.map((round, index) => ({
      index: index + 1, phrase: round.phrase, action: round.action, target: round.target,
      page: round.page, ...(round.slot ? { slot: round.slot } : {}), expect: round.expect,
      call: round.action === 'confirm'
        ? { target: round.target }
        : { target: round.target, action: round.action, page: round.page,
          ...(round.page === 'work' && round.slot ? { slot: round.slot } : {}) },
    }))
    return {
      protocol: dialogueRunJobProtocol,
      jobId: randomUUID(),
      caseId, caseName, version: version.revision, capability,
      ...(config.profile ? { profile: config.profile } : {}),
      ...(config.seed ? { seed: config.seed } : {}),
      rounds,
    }
  }

  async function executeCase(item: CaseToRun, signal?: AbortSignal): Promise<DialogueCaseResult> {
    const { caseId, caseName, capability, version } = item
    try {
      capabilityOf(capability)
      const runner = await callRunner(jobOf(item), signal)
      const { build, profile, seed, session } = runner
      return {
        ...caseResult(caseId, caseName, capability, version.revision, version.rounds, runner.rounds),
        environment: { build, profile, seed, session },
      }
    } catch (error) {
      const message = error instanceof HttpDomainError ? error.message : '隔离运行器执行失败。'
      return runnerFailure(caseId, caseName, capability, version.revision, version.rounds, message)
    }
  }

  async function runCases(kind: DialogueRun['kind'], cases: CaseToRun[], sourceRunId?: number,
    control: RunControl = {}): Promise<DialogueRun> {
    if (!config.runnerUrl) throw new HttpDomainError(503, '当前 profile 没有装配隔离运行器，暂不能执行回归。')
    const createdAt = now()
    const results: DialogueCaseResult[] = []
    let cancelled = false
    for (const item of cases) {
      if (control.isCancelled?.()) {
        cancelled = true
        break
      }
      control.onProgress?.({ item })
      const result = await executeCase(item, control.signal)
      results.push(result)
      control.onProgress?.({ item, result })
    }
    const environment: DialogueRun['environment'] = {}
    for (const key of ['build', 'profile', 'seed'] as const) {
      const value = results[0]?.environment?.[key]
      if (value && results.every(row => row.environment?.[key] === value)) environment[key] = value
    }
    if (results.length === 1) environment.session = results[0].environment?.session
    const run: DialogueRun = {
      id: 0, kind,
      status: cancelled ? 'cancelled' : results.every(result => result.passed) ? 'passed' : 'failed',
      createdAt, finishedAt: now(), environment, cases: results,
      ...(sourceRunId ? { sourceRunId } : {}),
      ...(cancelled
        ? { error: `运行已取消：已执行 ${results.length} / ${cases.length} 条，其余 ${cases.length - results.length} 条未执行。` }
        : {}),
    }
    return run
  }

  async function saveRun(run: DialogueRun): Promise<DialogueRun> {
    return store.write(state => {
      run.id = state.nextId++
      state.runs.push(run)
      return run
    })
  }

  let suiteJob: SuiteJob | undefined
  let creating = false

  const suiteJobOf = (id: string): SuiteJob => {
    if (!suiteJob || suiteJob.view.jobId !== id) throw new HttpDomainError(404, '找不到该回归集任务。')
    return suiteJob
  }

  /** 回归集任务逐条执行。取消只在两条用例之间生效：正在执行的那一条照常跑完，已执行的结果落盘为 cancelled 运行记录。 */
  function startSuiteJob(cases: CaseToRun[]): DialogueSuiteJob {
    const controller = new AbortController()
    const created: SuiteJob = {
      controller, cancelRequested: false,
      view: {
        jobId: randomUUID(), status: 'running', total: cases.length, completed: 0, passed: 0, failed: 0,
        currentCaseId: null, currentCaseName: null, startedAt: now(), finishedAt: null,
        runId: null, run: null, error: null,
      },
    }
    const { view } = created
    suiteJob = created
    void (async () => {
      try {
        const run = await runCases('suite', cases, undefined, {
          isCancelled: () => created.cancelRequested || controller.signal.aborted,
          signal: controller.signal,
          onProgress: ({ item, result }) => {
            if (result) {
              view.completed++
              view[result.passed ? 'passed' : 'failed']++
              view.currentCaseId = view.currentCaseName = null
            } else {
              view.currentCaseId = item.caseId
              view.currentCaseName = item.caseName
            }
          },
        })
        // 插件停用会中止运行器调用，被中止的那条结果不完整，整次任务不再落盘。
        if (!controller.signal.aborted) {
          view.run = await saveRun(run)
          view.runId = run.id
        }
        view.status = run.status === 'cancelled' ? 'cancelled' : 'completed'
      } catch (error) {
        view.status = 'failed'
        view.error = error instanceof HttpDomainError ? error.message : '回归集任务执行失败。'
      } finally {
        view.currentCaseId = view.currentCaseName = null
        view.finishedAt = now()
      }
    })()
    return view
  }

  /** 回归集的执行清单与运行前校验；同步接口和异步任务共用同一套规则。 */
  async function suitePlan(): Promise<CaseToRun[]> {
    const state = await store.read()
    const enrolled = state.cases.flatMap(row => row.suiteRevision === null || row.archived
      ? [] : [executionOf(row, row.suiteRevision)])
    if (!enrolled.length) throw new HttpDomainError(400, '回归集为空，请先把试跑通过的版本加入回归集。')
    for (const item of enrolled) capabilityOf(item.capability)
    if (!config.runnerUrl) throw new HttpDomainError(503, '当前 profile 没有装配隔离运行器，暂不能执行回归。')
    return enrolled
  }

  async function capabilityResponse() {
    const state = await store.read()
    return {
      capabilities: registry.list().map(capability => ({
        ...capability,
        cases: state.cases.filter(row => row.capability === capability.id && !row.archived).length,
      })),
      runner: { configured: Boolean(config.runnerUrl), profile: config.profile ?? null, seed: config.seed ?? null },
    }
  }

  async function targets() {
    const objects = ctx.get(engineeringObjectsService)
    if (!objects) return { objects: [] }
    try {
      const rows = await objects.listObjects()
      return {
        objects: rows.slice(0, 500).map(({ object, ancestors }) => ({
          name: object.name, ref: `${object.ref.kind}:${object.ref.id}`, kind: object.ref.kind,
          path: ancestors.map(row => row.name).join(' / '),
        })),
      }
    } catch {
      return { objects: [] }
    }
  }

  async function compare(runId: number, caseId: number, baselineRunId?: number) {
    const state = await store.read()
    const current = runOf(state, runId)
    const currentCase = current.cases.find(row => row.caseId === caseId)
    if (!currentCase) throw new HttpDomainError(404, '本次运行不含该用例。')
    let previous: DialogueRun | undefined
    if (baselineRunId !== undefined) {
      previous = runOf(state, baselineRunId)
      if (previous.id >= current.id) throw new HttpDomainError(400, '基线运行须早于本次运行。')
      if (!previous.cases.some(item => item.caseId === caseId)) {
        throw new HttpDomainError(404, '基线运行不含该用例。')
      }
    } else {
      previous = state.runs.filter(row => row.id < current.id && row.cases.some(item => item.caseId === caseId)).at(-1)
      if (!previous) throw new HttpDomainError(404, '同一用例还没有更早的运行可供比较。')
    }
    const previousCase = previous.cases.find(row => row.caseId === caseId)!
    const rounds = Array.from({ length: Math.max(currentCase.rounds.length, previousCase.rounds.length) }, (_, index) => {
      const row = currentCase.rounds[index]
      const before = previousCase.rounds[index]
      const differences = roundDifferences(before, row)
      return { index: index + 1, current: comparedRound(row), previous: comparedRound(before),
        changed: differences.length > 0, differences }
    })
    return {
      caseId, caseName: currentCase.caseName,
      current: { runId: current.id, version: currentCase.version, environment: currentCase.environment ?? current.environment },
      previous: { runId: previous.id, version: previousCase.version, environment: previousCase.environment ?? previous.environment },
      rounds,
    }
  }

  async function request(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const path = url.pathname.slice(dialogueWorkbenchPath.length).replace(/\/$/, '') || '/'
    const method = req.method ?? 'GET'
    const write = method !== 'GET' && method !== 'HEAD'
    const reply = (status: number, message: string, data?: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ code: status < 300 ? 0 : status, data, message }))
    }
    try {
      const input = write ? await readInput(req, 256 * 1024) : {}
      if (method === 'GET' && path === '/catalog') return reply(200, 'ok', await capabilityResponse())
      if (method === 'GET' && path === '/targets') return reply(200, 'ok', await targets())
      if (path === '/cases' && method === 'GET') {
        const state = await store.read()
        const filter = url.searchParams.get('capability')
        const includeArchived = url.searchParams.get('archived') === '1'
        return reply(200, 'ok', { cases: state.cases.filter(row =>
          (!filter || row.capability === filter) && (includeArchived || !row.archived))
          .map(row => caseSummary(state, row)) })
      }
      if (path === '/cases' && method === 'POST') {
        const parsed = parseCaseInput(input)
        capabilityOf(parsed.capability)
        const row = await store.write(state => {
          const timestamp = now()
          const created: DialogueCase = {
            id: state.nextId++, name: parsed.name, capability: parsed.capability,
            createdAt: timestamp, updatedAt: timestamp,
            versions: [{ revision: 1, name: parsed.name, rounds: parsed.rounds, createdAt: timestamp }], suiteRevision: null,
          }
          state.cases.push(created)
          return created
        })
        return reply(200, 'ok', { case: row })
      }
      const caseMatch = /^\/cases\/(\d+)$/.exec(path)
      if (caseMatch && method === 'GET') {
        const state = await store.read()
        return reply(200, 'ok', { case: caseOf(state, idOf(caseMatch[1])) })
      }
      if (caseMatch && method === 'PUT') {
        const id = idOf(caseMatch[1])
        const parsed = parseCaseInput(input)
        const row = await store.write(state => {
          const current = caseOf(state, id)
          if (parsed.capability !== current.capability) {
            throw new HttpDomainError(400, '用例能力创建后不可更改；需要换能力时请新建用例。')
          }
          capabilityOf(parsed.capability)
          const revision = currentVersion(current).revision
          if (input.expectRevision !== revision) {
            throw new HttpDomainError(409, '用例已被修改，请刷新后重新编辑。')
          }
          const timestamp = now()
          current.versions.push({ revision: revision + 1, name: parsed.name, rounds: parsed.rounds, createdAt: timestamp })
          current.name = parsed.name
          current.updatedAt = timestamp
          return current
        })
        return reply(200, 'ok', { case: row })
      }
      if (caseMatch && method === 'DELETE') {
        const id = idOf(caseMatch[1])
        await store.write(state => {
          const current = caseOf(state, id)
          const hasRuns = state.runs.some(run => run.cases.some(item => item.caseId === id))
          if (current.suiteRevision !== null || hasRuns) {
            throw new HttpDomainError(409,
              '该用例已存在运行记录，请先移出回归集后执行归档以保留审计证据')
          }
          state.cases = state.cases.filter(row => row.id !== id)
        })
        return reply(200, 'ok', { id })
      }
      const lifecycleMatch = /^\/cases\/(\d+)\/(unpublish|archive|unarchive)$/.exec(path)
      if (lifecycleMatch && method === 'POST') {
        const id = idOf(lifecycleMatch[1])
        const action = lifecycleMatch[2]
        await store.write(state => {
          const current = caseOf(state, id)
          if (action === 'unpublish') {
            if (current.suiteRevision !== null) {
              current.suiteRevision = null
              current.updatedAt = now()
            }
            return current
          }
          if (action === 'archive') {
            if (current.suiteRevision !== null) {
              throw new HttpDomainError(409, '该用例仍在回归集中，请先移出回归集后执行归档。')
            }
            if (!current.archived) {
              current.archived = true
              current.updatedAt = now()
            }
            return current
          }
          if (current.archived) {
            current.archived = false
            current.updatedAt = now()
          }
          return current
        })
        const state = await store.read()
        return reply(200, 'ok', { case: caseSummary(state, caseOf(state, id)) })
      }
      const versionMatch = /^\/cases\/(\d+)\/versions\/(\d+)\/(run|publish)$/.exec(path)
      if (versionMatch && method === 'POST') {
        const caseId = idOf(versionMatch[1]), revision = idOf(versionMatch[2])
        if (versionMatch[3] === 'publish') {
          const row = await store.write(state => {
            const current = caseOf(state, caseId)
            versionOf(current, revision)
            if (current.archived) throw new HttpDomainError(409, '已归档的用例不能加入回归集，请先取消归档。')
            if (!passedTrial(state.runs, caseId, revision)) {
              throw new HttpDomainError(409, `版本 v${revision} 还没有通过的试跑，不能加入回归集。`)
            }
            current.suiteRevision = revision
            current.updatedAt = now()
            return current
          })
          return reply(200, 'ok', { case: row })
        }
        const snapshot = await store.read()
        const current = caseOf(snapshot, caseId)
        capabilityOf(current.capability)
        const run = await saveRun(await runCases('trial', [executionOf(current, revision)]))
        return reply(200, 'ok', { run })
      }
      if (path === '/suite' && method === 'GET') {
        const state = await store.read()
        const enrolled = state.cases.filter(row => row.suiteRevision !== null && !row.archived).map(row => ({
          caseId: row.id, name: versionOf(row, row.suiteRevision!).name ?? row.name,
          capability: row.capability, version: row.suiteRevision,
        }))
        return reply(200, 'ok', { cases: enrolled })
      }
      if (path === '/suite/run' && method === 'POST') {
        return reply(200, 'ok', { run: await saveRun(await runCases('suite', await suitePlan())) })
      }
      if (path === '/suite/jobs' && method === 'POST') {
        // 创建入口同步占位，并发发起的第二个请求立即得到 409。
        if (creating) throw new HttpDomainError(409, '已有回归集任务在运行，请等它结束或先取消。')
        if (suiteJob?.view.status === 'running') {
          // 附带进行中任务的快照，页面刷新后可据此接回进度与取消。
          return reply(409, '已有回归集任务在运行，请等它结束或先取消。', { job: suiteJob.view })
        }
        creating = true
        try {
          return reply(202, 'ok', { job: startSuiteJob(await suitePlan()) })
        } finally {
          creating = false
        }
      }
      const jobMatch = /^\/suite\/jobs\/([^/]+)(\/cancel)?$/.exec(path)
      if (jobMatch && !jobMatch[2] && method === 'GET') {
        return reply(200, 'ok', { job: suiteJobOf(jobMatch[1]).view })
      }
      if (jobMatch?.[2] && method === 'POST') {
        // 幂等：取消只在任务运行中生效，已结束的任务原样返回。
        const current = suiteJobOf(jobMatch[1])
        if (current.view.status === 'running') current.cancelRequested = true
        return reply(200, 'ok', { job: current.view })
      }
      if (path === '/runs' && method === 'GET') {
        const state = await store.read()
        const caseId = url.searchParams.get('caseId')
        const runs = state.runs.filter(run => !caseId || run.cases.some(row => row.caseId === Number(caseId)))
        return reply(200, 'ok', { runs: runs.map(runSummary).reverse() })
      }
      const runMatch = /^\/runs\/(\d+)$/.exec(path)
      if (runMatch && method === 'GET') {
        const state = await store.read()
        return reply(200, 'ok', { run: runOf(state, idOf(runMatch[1])) })
      }
      const retryMatch = /^\/runs\/(\d+)\/retry-failed$/.exec(path)
      if (retryMatch && method === 'POST') {
        const state = await store.read()
        const source = runOf(state, idOf(retryMatch[1]))
        const failed = source.cases.filter(row => !row.passed)
        if (!failed.length) throw new HttpDomainError(400, '该批次没有失败项可复跑。')
        const mode = input.mode ?? 'original'
        if (mode !== 'original' && mode !== 'latest-suite') throw new HttpDomainError(400, '未知的失败项复跑方式。')
        const retry = mode === 'latest-suite' ? suiteRetry(state, failed) : undefined
        if (retry && !retry.picked.length) {
          throw new HttpDomainError(409, '该批次的失败用例都已移出回归集或归档，没有可按当前回归集版本复跑的用例。')
        }
        const cases = retry?.picked ?? failed.map(row => ({
          caseId: row.caseId, caseName: row.caseName, capability: row.capability,
          version: { revision: row.version, rounds: row.rounds.map(roundOf), createdAt: source.createdAt },
        }))
        for (const item of cases) capabilityOf(item.capability)
        const run = await saveRun(await runCases('failures', cases, source.id))
        return reply(200, 'ok', retry ? { run, skippedCaseIds: retry.skippedCaseIds } : { run })
      }
      const compareMatch = /^\/runs\/(\d+)\/compare$/.exec(path)
      if (compareMatch && method === 'GET') {
        const caseId = idOf(url.searchParams.get('caseId') ?? undefined)
        const baseline = url.searchParams.get('baselineRunId')
        return reply(200, 'ok', await compare(idOf(compareMatch[1]), caseId,
          baseline === null ? undefined : idOf(baseline)))
      }
      throw new HttpDomainError(404, '没有这个会话工作台接口。')
    } catch (error) {
      const status = error instanceof HttpDomainError ? error.status : 500
      const message = error instanceof HttpDomainError ? error.message : '处理会话工作台请求失败。'
      reply(status, message)
    }
  }

  ctx.effect(() => registerProtectedHandler(ctx, dialogueWorkbenchPath, request, 'prefix'))
  // 插件停用时中止进行中的回归集任务：取消等待中的运行器调用，残缺结果不再落盘。
  ctx.effect(() => () => suiteJob?.controller.abort())
  return service
}
