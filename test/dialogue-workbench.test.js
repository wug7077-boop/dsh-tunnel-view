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
