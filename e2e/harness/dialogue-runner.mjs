import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { chromium } from 'playwright'
import { observeAssemblyReceipts, openAssemblyBoard, openAssemblyChat } from './assembly-chat-browser.mjs'
import { launchArgs } from './browser.mjs'
import * as sandbox from './dsh-sandbox.mjs'
import { bindSpaces, call, ensureModel, leftSegments, must, segments, tunnel } from './seed-minimal.mjs'

// 协议对应公开的 dsh-tunnel-view/dialogue-workbench-contract 导出。
const jobProtocol = 'dsh-dialogue-workbench-job-v1'
const resultProtocol = 'dsh-dialogue-workbench-result-v1'
export const dialogueSeedVersion = 'tiandong-dialogue-v1'
const layouts = {
  overview: { path: '/twin/scene-overview', layoutId: 'layout-overview' },
  work: { path: '/twin/scene-triple', layoutId: 'layout-work' },
}

const bounded = (value, max) => typeof value === 'string' && Boolean(value.trim()) && value.length <= max
const positive = value => Number.isSafeInteger(value) && value > 0
const errorMessage = error => String(error.message ?? error).replace(/([?&]token=)[^\s&#]+/g, '$1[redacted]').split('\n')[0]

function validateJob(job, { profile, seed }) {
  if (job?.protocol !== jobProtocol || !bounded(job.jobId, 100) || !positive(job.caseId) || !positive(job.version) ||
      !bounded(job.caseName, 60) || !['select', 'focus'].includes(job.capability) || !Array.isArray(job.rounds) ||
      !job.rounds.length || job.rounds.length > 12 ||
      (job.profile !== undefined && job.profile !== profile) || (job.seed !== undefined && job.seed !== seed)) {
    throw new Error('任务协议、用例版本或隔离环境不匹配。')
  }
  for (const [index, round] of job.rounds.entries()) {
    if (round?.index !== index + 1 || !bounded(round.phrase, 500) || !bounded(round.target, 256) ||
        !['select', 'focus', 'confirm'].includes(round.action) || !Object.hasOwn(layouts, round.page) ||
        (round.page === 'work' ? !['screen-a', 'screen-b', 'screen-c'].includes(round.slot) : round.slot !== undefined)) {
      throw new Error(`第 ${index + 1} 轮的执行配置无效。`)
    }
    const previous = job.rounds[index - 1]
    if (round.action === 'confirm' && (!previous || previous.action === 'confirm' ||
        previous.page !== round.page || previous.slot !== round.slot)) {
      throw new Error(`第 ${index + 1} 轮的确认视口和上一轮不一致。`)
    }
    const call = { target: round.target }
    if (round.action !== 'confirm') {
      Object.assign(call, { action: round.action, page: round.page })
      if (round.slot) call.slot = round.slot
    }
    if (!isDeepStrictEqual(call, round.call)) throw new Error(`第 ${index + 1} 轮的固定工具参数不匹配。`)
  }
}

async function readJob(request, environment) {
  const chunks = []
  let size = 0
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > 256 * 1024) {
      request.resume()
      throw new Error('任务内容过长。')
    }
    chunks.push(chunk)
  }
  const job = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  validateJob(job, environment)
  return job
}

export async function seedDialogueBoard(origin) {
  const { model } = await ensureModel(origin)
  for (const [index, segment] of leftSegments.entries()) {
    must(await call(origin, '/twin/api/spaces/placements', { method: 'POST', body: {
      name: segment.name + '模型', modelId: model.id, spaceId: segment.tagId,
      anchor: { kind: 'world', position: [85 + index * 135, 70, 460 + index * 50], rotation: [0, 0, 0] },
    } }), 200, '摆放 ' + segment.name)
  }
  for (const [container, spaceId] of [['scene-s0', tunnel.id], ['scene-s1', tunnel.id],
    ['scene-s2', segments[0].tagId], ['scene-s3', leftSegments[0].tagId]]) {
    must(await bindSpaces(origin, container, [spaceId]), 200, '绑定 ' + container)
  }
}

async function viewportState(canvas) {
  return canvas.evaluate(node => ({
    instanceId: node.closest('.formal-viewport').dataset.instanceId,
    camera: { position: JSON.parse(node.dataset.cameraPosition), target: JSON.parse(node.dataset.cameraTarget) },
    selected: JSON.parse(node.dataset.selectedPlacementIds ?? '[]'),
  }), null, { timeout: 5_000 })
}

async function evidenceOf(row, canvas, chat) {
  const evidence = []
  const shots = [[canvas, '本轮执行后视口'], [row.error && chat, 'DSH 会话现场']]
  for (const [target, label] of shots) {
    if (!target) continue
    try {
      const image = await target.screenshot({ type: 'jpeg', quality: 72, timeout: 5_000 })
      evidence.push({ kind: 'screenshot', label, mime: 'image/jpeg',
        data: 'data:image/jpeg;base64,' + image.toString('base64') })
    } catch (error) {
      row.captureError = errorMessage(error)
    }
  }
  evidence.push({ kind: 'json', label: '本轮观察记录', text: JSON.stringify(row, null, 2) })
  return evidence
}

/** 每个用例的新浏览器上下文只连接同一隔离宿主。脚本模型只消费固定参数和当前会话的续办标识。 */
async function executeJob(run, host, job, executablePath, environment, signal) {
  const response = { protocol: resultProtocol, jobId: job.jobId, ...environment, rounds: [] }
  const directory = await mkdtemp(join(run.root, 'dialogue-browser-'))
  const jobFile = join(host.profileDir, 'dialogue-job.json')
  let context
  let chat
  const abort = () => void context?.close().catch(() => {})
  try {
    await writeFile(jobFile, JSON.stringify(job.rounds.map(({ phrase, call }) => ({ phrase, call }))), { mode: 0o600 })
    signal.throwIfAborted()
    context = await chromium.launchPersistentContext(directory, {
      executablePath, args: launchArgs, locale: 'en-US', headless: true, serviceWorkers: 'block',
      viewport: { width: 1440, height: 900 }, downloadsPath: directory,
      env: { ...process.env, TMPDIR: join(run.root, 'tmp') },
    })
    signal.addEventListener('abort', abort, { once: true })
    signal.throwIfAborted()
    await context.route('**/*', route => new URL(route.request().url()).origin === host.origin
      ? route.continue() : route.abort('blockedbyclient'))
    await context.routeWebSocket('**/*', socket => new URL(socket.url()).host === new URL(host.origin).host
      ? socket.connectToServer() : socket.close())
    chat = context.pages()[0]
    const send = await openAssemblyChat(chat, host)
    const receipts = observeAssemblyReceipts(context)
    const boards = new Map()
    for (const round of job.rounds) {
      signal.throwIfAborted()
      const { path, layoutId } = layouts[round.page]
      const slotId = round.slot ?? 'screen-a'
      const viewport = { path, layoutId, slotId }
      const row = { index: round.index, phrase: round.phrase, viewport }
      let canvas
      try {
        if (!boards.has(path)) {
          const page = await context.newPage()
          await openAssemblyBoard(page, host.origin, path, layoutId)
          boards.set(path, page)
        }
        canvas = boards.get(path).locator(`[data-slot="${slotId}"] .formal-viewport canvas`)
        viewport.before = await viewportState(canvas).catch(() => undefined)
        const offset = receipts.length
        const reply = await send(round.phrase)
        const observed = receipts.slice(offset)
        const commandId = reply.result.receipt?.commandId ?? reply.result.commandId
        Object.assign(row, { phrase: reply.prompt, tool: reply.tool, arguments: reply.arguments, result: reply.result,
          receipt: commandId ? observed.find(item => item.id === commandId) : observed[0] })
        if (!reply.session || (response.session && response.session !== reply.session)) {
          throw new Error('DSH 没有返回同一个实际会话标识。')
        }
        response.session = reply.session
      } catch (error) {
        row.error = errorMessage(error)
      }
      if (canvas) viewport.after = await viewportState(canvas).catch(() => undefined)
      row.evidence = await evidenceOf(row, canvas, chat)
      response.rounds.push(row)
      if (row.error) break
    }
  } catch (error) {
    const round = job.rounds[0]
    if (!response.rounds.length) {
      const row = { index: round.index, phrase: round.phrase, error: errorMessage(error) }
      row.evidence = await evidenceOf(row, undefined, chat)
      response.rounds.push(row)
    }
  } finally {
    signal.removeEventListener('abort', abort)
    await context?.close().catch(() => {})
    await Promise.all([rm(jobFile, { force: true }), rm(directory, { recursive: true, force: true, maxRetries: 5 })])
  }
  return response
}

/** 独立回环入口只接收版本化任务；管理页面经 DSH 受保护 API 调用。 */
export async function startDialogueRunner(run, tarballs, executablePath, port = 0, sceneSnapshot) {
  const scenario = sandbox.dialogueRunnerScenario
  await sandbox.install(run, scenario, tarballs, { sceneSnapshot })
  const host = await sandbox.start(run, scenario)
  if (!sceneSnapshot) await seedDialogueBoard(host.origin)
  const environment = {
    build: 'sha256:' + tarballs.main.sha256, profile: host.profile, seed: sceneSnapshot?.seed ?? dialogueSeedVersion,
  }
  let active
  const server = createServer({ requestTimeout: 30_000 }, async (req, res) => {
    const reply = (status, body) => {
      if (res.destroyed) return
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(body))
    }
    if (req.method !== 'POST' || req.url !== '/run') return reply(404, { message: '没有此运行器接口。' })
    if (req.headers.host !== `127.0.0.1:${server.address().port}` || req.headers.origin ||
        req.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
      return reply(403, { message: '运行器仅供本机工作台提交 JSON 任务。' })
    }
    const task = new AbortController()
    res.on('close', () => task.abort())
    let job
    try {
      job = await readJob(req, environment)
    } catch (error) {
      return reply(400, { message: errorMessage(error) })
    }
    if (active) return reply(409, { message: '隔离运行器正在执行另一条用例。' })
    const signal = AbortSignal.any([run.abort.signal, task.signal])
    const execution = executeJob(run, host, job, executablePath, environment, signal)
    active = execution
    try {
      reply(200, await execution)
    } catch (error) {
      reply(500, { message: errorMessage(error) })
    } finally {
      active = null
    }
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', resolve)
  })
  return {
    url: `http://127.0.0.1:${server.address().port}/run`, environment,
    async close() {
      const closed = new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
      server.closeAllConnections()
      await Promise.all([closed, active?.catch(() => {})])
    },
  }
}
