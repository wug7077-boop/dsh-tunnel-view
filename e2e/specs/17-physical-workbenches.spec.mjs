import { createServer } from 'node:http'
import { once } from 'node:events'
import { expect, test, record, recordShot, pixelDiffOnPage } from '../harness/assertions.mjs'
import { call, must, segments } from '../harness/seed-minimal.mjs'
import { placeDevice } from '../harness/device-workbench.mjs'
import { openBoard, markCanvases } from '../harness/boards.mjs'

test.use({ actionTimeout: 15000 })

async function checkCheckboxAlignment(scope, minimum) {
  const checks = await scope.locator('label.check').evaluateAll((labels) => labels.map((label) => {
    const checkbox = label.querySelector('input[type=checkbox]').getBoundingClientRect()
    const span = label.querySelector('span')
    const text = span.getBoundingClientRect()
    const midpoint = (rect) => rect.top + rect.height / 2
    return {
      name: span.textContent,
      inline: checkbox.right < text.left && Math.abs(midpoint(checkbox) - midpoint(text)) <= 1,
      singleLine: text.height <= parseFloat(getComputedStyle(span).lineHeight) + 1,
    }
  }))
  expect(checks.length).toBeGreaterThanOrEqual(minimum)
  for (const check of checks) {
    expect(check.inline, check.name).toBe(true)
    expect(check.singleLine, check.name).toBe(true)
  }
  return checks
}

async function compare(browser, page, slug, info) {
  const proto = await browser.newPage(),
    errors = []
  proto.on('pageerror', (e) => errors.push(e.message))
  try {
    await proto.goto(
      new URL('../../docs/explanation/design/' + slug + '-prototype/' + slug + '.html', import.meta.url).href,
    )
    for (const [width, height] of [
      [1440, 1000],
      [390, 844],
      [320, 844],
    ]) {
      const metrics = []
      for (const [name, p] of [
        ['prototype', proto],
        ['packed', page],
      ]) {
        await p.setViewportSize({ width, height })
        await p.locator('.cols').waitFor()
        await p.evaluate(async () => {
          await document.fonts.ready
          scrollTo({ top: 0, behavior: 'instant' })
        })
        const data = await p.evaluate(() => {
          const cols = document.querySelector('.cols'),
            left = cols.children[0].getBoundingClientRect(),
            right = cols.children[1].getBoundingClientRect()
          return {
            overflow: document.documentElement.scrollWidth - innerWidth,
            columns: getComputedStyle(cols).gridTemplateColumns.split(' ').length,
            split: left.right <= right.left,
            card: getComputedStyle(cols.children[0]).backgroundColor,
            ink: getComputedStyle(cols.querySelector('h2')).color,
            heading: document.querySelector('main h1').textContent,
            margin: left.x,
            gap: right.left - left.right,
          }
        })
        expect(data.overflow).toBe(0)
        expect(data.columns).toBe(width === 1440 ? 2 : 1)
        metrics.push(data)
        await recordShot(info, slug + '-' + name + '-' + width, await p.screenshot())
      }
      if (width < 760) {
        const toggle = page.getByRole('button', { name: '页面导航' })
        await toggle.click()
        await expect(page.locator('#admin-menu > section')).toHaveCount(5)
        await expect(page.locator('#admin-menu a[aria-current="page"]')).toHaveAttribute(
          'href',
          '/twin/' + slug,
        )
        await toggle.click()
      }
      const [a, b] = metrics
      for (const k of ['split', 'heading', 'card', 'ink']) expect(a[k], k).toEqual(b[k])
      if (width === 1440) expect(b.gap).toBe(a.gap)
      const simulator = slug === 'device-simulator'
      const checkboxes = simulator ? await checkCheckboxAlignment(page, 5) : []
      await page.getByRole('button', { name: simulator ? '＋ 新增点位' : '编辑连接配置' }).click()
      const dialog = page.getByRole('dialog')
      checkboxes.push(...await checkCheckboxAlignment(dialog, 1))
      await dialog.getByRole('button', { name: '取消' }).click()
      await record(info, slug + '-geometry-' + width, { prototype: a, packed: b, width, height, checkboxes })
    }
    expect(errors).toEqual([])
  } finally {
    await proto.close()
    await page.setViewportSize({ width: 1440, height: 1000 })
  }
}
async function addPoint(page, key, name, type, value, unit = '') {
  await page.getByRole('button', { name: '＋ 新增点位' }).click()
  const d = page.getByRole('dialog')
  await d.getByLabel('点位键名').fill(key)
  await d.getByLabel('点位名称').fill(name)
  await d.getByLabel('点位类型').selectOption(type)
  await d.getByLabel('单位', { exact: true }).fill(unit)
  if (type === 'enum') {
    await d.getByLabel('枚举项 1', { exact: true }).fill('idle')
    await d.getByRole('button', { name: '＋ 添加枚举项' }).click()
    await d.getByLabel('枚举项 2', { exact: true }).fill('active')
  }
  if (type === 'boolean') {
    await expect(d.getByRole('option', { name: '关闭 (false)' })).toHaveAttribute('value', 'false')
    await expect(d.getByRole('option', { name: '开启 (true)' })).toHaveAttribute('value', 'true')
    await d.getByLabel('初始值').selectOption(value)
  } else await d.getByLabel('初始值').fill(value)
  await d.getByRole('button', { name: '保存' }).click()
  await expect(d).toHaveCount(0)
}
function waitForSimulatorPut(page, collection) {
  return page.waitForResponse(
    (r) => r.url().endsWith('/device-simulator/' + collection) && r.request().method() === 'PUT',
  )
}
async function expectEditConflict(page, monitor, collection) {
  const dialog = page.getByRole('dialog')
  monitor.expectStatus('PUT', '/twin/api/device-simulator/' + collection, 409)
  const response = waitForSimulatorPut(page, collection)
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  expect((await response).status()).toBe(409)
  await expect(dialog.getByRole('alert')).toContainText('已刷新最新数据，请关闭弹窗后重开编辑。')
}
test('自由物理 I/O、下拉配对、动作与只读卡，三尺寸和生产装卸 @smoke @packed @webgl', async ({
  page,
  browser,
  context,
  baseURL,
  monitor,
}, info) => {
  test.setTimeout(240000)
  const req = async (path, method = 'GET', body) =>
    must(await call(baseURL, path, { method, body }), 200, path).body.data
  const installed = (await req('/twin/api/plugins')).plugins
  for (const plugin of ['data-sources', 'device-gateway', 'device-simulator', 'device-linkage'])
    if (installed.find((p) => p.id === plugin)?.status !== 'running')
      await req('/twin/api/plugins/' + plugin + '/enable', 'POST')
  const { instanceId, metaId } = await placeDevice(baseURL, 'E2E 自定义监测', segments[1].tagId)
  const gateway = createServer((request, res) => {
    const url = new URL(request.url, 'http://localhost')
    if (url.pathname !== '/events' || request.headers.authorization !== 'Bearer local-e2e') {
      res.writeHead(403).end()
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const ts = Date.now()
    res.write(
      'data: ' +
        JSON.stringify({
          type: 'points',
          ...Object.fromEntries(url.searchParams),
          online: true,
          seq: 1,
          ts,
          points: { ppm: { value: 21, quality: 'good', ts } },
        }) +
        '\n\n',
    )
  })
  gateway.listen(0, '127.0.0.1')
  await once(gateway, 'listening')
  try {
    await req('/twin/api/data-sources/sources', 'PUT', {
      driverKind: 'gateway',
      id: 'packed-gateway',
      name: '生产网关',
      enabled: true,
      expectRevision: 0,
      secretRef: 'PACKED_FIXTURE',
      driverConfig: {
        baseUrl: 'http://127.0.0.1:' + gateway.address().port,
        devices: [
          {
            name: '实体探头',
            externalDeviceKey: 'probe',
            points: [{ pointKey: 'ppm', name: 'CO', unit: 'ppm', type: 'number', access: 'ro' }],
          },
        ],
      },
    })
    await page.goto('/twin/data-sources')
    await expect(page.locator('#admin-menu [href="/twin/data-sources"]')).toHaveAttribute(
      'aria-current',
      'page',
    )
    await page.getByRole('button', { name: '＋ 新增数据源' }).click()
    const d = page.getByRole('dialog')
    await d.getByLabel('驱动种类').selectOption('simulator')
    await d.getByLabel('源 ID').fill('console')
    await d.getByLabel('源名称').fill('模拟 I/O 验收')
    await d.getByRole('button', { name: '保存' }).click()
    await page.getByRole('button', { name: '编辑连接配置' }).click()
    await d.getByLabel('源名称').fill('模拟 I/O 验收 · 草稿')
    await req('/twin/api/data-sources/sources', 'PUT', {
      id: 'console',
      driverKind: 'simulator',
      name: '后台更新',
      enabled: true,
      expectRevision: 1,
      driverConfig: {},
    })
    monitor.expectStatus('PUT', '/twin/api/data-sources/sources', 409)
    await d.getByRole('button', { name: '保存', exact: true }).click()
    await expect(d.getByRole('alert')).toContainText('409')
    await d.getByRole('button', { name: '重读核对' }).click()
    await expect(d.getByText('服务器修订 r2')).toBeVisible()
    await expect(d.getByLabel('源名称')).toHaveValue('模拟 I/O 验收 · 草稿')
    await d.getByRole('button', { name: '以此修订继续编辑' }).click()
    await d.getByRole('button', { name: '保存', exact: true }).click()
    await expect(d).toHaveCount(0)
    await page.getByRole('link', { name: '前往设备模拟台 ↗' }).click()
    await page.getByRole('button', { name: '＋ 新建虚拟设备' }).click()
    await d.getByLabel('设备键').fill('probe')
    await d.getByLabel('设备名称').fill('通风监测探头')
    await d.getByRole('button', { name: '保存' }).click()
    await addPoint(page, 'temp', '温度', 'number', '20', '°C')
    await addPoint(page, 'co', '一氧化碳', 'number', '0', 'mg/m³')
    await addPoint(page, 'rpm', '转速', 'number', '0', 'rpm')
    await addPoint(page, 'enabled', '灯面', 'boolean', 'true')
    await addPoint(page, 'alarm', '告警', 'boolean', 'false')
    await addPoint(page, 'mode', '运行模式', 'enum', 'idle')
    await addPoint(page, 'note', '备注', 'string', '正常')
    const address = { sourceId: 'console', externalDeviceKey: 'probe' }
    const simulatorApi = '/twin/api/device-simulator/'
    const directory = await context.newPage()
    const updatedDeviceName = '左洞 K1+100 通风监测探头'
    const updatedPointName = '一氧化碳浓度'
    try {
      await directory.goto(baseURL + '/twin/data-sources')
      await directory.getByRole('button', { name: /模拟 I\/O 验收/ }).click()
      const summary = directory.locator('.physical summary').filter({ hasText: '通风监测探头' })
      await summary.click()
      await expect(directory.getByRole('row').filter({ hasText: '一氧化碳' })).toContainText('数值 · mg/m³')
      await page.getByRole('button', { name: '编辑设备', exact: true }).click()
      await expect(d.getByLabel('设备键')).toHaveJSProperty('readOnly', true)
      await expect(d.getByLabel('设备键')).toHaveValue('probe')
      await d.getByLabel('设备名称').fill('本地设备草稿')
      await req(simulatorApi + 'devices', 'PUT', { ...address, name: '远端通风监测探头', expectRevision: 1 })
      await expectEditConflict(page, monitor, 'devices')
      await expect(d.getByLabel('设备名称')).toHaveValue('本地设备草稿')
      await d.getByRole('button', { name: '取消' }).click()
      await page.getByRole('button', { name: '编辑设备', exact: true }).click()
      await expect(d.getByLabel('设备名称')).toHaveValue('远端通风监测探头')
      await d.getByLabel('设备名称').fill(updatedDeviceName)
      const savedDevice = waitForSimulatorPut(page, 'devices')
      await d.getByRole('button', { name: '保存', exact: true }).click()
      const savedDeviceResponse = await savedDevice
      expect(savedDeviceResponse.status()).toBe(200)
      expect(savedDeviceResponse.request().postDataJSON()).toMatchObject({ expectRevision: 2, name: updatedDeviceName })
      await expect(page.getByRole('heading', { name: updatedDeviceName })).toBeVisible()
      await expect(summary).toContainText(updatedDeviceName)

      await page.getByRole('row').filter({ hasText: '一氧化碳' }).getByRole('button', { name: '编辑', exact: true }).click()
      await expect(d.getByLabel('点位键名')).toHaveJSProperty('readOnly', true)
      await expect(d.getByLabel('点位类型')).toBeDisabled()
      await expect(d.getByRole('option', { name: '数值 (number)' })).toHaveAttribute('value', 'number')
      await d.getByLabel('点位名称').fill('本地点位草稿')
      await req(simulatorApi + 'point-definitions', 'PUT', {
        ...address, pointKey: 'co', name: '远端一氧化碳', type: 'number', unit: 'mg/m³', initialValue: 0, expectRevision: 1,
      })
      await expectEditConflict(page, monitor, 'point-definitions')
      await expect(d.getByLabel('点位名称')).toHaveValue('本地点位草稿')
      await d.getByRole('button', { name: '取消' }).click()
      await page.getByRole('row').filter({ hasText: '远端一氧化碳' }).getByRole('button', { name: '编辑', exact: true }).click()
      await expect(d.getByLabel('点位名称')).toHaveValue('远端一氧化碳')
      await d.getByLabel('点位名称').fill(updatedPointName)
      await d.getByLabel('单位', { exact: true }).fill('ppm')
      await d.getByLabel('访问权限').selectOption({ label: '读写 (RW)' })
      const savedPoint = waitForSimulatorPut(page, 'point-definitions')
      await d.getByRole('button', { name: '保存', exact: true }).click()
      const savedPointResponse = await savedPoint
      expect(savedPointResponse.status()).toBe(200)
      expect(savedPointResponse.request().postDataJSON()).toMatchObject({
        expectRevision: 2, name: updatedPointName, unit: 'ppm', access: 'rw',
      })
      await expect(page.getByLabel(updatedPointName + '输出')).toBeVisible()
      const row = directory.getByRole('row').filter({ hasText: updatedPointName })
      await expect(row).toContainText('数值 · ppm')
      await expect(row.getByTitle('读写 (RW)')).toHaveText('读写')
      await expect(row.locator('.quality-good')).toHaveText('正常')
    } finally {
      await directory.close()
    }
    await page.getByRole('row').filter({ hasText: '运行模式' }).getByRole('button', { name: '编辑', exact: true }).click()
    await d.getByRole('button', { name: '＋ 添加枚举项' }).click()
    await d.getByLabel('枚举项 3', { exact: true }).fill('off')
    await d.getByRole('button', { name: '保存', exact: true }).click()
    await expect(d).toHaveCount(0)
    await expect(page.getByRole('row').filter({ hasText: '运行模式' }).getByRole('button', { name: '关闭' })).toBeVisible()
    await page.getByRole('button', { name: 'active', exact: true }).click()
    await expect(page.getByRole('button', { name: 'active', exact: true })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    const phase = { ...address, pointKey: 'phase', name: '作业阶段', type: 'enum', initialValue: 'ready' }
    await req(simulatorApi + 'point-definitions', 'PUT', { ...phase, enumValues: ['ready', 'stage,hold'], expectRevision: 0 })
    await req(simulatorApi + 'point-definitions', 'PUT', {
      ...phase, pointKey: 'legacyPhase', name: '旧作业阶段', enumValues: ['ready', ''], expectRevision: 0,
    })
    // A fresh simulator view reads the point created by an external API client.
    await page.reload()
    await page.getByRole('row').filter({ has: page.getByText('作业阶段', { exact: true }) })
      .getByRole('button', { name: '编辑', exact: true }).click()
    await expect(d.getByLabel('枚举项 2', { exact: true })).toHaveValue('stage,hold')
    await d.getByRole('button', { name: '＋ 添加枚举项' }).click()
    await d.getByLabel('枚举项 3', { exact: true }).fill('done')
    const savedEnum = waitForSimulatorPut(page, 'point-definitions')
    await d.getByRole('button', { name: '保存', exact: true }).click()
    const enumResponse = await savedEnum
    expect(enumResponse.status()).toBe(200)
    expect(enumResponse.request().postDataJSON().enumValues).toEqual(['ready', 'stage,hold', 'done'])
    await expect(d).toHaveCount(0)
    await page.getByRole('row').filter({ hasText: '旧作业阶段' }).getByRole('button', { name: '编辑', exact: true }).click()
    const storedEmpty = d.getByLabel('枚举项 2', { exact: true })
    await expect(storedEmpty).toHaveValue('')
    await expect(storedEmpty).toHaveAttribute('placeholder', '（空字符串）')
    await expect(storedEmpty).toHaveJSProperty('required', false)
    await d.getByRole('button', { name: '＋ 添加枚举项' }).click()
    const newEmpty = d.getByLabel('枚举项 3', { exact: true })
    await expect(newEmpty).toHaveJSProperty('required', true)
    expect(await newEmpty.evaluate((input) => input.validity.valueMissing)).toBe(true)
    await d.getByRole('button', { name: '删除枚举项 3', exact: true }).click()
    await d.getByLabel('点位名称').fill('旧作业阶段已改名')
    const savedLegacy = waitForSimulatorPut(page, 'point-definitions')
    await d.getByRole('button', { name: '保存', exact: true }).click()
    const legacyResponse = await savedLegacy
    expect(legacyResponse.status()).toBe(200)
    expect(legacyResponse.request().postDataJSON().enumValues).toEqual(['ready', ''])
    await expect(d).toHaveCount(0)
    await expect(page.getByText('旧作业阶段已改名', { exact: true })).toBeVisible()
    const savedDefinitions = await req(simulatorApi + 'point-definitions?' + new URLSearchParams(address))
    expect(savedDefinitions.find((point) => point.pointKey === 'legacyPhase')).toMatchObject({
      name: '旧作业阶段已改名', enumValues: ['ready', ''],
    })
    await page.getByLabel('备注输出').fill('现场检查')
    await page.getByLabel('备注输出').press('Enter')
    await expect
      .poll(
        async () => (await req('/twin/api/device-simulator/devices?sourceId=console'))[0].points.note.value,
      )
      .toBe('现场检查')
    page.once('dialog', (d) => d.accept())
    await page.getByRole('row').filter({ hasText: '备注' }).getByRole('button', { name: '删除点位' }).click()
    await expect(page.getByLabel('备注输出')).toHaveCount(0)
    await page.getByLabel('温度自动波动').click()
    await expect(page.getByLabel('温度自动波动')).toBeChecked()
    await expect.poll(async () => Number(await page.getByLabel('温度输出').inputValue())).toBeGreaterThan(20)
    await page.getByLabel('温度自动波动').click()
    await expect(page.getByLabel('温度自动波动')).not.toBeChecked()
    await page.getByRole('button', { name: '批量故障' }).click()
    await expect(page.getByLabel('温度质量')).toHaveValue('bad')
    await expect(page.getByLabel('温度质量').locator('option:checked')).toHaveText('异常')
    await page.getByRole('button', { name: '批量离线' }).click()
    await expect(page.getByLabel('整机在线')).not.toBeChecked()
    await page.getByRole('button', { name: '恢复正常' }).click()
    await expect(page.getByLabel('整机在线')).toBeChecked()
    for (const value of ['failure', 'delayed', 'late', 'drop', 'success']) {
      const applied = page.waitForResponse(
        (r) => r.url().endsWith('/device-simulator/sources') && r.request().method() === 'PUT',
      )
      await page.getByLabel('回执策略').selectOption(value)
      expect((await applied).status()).toBe(200)
      await expect(page.getByLabel('回执策略')).toBeEnabled()
    }
    const delayField = page.getByLabel('回执延迟（毫秒）')
    const discard = page.getByRole('button', { name: '放弃草稿并重新加载最新策略' })
    const updateRemote = async (delayMs) => {
      const current = (await req('/twin/api/device-simulator/sources')).find(s => s.id === 'console')
      const saved = await req('/twin/api/device-simulator/sources', 'PUT', {
        id: current.id, name: current.name, enabled: current.enabled,
        expectRevision: current.revision, scenario: { ...current.scenario, delayMs },
      })
      expect(saved.scenario.delayMs).toBe(delayMs)
    }
    // Hold the browser's next poll until its stale CAS has reached the real source store.
    const polling = '**/twin/api/device-simulator/sources'
    const resumeReads = Promise.withResolvers()
    await page.route(polling, async route => {
      if (route.request().method() === 'GET') await resumeReads.promise
      await route.continue()
    })
    try {
      await delayField.fill('333')
      await updateRemote(47)
      monitor.expectStatus('PUT', '/twin/api/device-simulator/sources', 409)
      const conflicted = page.waitForResponse(r => r.request().method() === 'PUT' && r.url().endsWith('/device-simulator/sources'))
      await page.getByRole('button', { name: '保存延迟' }).click()
      expect((await conflicted).status()).toBe(409)
    } finally { resumeReads.resolve(); await page.unroute(polling) }
    await expect(page.getByText('远端策略已更新，当前草稿已保留。')).toBeVisible()
    await expect(delayField).toHaveValue('333')
    await discard.click()
    await expect(delayField).toHaveValue('47')
    await delayField.fill('444')
    await updateRemote(50)
    await expect(page.getByText('远端策略已更新，当前草稿已保留。')).toBeVisible({ timeout: 12000 })
    await expect(delayField).toHaveValue('444')
    await expect(page.getByText(/远端 r\d+.*回执延迟 50 毫秒/)).toBeVisible()
    await page.getByRole('button', { name: /基于最新 r\d+ 覆盖保存/ }).click()
    await expect(discard).toHaveCount(0)
    await expect(delayField).toHaveValue('444')
    const toggleSource = async (enabled) => {
      const row = (await req('/twin/api/device-simulator/sources')).find((s) => s.id === 'console')
      await req('/twin/api/device-simulator/sources', 'PUT', {
        id: row.id,
        name: row.name,
        enabled,
        expectRevision: row.revision,
        scenario: row.scenario,
      })
    }
    const saveDelay = page.getByRole('button', { name: '保存延迟' })
    await delayField.fill('555')
    await toggleSource(false)
    await expect(page.getByText('该源已被其他会话停用，草稿已本地保留，重新启用后可保存。')).toBeVisible({
      timeout: 12000,
    })
    await expect(saveDelay).toBeDisabled()
    await expect(delayField).toHaveValue('555')
    await toggleSource(true)
    await expect(saveDelay).toBeEnabled({ timeout: 12000 })
    await expect(delayField).toHaveValue('555')
    await saveDelay.click()
    await expect
      .poll(
        async () =>
          (await req('/twin/api/device-simulator/sources')).find((s) => s.id === 'console').scenario.delayMs,
      )
      .toBe(555)
    // Hide both intermediate list reads until the other session has completed its disable/enable pair.
    await expect(discard).toHaveCount(0)
    await delayField.fill('666')
    const resumeAfterToggle = Promise.withResolvers()
    await page.route(polling, async (route) => {
      if (route.request().method() === 'GET') await resumeAfterToggle.promise
      await route.continue()
    })
    try {
      await toggleSource(false)
      await toggleSource(true)
      const latest = (await req('/twin/api/device-simulator/sources')).find((s) => s.id === 'console')
      const refreshed = page.waitForResponse(
        (r) => r.request().method() === 'GET' && r.url().endsWith('/device-simulator/sources'),
      )
      resumeAfterToggle.resolve()
      await refreshed
      await expect(delayField).toHaveValue('666')
      await expect(saveDelay).toBeEnabled()
      const saved = page.waitForResponse(
        (r) => r.request().method() === 'PUT' && r.url().endsWith('/device-simulator/sources'),
      )
      await saveDelay.click()
      const response = await saved
      expect(response.request().postDataJSON().expectRevision).toBe(latest.revision)
      expect(response.status()).toBe(200)
      expect((await response.json()).data.scenario.delayMs).toBe(666)
    } finally {
      resumeAfterToggle.resolve()
      await page.unroute(polling)
    }
    await page.getByLabel('温度输出').fill('24')
    await page.getByLabel('温度输出').press('Enter')
    await page.getByRole('button', { name: '应急排烟' }).click()
    await expect(page.getByLabel(updatedPointName + '输出')).toHaveValue('150')
    await compare(browser, page, 'device-simulator', info)
    await page.goto('/twin/data-sources')
    await page.getByRole('button', { name: /模拟 I\/O 验收/ }).click()
    await page.locator('.physical summary').filter({ hasText: updatedDeviceName }).click()
    await expect(page.getByRole('row').filter({ hasText: updatedPointName })).toContainText('150 ppm')
    await compare(browser, page, 'data-sources', info)
    const legacy = await call(baseURL, '/twin/device-runtime', { redirect: 'manual' })
    expect(legacy.status).toBe(302)
    await page.goto('/twin/device-linkage?businessId=' + instanceId)
    await page.getByRole('button', { name: '新建设备', exact: true }).click()
    const device = page.getByRole('form', { name: '新建设备' })
    await device.getByLabel('逻辑设备 ID').fill('watch')
    await device.getByLabel('设备名称').fill('监测探头')
    await device.getByLabel('设备档案').selectOption('')
    await device.getByRole('button', { name: '保存设备' }).click()
    await page.getByRole('button', { name: '新建端点', exact: true }).click()
    const endpoint = page.getByRole('form', { name: '新建端点' })
    await endpoint.getByLabel('端点 ID').fill('watch-sim')
    await endpoint.getByLabel('数据源实例').selectOption('console')
    await endpoint.getByLabel('物理设备 ID').fill('probe')
    await endpoint.getByRole('button', { name: '保存端点' }).click()
    await page.getByText('自由业务点位配对与 3D 动作').click()
    await page.getByRole('button', { name: '空白自定义监测初始化' }).click()
    for (const [key, label, physical, type, unit] of [
      ['tempC', '温度换算', 'temp', 'number', '°C'],
      ['coPpm', 'CO 监测', 'co', 'number', 'ppm'],
      ['visible', '灯面开启', 'enabled', 'boolean', ''],
      ['fault', '设备告警', 'alarm', 'boolean', ''],
    ]) {
      await page.getByRole('button', { name: '＋ 新增业务点位' }).click()
      const row = page
        .locator('.pairing-editor fieldset')
        .filter({ has: page.getByLabel('业务键', { exact: true }) })
        .last()
      await row.getByLabel('业务键').fill(key)
      await row.getByLabel('显示名').fill(label)
      await row.getByLabel('物理点位').selectOption(physical)
      if (physical === 'co') {
        await expect(row.getByLabel('物理点位').locator('option:checked')).toHaveText(
          updatedDeviceName + '（模拟） · ' + updatedPointName + ' (co)',
        )
      }
      await row.getByLabel('业务类型').selectOption(type)
      await row.getByLabel('单位', { exact: true }).fill(unit)
      if (key === 'tempC') {
        await row.getByLabel('转换方式').selectOption('scale')
        await row.getByLabel('factor').fill('2')
      }
    }
    await page.getByRole('button', { name: '保存绑定', exact: true }).click()
    await expect(page.locator('.points tbody')).toContainText('48 °C')
    await expect(page.locator('.points tbody')).toContainText('150 ppm')
    await expect(page.locator('.points tbody')).toContainText(updatedPointName + ' (co)')
    const model = await req('/twin/api/device-runtime/module-snapshot?metaModelId=' + metaId)
    const primitive = model.published.primitives[0]
    const role = 'housing'
    const [module] = await req('/twin/api/meta-models/' + metaId + '/modules', 'PUT', {
      expectModules: [], modules: [{ moduleKey: 'body', name: '探头外壳', revision: 1, meshNodeIds: [primitive.assetMeshId] }],
    })
    await req('/twin/api/device-runtime/role-maps', 'PUT', {
      id: 'probe-housing', expectRevision: 0, metaModelId: metaId, actionPreset: '', roleKey: role,
      moduleKey: module.moduleKey, confirmedModelSha: model.published.sha256, confirmedModuleRevision: module.revision,
    })
    // All three actions target the same published physical mesh. CO remains unbound.
    const editor = page.locator('.pairing-editor')
    if ((await editor.getAttribute('open')) === null) await editor.locator('summary').click()
    for (const [name, action, slot, key] of [
      ['旋转', 'rotate', 'radPerSec', 'tempC'],
      ['可见性', 'visibility', 'visible', 'visible'],
      ['故障高亮', 'fault_highlight', 'active', 'fault'],
    ]) {
      const group = editor.getByRole('group', { name: name + ' · ' + action, exact: true })
      await group.getByRole('button', { name: '绑定' + name + '槽' }).click()
      await group.getByLabel('模型角色').fill(role)
      await group.getByLabel(slot).selectOption(key)
    }
    await editor
      .getByRole('group', { name: '灯面开启', exact: true })
      .getByRole('button', { name: '删除业务点位' })
      .click()
    await expect(editor.getByRole('alert')).toContainText('请先解除')
    await page.getByRole('button', { name: '保存绑定', exact: true }).click()
    await expect
      .poll(
        async () =>
          (await req('/twin/api/device-runtime/snapshot?view=scene&layoutId=layout-overview')).states.find(
            (s) => s.placementId === instanceId,
          )?.actions?.length,
      )
      .toBe(3)
    await page.getByRole('link', { name: '装配管理 ↗' }).click()
    const card = page.getByRole('region', { name: '物理实时状态' })
    await expect(card).toContainText('CO 监测')
    const sim = await context.newPage()
    await sim.goto(baseURL + '/twin/device-simulator?sourceId=console')
    await sim.getByLabel(updatedPointName + '输出').fill('61')
    await sim.getByLabel(updatedPointName + '输出').press('Enter')
    await expect(card).toContainText('61 ppm', { timeout: 12000 })
    await page.goto('/twin/data-sources')
    await page.getByRole('button', { name: /模拟 I\/O 验收/ }).click()
    await page.locator('.physical details summary').click()
    const bindingReference = page.getByRole('row').filter({ hasText: updatedPointName }).getByRole('link')
    await expect(bindingReference).toHaveText(`监测探头 (#${instanceId})`)
    await expect(bindingReference).toHaveAttribute(
      'href',
      '/twin/device-linkage?businessId=' + instanceId,
    )
    await req(simulatorApi + 'points', 'POST', { ...address, online: false, points: { rpm: 601 } })
    const rpmRow = page.getByRole('row').filter({ has: page.getByText('转速', { exact: true }) })
    await expect(rpmRow).toContainText('601 rpm')
    await sim.getByRole('button', { name: '编辑设备', exact: true }).click()
    const simDialog = sim.getByRole('dialog', { name: '编辑设备' })
    await simDialog.getByLabel('设备名称').fill(updatedDeviceName + '（巡检）')
    await simDialog.getByRole('button', { name: '保存', exact: true }).click()
    await expect(page.locator('.physical summary')).toContainText(updatedDeviceName + '（巡检）')
    await expect(page.locator('.physical summary')).toContainText('离线')
    await expect(rpmRow).toContainText('601 rpm')
    await req(simulatorApi + 'points', 'POST', { ...address, online: true })
    await openBoard(page, '/twin/scene-overview?focusPlacement=' + instanceId)
    await markCanvases(page)
    const canvas = page.locator('.formal-part canvas').first()
    await sim.getByLabel('温度输出').fill('0')
    await sim.getByLabel('温度输出').press('Enter')
    const before = await canvas.screenshot()
    await sim.getByLabel('灯面输出').click()
    await expect(sim.getByLabel('灯面输出')).not.toBeChecked()
    await page.bringToFront()
    await expect
      .poll(async () => (await pixelDiffOnPage(page, before, await canvas.screenshot())).count, {
        timeout: 15000,
      })
      .toBeGreaterThan(100)
    await expect(canvas).toHaveAttribute('data-e2e-kept', 'yes')
    await sim.close()
    await page.goto('/twin/data-sources')
    await req('/twin/api/plugins/device-simulator/disable', 'POST')
    await page.reload()
    await expect(page.locator('#admin-menu a[href="/twin/device-simulator"]')).toHaveCount(0)
    expect((await call(baseURL, '/twin/device-simulator')).status).toBe(404)
    await page.getByRole('button', { name: /生产网关/ }).click()
    await page.locator('.physical details summary').click()
    await expect(page.getByRole('row').filter({ hasText: 'ppm' })).toContainText('21')
    await expect(page.getByLabel('凭据引用 secretRef')).toHaveValue('••••')
  } finally {
    gateway.closeAllConnections()
    gateway.close()
  }
})

test('物理词表未装配时静默降级，运行中更新词表与模拟台快捷选项 @packed @smoke', async ({
  page, context, baseURL, monitor,
}, info) => {
  const req = async (path, method = 'GET', body) =>
    must(await call(baseURL, path, { method, body }), 200, path).body.data
  const plugins = async () => (await req('/twin/api/plugins')).plugins
  for (const id of ['data-sources', 'device-simulator'])
    if ((await plugins()).find(row => row.id === id)?.status !== 'running')
      await req(`/twin/api/plugins/${id}/enable`, 'POST')

  const manage = '/twin/api/plugins/dictionaries'
  const dictionary = async () => (await plugins()).find(row => row.id === 'dictionaries')
  const initiallyRunning = (await dictionary()).status === 'running'
  if (initiallyRunning) {
    const { impacts } = await dictionary()
    const query = new URLSearchParams(impacts.map(({ id, kind }) => ['impact', `${id}:${kind}`]))
    await req(manage + '/disable?' + query, 'POST')
  }
  const sourceId = 'point-dictionary-e2e'
  const simulatorPath = '/twin/api/device-simulator'
  const dictionariesPath = '/twin/api/dictionaries'
  const physicalDictionariesPath = '/twin/api/physical-dictionaries'
  const updates = []
  let created
  const simulator = await context.newPage()
  try {
    await req(simulatorPath + '/sources', 'PUT', {
      id: sourceId, name: '点位词表验收', enabled: true, expectRevision: 0,
      scenario: { devices: [{ id: 'fan', profileKey: 'jet_fan' }] },
    })
    const fallback = target => target.waitForResponse(response =>
      response.url().endsWith(physicalDictionariesPath) && response.status() === 200)
    const sourceResponse = fallback(page)
    await page.goto('/twin/data-sources')
    expect((await (await sourceResponse).json()).data.source).toBe('builtin')
    await page.getByRole('button', { name: /点位词表验收/ }).click()
    await page.locator('.physical details summary').click()
    const direction = page.getByRole('row').filter({ hasText: '运转方向' })
    await expect(direction.locator('.quality-good')).toHaveText('正常')
    await expect(direction).toContainText('正转')

    const simulatorResponse = fallback(simulator)
    await simulator.goto('/twin/device-simulator?sourceId=' + sourceId)
    expect((await (await simulatorResponse).json()).data.source).toBe('builtin')
    const quality = simulator.getByLabel('运转方向质量')
    await expect(quality.locator('option:checked')).toHaveText('正常')
    await simulator.getByRole('button', { name: '＋ 新增点位' }).click()
    const dialog = simulator.getByRole('dialog', { name: '新增点位' })
    const standard = dialog.getByLabel('从标准点位词典快捷选用')
    await standard.selectOption('bearing_temp')
    await expect(dialog.getByLabel('点位键名')).toHaveValue('bearing_temp')
    await expect(dialog.getByLabel('点位名称')).toHaveValue('轴承温度')
    await expect(dialog.getByLabel('点位类型')).toHaveValue('number')
    await expect(dialog.getByLabel('单位', { exact: true })).toHaveValue('°C')

    await standard.selectOption('rpm')
    const wave = dialog.getByLabel('自动波动')
    const initial = dialog.getByLabel('初始值')
    const ranges = ['最小值', '最大值', '步长'].map(label => dialog.getByLabel(label))
    const draft = ['200', '220', '2']
    const unit = dialog.getByLabel('单位', { exact: true })
    await unit.fill('手动刻度')
    await wave.check()
    await initial.fill('210')
    for (const [index, field] of ranges.entries()) await field.fill(draft[index])
    await standard.selectOption('motor_current')
    await expect(unit).toHaveValue('手动刻度')
    await expect(wave).toBeChecked()
    await expect(initial).toHaveValue('210')
    for (const [index, field] of ranges.entries()) await expect(field).toHaveValue(draft[index])
    await standard.selectOption('mode')
    await expect(wave).toHaveCount(0)
    await standard.selectOption('bearing_temp')
    await expect(unit).toHaveValue('手动刻度')
    await expect(wave).toBeChecked()
    await expect(initial).toHaveValue('210')
    for (const [index, field] of ranges.entries()) await expect(field).toHaveValue(draft[index])

    await req(manage + '/enable', 'POST')
    for (const [code, key, label] of [
      ['point_quality', 'good', '通信正常'],
      ['device_enum_label', 'forward', '顺向运行'],
    ]) {
      const path = `${dictionariesPath}/${code}/items`
      const item = (await req(path)).find(row => row.key === key)
      const updated = await req(path + '/' + item.id, 'PUT', { ...item, label, expectRevision: item.revision })
      updates.push({ path: path + '/' + item.id, body: { ...item, expectRevision: updated.revision } })
    }
    const pointNames = dictionariesPath + '/device_point_name/items'
    created = await req(pointNames, 'POST', { key: 'shaft_temp', label: '轴端温度' })
    await simulator.bringToFront()
    await expect(standard.getByRole('option', { name: 'shaft_temp · 轴端温度' })).toHaveCount(1, { timeout: 12000 })
    await expect(dialog.getByLabel('点位名称')).toHaveValue('轴承温度')
    await dialog.getByRole('button', { name: '取消', exact: true }).click()
    await simulator.getByRole('button', { name: '＋ 新增点位' }).click()
    await standard.selectOption('direction')
    await expect(dialog.getByLabel('枚举项 1', { exact: true })).toHaveValue('forward')
    await expect(dialog.getByLabel('枚举项 2', { exact: true })).toHaveValue('reverse')
    await standard.selectOption('shaft_temp')
    await expect(dialog.getByLabel('点位键名')).toHaveValue('shaft_temp')
    await expect(dialog.getByLabel('点位名称')).toHaveValue('轴端温度')
    await expect(dialog.getByLabel('点位类型')).toHaveValue('number')
    await expect(dialog.getByLabel('枚举项 1', { exact: true })).toHaveCount(0)
    await expect(initial).toHaveValue('0')
    await expect(wave).not.toBeChecked()
    await expect(dialog.getByLabel('单位', { exact: true })).toHaveValue('')
    await dialog.getByLabel('点位名称').fill('现场轴端温度')
    await dialog.getByLabel('单位', { exact: true }).fill('°C')
    await dialog.getByRole('button', { name: '保存', exact: true }).click()
    await expect(dialog).toHaveCount(0)
    await expect(simulator.getByRole('row').filter({ hasText: 'shaft_temp' })).toContainText('现场轴端温度')
    await expect(quality).toHaveValue('good')
    await expect(quality.locator('option:checked')).toHaveText('通信正常')
    await expect(simulator.getByRole('button', { name: '顺向运行', exact: true })).toBeVisible()

    await page.bringToFront()
    await expect(direction.locator('.quality-good')).toHaveText('通信正常', { timeout: 12000 })
    await expect(direction).toContainText('顺向运行')
    expect(monitor.state.responses.filter(row => row.path.startsWith(dictionariesPath))).toEqual([])
    await record(info, '工作台可选词表', { builtinQuality: '正常', updatedQuality: '通信正常', pointKey: 'shaft_temp' })
  } finally {
    await simulator.close()
    // Restore the shared packed host vocabulary for subsequent specs.
    for (const { path, body } of updates) await req(path, 'PUT', body)
    if (created)
      await req(`${dictionariesPath}/device_point_name/items/${created.id}`, 'DELETE', { expectRevision: created.revision })
    const current = await dictionary()
    if (initiallyRunning && current.status !== 'running') await req(manage + '/enable', 'POST')
    if (!initiallyRunning && current.status === 'running') {
      const query = new URLSearchParams(current.impacts.map(({ id, kind }) => ['impact', `${id}:${kind}`]))
      await req(manage + '/disable?' + query, 'POST')
    }
  }
})
