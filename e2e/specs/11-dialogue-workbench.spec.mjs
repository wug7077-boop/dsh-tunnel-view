import { writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { expect, record, recordShot, settle, test } from '../harness/assertions.mjs'
import { openAssemblyBoard, openAssemblyChat } from '../harness/assembly-chat-browser.mjs'
import { seedDialogueBoard } from '../harness/dialogue-runner.mjs'
import { runContext } from '../harness/run-context.mjs'
import { bindSpaces, call, must, tunnel } from '../harness/seed-minimal.mjs'

const state = runContext()
const workbench = state.hosts['dialogue-workbench']
const runner = state.hosts['dialogue-runner']
const empty = state.hosts['dialogue-empty']
const path = '/twin/dialogue-workbench'
const api = '/twin/api/dialogue-workbench'
const desktop = { width: 1440, height: 1000 }
const narrow = { width: 390, height: 844 }
const firstPhrase = '帮我看看左线 ZK8+009 附近'
const secondPhrase = '用编号 86102 那段'
const overlapName = '重叠桩号聚焦'
const controlName = '选中右线第一段'
/** 工作台宿主的对象目录替身：两条工程段，用于验证候选输入的搜索补全。 */
const targetObjects = [
  { name: 'ZK8_000-010', ref: 'segment:86101', kind: 'segment', path: '右线 / ZK8' },
  { name: 'ZK8_008-022', ref: 'segment:86102', kind: 'segment', path: '右线 / ZK8' },
]
const tab = (page, name) => page.getByRole('tab', { name, exact: true })
const button = (page, name) => page.getByRole('button', { name, exact: true })
const caseRow = (page, name) => page.locator('#case-rows article').filter({ has: page.getByRole('heading', { name, exact: true }) })
const field = (page, round, name) => page.locator(`[data-round="${round - 1}"] [data-field="${name}"]`)
const newCase = page => page.locator('[data-action="new-case"]').click()
const runTitle = run => 'RUN-' + String(run.id).padStart(4, '0')
const get = async (origin, suffix) => must(await call(origin, api + suffix), 200, suffix).body.data

test.describe.configure({ timeout: 480_000 })
test.use({ locale: 'en-US', baseURL: workbench?.origin, actionTimeout: 12_000 })

async function openPrototype(context) {
  const page = await context.newPage()
  const prefix = '/__e2e__/dialogue-workbench/'
  const dir = join(state.repoRoot, 'docs/explanation/design/dialogue-workbench-prototype')
  const types = { 'dialogue-workbench.html': 'text/html', 'workbench.css': 'text/css', 'prototype.js': 'text/javascript' }
  await page.route('**' + prefix + '*', route => {
    const name = new URL(route.request().url()).pathname.split('/').at(-1)
    return Object.hasOwn(types, name) ? route.fulfill({ path: join(dir, name), contentType: types[name] + '; charset=utf-8' }) : route.abort()
  })
  await page.goto(prefix + 'dialogue-workbench.html')
  return page
}

async function captureDesign(info, name, real, prototype, selectors, { stackOnNarrow = true } = {}) {
  const rows = []
  for (const viewport of [desktop, narrow]) {
    const row = { viewport, stage: name }
    for (const [label, page] of [['packed', real], ['open-design', prototype]]) {
      await page.setViewportSize(viewport)
      await page.evaluate(() => scrollTo(0, 0))
      await settle(page)
      const measure = await page.evaluate(selectors => {
        const [a, b] = selectors.map(selector => document.querySelector(selector)?.getBoundingClientRect().toJSON())
        return { a, b, width: innerWidth, height: innerHeight, overflow: document.documentElement.scrollWidth - innerWidth }
      }, selectors[label])
      expect([measure.width, measure.height]).toEqual([viewport.width, viewport.height])
      expect(measure.overflow, label + ' ' + name).toBeLessThanOrEqual(0)
      expect(measure.a?.width).toBeGreaterThan(0)
      expect(measure.b?.width).toBeGreaterThan(0)
      if (viewport.width === desktop.width) expect(measure.b.x).toBeGreaterThanOrEqual(measure.a.right - 1)
      else if (stackOnNarrow) expect(measure.b.y).toBeGreaterThanOrEqual(measure.a.bottom - 1)
      row[label] = measure
      await recordShot(info, `${name}-${label}-${viewport.width}x${viewport.height}`, await page.screenshot({ fullPage: true }))
    }
    rows.push(row)
  }
  await record(info, name + '-layout', rows)
}

async function clickRun(page, runButton, route) {
  const response = page.waitForResponse(result => new URL(result.url()).pathname === api + route &&
    result.request().method() === 'POST', { timeout: 180_000 })
  await runButton.click()
  const result = await response
  expect(result.status(), await result.text()).toBe(200)
  const { data } = await result.json()
  await expect(page.locator('#run-detail h2')).toContainText(runTitle(data.run))
  return data.run
}

/** 回归集走异步任务：创建请求得到 202，运行中显示进度与取消，页面轮询到任务终态后载入运行详情。 */
async function clickSuite(page) {
  const jobPath = new RegExp('^' + api + '/suite/jobs/[^/]+$')
  const created = page.waitForResponse(result => new URL(result.url()).pathname === api + '/suite/jobs' &&
    result.request().method() === 'POST', { timeout: 60_000 })
  const settled = page.waitForResponse(async result => jobPath.test(new URL(result.url()).pathname) &&
    (await result.json()).data.job.status !== 'running', { timeout: 240_000 })
  await button(page, '运行回归集').click()
  const start = await created
  expect(start.status(), await start.text()).toBe(202)
  const { job } = (await start.json()).data
  await expect(page.locator('#suite-progress')).toContainText(`正在运行回归集：0 / ${job.total}`)
  await expect(button(page, '取消运行')).toBeEnabled()
  await expect(button(page, '运行回归集')).toBeDisabled()
  const final = (await (await settled).json()).data.job
  expect(final, JSON.stringify(final)).toMatchObject({ jobId: job.jobId, status: 'completed', completed: job.total })
  await expect(page.locator('#suite-progress')).toBeHidden()
  await expect(page.locator('#run-detail h2')).toContainText(runTitle(final.run))
  return final.run
}

function assertOverlap(run, version) {
  expect(run.status, JSON.stringify(run.cases[0].rounds.map(round => ({ detail: round.detail, actual: round.actual })))).toBe('passed')
  expect(run.environment).toMatchObject({ build: 'sha256:' + state.tarballs.main.sha256,
    profile: runner.profile, seed: 'tiandong-dialogue-v1', session: expect.any(String) })
  const [first, second] = run.cases[0].rounds
  expect(run.cases[0].version).toBe(version)
  expect(first.phrase).toBe(firstPhrase)
  expect(first.arguments).toEqual({ target: 'ZK8+009', action: 'focus', page: 'work', slot: 'screen-a' })
  expect(first.result.candidates).toMatchObject([
    { ref: { kind: 'segment', id: 86101 }, name: 'ZK8_000-010', mileage: { start: 8000, end: 8010 } },
    { ref: { kind: 'segment', id: 86102 }, name: 'ZK8_008-022', mileage: { start: 8008, end: 8022 } },
  ])
  expect(first.viewport.before).toEqual(first.viewport.after)
  expect(first.receipt).toBeUndefined()
  expect(second.phrase).toBe(secondPhrase)
  expect(second.arguments).toEqual({ target: 'segment:86102', continuationId: first.result.continuationId })
  expect(second.viewport.before).toEqual(first.viewport.before)
  expect(second.receipt).toMatchObject({ viewport: { path: '/twin/scene-triple', layoutId: 'layout-work', slotId: 'screen-a' },
    result: { action: 'focus', object: { kind: 'segment', id: 86102 } } })
  expect(second.browserReceipt.id).toBe(second.receipt.commandId)
  expect(second.viewport.after).toMatchObject({ camera: second.receipt.result.camera, selected: second.receipt.result.placementIds })
  expect(second.viewport.before.camera).not.toEqual(second.viewport.after.camera)
  for (const row of [first, second]) expect(row.evidence.map(item => item.kind)).toEqual(['screenshot', 'json'])
}

test('AC1–AC5、AC7：同尺寸对照、录入两轮、试跑、反例、版本入组及仅重跑批次失败项 @packed @smoke @webgl', async ({ page, context }, info) => {
  const homes = [state.hosts.a, workbench, runner, empty].map(host => resolve(host.profileDir, '../..'))
  expect(new Set(homes).size).toBe(homes.length)
  await record(info, '会话宿主隔离目录', homes)
  // 实包宿主未装配工程对象服务，/targets 恒为空；用路由替身提供对象目录，以验证候选输入的搜索补全。
  await page.route('**' + api + '/targets', route => route.fulfill({
    json: { code: 0, message: 'ok', data: { objects: targetObjects } } }))
  await page.setViewportSize(narrow)
  await page.goto(path)
  const catalog = await get(workbench.origin, '/catalog')
  expect(catalog.capabilities).toMatchObject([
    { id: 'select', title: '选中工程对象', tool: 'tw_assembly_view', available: true },
    { id: 'focus', title: '聚焦工程对象', tool: 'tw_assembly_view', available: true },
  ])
  await expect(page.getByRole('button', { name: /^选中工程对象/ })).toBeVisible()
  await page.getByRole('button', { name: /^聚焦工程对象/ }).click()
  const detail = page.getByRole('region', { name: '能力详情' })
  await expect(detail).toContainText('作业三屏（单体、分段、构件·设备）')
  await expect(detail).toContainText('聚焦编号 86102 的工程段')
  await expect(detail).toContainText('已装配')
  const prototype = await openPrototype(context)
  await captureDesign(info, '能力目录', page, prototype, {
    packed: ['.db-catalog-split > :first-child', '#capability-detail'],
    'open-design': ['.catalog-split > :first-child', '#capability-detail'],
  })
  const menu = button(page, '页面导航')
  await menu.click()
  await expect(page.getByRole('link', { name: '会话能力', exact: true })).toBeVisible()
  await menu.click()
  await newCase(page)
  await page.getByLabel('用例名称').fill(overlapName)
  // 切换能力联动默认动作；第 1 轮不能选确认候选。
  await page.locator('#case-capability').selectOption('select')
  await expect(field(page, 1, 'action')).toHaveValue('select')
  await page.locator('#case-capability').selectOption('focus')
  await expect(field(page, 1, 'action')).toHaveValue('focus')
  // 选项被 label 包裹时 toBeDisabled 会重定向到整个下拉框，这里直接断言选项自身的 disabled 属性。
  await expect(field(page, 1, 'action').locator('option[value="confirm"]')).toHaveJSProperty('disabled', true)
  await field(page, 1, 'phrase').fill(firstPhrase)
  await field(page, 1, 'action').selectOption('focus')
  await field(page, 1, 'target').fill('ZK8+009')
  await field(page, 1, 'page').selectOption('work')
  await field(page, 1, 'slot').selectOption('screen-a')
  await field(page, 1, 'outcome').selectOption('ambiguous')
  // 候选补全：输入片段后只列出匹配对象，点选后写入标准对象身份。
  await field(page, 1, 'candidates').fill('86102')
  const chip = page.locator('[data-round="0"] .db-target-chip')
  await expect(chip).toHaveCount(1)
  await expect(chip).toHaveAttribute('data-ref', 'segment:86102')
  await chip.click()
  await expect(field(page, 1, 'candidates')).toHaveValue('segment:86102')
  await field(page, 1, 'candidates').fill('segment:86101、segment:86102')
  await page.locator('[data-action="add-round"]').click()
  await expect(page.getByLabel('用例名称')).toHaveValue(overlapName)
  // 上一轮列出候选时，新一轮默认承接确认；确认轮的下一轮不能再确认。
  await expect(field(page, 2, 'action')).toHaveValue('confirm')
  await field(page, 2, 'phrase').fill(secondPhrase)
  await field(page, 2, 'action').selectOption('confirm')
  await field(page, 2, 'target').fill('segment:86102')
  await field(page, 2, 'expected').fill('segment:86102')
  await expect(field(page, 2, 'slot')).toBeHidden()
  await page.locator('[data-action="add-round"]').click()
  await expect(field(page, 3, 'action').locator('option[value="confirm"]')).toHaveJSProperty('disabled', true)
  await expect(field(page, 3, 'action')).toHaveValue('focus')
  await page.locator('[data-action="remove-round"][data-index="2"]').click()
  await expect(page.locator('[data-round]')).toHaveCount(2)
  await tab(prototype, '测试用例').click()
  await prototype.locator('[data-action="edit-case"][data-id="overlap"]').click()
  await captureDesign(info, '逐轮录入', page, prototype, {
    packed: ['[data-round="0"] [data-field="action"]', '[data-round="0"] [data-field="target"]'],
    'open-design': ['#rounds select[data-field="action"]', '#rounds select[data-field="target"]'],
  }, { stackOnNarrow: false })
  // 对象身份不是 <kind>:<id> 时拦截保存并给出格式提示。
  await field(page, 2, 'expected').fill('86102')
  await button(page, '保存草稿').click()
  await expect(page.locator('#notice')).toContainText('第 2 轮的对象身份须使用 <kind>:<id> 格式')
  await field(page, 2, 'expected').fill('segment:86102')
  await button(page, '保存草稿').click()
  const row = caseRow(page, overlapName)
  await expect(row).toContainText('未入组')
  const caseId = Number(await row.getAttribute('data-case'))
  const trialPath = `/cases/${caseId}/versions/1/run`
  const first = await clickRun(page, button(row, '试跑 v1'), trialPath)
  assertOverlap(first, 1)
  const second = await clickRun(page, button(page, '复跑当前版本'), trialPath)
  assertOverlap(second, 1)
  expect(second.environment.session).not.toBe(first.environment.session)
  expect(second.cases[0].rounds[0].result.continuationId).not.toBe(first.cases[0].rounds[0].result.continuationId)
  expect(second.cases[0].rounds[0].viewport.before.camera).toEqual(first.cases[0].rounds[0].viewport.before.camera)
  await tab(page, '能力目录').click()
  await expect(detail).toContainText('1 条')
  await button(detail, '查看关联用例').click()
  await expect(row).toBeVisible()
  await button(row, '加入回归集').click()
  await expect(row).toContainText('已入组 v1')
  // 筛选态下回归集按钮仍可运行，并标明不受筛选影响的全量条数。
  await expect(button(page, '运行全部回归集（共 1 条）')).toBeEnabled()

  await button(row, '编辑').click()
  await field(page, 2, 'expected').fill('segment:86101')
  // 脏保护：有未保存改动时切 Tab 或点返回都要确认，取消后留在编辑器。
  page.once('dialog', dialog => dialog.dismiss())
  await tab(page, '能力目录').click()
  await expect(page.locator('#case-editor')).toBeVisible()
  page.once('dialog', dialog => dialog.dismiss())
  await page.getByRole('button', { name: '返回用例列表', exact: true }).click()
  await expect(page.locator('#case-editor')).toBeVisible()
  await expect(field(page, 2, 'expected')).toHaveValue('segment:86101')
  await button(page, '保存草稿').click()
  await expect(row).toContainText('v2')
  await expect(row).toContainText('已入组 v1')
  const bad = await clickRun(page, button(row, '试跑 v2'), `/cases/${caseId}/versions/2/run`)
  expect(bad.status).toBe('failed')
  expect(bad.cases[0].rounds.map(round => round.pass)).toEqual([true, false])
  const failedRound = bad.cases[0].rounds[1]
  expect(failedRound.expected).toContain('segment:86101')
  expect(failedRound.actual).toContain('segment:86102')
  expect(failedRound.failures).toContain('expected-target-mismatch')
  expect(failedRound.receipt.viewport.slotId).toBe('screen-a')
  const notice = page.locator('#notice')
  await expect(notice).toHaveText(runTitle(bad) + ' 已完成：失败')
  expect(await notice.evaluate(node => {
    const { color, backgroundColor } = getComputedStyle(node)
    return color !== backgroundColor
  })).toBe(true)
  const report = page.getByRole('region', { name: '运行详情' })
  await expect(report).toContainText(firstPhrase)
  await expect(report).toContainText(secondPhrase)
  await expect(report).toContainText('预期工程对象为 segment:86101，实际为 segment:86102')
  await expect(report.getByLabel('工具参数').last()).toContainText('segment:86102')
  const image = report.getByRole('img', { name: '本轮执行后视口' })
  await expect(image).toBeVisible()
  await expect.poll(() => image.evaluate(node => node.complete && node.naturalWidth > 0)).toBe(true)
  const raw = report.locator('.db-evidence[open] summary').filter({ hasText: '查看原始证据' })
  await raw.click()
  await expect(report.getByLabel('浏览器上报的回执').last()).toContainText(failedRound.receipt.commandId)
  await raw.click()
  await tab(prototype, '运行记录').click()
  await prototype.locator('[data-action="choose-run"][data-id="142"]').click()
  await expect(button(prototype, '仅重跑失败项')).toBeEnabled()
  await captureDesign(info, '失败证据', page, prototype, {
    packed: ['.db-runs-split > :first-child', '#run-detail'],
    'open-design': ['.runs-split > :first-child', '#run-detail'],
  })
  await prototype.close()
  await record(info, '试跑两次与反例', { first, second, bad })

  await tab(page, '测试用例').click()
  await newCase(page)
  await page.getByLabel('用例名称').fill(controlName)
  await page.locator('#case-capability').selectOption('select')
  await field(page, 1, 'phrase').fill('请标出右线第一段')
  await field(page, 1, 'action').selectOption('select')
  await field(page, 1, 'target').fill('segment:86001')
  await field(page, 1, 'page').selectOption('overview')
  await field(page, 1, 'expected').fill('segment:86001')
  await button(page, '保存草稿').click()
  await button(page, '查看全部用例').click()
  const control = caseRow(page, controlName)
  await expect(control).toBeVisible()
  const controlId = Number(await control.getAttribute('data-case'))
  expect((await clickRun(page, button(control, '试跑 v1'), `/cases/${controlId}/versions/1/run`)).status).toBe('passed')
  await tab(page, '测试用例').click()
  await button(control, '加入回归集').click()
  await expect(control).toContainText('已入组 v1')
  // 在隔离种子里暂时排除 86102，产生一条真实失败、一条通过的批次。复跑前恢复原绑定。
  let suite
  try {
    must(await bindSpaces(runner.origin, 'scene-s1', [86101]), 200, '暂时缩小单体格装配')
    suite = await clickSuite(page)
    expect(suite.cases.map(item => [item.caseId, item.version, item.passed])).toEqual([[caseId, 1, false], [controlId, 1, true]])
    expect(suite.cases[0].rounds[1].result.status).toBe('outside-viewport')
  } finally {
    must(await bindSpaces(runner.origin, 'scene-s1', [tunnel.id]), 200, '恢复单体格种子')
  }
  // 失败项复跑版本默认按原失败版本；切到当前回归集版本时提示随之更新，默认流程不受影响。
  const retryMode = page.getByLabel('失败项复跑版本')
  await expect(retryMode).toHaveValue('original')
  await expect(page.locator('.db-retry-hint')).toHaveText('按原失败批次记录的版本复跑')
  await retryMode.selectOption('latest-suite')
  await expect(page.locator('.db-retry-hint')).toHaveText('按失败用例当前在回归集中的版本复跑')
  await retryMode.selectOption('original')
  const retryCall = page.waitForRequest(request => new URL(request.url()).pathname === api + `/runs/${suite.id}/retry-failed`)
  const retry = await clickRun(page, button(page, '仅重跑失败项'), `/runs/${suite.id}/retry-failed`)
  expect((await retryCall).postDataJSON()).toEqual({ mode: 'original' })
  expect(retry.sourceRunId).toBe(suite.id)
  expect(retry.cases.map(item => [item.caseId, item.version])).toEqual([[caseId, 1]])
  assertOverlap(retry, 1)
  await button(page, '与上次比较').click()
  const comparison = page.getByRole('region', { name: '同一用例的两次运行' })
  await expect(comparison).toContainText(runTitle(suite) + ' · v1')
  await expect(comparison).toContainText(runTitle(retry) + ' · v1')
  await expect(comparison).toContainText('sha256:' + state.tarballs.main.sha256)
  await expect(comparison).toContainText(runner.profile)
  await expect(comparison).toContainText('tiandong-dialogue-v1')
  await expect(comparison).toContainText('第 2 轮')
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(narrow.width)
  await record(info, '批次与失败项复跑', { suite, retry, comparison: await get(workbench.origin, `/runs/${retry.id}/compare?caseId=${caseId}`) })
  await recordShot(info, '390x844-失败项复跑比较', await page.screenshot({ fullPage: true }))

  // 基线下拉可指定任意更早的同用例运行。
  const baseline = page.getByLabel('对比基线运行')
  await expect(baseline).toHaveValue('')
  await baseline.selectOption(String(second.id))
  await expect(button(page, '比较所选运行')).toBeEnabled()
  await button(page, '比较所选运行').click()
  await expect(comparison).toContainText(runTitle(second) + ' · v1')
  await expect(comparison).not.toContainText(runTitle(suite) + ' · v1')
  await expect(button(page, '比较所选运行')).toBeEnabled()
  const picked = await get(workbench.origin, `/runs/${retry.id}/compare?caseId=${caseId}&baselineRunId=${second.id}`)
  expect([picked.previous.runId, picked.current.runId]).toEqual([second.id, retry.id])
  await record(info, '指定基线对比', picked)

  // 从历史重新载入，核对结果独立于当前草稿和当前选择。
  await page.reload()
  await tab(page, '运行记录').click()
  await page.locator(`[data-action="choose-run"][data-id="${first.id}"]`).click()
  await expect(report).toContainText(overlapName + ' · v1')
  expect(await get(workbench.origin, '/runs/' + first.id)).toEqual({ run: first })

  // 版本回滚：v3 试跑通过并入组后，把回归集切回 v1。
  await tab(page, '测试用例').click()
  await button(row, '编辑').click()
  await field(page, 2, 'expected').fill('segment:86102')
  await button(page, '保存草稿').click()
  await expect(row).toContainText('v3')
  const third = await clickRun(page, button(row, '试跑 v3'), `/cases/${caseId}/versions/3/run`)
  assertOverlap(third, 3)
  await tab(page, '测试用例').click()
  await button(row, '加入回归集').click()
  await expect(row).toContainText('已入组 v3')
  await button(row, '编辑').click()
  const history = page.locator('#version-history details[data-version="1"]')
  await expect(history.locator('summary')).toContainText('试跑通过')
  await history.locator('summary').click()
  await button(history, '将回归集切回 v1').click()
  await expect(history.locator('summary')).toContainText('回归集')
  await page.getByRole('button', { name: '返回用例列表', exact: true }).click()
  await expect(row).toContainText('已入组 v1')
  const rolledBack = (await get(workbench.origin, '/cases')).cases.find(item => item.id === caseId)
  expect(rolledBack).toMatchObject({ revision: 3, suiteRevision: 1, archived: false })

  // 生命周期：有运行记录的用例不能物理删除，入组时不能归档；归档后默认隐藏、不能入组，可恢复。
  const rowById = page.locator(`#case-rows article[data-case="${caseId}"]`)
  await expect(button(row, '删除草稿')).toHaveCount(0)
  await expect(button(row, '归档')).toBeDisabled()
  page.once('dialog', dialog => dialog.accept())
  await button(row, '移出回归集').click()
  await expect(row).toContainText('未入组')
  await expect(button(row, '删除草稿')).toHaveCount(0)
  page.once('dialog', dialog => dialog.accept())
  await button(row, '归档').click()
  await expect(rowById).toHaveCount(0)
  await expect(page.locator('#suite-summary')).toHaveText('1 条用例 · 回归集 1 条')
  const caseIds = suffix => get(workbench.origin, '/cases' + suffix).then(data => data.cases.map(item => item.id).sort((a, b) => a - b))
  expect(await caseIds('')).toEqual([controlId])
  expect(await caseIds('?archived=1')).toEqual([caseId, controlId].sort((a, b) => a - b))
  await button(page, '显示已归档').click()
  await expect(rowById).toContainText('已归档')
  await expect(button(rowById, '加入回归集')).toHaveCount(0)
  page.once('dialog', dialog => dialog.accept())
  await button(rowById, '取消归档').click()
  await expect(rowById).not.toContainText('已归档')
  await expect(button(rowById, '试跑 v3')).toBeEnabled()

  // 从未运行且未入组的草稿可以物理删除。
  const draftName = '从未运行的草稿'
  await newCase(page)
  await page.getByLabel('用例名称').fill(draftName)
  await field(page, 1, 'phrase').fill('看看这一段')
  await field(page, 1, 'target').fill('segment:86102')
  await field(page, 1, 'expected').fill('segment:86102')
  await button(page, '保存草稿').click()
  const draft = caseRow(page, draftName)
  await expect(draft).toContainText('还没有运行记录')
  page.once('dialog', dialog => dialog.accept())
  await button(draft, '删除草稿').click()
  await expect(draft).toHaveCount(0)
  const remaining = await caseIds('?archived=1')
  expect(remaining).toEqual([caseId, controlId].sort((a, b) => a - b))
  await record(info, '版本回滚与生命周期', { third, rolledBack, remaining })
})

test.describe('仅工作台 profile', () => {
  test.use({ baseURL: empty?.origin })
  test('AC6：仅装配工作台的能力空态与受保护管理入口 @packed @smoke', async ({ page }, info) => {
    await page.goto(path)
    await expect(page.getByText('当前 profile 尚未装配提供会话能力的业务插件。')).toBeVisible()
    await expect(page.locator('[data-action="new-case"]')).toBeDisabled()
    const catalog = await get(empty.origin, '/catalog')
    expect(catalog.capabilities).toEqual([])
    expect(catalog.runner.configured).toBe(false)
    expect((await call(empty.origin, '/twin/scene-overview')).status).toBe(404)
    await record(info, '单独装配', catalog)
  })
})

test('AC6：Cordis 停用工作台后移除路由和菜单，正式视口仍接受选中与聚焦 @packed @smoke @webgl', async ({ page, context }, info) => {
  await seedDialogueBoard(workbench.origin)
  await page.goto('/twin/monomer-overview')
  await expect(page.getByRole('link', { name: '会话能力', exact: true })).toBeVisible()
  await writeFile(join(workbench.profileDir, 'disable-dialogue-workbench'), '')
  await expect.poll(async () => (await call(workbench.origin, path)).status, { timeout: 15_000 }).toBe(404)
  expect((await call(workbench.origin, api + '/catalog')).status).toBe(404)
  expect((await call(workbench.origin, path + '/assets/dialogue-workbench.js')).status).toBe(404)
  await page.reload()
  await expect(page.getByRole('link', { name: '会话能力', exact: true })).toHaveCount(0)
  const board = await context.newPage()
  await openAssemblyBoard(board, workbench.origin, '/twin/scene-overview', 'layout-overview')
  const send = await openAssemblyChat(await context.newPage(), workbench)
  const selected = await send('选中segment:86102')
  const focused = await send('聚焦segment:86102')
  expect(selected.result.receipt.result).toMatchObject({ action: 'select', status: 'applied', object: { kind: 'segment', id: 86102 } })
  expect(focused.result.receipt.result).toMatchObject({ action: 'focus', status: 'applied', object: { kind: 'segment', id: 86102 } })
  await record(info, '停用工作台后仍有正式工具回执', { selected, focused })
})
