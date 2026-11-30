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
  await page.locator('#case-capability').selectOption('focus')
  await field(page, 1, 'phrase').fill(firstPhrase)
  await field(page, 1, 'action').selectOption('focus')
  await field(page, 1, 'target').fill('ZK8+009')
  await field(page, 1, 'page').selectOption('work')
  await field(page, 1, 'slot').selectOption('screen-a')
  await field(page, 1, 'outcome').selectOption('ambiguous')
  await field(page, 1, 'candidates').fill('segment:86101、segment:86102')
  await page.locator('[data-action="add-round"]').click()
  await expect(page.getByLabel('用例名称')).toHaveValue(overlapName)
  await field(page, 2, 'phrase').fill(secondPhrase)
  await field(page, 2, 'action').selectOption('confirm')
  await field(page, 2, 'target').fill('segment:86102')
  await field(page, 2, 'expected').fill('segment:86102')
  await expect(field(page, 2, 'slot')).toBeHidden()
  await tab(prototype, '测试用例').click()
  await prototype.locator('[data-action="edit-case"][data-id="overlap"]').click()
  await captureDesign(info, '逐轮录入', page, prototype, {
    packed: ['[data-round="0"] [data-field="action"]', '[data-round="0"] [data-field="target"]'],
    'open-design': ['#rounds select[data-field="action"]', '#rounds select[data-field="target"]'],
  }, { stackOnNarrow: false })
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

  await button(row, '编辑').click()
  await field(page, 2, 'expected').fill('segment:86101')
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
    suite = await clickRun(page, button(page, '运行回归集'), '/suite/run')
    expect(suite.cases.map(item => [item.caseId, item.version, item.passed])).toEqual([[caseId, 1, false], [controlId, 1, true]])
    expect(suite.cases[0].rounds[1].result.status).toBe('outside-viewport')
  } finally {
    must(await bindSpaces(runner.origin, 'scene-s1', [tunnel.id]), 200, '恢复单体格种子')
  }
  const retry = await clickRun(page, button(page, '仅重跑失败项'), `/runs/${suite.id}/retry-failed`)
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

  // 从历史重新载入，核对结果独立于当前草稿和当前选择。
  await page.reload()
  await tab(page, '运行记录').click()
  await page.locator(`[data-action="choose-run"][data-id="${first.id}"]`).click()
  await expect(report).toContainText(overlapName + ' · v1')
  expect(await get(workbench.origin, '/runs/' + first.id)).toEqual({ run: first })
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
  await page.goto('/twin/line-query')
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
