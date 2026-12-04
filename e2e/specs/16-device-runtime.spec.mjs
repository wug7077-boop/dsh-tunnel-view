// Exercise the installed plugins and real board. The GLB deliberately has only one
// mesh so pixel evidence exercises the lane indicator's material fallback.
import { expect, test, recordShot, pixelDiff } from '../harness/assertions.mjs'
import {
  configureSources,
  makeEndpoint,
  commandFrom,
  compareScreens,
  verifyCardPolling,
} from '../harness/device-workbench.mjs'
import { openBoard, markCanvases } from '../harness/boards.mjs'
import { runContext } from '../harness/run-context.mjs'
import { call, minimalGlb, must, readBindings, segments } from '../harness/seed-minimal.mjs'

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
  for (const plugin of ['device-linkage', 'device-gateway', 'device-simulator'])
    await request('/twin/api/plugins/' + plugin + '/enable', 'POST')
  const meta = (await request('/twin/api/meta-models', 'POST', { name: 'E2E 实时车道指示器' })).data
  const path = '/twin/api/meta-models/' + meta.id
  const bytes = minimalGlb()
  const version = (
    await request(path + '/versions/presign-upload', 'POST', { fileName: 'lane.glb', fileSize: bytes.length })
  ).data
  must(
    await call(base, version.uploadUrl, { method: 'PUT', type: 'model/gltf-binary', body: bytes }),
    204,
    '上传模型',
  )
  await request('/twin/api/meta-models/versions/' + version.versionId + '/confirm', 'POST')
  await request(path + '/versions/' + version.versionId + '/publish', 'POST')
  const { instanceId } = (await request(path + '/instances', 'POST', { tagName: 'E2E Lane' })).data
  await request('/twin/api/spaces/import', 'POST')
  const spaceId = segments[0].tagId
  const detail = (await request('/twin/api/engineering-objects/placement/' + instanceId)).data
  await request('/twin/api/spaces/placements/' + instanceId, 'PUT', {
    spaceId,
    expectRevision: detail.object.revision,
    anchor: { kind: 'world', position: [0, 0, 0], rotation: [0, 0, 0] },
  })
  const selection = await readBindings(base)
  await request('/twin/api/formal-scene/containers', 'POST', {
    id: 'scene-s0',
    spaceIds: [spaceId],
    expectRevision: selection.revision,
  })
  const work = await context.newPage()
  await configureSources(work, base)
  await work.goto(base + '/twin/device-linkage?businessId=' + instanceId)
  await expect(work.locator('#workspace h2').first()).toContainText('E2E Lane')
  await openBoard(page, '/twin/scene-overview')
  const canvas = page.locator('.formal-part canvas')
  await expect(page.locator('.formal-part')).toHaveAttribute('data-phase', 'settled')
  await markCanvases(page)
  await makeEndpoint(work, 'lane', 'lane_indicator')
  await expect(work.getByRole('link', { name: '在大屏中聚焦查看 ↗' })).toHaveAttribute(
    'href',
    '/twin/scene-overview?focusPlacement=' + instanceId,
  )
  // 仍被引用的设备与端点在界面上说明原因并禁用删除。
  await expect(work.getByRole('button', { name: '删除设备', exact: true })).toBeDisabled()
  await expect(work.getByRole('button', { name: '删除端点', exact: true })).toBeDisabled()
  await expect(work.getByText('设备仍有 1 个端点，删除前需先删除这些端点。')).toBeVisible()
  await expect(work.getByText('端点仍被 1 个绑定引用，删除前需先解绑。')).toBeVisible()
  for (const [action, channel] of [
    ['green_arrow', 1],
    ['red_cross', 0],
  ]) {
    await commandFrom(work, action === 'green_arrow' ? '正向' : '禁行')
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
  await makeEndpoint(work, 'fan', 'jet_fan')
  // 端点表单按设备档案列出映射行并与高级 JSON 同步；保存后回读，再还原为空映射。
  const fanPointMap = async () =>
    (await request(api + '/endpoints')).data.find((row) => row.id === 'fan').pointMap
  for (const [typed, loaded, saved] of [
    ['fan_rpm', '', { rpm: 'fan_rpm' }],
    ['', 'fan_rpm', {}],
  ]) {
    await work.getByRole('button', { name: '编辑端点', exact: true }).click()
    const form = work.getByRole('form', { name: '编辑端点' })
    await expect(form.getByRole('group', { name: '逻辑点位映射' }).locator('input')).toHaveCount(4)
    await expect(form.getByRole('group', { name: '动作映射' }).locator('input')).toHaveCount(3)
    const rpm = form.getByLabel('rpm → 物理点位', { exact: true })
    await expect(rpm).toHaveValue(loaded)
    await rpm.fill(typed)
    await expect(form.getByLabel('点位映射 JSON')).toHaveValue(typed ? /"rpm": "fan_rpm"/ : '{}')
    await form.getByRole('button', { name: '保存端点' }).click()
    await expect(form).toHaveCount(0)
    expect(await fanPointMap()).toEqual(saved)
  }
  await work.getByText('查看继承与配置单台覆写').click()
  await work
    .getByLabel('单台角色覆写 JSON')
    .fill(JSON.stringify({ rotor: { pivot: [0, 0, 0], axis: [0, 0, 1] } }))
  await work.getByRole('button', { name: '保存单台覆写' }).click()
  await expect(work.getByText('已保存动作配置。')).toBeVisible()
  await commandFrom(work, '反转', 36)
  const difference = async () => {
    const first = await canvas.screenshot()
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    )
    return (await pixelDiff(browser, first, await canvas.screenshot())).count
  }
  await expect.poll(difference, { timeout: 30000 }).toBeGreaterThan(500)
  await recordShot(info, 'running-reverse', await canvas.screenshot())
  await commandFrom(work, '停机')
  await expect.poll(difference).toBe(0)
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
  // 单独留一页持续订阅，用于核对插件停用再启用后无需刷新即可自动恢复。
  const watch = await context.newPage()
  await watch.goto(base + '/twin/device-linkage?businessId=' + instanceId)
  await expect(watch.locator('.band .state')).toHaveText('已停机')
  // 该页的聚焦发现已读完后才停用插件，停用期间本页不再发出已移除接口的请求。
  await expect(watch.getByRole('link', { name: '在大屏中聚焦查看 ↗' })).toHaveAttribute(
    'href',
    '/twin/scene-overview?focusPlacement=' + instanceId,
  )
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
  // 停用期间持续打开的联动页提示连接中断，并说明停用原因。
  const notice = watch.locator('article.hero p.notice')
  await expect(notice).toHaveText('设备联动已停用')
  await expect(watch.locator('.band .state')).toHaveText('连接中断')
  await manager.getByRole('button', { name: '启用 设备联动', exact: true }).click()
  await expect(card).toContainText('已停机', { timeout: 15000 })
  await expect(assembly.locator('#admin-menu a[href="/twin/device-linkage"]')).toHaveCount(1)
  // 插件恢复后该页无需刷新，按 5s→15s 低频探测自动重新订阅。
  await expect(notice).toHaveCount(0, { timeout: 25000 })
  await expect(watch.locator('.band .state')).toHaveText('已停机')
  // 关闭恢复观察页，释放其占用的 2 条 SSE，避免双联动页加大屏占满 HTTP/1.1 同源 6 连接上限。
  await watch.close()
  must(await call(base, '/twin/api/formal-scene/layouts', {
    method: 'POST',
    body: { id: 'e2e-focus', name: 'E2E 聚焦布局', gridTemplate: 'single', slots: [{ containerId: 'scene-s0' }] },
  }), 200, '新建正式布局')
  await request(path + '/modules', 'PUT', {
    expectModules: [],
    modules: [{ moduleKey: 'blade', name: '叶轮网格', revision: 1, meshNodeIds: [] }],
  })
  await work.goto(base + '/twin/device-linkage?businessId=' + instanceId)
  await expect(work.getByRole('link', { name: '在大屏中聚焦查看 ↗' })).toHaveAttribute(
    'href',
    '/twin/scene?layout=e2e-focus&focusPlacement=' + instanceId,
  )
  // 3D 口径只统计已绑定设备；未绑定实例的「未验证」芯片为 0。
  await expect(work.locator('#overview').getByRole('button', { name: /^未验证\s/ })).toHaveText('未验证 0')
  // 元模型角色映射在本页新建：角色取档案的自由角色，模块取当前发布的模块。
  await work.getByText('查看继承与配置单台覆写').click()
  await work.getByRole('button', { name: '新建角色映射', exact: true }).click()
  const roleForm = work.getByRole('form', { name: '新建角色映射' })
  await roleForm.getByLabel('模块').selectOption('blade')
  await roleForm.getByRole('button', { name: '保存角色映射' }).click()
  await expect(work.getByText('已保存角色映射。')).toBeVisible()
  await expect(work.getByRole('button', { name: '编辑 rotor 映射' })).toBeVisible()
  expect((await request(api + '/role-maps')).data).toHaveLength(1)
  // 界面禁用之外由后端引用保护兜底：删除仍被绑定引用的端点返回 409，端点保留。
  const fan = (await request(api + '/endpoints')).data.find((row) => row.id === 'fan')
  must(
    await call(base, api + '/endpoints', { method: 'DELETE', body: { id: 'fan', expectRevision: fan.revision } }),
    409,
    '删除被绑定引用的端点',
  )
  expect((await request(api + '/endpoints')).data.some((row) => row.id === 'fan')).toBe(true)
})
