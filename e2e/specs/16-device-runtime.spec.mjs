// Exercise the installed plugins and real board. The GLB deliberately has only one
// mesh so pixel evidence exercises the lane indicator's material fallback.
import { expect, test, recordShot, pixelDiffOnPage } from '../harness/assertions.mjs'
import {
  configureSources,
  placeDevice,
  makeEndpoint,
  commandFrom,
  compareScreens,
  verifyCardPolling,
} from '../harness/device-workbench.mjs'
import { openBoard, markCanvases } from '../harness/boards.mjs'
import { runContext } from '../harness/run-context.mjs'
import { call, must } from '../harness/seed-minimal.mjs'

test('正式大屏热绑定设备、经 SSE 切色并在原画布降级 @packed @smoke @webgl', async ({
  page,
  browser,
  context,
  monitor,
}, info) => {
  test.setTimeout(240000)
  const base = runContext().hosts.a.origin,
    api = '/twin/api/device-runtime'
  const request = async (path, method = 'GET', body) =>
    must(await call(base, path, { method, body }), path === api + '/commands' ? 202 : 200, path).body
  for (const plugin of ['data-sources', 'device-linkage', 'device-gateway', 'device-simulator'])
    await request('/twin/api/plugins/' + plugin + '/enable', 'POST')
  const { instanceId } = await placeDevice(base, 'E2E Lane')
  const work = await context.newPage()
  await configureSources(work, base)
  await work.goto(base + '/twin/device-linkage?businessId=' + instanceId)
  await expect(work.locator('#workspace h2').first()).toContainText('E2E Lane')
  await openBoard(page, '/twin/scene-overview')
  const canvas = page.locator('.formal-part canvas')
  await expect(page.locator('.formal-part')).toHaveAttribute('data-phase', 'settled')
  await markCanvases(page)
  await makeEndpoint(work, 'lane', 'lane_indicator')
  let lastCommandId
  for (const [action, channel] of [
    ['green_arrow', 1],
    ['red_cross', 0],
  ]) {
    lastCommandId = await commandFrom(work, action === 'green_arrow' ? '正向' : '禁行')
    await expect
      .poll(
        async () => {
          const png = await canvas.screenshot()
          return page.evaluate(
            async ({ b64, channel }) => {
              const img = new Image()
              img.src = 'data:image/png;base64,' + b64
              await img.decode()
              const ctx = new OffscreenCanvas(img.width, img.height).getContext('2d')
              ctx.drawImage(img, 0, 0)
              const { data } = ctx.getImageData(0, 0, img.width, img.height)
              let colored = 0
              for (let i = 0; i < data.length; i += 4) {
                if (
                  data[i + channel] > 100 &&
                  data[i + channel] > 1.5 * Math.max(data[i + 1 - channel], data[i + 2])
                )
                  colored++
              }
              return colored
            },
            { b64: png.toString('base64'), channel },
          )
        },
        { timeout: 30000 },
      )
      .toBeGreaterThan(500)
    await recordShot(info, action, await canvas.screenshot())
  }
  const consolePage = await context.newPage()
  await consolePage.goto(base + '/twin/device-simulator?sourceId=sim')
  await consolePage.getByRole('button', { name: /lane.*个活跃订阅/ }).click()
  const log = consolePage.locator('.entry').filter({ hasText: lastCommandId })
  await expect(log.filter({ hasText: '收到请求' })).toHaveCount(1)
  await expect(log.filter({ hasText: '已受理' })).toHaveCount(1)
  await expect(log.filter({ hasText: '执行成功' })).toHaveCount(1)
  const commandIds = await log.locator('code').allTextContents()
  expect(new Set(commandIds).size).toBe(1)
  await recordShot(info, 'simulator-execution-log', await consolePage.screenshot())
  await consolePage.close()
  await makeEndpoint(work, 'fan', 'jet_fan')
  await work.getByText('查看继承与配置单台覆写').click()
  await work
    .getByLabel('单台角色覆写 JSON')
    .fill(JSON.stringify({ rotor: { pivot: [0, 0, 0], axis: [0, 0, 1] } }))
  await work.getByRole('button', { name: '保存单台覆写' }).click()
  await expect(work.getByText('已保存动作配置。')).toBeVisible()
  await commandFrom(work, '反转', 36)
  const difference = async () => {
    await page.bringToFront()
    const first = await canvas.screenshot()
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    )
    return (await pixelDiffOnPage(page, first, await canvas.screenshot())).count
  }
  await expect.poll(difference, { timeout: 30000 }).toBeGreaterThan(500)
  await recordShot(info, 'running-reverse', await canvas.screenshot())
  await commandFrom(work, '停机')
  await expect.poll(difference, { timeout: 30000 }).toBe(0)
  await work.getByText('模拟调试', { exact: true }).click()
  await work.getByRole('button', { name: '注入故障' }).click()
  await expect(work.locator('.band .state')).toHaveText('故障告警')
  await work.getByRole('button', { name: '切离线' }).click()
  await expect(work.locator('.band .state')).toHaveText('离线')
  await work.getByRole('button', { name: '恢复采样' }).click()
  await expect(work.locator('.band .state')).toHaveText('已停机')
  // The separate role edit advanced the binding revision; preserve the original editor draft.
  monitor.expectStatus('PUT', api + '/bindings', 409)
  await work.getByRole('button', { name: '保存绑定', exact: true }).click()
  await expect(work.getByText(/409 冲突/)).toBeVisible()
  await work.getByRole('button', { name: '重读核对' }).click()
  await work.getByRole('button', { name: '载入服务器版本' }).click()
  await work.getByText('查看继承与配置单台覆写').click()
  await work.getByText('模拟调试', { exact: true }).click()
  await compareScreens(browser, 'device-linkage', work, info)
  await work.getByRole('link', { name: '装配管理 ↗' }).click()
  const assembly = work
  const card = assembly.getByRole('region', { name: '物理实时状态' })
  await expect(card).toContainText('已停机')
  await expect(card.getByRole('link')).toHaveAttribute(
    'href',
    '/twin/device-linkage?businessId=' + instanceId,
  )
  await compareScreens(browser, 'assembly-status-card', assembly, info)
  await assembly.getByRole('button', { name: '登记状态' }).click()
  const draft = assembly.getByLabel('当前状态')
  await draft.fill('例行检修中')
  await verifyCardPolling(assembly)
  await expect(draft).toHaveValue('例行检修中')
  const manager = await context.newPage()
  await manager.goto(base + '/twin/plugins')
  manager.on('dialog', (dialog) => dialog.accept())
  const layout = page.waitForResponse((res) => res.url().includes('/twin/api/formal-scene?layout='))
  await manager.getByRole('button', { name: '停用 设备联动', exact: true }).click()
  const fresh = await (await layout).json()
  expect(fresh.contributors.map((row) => row.key)).not.toContain('device-linkage')
  await expect(canvas).toHaveAttribute('data-e2e-kept', 'yes')
  await expect(card).toHaveCount(0, { timeout: 12000 })
  await expect(draft).toHaveValue('例行检修中')
  await assembly.getByRole('button', { name: '保存状态' }).click()
  await expect(assembly.getByText('例行检修中', { exact: true })).toBeVisible()
  await expect(assembly.locator('#admin-menu a[href="/twin/device-linkage"]')).toHaveCount(0)
  await manager.getByRole('button', { name: '启用 设备联动', exact: true }).click()
  await expect(card).toContainText('已停机', { timeout: 15000 })
  await expect(assembly.locator('#admin-menu a[href="/twin/device-linkage"]')).toHaveCount(1)
})
