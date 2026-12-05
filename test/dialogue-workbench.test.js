import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import * as plugin from 'dsh-tunnel-view/dialogue-workbench'
import { dialogueCapabilitiesService, dialogueRunJobProtocol, dialogueRunResultProtocol,
  dialogueWorkbenchPage, dialogueWorkbenchPath, dialogueWorkbenchService } from 'dsh-tunnel-view/dialogue-workbench-contract'

async function startServer(t, handler) {
  const server = createServer(handler)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  return 'http://127.0.0.1:' + server.address().port
}

const object = { kind: 'segment', id: 86102 }
const viewport = { path: '/twin/scene-triple', layoutId: 'layout-work', slotId: 'screen-a' }
const initial = { instanceId: 'viewport-1', camera: { position: [1, 1, 1], target: [0, 0, 0] }, selected: [] }
const focused = { ...initial, camera: { position: [3, 3, 3], target: [2, 2, 2] }, selected: [42] }
const form = {
  name: '重叠之后确认',
  capability: 'focus',
  rounds: [
    { phrase: ' 帮我看看左线 ZK8+009 附近 ', action: 'focus', target: 'ZK8+009', page: 'work', slot: 'screen-a',
      expect: { outcome: 'ambiguous', candidates: ['segment:86101', 'segment:86102'] } },
    { phrase: '用编号 86102 那段', action: 'confirm', target: 'segment:86102', page: 'overview',
      expect: { outcome: 'applied', target: 'segment:86102' } },
  ],
}

function observation(job, mode) {
  const [ask, confirm] = job.rounds
  const continuationId = 'continuation-' + job.jobId
  const pageResult = { status: 'applied', action: 'focus', object, viewport: { layoutId: viewport.layoutId, slotId: viewport.slotId },
    containerId: 'scene-s1', instanceId: focused.instanceId, camera: focused.camera, placementIds: [42], drawnPlacementIds: [42] }
  return {
    protocol: dialogueRunResultProtocol, jobId: job.jobId, profile: 'test-profile', seed: 'test-seed',
    build: 'test-build', session: 'session-' + job.jobId,
    rounds: [
      { index: 1, phrase: ask.phrase, tool: 'tw_assembly_view', arguments: ask.call,
        result: { status: 'ambiguous', continuationId, candidates: [
          { ref: { kind: 'segment', id: 86101 }, name: 'ZK8_000-010', mileage: { start: 8000, end: 8010 } },
          { ref: object, name: 'ZK8_008-022', mileage: { start: 8008, end: 8022 } },
        ] }, viewport: { ...viewport, before: initial, after: initial } },
      { index: 2, phrase: confirm.phrase, tool: 'tw_assembly_view', arguments: { ...confirm.call, continuationId },
        result: { status: 'applied', object: { ref: object }, message: '已完成',
          receipt: { commandId: 'command', pageId: 'page', viewport, result: pageResult } },
        ...(mode !== 'missing' ? { receipt: { id: 'command', pageId: mode === 'mismatch' ? 'other' : 'page',
          path: viewport.path, result: pageResult } } : {}),
        viewport: { ...viewport, before: initial, after: focused },
        evidence: [{ kind: 'json', label: '浏览器观察', text: '{"drawn":42}' }] },
    ],
  }
}

/** 可控运行器：hold 为真时每条到达的用例挂起，直到 release；arrived 按到达顺序逐条取出，先到的先缓存。 */
async function gatedRunner(t, failing) {
  const jobs = []
  const closed = []
  const queue = []
  const waiting = []
  const gates = []
  let hold = false
  const url = await startServer(t, async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const job = JSON.parse(Buffer.concat(chunks))
    jobs.push(job)
    closed.push(new Promise(resolve => res.once('close', resolve)))
    const waiter = waiting.shift()
    if (waiter) waiter(job)
    else if (hold) queue.push(job)
    if (hold) await new Promise(resolve => gates.push(resolve))
    res.on('error', () => {})
    res.end(JSON.stringify(observation(job, failing.has(job.caseName) ? 'missing' : undefined)))
  })
  return {
    url, jobs, closed,
    hold(value) { hold = value },
    release: () => gates.shift()(),
    arrived: () => queue.length ? Promise.resolve(queue.shift()) : new Promise(resolve => waiting.push(resolve)),
  }
}

/** 用临时数据文件装配工作台；start 供停用后重新装配，任务数据只存内存、运行记录留在文件里。 */
async function mount(t, runnerUrl) {
  const dir = await mkdtemp(join(tmpdir(), 'dialogue-workbench-jobs-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const routes = new Map()
  ctx.provide('webServer', { register(route) {
    assert.equal(route.auth, 'required')
    routes.set(route.path, route)
    return () => routes.delete(route.path)
  } })
  const start = () => ctx.plugin(plugin, { stateFile: join(dir, 'state.json'), runnerUrl })
  const fiber = start()
  await fiber.await()
  const origin = await startServer(t, (req, res) => {
    const handler = routes.get(dialogueWorkbenchPath)?.handler
    if (handler) return handler(req, res)
    res.writeHead(404).end()
  })
  const request = async (path, method = 'GET', data = {}, expected = 200) => {
    const response = await fetch(origin + dialogueWorkbenchPath + path, method === 'GET' ? undefined : {
      method, body: JSON.stringify(data), headers: { 'content-type': 'application/json' },
    })
    const body = await response.json()
    assert.equal(response.status, expected, JSON.stringify(body))
    assert.equal(body.code, response.status < 300 ? 0 : response.status)
    return body.data
  }
  const capability = ready => ctx.get(dialogueCapabilitiesService).register({
    scope: 'test',
    capabilities: [{ id: 'focus', title: '聚焦', tool: 'tw_assembly_view', summary: '', examples: ['请聚焦'],
      viewports: [{ page: 'work', title: '作业三屏' }], dependencies: ['tools'] }],
    status: () => ({ available: ready(), missing: ready() ? [] : ['tools'] }),
  })
  const settle = async jobId => {
    for (let i = 0; i < 500; i++) {
      const { job } = await request(`/suite/jobs/${jobId}`)
      if (job.status !== 'running') return job
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.fail('回归集任务没有在预期时间内收敛')
  }
  const enroll = async name => {
    const { case: row } = await request('/cases', 'POST', { ...form, name })
    await request(`/cases/${row.id}/versions/1/run`, 'POST')
    await request(`/cases/${row.id}/versions/1/publish`, 'POST')
    return row.id
  }
  return { ctx, dir, fiber, origin, request, start, capability, settle, enroll }
}

test('公开工作台契约固定运行版本，拒绝缺失或不匹配的页面回执，并仅复跑历史批次的失败项', async t => {
  let mode
  const jobs = []
  const runnerUrl = await startServer(t, async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const job = JSON.parse(Buffer.concat(chunks))
    jobs.push(job)
    res.end(JSON.stringify(observation(job, job.caseName === '对照用例' ? undefined : mode)))
  })
  const dir = await mkdtemp(join(tmpdir(), 'dialogue-workbench-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const routes = new Map()
  ctx.provide('webServer', { register(route) {
    assert.equal(route.auth, 'required')
    assert.ok(!routes.has(route.path))
    routes.set(route.path, route)
    return () => routes.delete(route.path)
  } })
  const config = { stateFile: join(dir, 'state.json'), runnerUrl }
  let fiber = ctx.plugin(plugin, config)
  await fiber.await()
  const origin = await startServer(t, (req, res) => {
    const handler = routes.get(dialogueWorkbenchPath)?.handler
    if (handler) return handler(req, res)
    res.writeHead(404).end()
  })
  const request = async (path, method = 'GET', data = {}, expected = 200, headers = {}) => {
    const response = await fetch(origin + dialogueWorkbenchPath + path, method === 'GET' ? undefined : {
      method, body: JSON.stringify(data), headers: { 'content-type': 'application/json', ...headers },
    })
    const body = await response.json()
    assert.equal(response.status, expected, JSON.stringify(body))
    assert.equal(body.code, expected === 200 ? 0 : expected)
    return body.data
  }
  assert.deepEqual((await request('/catalog')).capabilities, [])
  let ready = true
  const dispose = ctx.get(dialogueCapabilitiesService).register({
    scope: 'test',
    capabilities: [{ id: 'focus', title: '聚焦', tool: 'tw_assembly_view', summary: '', examples: ['请聚焦'],
      viewports: [{ page: 'work', title: '作业三屏' }], dependencies: ['tools'] }],
    status: () => ({ available: ready, missing: ready ? [] : ['tools'] }),
  })
  ready = false
  assert.deepEqual((await request('/catalog')).capabilities[0].missing, ['tools'])
  await request('/cases', 'POST', form, 409)
  ready = true
  await request('/cases', 'POST', form, 403, { origin: 'https://example.invalid' })
  const { case: row } = await request('/cases', 'POST', form)
  const version = `/cases/${row.id}/versions/1`
  await request(version + '/publish', 'POST', {}, 409)
  mode = 'missing'
  const { run: missing } = await request(version + '/run', 'POST')
  assert.equal(missing.status, 'failed')
  assert.ok(missing.cases[0].rounds[1].failures.includes('missing-receipt'))
  assert.equal(missing.cases[0].rounds[1].result.message, '已完成')
  assert.equal(missing.cases[0].rounds[1].evidence.length, 1)
  mode = 'mismatch'
  const { run: mismatch } = await request(version + '/run', 'POST')
  assert.ok(mismatch.cases[0].rounds[1].failures.includes('receipt-mismatch'))
  mode = undefined
  const { run: passed } = await request(version + '/run', 'POST')
  assert.equal(passed.status, 'passed')
  assert.equal(jobs[0].protocol, dialogueRunJobProtocol)
  assert.equal(jobs[0].rounds[0].phrase, form.rounds[0].phrase)
  assert.deepEqual(jobs[0].rounds[1].call, { target: 'segment:86102' })
  assert.equal(jobs[0].rounds[1].slot, 'screen-a')
  assert.notEqual(missing.environment.session, passed.environment.session)
  await request(version + '/publish', 'POST')
  const { case: other } = await request('/cases', 'POST', { ...form, name: '对照用例' })
  const control = `/cases/${other.id}/versions/1`
  await request(control + '/run', 'POST')
  await request(control + '/publish', 'POST')

  const edited = structuredClone(form)
  edited.name = '新标题'
  edited.rounds[1].expect.target = 'segment:86101'
  const update = { ...edited, expectRevision: 1 }
  const edits = await Promise.all([200, 409].map(() => fetch(origin + dialogueWorkbenchPath + '/cases/' + row.id, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(update),
  })))
  assert.deepEqual(edits.map(response => response.status).sort(), [200, 409])
  assert.equal((await request('/cases')).cases[0].suiteRevision, 1)
  const { run: counterexample } = await request(`/cases/${row.id}/versions/2/run`, 'POST')
  assert.deepEqual(counterexample.cases[0].rounds[1].failures, ['expected-target-mismatch'])
  mode = 'missing'
  const { run: batch } = await request('/suite/run', 'POST')
  assert.deepEqual(batch.cases.map(item => [item.caseName, item.version, item.passed]),
    [[form.name, 1, false], ['对照用例', 1, true]])
  mode = undefined
  const { run: retried } = await request(`/runs/${batch.id}/retry-failed`, 'POST')
  assert.deepEqual(retried.cases.map(item => [item.caseId, item.version, item.passed]), [[row.id, 1, true]])
  assert.equal(retried.sourceRunId, batch.id)
  const comparison = await request(`/runs/${retried.id}/compare?caseId=${row.id}`)
  assert.equal(comparison.current.environment.build, 'test-build')
  assert.deepEqual(comparison.rounds.map(round => round.changed), [false, true])

  await fiber.dispose()
  assert.equal(routes.has(dialogueWorkbenchPage), false)
  assert.equal(routes.has(dialogueWorkbenchPath), false)
  assert.equal(ctx.get(dialogueWorkbenchService), undefined)
  fiber = ctx.plugin(plugin, config)
  await fiber.await()
  assert.deepEqual((await request('/runs/' + passed.id)).run, passed)
  assert.equal((await request('/catalog')).capabilities[0].cases, 2)
  dispose()
  assert.deepEqual((await request('/catalog')).capabilities, [])
})

test('用例移出回归集、分级删除、归档排除与指定基线对比', async t => {
  const runnerUrl = await startServer(t, async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const job = JSON.parse(Buffer.concat(chunks))
    res.end(JSON.stringify(observation(job, undefined)))
  })
  const dir = await mkdtemp(join(tmpdir(), 'dialogue-workbench-lifecycle-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const routes = new Map()
  ctx.provide('webServer', { register(route) {
    assert.equal(route.auth, 'required')
    routes.set(route.path, route)
    return () => routes.delete(route.path)
  } })
  await ctx.plugin(plugin, { stateFile: join(dir, 'state.json'), runnerUrl }).await()
  const origin = await startServer(t, (req, res) => {
    const handler = routes.get(dialogueWorkbenchPath)?.handler
    if (handler) return handler(req, res)
    res.writeHead(404).end()
  })
  const request = async (path, method = 'GET', data = {}, expected = 200) => {
    const response = await fetch(origin + dialogueWorkbenchPath + path, method === 'GET' ? undefined : {
      method, body: JSON.stringify(data), headers: { 'content-type': 'application/json' },
    })
    const body = await response.json()
    assert.equal(response.status, expected, JSON.stringify(body))
    return body.data
  }
  ctx.get(dialogueCapabilitiesService).register({
    scope: 'test',
    capabilities: [{ id: 'focus', title: '聚焦', tool: 'tw_assembly_view', summary: '', examples: ['请聚焦'],
      viewports: [{ page: 'work', title: '作业三屏' }], dependencies: ['tools'] }],
    status: () => ({ available: true, missing: [] }),
  })

  const { case: draft } = await request('/cases', 'POST', { ...form, name: '未运行的草稿' })
  assert.deepEqual(await request('/cases/' + draft.id, 'DELETE'), { id: draft.id })
  assert.deepEqual((await request('/cases')).cases, [])

  const { case: row } = await request('/cases', 'POST', { ...form, name: '生命周期用例' })
  const version = `/cases/${row.id}/versions/1`
  await request(version + '/run', 'POST')
  await request(version + '/publish', 'POST')
  const blocked = await fetch(origin + dialogueWorkbenchPath + '/cases/' + row.id, {
    method: 'DELETE', headers: { 'content-type': 'application/json' }, body: '{}',
  })
  assert.equal(blocked.status, 409)
  assert.equal((await blocked.json()).message, '该用例已存在运行记录，请先移出回归集后执行归档以保留审计证据')
  await request(`/cases/${row.id}/archive`, 'POST', {}, 409)

  const unpublished = await request(`/cases/${row.id}/unpublish`, 'POST')
  assert.equal(unpublished.case.suiteRevision, null)
  assert.equal(unpublished.case.archived, false)
  assert.equal((await request(`/cases/${row.id}/unpublish`, 'POST')).case.suiteRevision, null)
  assert.deepEqual((await request('/suite')).cases, [])
  await request('/suite/run', 'POST', {}, 400)

  const archived = await request(`/cases/${row.id}/archive`, 'POST')
  assert.equal(archived.case.archived, true)
  assert.deepEqual((await request('/cases')).cases, [])
  const listed = (await request('/cases?archived=1')).cases
  assert.deepEqual(listed.map(item => [item.id, item.archived, item.canPublish]), [[row.id, true, false]])
  await request(version + '/publish', 'POST', {}, 409)
  const restored = await request(`/cases/${row.id}/unarchive`, 'POST')
  assert.equal(restored.case.archived, false)
  assert.deepEqual((await request('/cases')).cases.map(item => item.id), [row.id])
  assert.equal((await fetch(origin + dialogueWorkbenchPath + '/cases/' + row.id, {
    method: 'DELETE', headers: { 'content-type': 'application/json' }, body: '{}',
  })).status, 409)

  const edited = structuredClone(form)
  edited.name = '生命周期用例 v2'
  await request('/cases/' + row.id, 'PUT', { ...edited, expectRevision: 1 })
  const { run: first } = await request(`/cases/${row.id}/versions/1/run`, 'POST')
  const { case: other } = await request('/cases', 'POST', { ...form, name: '对照用例' })
  const { run: unrelated } = await request(`/cases/${other.id}/versions/1/run`, 'POST')
  const { run: second } = await request(`/cases/${row.id}/versions/2/run`, 'POST')
  const automatic = await request(`/runs/${second.id}/compare?caseId=${row.id}`)
  assert.equal(automatic.previous.runId, first.id)
  const explicit = await request(`/runs/${second.id}/compare?caseId=${row.id}&baselineRunId=${first.id}`)
  assert.deepEqual(explicit, automatic)
  await request(`/runs/${second.id}/compare?caseId=${row.id}&baselineRunId=${second.id}`, 'GET', {}, 400)
  await request(`/runs/${second.id}/compare?caseId=${row.id}&baselineRunId=${unrelated.id}`, 'GET', {}, 404)
})

test('回归集异步任务逐条推进到完成；并发发起被拒；取消后已执行的结果落盘为已取消的运行记录；插件停用时中止任务', async t => {
  const failing = new Set()
  const runner = await gatedRunner(t, failing)
  const { origin, ctx, fiber, request, start, capability, settle, enroll } = await mount(t, runner.url)
  let ready = true
  capability(() => ready)
  await request('/suite/jobs', 'POST', {}, 400)
  const names = ['定位风机', '选中风机', '启动风机']
  const ids = {}
  for (const name of names) ids[name] = await enroll(name)
  ready = false
  await request('/suite/jobs', 'POST', {}, 409)
  ready = true

  runner.hold(true)
  failing.add('选中风机')
  // 并发发起：只创建一条任务，另一条立即得到 409。
  const fired = await Promise.all([1, 2].map(() => fetch(origin + dialogueWorkbenchPath + '/suite/jobs', {
    method: 'POST', body: '{}', headers: { 'content-type': 'application/json' },
  })))
  assert.deepEqual(fired.map(response => response.status).sort(), [202, 409])
  const started = (await fired.find(response => response.status === 202).json()).data.job
  assert.equal(started.status, 'running')
  assert.deepEqual([started.total, started.completed, started.passed, started.failed], [3, 0, 0, 0])
  const snapshot = async () => (await request(`/suite/jobs/${started.jobId}`)).job

  const first = await runner.arrived()
  let progress = await snapshot()
  assert.equal(progress.currentCaseId, first.caseId)
  assert.equal(progress.currentCaseName, '定位风机')
  assert.equal(progress.finishedAt, null)
  assert.equal(progress.run, null)
  // 进行中再发起得到 409，并附带该任务的快照：页面刷新后据此接回进度与取消。
  const { job: busy } = await request('/suite/jobs', 'POST', {}, 409)
  assert.equal(busy.jobId, started.jobId)
  assert.equal(busy.currentCaseName, '定位风机')
  runner.release()
  await runner.arrived()
  progress = await snapshot()
  assert.deepEqual([progress.completed, progress.passed, progress.failed], [1, 1, 0])
  assert.equal(progress.currentCaseName, '选中风机')

  assert.equal((await request(`/suite/jobs/${started.jobId}/cancel`, 'POST')).job.status, 'running')
  assert.equal((await request(`/suite/jobs/${started.jobId}/cancel`, 'POST')).job.status, 'running')
  runner.release()
  const done = await settle(started.jobId)
  assert.equal(done.status, 'cancelled')
  assert.deepEqual([done.total, done.completed, done.passed, done.failed], [3, 2, 1, 1])
  assert.equal(done.currentCaseId, null)
  assert.ok(done.finishedAt)
  assert.equal(done.run.id, done.runId)
  assert.equal(done.run.status, 'cancelled')
  assert.deepEqual(done.run.cases.map(row => [row.caseName, row.passed]), [['定位风机', true], ['选中风机', false]])
  assert.equal(done.run.error, '运行已取消：已执行 2 / 3 条，其余 1 条未执行。')
  // 任务里只执行到取消点：第三次试跑之外没有再向运行器发新用例。
  assert.equal(runner.jobs.filter(job => job.caseName === '启动风机').length, 1)
  assert.deepEqual((await request('/runs')).runs.slice(0, 1).map(row => [row.id, row.status]), [[done.runId, 'cancelled']])
  assert.deepEqual((await request('/runs/' + done.runId)).run, done.run)
  assert.deepEqual((await request(`/suite/jobs/${started.jobId}/cancel`, 'POST')).job, done)
  await request('/suite/jobs/missing-job', 'GET', {}, 404)
  await request('/suite/jobs/missing-job/cancel', 'POST', {}, 404)

  const { job: second } = await request('/suite/jobs', 'POST', {}, 202)
  for (let index = 0; index < 3; index++) {
    await runner.arrived()
    runner.release()
  }
  const completed = await settle(second.jobId)
  assert.equal(completed.status, 'completed')
  assert.deepEqual([completed.completed, completed.passed, completed.failed], [3, 2, 1])
  assert.equal(completed.run.status, 'failed')

  // 插件停用：运行器连接被中止，残缺结果不落盘；任务只存内存，重新装配后查不到。
  const beforeRuns = await request('/runs')
  const { job: third } = await request('/suite/jobs', 'POST', {}, 202)
  await runner.arrived()
  const closed = runner.closed.at(-1)
  await fiber.dispose()
  await Promise.race([closed, new Promise((_, reject) => setTimeout(() => reject(new Error('运行器连接没有被中止')), 5000))])
  runner.release()
  await start().await()
  assert.deepEqual(await request('/runs'), beforeRuns)
  await request(`/suite/jobs/${third.jobId}`, 'GET', {}, 404)
})

test('失败项复跑按模式选原失败版本或当前回归集版本，移出回归集或归档的失败项被跳过', async t => {
  const failing = new Set()
  const runner = await gatedRunner(t, failing)
  const { ctx, request, capability, enroll } = await mount(t, runner.url)
  capability(() => true)
  const ids = {}
  for (const name of ['定位风机', '选中风机', '启动风机', '调整视角']) ids[name] = await enroll(name)
  for (const name of ['定位风机', '选中风机', '调整视角']) failing.add(name)
  const { run: batch } = await request('/suite/run', 'POST')
  assert.deepEqual(batch.cases.map(row => [row.caseName, row.passed]),
    [['定位风机', false], ['选中风机', false], ['启动风机', true], ['调整视角', false]])
  failing.clear()

  const original = await request(`/runs/${batch.id}/retry-failed`, 'POST', {})
  assert.deepEqual(original.run.cases.map(row => [row.caseName, row.version, row.passed]),
    [['定位风机', 1, true], ['选中风机', 1, true], ['调整视角', 1, true]])
  assert.equal(original.run.sourceRunId, batch.id)
  assert.equal('skippedCaseIds' in original, false)
  const explicit = await request(`/runs/${batch.id}/retry-failed`, 'POST', { mode: 'original' })
  assert.deepEqual(explicit.run.cases.map(row => [row.caseId, row.version]),
    original.run.cases.map(row => [row.caseId, row.version]))
  await request(`/runs/${batch.id}/retry-failed`, 'POST', { mode: 'unknown' }, 400)

  // 定位风机升版入组；调整视角升版但不入组；选中风机移出回归集并归档。
  const edited = { ...structuredClone(form), name: '定位风机' }
  await request(`/cases/${ids['定位风机']}`, 'PUT', { ...edited, expectRevision: 1 })
  await request(`/cases/${ids['定位风机']}/versions/2/run`, 'POST')
  await request(`/cases/${ids['定位风机']}/versions/2/publish`, 'POST')
  await request(`/cases/${ids['调整视角']}`, 'PUT', { ...structuredClone(form), name: '调整视角', expectRevision: 1 })
  await request(`/cases/${ids['选中风机']}/unpublish`, 'POST')
  await request(`/cases/${ids['选中风机']}/archive`, 'POST')

  const latest = await request(`/runs/${batch.id}/retry-failed`, 'POST', { mode: 'latest-suite' })
  assert.deepEqual(latest.run.cases.map(row => [row.caseName, row.version, row.passed]),
    [['定位风机', 2, true], ['调整视角', 1, true]])
  assert.deepEqual(latest.skippedCaseIds, [ids['选中风机']])
  assert.equal(latest.run.sourceRunId, batch.id)
  await request(`/runs/${latest.run.id}/retry-failed`, 'POST', { mode: 'latest-suite' }, 400)

  await request(`/cases/${ids['定位风机']}/unpublish`, 'POST')
  await request(`/cases/${ids['调整视角']}/unpublish`, 'POST')
  await request(`/runs/${batch.id}/retry-failed`, 'POST', { mode: 'latest-suite' }, 409)
})
