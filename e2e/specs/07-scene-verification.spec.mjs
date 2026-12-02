// 07 场景验证和多格大屏使用同一份沙箱合成基线。
import { createHash } from 'node:crypto'
import { expect, pixelDiff, record, recordShot, test } from '../harness/assertions.mjs'
import { call, minimalGlb, must, verificationModelId } from '../harness/seed-minimal.mjs'

const verificationPage = '/twin/scene-verification'
const verificationApi = '/twin/api/scene-verification'
const runsPath = `${verificationApi}/runs`
const stagePage = '/twin/scene-stage'
const stageApi = '/twin/api/scene-stage'
const presetsApi = '/twin/api/environment-presets'
const sectionId = 'tunnel-section'
const focusSteps = ['layout-ready', 'model-mounted', 'focus-requested', 'focus-landed']

const viewport = page => page.locator('#scene-viewport')
const runCanvas = page => viewport(page).locator('canvas')
const traceStep = (page, step) => page.locator(`#scene-events [data-step="${step}"]`)
const responseFor = (page, path, method) => page.waitForResponse(response =>
  new URL(response.url()).pathname === path && response.request().method() === method)

async function startRun(page) {
  const pending = responseFor(page, runsPath, 'POST')
  await page.locator('#scene-run').click()
  const response = await pending
  expect(response.status()).toBe(201)
  await expect(traceStep(page, 'model-mounted')).toBeVisible({ timeout: 35_000 })
  return response.json()
}

async function savedRun(page, id) {
  const response = await page.request.get(runsPath)
  expect(response.status()).toBe(200)
  const run = (await response.json()).find(row => row.id === id)
  expect(run, `运行记录 ${id}`).toBeDefined()
  return run
}

const readFrame = canvas => canvas.evaluate(node => {
  const gl = node.getContext('webgl2')
  return {
    webgl2: gl instanceof WebGL2RenderingContext && !gl.isContextLost(),
    modelId: node.dataset.modelId,
    triangles: Number(node.dataset.triangles),
    position: JSON.parse(node.dataset.cameraPosition),
    target: JSON.parse(node.dataset.cameraTarget),
    shadow: JSON.parse(node.dataset.shadow),
    fog: JSON.parse(node.dataset.fog),
    cloud: JSON.parse(node.dataset.cloud),
    sky: node.dataset.sky === 'true',
  }
})

async function modelFrame(canvas) {
  await expect(canvas).toHaveAttribute('data-model-id', verificationModelId, { timeout: 35_000 })
  await expect(canvas).toBeVisible()
  const frame = await readFrame(canvas)
  expect(frame.webgl2).toBe(true)
  expect(frame.triangles).toBe(12)
  return frame
}

test('专用验证呈现合成 GLB，聚焦后保存完整轨迹 @packed @smoke @webgl', async ({ page, browser }, testInfo) => {
  await page.goto(verificationPage)
  await expect(page.getByRole('heading', { name: /^专用验证容器/ })).toBeVisible()
  const [modelResponse, run] = await Promise.all([
    responseFor(page, `${verificationApi}/model`, 'GET'),
    startRun(page),
  ])
  expect(modelResponse.status()).toBe(200)
  const fixtureHash = createHash('sha256').update(minimalGlb()).digest('hex')
  expect(createHash('sha256').update(await modelResponse.body()).digest('hex')).toBe(fixtureHash)
  expect(run.baseline.model).toMatchObject({ id: verificationModelId, sha256: fixtureHash })
  await expect(viewport(page)).toHaveAttribute('data-instance-id', run.id)
  const firstFrame = await modelFrame(runCanvas(page))

  await page.getByRole('button', { name: '聚焦模型' }).click()
  await expect(traceStep(page, 'focus-landed')).toContainText('完整入镜')
  const history = await savedRun(page, run.id)
  expect(history.status).toBe('passed')
  expect(history.events.map(row => row.step)).toEqual(focusSteps)
  expect(history.events[2].requestId).toEqual(expect.any(String))
  expect(history.events[3].requestId).toBe(history.events[2].requestId)

  // 解绑后画布只绘制模型，隐藏画布的对照图用于确认模型实际可见。
  await page.getByRole('button', { name: '解绑环境' }).click()
  await expect(traceStep(page, 'environment')).toContainText('环境已解绑')
  const focused = await modelFrame(runCanvas(page))
  expect(focused).toMatchObject({ shadow: { receiverDrawn: false }, sky: false, cloud: { count: 0 } })
  const rendered = await viewport(page).screenshot()
  const backdrop = await viewport(page).screenshot({ style: '#scene-viewport canvas { visibility: hidden }' })
  const visiblePixels = await pixelDiff(browser, rendered, backdrop)
  await recordShot(testInfo, '聚焦后的模型', rendered)
  await record(testInfo, '首帧和聚焦回执', { firstFrame, focused, visiblePixels, history })
  expect(visiblePixels.count).toBeGreaterThan(100)
})

test('验证视口在原画布应用阴影、雾、体积云和太阳染色并保存回执 @packed @webgl', async ({ page, browser }, testInfo) => {
  await page.goto(verificationPage)
  const run = await startRun(page)
  const canvas = runCanvas(page)
  const initial = await modelFrame(canvas)
  expect(initial.shadow).toMatchObject({ enabled: true, receiverDrawn: true })
  expect(initial.cloud.count).toBe(0)
  const original = await canvas.elementHandle()
  const receipts = traceStep(page, 'environment')
  let applied = 0
  async function applyPreset(id) {
    await page.locator('#scene-preset').selectOption(id)
    await page.getByRole('button', { name: '应用预设' }).click()
    applied += 1
    await expect(receipts).toHaveCount(applied, { timeout: 20_000 })
    const frame = await modelFrame(canvas)
    expect(frame.position).toEqual(initial.position)
    expect(frame.target).toEqual(initial.target)
    expect(await canvas.evaluate((node, same) => node === same, original)).toBe(true)
    return frame
  }

  try {
    const noShadow = await applyPreset('verify-shadow-off')
    expect(noShadow.shadow).toMatchObject({ enabled: false, receiverDrawn: false })
    const linear = await applyPreset('verify-near-linear-fog')
    expect(linear.fog).toEqual({ mode: 'linear', near: 20, far: 40 })
    const clouds = await applyPreset('verify-clouds')
    expect(clouds.cloud.count).toBe(8)
    expect(clouds.cloud.drawn).toBeGreaterThan(0)
    await recordShot(testInfo, '低空体积云', await viewport(page).screenshot())

    const untinted = await applyPreset('verify-sun-tint-off')
    const before = await viewport(page).screenshot()
    const tinted = await applyPreset('verify-sun-tint-on')
    const after = await viewport(page).screenshot()
    const tintPixels = await pixelDiff(browser, before, after)
    const { environmentReceipts } = await savedRun(page, run.id)
    await recordShot(testInfo, '太阳染色关闭', before)
    await recordShot(testInfo, '太阳染色开启', after)
    await record(testInfo, '环境帧和回执', { initial, noShadow, linear, clouds, untinted, tinted, tintPixels, environmentReceipts })
    expect(untinted.fog).toEqual({ mode: 'mountain', start: 0 })
    expect(tinted.fog).toEqual(untinted.fog)
    expect(tintPixels.count).toBeGreaterThan(100)
    expect(environmentReceipts).toMatchObject([
      { preset: { id: 'verify-shadow-off' }, shadow: { canvasEnabled: false } },
      { preset: { id: 'verify-near-linear-fog' }, fog: { mode: 'linear', near: 20, far: 40 } },
      { preset: { id: 'verify-clouds' }, cloud: { count: 8, altitude: 102 } },
      { preset: { id: 'verify-sun-tint-off' }, fog: { sunTint: { enabled: false } } },
      { preset: { id: 'verify-sun-tint-on' }, fog: { sunTint: { enabled: true, strength: 0.85, power: 4 } } },
    ])
  } finally {
    await original.dispose()
  }
})

const slot = (page, id) => page.locator(`[data-stage-slot="${id}"]`)

async function stageFrame(panel) {
  await expect(panel).toHaveAttribute('data-state', 'ready', { timeout: 35_000 })
  const host = panel.locator('.stage-viewport')
  const instanceId = await host.getAttribute('data-instance-id')
  expect(instanceId).toBeTruthy()
  return {
    instanceId,
    containerId: await host.getAttribute('data-container-id'),
    frame: await modelFrame(host.locator('canvas')),
  }
}

test('多格大屏保留右格最新选择，并可从第三格发起验证 @packed @webgl', async ({ page }, testInfo) => {
  await page.goto(`${stagePage}?layout=single`)
  const layout = page.getByLabel('显示布局')
  const left = slot(page, 'screen-a')
  const right = slot(page, 'screen-b')
  await stageFrame(left)
  await expect(page.locator('.stage-viewport canvas')).toHaveCount(1)

  await layout.selectOption('dual')
  const [leftBefore, rightBefore] = await Promise.all([stageFrame(left), stageFrame(right)])
  await expect(page.locator('.stage-viewport canvas')).toHaveCount(2)
  expect(leftBefore.frame.position).not.toEqual(rightBefore.frame.position)
  expect(leftBefore.instanceId).not.toEqual(rightBefore.instanceId)

  const source = right.getByRole('combobox')
  const matchInstance = (url, id) => url.pathname === `${stageApi}/instance` &&
    url.searchParams.get('layoutId') === 'dual' && url.searchParams.get('slotId') === 'screen-b' &&
    url.searchParams.get('containerId') === id
  const oldRequest = url => matchInstance(url, sectionId)
  const gate = Promise.withResolvers()
  const hold = async route => {
    await gate.promise
    await route.continue().catch(error => {
      if (route.request().failure()?.errorText !== 'net::ERR_ABORTED') throw error
    })
  }
  await page.route(oldRequest, hold)
  let latest
  let cancelled
  try {
    const [older] = await Promise.all([
      page.waitForRequest(request => oldRequest(new URL(request.url()))),
      source.selectOption(sectionId),
    ])
    await expect(right).toHaveAttribute('data-state', 'loading')
    // 只控制较早请求的先后顺序，较新的实例和 GLB 仍由宿主正常下发。
    const [aborted, response] = await Promise.all([
      page.waitForEvent('requestfailed', { predicate: request => request === older, timeout: 15_000 }),
      page.waitForResponse(reply => matchInstance(new URL(reply.url()), 'tunnel-overview')),
      source.selectOption('tunnel-overview'),
    ])
    cancelled = aborted.failure()?.errorText
    expect(cancelled).toBe('net::ERR_ABORTED')
    expect(response.status()).toBe(200)
    latest = await response.json()
    await stageFrame(right)
  } finally {
    gate.resolve()
    await page.unroute(oldRequest, hold)
  }

  const [leftAfter, rightAfter] = await Promise.all([stageFrame(left), stageFrame(right)])
  expect(rightAfter).toMatchObject({ instanceId: latest.id, containerId: 'tunnel-overview' })
  expect(leftAfter).toMatchObject({
    instanceId: leftBefore.instanceId,
    frame: { position: leftBefore.frame.position, target: leftBefore.frame.target },
  })
  await expect(source).toHaveValue('tunnel-overview')

  await layout.selectOption('triple')
  const third = slot(page, 'screen-c')
  const triple = await Promise.all([left, right, third].map(stageFrame))
  await expect(page.locator('.stage-viewport canvas')).toHaveCount(3)
  await recordShot(testInfo, '三格场景大屏', await page.screenshot())
  await third.getByRole('link', { name: '验证', exact: true }).click()
  await expect(page.getByRole('heading', { name: /^大屏容器/ })).toContainText('隧道断面')
  const run = await startRun(page)
  expect(run.baseline.slot).toEqual({ id: 'screen-c', containerId: sectionId })
  expect(run.baseline.container.id).toBe(sectionId)
  await expect(viewport(page)).toHaveAttribute('data-instance-id', run.id)
  await modelFrame(runCanvas(page))
  await page.getByRole('button', { name: '聚焦模型' }).click()
  await expect(traceStep(page, 'focus-landed')).toContainText('完整入镜')
  await record(testInfo, '右格切换和三格验证', { leftBefore, leftAfter, rightBefore, rightAfter, cancelled, triple, run: await savedRun(page, run.id) })
})

test('已停用的验证容器仍保护所引用的预设，解除引用后可删除 @packed', async ({ page, baseURL }, testInfo) => {
  const readStage = async () => must(await call(baseURL, stageApi), 200, '读取场景目录').body
  const original = (await readStage()).containers.find(row => row.id === sectionId)
  expect(original).toBeDefined()
  const catalog = must(await call(baseURL, presetsApi), 200, '读取预设目录').body
  const source = catalog.presets.find(row => row.id === catalog.defaultId)
  expect(source).toBeDefined()
  const savePreset = body => call(baseURL, `${presetsApi}/save`, { method: 'POST', body })
  const preset = must(await savePreset({
    action: 'copy', id: source.id, expectRevision: source.revision, name: 'E2E 停用容器引用验收',
  }), 200, '复制测试预设').body
  const remove = { action: 'delete', id: preset.id, expectRevision: preset.revision }
  const query = new URLSearchParams({ id: preset.id })
  const presetPage = `/twin/environment-presets?${query}`
  const restore = async () => {
    const { containers, revision } = await readStage()
    if (containers.find(row => row.id === sectionId)?.presetId !== preset.id) return
    must(await call(baseURL, `${stageApi}/save`, { method: 'POST', body: {
      kind: 'container', value: original, expectRevision: revision,
    } }), 200, '恢复验证容器')
  }

  let deleted = false
  try {
    await page.goto(`/twin/scene-verification?container=${sectionId}`)
    await page.locator('#container-preset').selectOption(preset.id)
    await page.getByLabel('启用容器').uncheck()
    const saving = responseFor(page, `${stageApi}/save`, 'POST')
    await page.getByRole('button', { name: '保存容器' }).click()
    const saved = await saving
    expect(saved.status()).toBe(200)
    expect((await saved.json()).containers.find(row => row.id === sectionId)).toMatchObject({ enabled: false, presetId: preset.id })

    await page.goto(presetPage)
    await expect(page.getByText(`${original.name}（已停用）`, { exact: true })).toBeVisible()
    const button = page.getByRole('button', { name: '删除预设' })
    await expect(button).toBeDisabled()
    await recordShot(testInfo, '停用容器仍引用预设', await page.screenshot())
    const blocked = await savePreset(remove)
    expect(blocked.status).toBe(409)
    expect(blocked.body.error).toContain(`预设仍被场景容器引用：${original.name}`)

    await restore()
    await page.reload()
    await expect(page.getByText('无容器引用', { exact: true })).toBeVisible()
    page.once('dialog', dialog => dialog.accept())
    const deletion = responseFor(page, `${presetsApi}/save`, 'POST')
    await button.click()
    const result = await deletion
    expect(result.status()).toBe(200)
    await expect(page.getByText('预设已删除。', { exact: true })).toBeVisible()
    expect((await call(baseURL, `${presetsApi}?${query}`)).status).toBe(404)
    deleted = true
    await record(testInfo, '停用场景的删除保护', { containerId: sectionId, presetId: preset.id, blocked: blocked.body, deleted: await result.json() })
  } finally {
    if (!deleted) {
      await restore()
      const result = await savePreset(remove)
      if (result.status !== 404) must(result, 200, '清理测试预设')
    }
  }
})

test('在验证页换绑双格布局，重新读取后可打开对应大屏 @packed', async ({ page, baseURL }) => {
  const read = async () => must(await call(baseURL, stageApi), 200, '读取验证布局').body
  const catalog = await read()
  const original = catalog.layouts.find(layout => layout.id === 'dual')
  const replacement = catalog.containers.find(row => row.enabled && row.id !== original.slots[0].containerId)
  await page.goto(verificationPage)
  const choice = page.locator('#stage-layout')
  const firstSlot = page.locator('#container-layout-slots select').first()
  try {
    await choice.selectOption(original.id)
    await firstSlot.selectOption(replacement.id)
    await page.locator('#stage-container').selectOption(sectionId)
    await expect(firstSlot).toHaveValue(replacement.id)
    const saveContainer = responseFor(page, stageApi + '/save', 'POST')
    await page.locator('#container-save').click()
    expect((await saveContainer).status()).toBe(200)
    await expect(firstSlot).toHaveValue(replacement.id)
    await page.locator('#container-name').fill('未保存的验证容器名')
    const saving = responseFor(page, stageApi + '/save', 'POST')
    await page.locator('#container-layout-save').click()
    expect((await saving).status()).toBe(200)
    await expect(page.locator('#container-name')).toHaveValue('未保存的验证容器名')
    await page.reload()
    await choice.selectOption(original.id)
    await expect(firstSlot).toHaveValue(replacement.id)
    const opening = page.waitForEvent('popup')
    await page.getByRole('link', { name: '查看验证大屏' }).click()
    const board = await opening
    await expect(board).toHaveURL(baseURL + stagePage + '?layout=dual')
    await board.close()
  } finally {
    const { revision } = await read()
    must(await call(baseURL, stageApi + '/save', { method: 'POST', body: {
      kind: 'layout', value: original, expectRevision: revision,
    } }), 200, '还原验证布局')
  }
})
