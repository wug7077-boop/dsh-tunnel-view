import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { createRun, install, start, stop, reclaim } from '../harness/dsh-sandbox.mjs'
import { expect, record, recordShot, settle, test } from '../harness/assertions.mjs'
import { runContext } from '../harness/run-context.mjs'
import { call, line, must } from '../harness/seed-minimal.mjs'

const query = '?lineTagId=' + line.tagId
const editor = '/twin/mileage-calibration' + query
const configPath = '/twin/api/mileage-config'
const api = configPath + query
const prototypeDir = new URL('../../docs/explanation/design/twin-monomer-prototype/', import.meta.url)
const webDir = new URL('../../web/', import.meta.url)

async function current(page) {
  const response = await page.request.get(api)
  expect(response.status()).toBe(200)
  return (await response.json()).data
}

async function action(page, button, method, path = api, status = 200) {
  const response = page.waitForResponse(res => res.url().endsWith(path) && res.request().method() === method)
  await page.locator(button).click()
  const result = await response
  expect(result.status()).toBe(status)
  return (await result.json()).data
}

async function layout(page, width, isPrototype = false) {
  const grid = page.locator('.calibration-split')
  const panels = await grid.locator(':scope > section').evaluateAll(nodes => nodes.map(node => {
    const { x, y, right, bottom } = node.getBoundingClientRect()
    return { x, y, right, bottom }
  }))
  const [form, preview] = panels
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
  if (width === 390) expect(preview.y).toBeGreaterThanOrEqual(form.bottom)
  else expect(preview.x).toBeGreaterThanOrEqual(form.right)
  const controls = isPrototype
    ? ['no-calibration', 'preview-cal-btn', 'save-cal-btn', 'restore-default-btn']
    : ['calibration-line', 'no-calibration', 'preview-calibration', 'save-calibration', 'restore-calibration']
  for (const id of controls) {
    const control = page.locator('#' + id)
    await control.scrollIntoViewIfNeeded()
    const uncovered = await control.evaluate(node => {
      const { x, y, width, height } = node.getBoundingClientRect()
      return node.contains(document.elementFromPoint(x + width / 2, y + height / 2))
    })
    expect(uncovered, id + ' 应在视口内且无遮挡').toBe(true)
  }
  await page.evaluate(() => window.scrollTo(0, 0))
  return panels
}

test('标定试算与双尺寸原型对照、单体总览与诊断联查、并发冲突保留草稿、无标定与恢复默认 @packed', async ({ page, context, monitor }, info) => {
  await page.goto(editor)
  await expect(page.locator('h1')).toHaveText('里程标定与校核')
  await expect(page.locator('#config-source')).toContainText('只读快照基线')
  await expect(page.locator('#config-meta')).toContainText('更新于')
  await expect(page.locator('#baseline-toggle-btn')).toContainText('快照基线参数对照')
  const chainage = page.locator('[name="originChainage"]')
  await expect(chainage).toHaveValue('8005')
  const baseline = await current(page)
  expect(baseline).toMatchObject({ source: 'snapshot', revision: 0, editable: true })
  await chainage.fill('8105')
  const preview = await action(page, '#preview-calibration', 'POST', configPath + '/preview' + query)
  expect(preview.draftSummary.mismatchCount).toBeGreaterThan(preview.currentSummary.mismatchCount)
  expect(preview.sampleSpans[0].deltaMidMeters).toBe(100)
  await expect(page.locator('#sample-spans')).toContainText('100')
  await expect(page.locator('#diagnostic-changes')).toContainText('mileage-mismatch')
  await expect(page.locator('#reset-draft')).toBeEnabled()
  await action(page, '#reset-draft', 'POST', configPath + '/preview' + query)
  await expect(chainage).toHaveValue('8005')
  await expect(page.locator('#reset-draft')).toBeDisabled()
  await chainage.fill('8105')
  expect(await current(page)).toEqual(baseline)

  const draftPrefix = '/__e2e__/twin-monomer-prototype/'
  await context.route('**' + draftPrefix + '**', route => {
    const rel = new URL(route.request().url()).pathname.slice(draftPrefix.length)
    const types = {
      'mileage-calibration.html': 'text/html',
      'monomer-overview.html': 'text/html',
      'twin-monomer.css': 'text/css',
      'twin-monomer-app.js': 'application/javascript',
      '_shared/data.json': 'application/json',
    }
    if (!Object.hasOwn(types, rel)) return route.abort()
    return route.fulfill({ path: fileURLToPath(new URL(rel, prototypeDir)), contentType: types[rel] + '; charset=utf-8' })
  })
  await context.route('**/web/open-design.css', route =>
    route.fulfill({ path: fileURLToPath(new URL('open-design.css', webDir)), contentType: 'text/css; charset=utf-8' }))

  const reference = await context.newPage()
  try {
    await reference.goto(draftPrefix + 'mileage-calibration.html')
    for (const size of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      const positions = []
      for (const [label, target, isProto] of [['原型', reference, true], ['实包', page, false]]) {
        await target.setViewportSize(size)
        await settle(target)
        const panels = await layout(target, size.width, isProto)
        positions.push(panels.map(({ x, right }) => [Math.round(x), Math.round(right)]))
        await record(info, label + size.width + '双栏位置', panels)
        await recordShot(info, label + size.width, await target.screenshot({ fullPage: true }))
      }
      expect(positions[1]).toEqual(positions[0])
    }
  } finally {
    await reference.close()
  }

  const saved = await action(page, '#save-calibration', 'PUT')
  expect(saved).toMatchObject({ revision: 1, source: 'store', calibration: { originChainage: 8105 } })
  await page.reload()
  await expect(chainage).toHaveValue('8105')

  // 合并后的健康诊断标签直接展示全线线路概览与偏差告警，并支持下钻到单体总览
  await page.locator('#tab-diagnostics').click()
  await expect(page.locator('#line-overview-text')).toContainText('已接入 2 条线路')
  await expect(page.locator('#diagnostic-warnings')).toContainText('段名桩号与派生里程有偏差')
  await expect(page.locator('#diagnostic-warnings')).toContainText('派生里程中点 8105')
  await expect(page.locator('main')).not.toContainText('tw_segment_layout')
  await expect(page.locator('main')).not.toContainText('Config.mileage.calibration')
  const drill = page
    .locator('#diagnostic-warnings [data-code="mileage-mismatch"] a')
    .first()
  await expect(drill).toHaveAttribute('href', '/twin/monomer-overview?tagId=86001&lineTagId=' + line.tagId)
  await drill.click()
  await expect(page).toHaveURL(new RegExp('/twin/monomer-overview\\?tagId=86001&lineTagId=' + line.tagId))
  await expect(page.locator('#segment-name')).toHaveText('YK8_000-010')
  await expect(page.locator('#segment-ledger-body')).toContainText('K8+100–K8+110')

  // 展开高级测量参数时读取参考点与弯曲配置（最小种子未采集，预期 503）
  monitor.expectStatus('GET', '/twin/api/reference-point?lineTagId=' + line.tagId + '&tagId=86001', 503)
  monitor.expectStatus('GET', '/twin/api/linear-bend-config?lineTagId=' + line.tagId, 503)
  await page.locator('#detail-adv-toggle').click()
  await expect(page.locator('#reference-status')).toContainText('尚未采集')

  // 单体总览按段号筛选与导出筛选 CSV
  await page.locator('#overview-search-input').fill('#86002')
  await page.locator('#overview-search-submit').click()
  await expect(page.locator('#export-ledger-btn')).toHaveText('导出当前筛选（1 条）')
  await expect(page.locator('#export-all-btn')).toBeVisible()
  const downloading = page.waitForEvent('download')
  await page.locator('#export-ledger-btn').click()
  const exported = await downloading
  expect(exported.suggestedFilename()).toMatch(/-layout\.csv$/)
  const csv = await readFile(await exported.path(), 'utf8')
  expect(csv).toContain('YK8_010-020')
  expect(csv).not.toContain('YK8_000-010')

  // 回到里程标定页验证并发冲突、无标定与恢复快照默认
  await page.goto(editor)
  await expect(chainage).toHaveValue('8105')

  await chainage.fill('8205')
  const other = await page.request.put(api, { data: { calibration: { ...saved.calibration, originChainage: 8305 },
    thresholds: saved.thresholds, expectRevision: 1 } })
  expect(other.status()).toBe(200)
  monitor.expectStatus('PUT', api, 409)
  await action(page, '#save-calibration', 'PUT', api, 409)
  await expect(page.locator('#reload-calibration')).toBeVisible()
  await expect(chainage).toHaveValue('8205')
  await expect(page.locator('#conflict-compare')).toBeVisible()
  await expect(page.locator('#conflict-compare tr[data-changed]')).toContainText('起算桩号')
  await expect(page.locator('#conflict-compare')).toContainText('K8+305')
  await page.locator('#reload-calibration').click()
  await expect(chainage).toHaveValue('8305')

  await page.locator('#no-calibration').check()
  const absent = await action(page, '#save-calibration', 'PUT')
  expect(absent).toMatchObject({ source: 'store', revision: 3, calibration: null, available: false })
  await page.reload()
  await expect(page.locator('#no-calibration')).toBeChecked()
  expect((await page.request.get('/twin/api/chainage' + query + '&chainage=8005')).status()).toBe(422)

  page.once('dialog', dialog => dialog.accept())
  expect(await action(page, '#restore-calibration', 'DELETE')).toEqual(baseline)
  await expect(chainage).toHaveValue('8005')
  expect(await current(page)).toEqual(baseline)
})

test('同一实包与数据目录重启后保留标定覆写 @packed', async ({}, testInfo) => {
  test.setTimeout(360_000)
  const state = runContext()
  const sandbox = await createRun(state.runId + '-mileage-restart', testInfo.outputPath('restart'))
  const route = '/twin/api/mileage-config?lineTagId=' + line.tagId
  try {
    const installed = { ...await install(sandbox, 'a', state.tarballs) }
    const first = await start(sandbox, 'a')
    const initial = must(await call(first.origin, route), 200, '读取独立快照').body.data
    expect(initial).toMatchObject({ source: 'snapshot', revision: 0, editable: true })
    const calibration = { ...initial.calibration, originChainage: 9123.5, revision: 'restart-survey' }
    const thresholds = { mismatchMeters: 2.5 }
    const saved = must(await call(first.origin, route, {
      method: 'PUT', body: { expectRevision: 0, calibration, thresholds },
    }), 200, '写入重启前标定').body.data
    expect(saved).toMatchObject({ source: 'store', revision: 1, calibration, thresholds })
    await stop(sandbox, 'a')
    expect(first.reclaim).toMatchObject({ groupGone: true, closed: true, portReleased: true })

    // 保留已安装的 profile 和数据路径，第二次启动使用独立的进程及回收记录。
    sandbox.hosts.a = { ...installed }
    const second = await start(sandbox, 'a')
    const persisted = must(await call(second.origin, route), 200, '重启后回读标定').body.data
    expect(second.pid).not.toBe(first.pid)
    expect(persisted).toEqual(saved)
    const downstream = must(await call(second.origin, '/twin/api/mileage-calibration?lineTagId=' + line.tagId),
      200, '重启后回读有效标定').body.data
    expect(downstream).toMatchObject({ calibration, thresholds })
    await record(testInfo, '宿主重启标定回读', {
      firstPid: first.pid, secondPid: second.pid, stopped: first.reclaim,
      mainTarball: state.tarballs.main.sha256, persisted, downstream,
    })
  } finally {
    try {
      await stop(sandbox, 'a')
      if (sandbox.hosts.a?.pid) {
        expect(sandbox.hosts.a.reclaim).toMatchObject({ groupGone: true, closed: true, portReleased: true })
      }
    } finally {
      await reclaim(sandbox)
    }
  }
})
