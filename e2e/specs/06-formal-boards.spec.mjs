import { randomUUID } from 'node:crypto'
// 06 正式大屏：空目录提示、最小模型首帧、切换视角、空间绑定同步、容器命中清单与 Assembly 视口操作。
import { expect, pixelDiff, record, recordShot, test } from '../harness/assertions.mjs'
import { EMPTY_MESSAGE, documentIdentity, markCanvases, openBoard, outlinePixels, readParts, screenPositions } from '../harness/boards.mjs'
import { bindSpaces, call, clearPlacements, ensureModel, leftLine, leftSegments, line, lineSnapshot, must, readBindings, segments, tunnel } from '../harness/seed-minimal.mjs'
import { runContext } from '../harness/run-context.mjs'
import { formalViewportModuleUrl } from 'dsh-tunnel-view/formal-scene-contract'

const bindingPath = '/twin/api/formal-scene/containers'
const leaf = path => path.split('/').pop()
// 树上按编号勾选空间节点：搜索框里输编号后只剩它和上级，再点它的复选框。
async function pickSpaces(page, ids) {
  for (const id of ids) {
    await page.getByLabel('搜索空间').fill(String(id))
    const row = page.locator(`#container-space .space-row[data-id="${id}"]`)
    await expect(row).toHaveAttribute('data-state', /^(off|mixed)$/)
    await row.locator('.space-box').click()
    await expect(row).toHaveAttribute('data-state', 'on')
  }
  await page.getByLabel('搜索空间').fill('')
}
// 空目录时画布上的相机位置；切换视角后它应改写。
const cameraOf = page => page.locator('.formal-part canvas').first().evaluate(canvas => canvas.dataset.cameraPosition)

let base

test.beforeAll(async () => {
  base = (await runContext()).hosts.a.origin
  // 先回到没有可绘模型的空目录。
  await clearPlacements(base)
})

test('空目录：总览与三屏都显示无可绘模型 @packed', async ({ page }, testInfo) => {
  for (const path of ['/twin/scene-overview', '/twin/scene-triple']) {
    expect((await openBoard(page, path)).status()).toBe(200)
    const parts = await readParts(page)
    await recordShot(testInfo, `empty-${leaf(path)}`, await page.screenshot())
    expect(parts.map(part => [part.container, part.state, part.error, part.context]), path)
      .toEqual(parts.map(part => [part.container, 'error', EMPTY_MESSAGE, null]))
    expect(parts.length, path).toBeGreaterThan(0)
  }
})

test('地形消息和前台核对处理首次加载竞争及后续修订 @packed', async ({ page }) => {
  let requests = 0
  let revision = 0
  const releaseFirst = Promise.withResolvers()
  // 此装配可以没有地形插件；模拟其声明，并让新旧响应字段共享同一修订。
  const terrain = { key: 'terrain', reloadMode: 'rebuild-slot', broadcastChannel: 'tunnel-terrain' }
  const withTerrain = (rows, entry) => [...rows.filter(row => row.key !== terrain.key), entry]
  await page.route('**/twin/api/formal-scene/contributors', async route => {
    const response = await route.fetch()
    const { contributors } = await response.json()
    await route.fulfill({ response, json: { contributors: withTerrain(contributors, terrain) } })
  })
  await page.route('**/twin/api/formal-scene?layout=*', async route => {
    const number = ++requests
    const response = await route.fetch()
    const data = await response.json()
    // 每次响应有新的槽位 id，只有采纳这份布局时 DOM 才会被替换。
    data.terrainState = { online: true, containers: { 'scene-s0': { revision } } }
    data.contributors = withTerrain(data.contributors, { ...terrain, layoutState: data.terrainState })
    if (number === 1) await releaseFirst.promise
    await route.fulfill({ response, json: data }).catch(error => {
      if (number !== 1) throw error
    })
  })
  const notify = () => page.evaluate(() => {
    const channel = new BroadcastChannel('tunnel-terrain')
    channel.postMessage('changed')
    channel.close()
  })
  await page.goto(base + '/twin/scene-overview', { waitUntil: 'domcontentloaded' })
  try {
    await expect.poll(() => requests).toBe(1)
    revision = 1
    await notify()
    await page.locator('.formal-part').waitFor()
  } finally { releaseFirst.resolve() }
  const part = page.locator('.formal-part')
  await part.evaluate(node => { node.dataset.original = 'yes' })
  const check = page.waitForResponse(response => response.url().includes('/twin/api/formal-scene?layout='))
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  await (await check).finished()
  await expect(part).toHaveAttribute('data-original', 'yes')
  expect(requests).toBe(3)
  revision = 2
  await notify()
  await expect(part).not.toHaveAttribute('data-original', 'yes')
  expect(requests).toBe(4)
})

test('发布并绑定最小模型后，s0 与 s1 以 WebGL2 就绪且三角形数大于零 @packed @smoke @webgl', async ({ page }, testInfo) => {
  const { model, placement } = await ensureModel(base)
  const parts = []
  for (const [path, container] of [['/twin/scene-overview', 'scene-s0'], ['/twin/scene-triple', 'scene-s1']]) {
    await openBoard(page, path)
    const slot = page.locator(`.formal-part[data-container="${container}"]`)
    await expect(slot).toHaveAttribute('data-state', 'ready', { timeout: 60_000 })
    parts.push({ path, ...((await readParts(page)).find(part => part.container === container)) })
    await recordShot(testInfo, `ready-${leaf(path)}`, await page.screenshot())
  }
  await record(testInfo, '分格状态', { model: { id: model.id, name: model.name }, placement: { id: placement.id, spaceId: placement.spaceId }, parts })
  for (const part of parts) {
    expect(part.context, part.path).toBe('webgl2')
    expect(part.contextLost, part.path).toBe(false)
    expect(Number(part.metrics.triangles), part.path).toBeGreaterThan(0)
    expect(Number(part.metrics.mountedCount), part.path).toBe(1)
  }
})

test('切换视角在原画布出现可观察的画面变化 @packed @webgl', async ({ page, browser }, testInfo) => {
  // 前面的用例失败后 Playwright 会换新的工作进程，beforeAll 随之重跑并清空摆放，所以这里自己备好模型。
  await ensureModel(base)
  await openBoard(page, '/twin/scene-overview')
  await expect(page.locator('.formal-part[data-container="scene-s0"]')).toHaveAttribute('data-state', 'ready', { timeout: 60_000 })
  await markCanvases(page)
  const identity = await documentIdentity(page)
  const select = page.locator('#formal-camera-controls select').first()
  const options = await select.locator('option').allTextContents()
  expect(options.length).toBeGreaterThan(1)
  expect(options[0]).toBe('主体自动取景')
  const current = await select.locator('option:checked').textContent()
  expect(current).toBe('主体自动取景')
  const next = 1
  const camera = await cameraOf(page)
  // 只比较原画布范围内的画面：画布外的控件（下拉框自己就会变）变了，不能算作画布内容变了。画布没有可见范围就无从比较。
  const canvas = page.locator('.formal-part canvas').first()
  const box = await canvas.boundingBox()
  expect(box, '总览画布在页面里应有可见范围').not.toBeNull()
  const before = await page.screenshot({ clip: box })
  await recordShot(testInfo, 'camera-before', await page.screenshot())
  await select.selectOption({ index: next })
  await page.waitForFunction(previous => document.querySelector('.formal-part canvas').dataset.cameraPosition !== previous, camera)
  await page.waitForTimeout(1500)
  // 画布的位置和尺寸没变，前后两张画布截图才逐像素可比。
  expect(await canvas.boundingBox()).toEqual(box)
  const after = await page.screenshot({ clip: box })
  await recordShot(testInfo, `camera-${leaf(options[next])}`, await page.screenshot())
  await recordShot(testInfo, 'canvas-before', before)
  await recordShot(testInfo, `canvas-${leaf(options[next])}`, after)
  const part = (await readParts(page))[0]
  const diff = await pixelDiff(browser, before, after)
  await record(testInfo, '切换视角', { from: current, to: options[next], canvas: box, diff, part })
  expect(await select.locator('option:checked').textContent()).toBe(options[next])
  await select.selectOption({ label: '主体自动取景' })
  await expect(select.locator('option:checked')).toHaveText('主体自动取景')
  expect((await readParts(page))[0].kept).toBe(true)
  expect(Number(part.metrics.triangles)).toBeGreaterThan(0)
  expect(await documentIdentity(page)).toEqual(identity)
  expect(part.kept).toBe(true)
  expect(part.state).toBe('ready')
  expect(diff.count).toBeGreaterThan(100)
})

test('在场景容器页更新空间绑定后，已打开的三屏 s2 就绪 @packed @webgl', async ({ page }, testInfo) => {
  const { placement } = await ensureModel(base)
  await openBoard(page, '/twin/scene-triple')
  const identity = await documentIdentity(page)
  const slot = page.locator('.formal-part[data-container="scene-s2"]')
  await expect(slot).toHaveAttribute('data-state', 'error')
  // 绑定在场景容器页保存，保存通知经浏览器广播到已打开的大屏。
  const settings = await page.context().newPage()
  await settings.goto(base + '/twin/scene-containers?container=scene-s2')
  const original = settings.getByLabel('沿用原场景范围')
  await expect(original).toBeChecked()
  const save = async spaceIds => {
    const pending = settings.waitForResponse(response =>
      response.url() === base + bindingPath && response.request().method() === 'POST')
    // 空值表示恢复原场景范围，否则改为显式选择空间节点。
    if (spaceIds === null) await original.check()
    else {
      await original.uncheck()
      await expect(settings.locator('#container-hit-summary')).toHaveText('请选择空间节点。')
      await expect(settings.getByRole('button', { name: '保存空间绑定' })).toBeDisabled()
      await pickSpaces(settings, spaceIds)
    }
    await settings.getByRole('button', { name: '保存空间绑定' }).click()
    return pending
  }
  expect((await save([placement.spaceId])).status()).toBe(200)
  await expect(settings.getByText('已保存空间绑定。可打开对应正式场景查看。')).toBeVisible()
  await expect(slot).toHaveAttribute('data-state', 'ready', { timeout: 60_000 })
  const bound = (await readParts(page)).find(part => part.container === 'scene-s2')
  await recordShot(testInfo, 'triple-s2-bound', await page.screenshot())
  // 还原为原始空间范围，已打开的三屏随之回到空目录提示。
  expect((await save(null)).status()).toBe(200)
  await expect(slot).toHaveAttribute('data-state', 'error', { timeout: 60_000 })
  await record(testInfo, '空间绑定同步', { spaceId: placement.spaceId, bound, restored: (await readParts(page)).find(part => part.container === 'scene-s2') })
  expect(await documentIdentity(page)).toEqual(identity)
  expect(bound.context).toBe('webgl2')
  expect(Number(bound.metrics.triangles)).toBeGreaterThan(0)
  expect(Number(bound.metrics.mountedCount)).toBe(1)
})

test('复用容器按选中的布局槽位显示原场景范围和模型 @packed', async ({ page }) => {
  const { model } = await ensureModel(base)
  const layoutsPath = '/twin/api/formal-scene/layouts'
  const extra = must(await call(base, layoutsPath, { method: 'POST', body: {
    name: '复用分段容器', slots: [{ containerId: 'scene-s2', name: '全线资产' }],
  } }), 200, '新建复用布局').body
  try {
    await page.goto('/twin/scene-containers?container=scene-s2')
    const choice = page.getByLabel('预览槽位')
    const scope = page.locator('#container-space-current')
    for (const [layout, slot, label, scopeText, modelIds] of [
      ['layout-work', 'screen-b', '作业三格 · 分段 · 分段 #5117', '#5117', []],
      [extra.id, 'screen-a', '复用分段容器 · 全线资产 · 无主题限定', '田东隧道右线', [model.id]],
    ]) {
      const board = must(await call(base, '/twin/api/formal-scene?layout=' + layout), 200, '读取布局').body
      const geometries = board.slots.find(row => row.baseline.slot.id === slot).geometries
      expect([...new Set(geometries.map(item => item.modelId))]).toEqual(modelIds)
      const response = page.waitForResponse(response => {
        if (!response.url().endsWith(bindingPath + '/preview')) return false
        const body = response.request().postDataJSON()
        return body.layout === layout && body.slot === slot && body.spaceIds === null
      })
      await choice.selectOption({ label })
      expect((await response).status()).toBe(200)
      await expect(choice.locator('option:checked')).toHaveText(label)
      await expect(scope).toContainText(scopeText)
      await expect(page.locator('#container-hit-summary'))
        .toHaveText(modelIds.length ? /共 1 个模型、\d+ 个摆放实例。/ : '当前选择没有命中任何模型。')
    }
    for (const [width, height] of [[1440, 1000], [390, 844]]) {
      await page.setViewportSize({ width, height })
      const bounds = await page.evaluate(() => {
        const sidebar = document.querySelector('.admin-sidebar').getBoundingClientRect()
        const main = document.querySelector('main').getBoundingClientRect()
        return { width: document.documentElement.scrollWidth, overlap: sidebar.right > main.left && sidebar.bottom > main.top }
      })
      expect(bounds).toEqual({ width, overlap: false })
    }
  } finally {
    must(await call(base, layoutsPath, { method: 'DELETE', body: { id: extra.id, expectRevision: extra.revision } }), 200, '清理复用布局')
  }
})

const placementPath = '/twin/api/spaces/placements'
const ref = (kind, id) => ({ kind, id })
const canvasFor = (page, slotId) => page.locator(`.formal-part[data-slot="${slotId}"] canvas`)
const canvasState = canvas => canvas.evaluate(({ dataset }) => ({
  camera: { position: JSON.parse(dataset.cameraPosition), target: JSON.parse(dataset.cameraTarget) },
  selected: JSON.parse(dataset.selectedPlacementIds ?? '[]'),
}))
const operate = (page, layoutId, slotId, action, object) => page.evaluate(async ({ path, command }) => {
  const { operateFormalViewport } = await import(path)
  return operateFormalViewport(command)
}, { path: formalViewportModuleUrl, command: { viewport: { layoutId, slotId }, action, object } })

async function checkPixels(page, canvas, clear, cuts, visible, label) {
  const shot = await canvas.screenshot()
  const pixels = await outlinePixels(page, clear, shot, cuts)
  for (const [i, shown] of visible.entries()) {
    if (shown) expect(pixels[i], `${label} 区域 ${i}`).toBeGreaterThan(18)
    else expect(pixels[i], `${label} 区域 ${i}`).toBe(0)
  }
  return { shot, pixels }
}

test('多选空间与微调规则的命中清单同正式场景逐项一致，保存后同源大屏随之刷新 @packed @webgl', async ({ page, monitor }, testInfo) => {
  const { model } = await ensureModel(base)
  const original = (await readBindings(base)).containers
  const created = []
  const evidence = {}
  const ruleKeys = ['excludeSpaceIds', 'excludeModelIds', 'excludePlacementIds', 'includeModelIds', 'includePlacementIds']
  const place = async (spaceId, name, anchor) => {
    const saved = must(await call(base, placementPath, { method: 'POST', body: {
      name, modelId: model.id, spaceId, anchor,
    } }), 200, '创建测试摆放').body.data
    created.push(saved)
    return saved
  }
  // 大屏一个槽位里有摆放编号的几何身份：摆放、模型与版本。
  const identities = geometries => geometries.filter(row => row.placementId !== undefined)
    .map(row => [row.placementId, row.modelId, row.versionId]).sort()
  const identitiesOf = models => models.flatMap(row => row.placementIds.map(id => [id, row.modelId, row.versionId])).sort()
  let settings
  try {
    const [right, next] = segments.map(row => row.tagId)
    const appended = await place(next, '二段摆放' + '通风设备检修通道'.repeat(5), { kind: 'world', position: [214, 70, 270], rotation: [0, 0, 0] })
    const excluded = await place(leftSegments[0].tagId, '左线摆放', { kind: 'world', position: [-36, 70, 338], rotation: [0, 0, 0] })
    const pending = await place(next, '尚未定位的摆放', null)
    await openBoard(page, '/twin/scene-overview')
    const canvas = page.locator('[data-container="scene-s0"][data-state="ready"] canvas')
    await canvas.waitFor({ timeout: 60_000 })
    evidence.mountedBefore = Number(await canvas.getAttribute('data-mounted-count'))

    settings = await page.context().newPage()
    await settings.goto(base + '/twin/scene-containers?container=scene-s0')
    const field = name => settings.getByLabel(name)
    const summary = settings.locator('#container-hit-summary')
    // 预览在每次改动后防抖发出，后来的改动会中止在途的那一次；等最后一份草稿的预览结束再读汇总。
    const previews = { draft: undefined, request: null, done: false }
    settings.on('request', request => {
      if (request.url() !== base + bindingPath + '/preview') return
      previews.draft = request.postDataJSON()
      previews.request = request
      previews.done = false
    })
    // 中止的请求没有响应，要按请求失败算结束。
    const finish = request => { if (request === previews.request) previews.done = true }
    settings.on('response', response => finish(response.request()))
    settings.on('requestfailed', finish)
    const settle = async draft => {
      await expect.poll(() => previews.draft).toEqual({ ...draft, layout: 'layout-overview', slot: 'screen-a' })
      await expect.poll(() => previews.done).toBe(true)
    }
    const previewOf = async draft => (await must(await call(base, bindingPath + '/preview', { method: 'POST', body: draft }), 200, '预览命中清单')).body
    const save = async () => {
      const refreshed = page.waitForResponse(response => response.url().includes('/twin/api/formal-scene?layout='))
      const posted = settings.waitForResponse(response => response.url() === base + bindingPath && response.request().method() === 'POST')
      await settings.getByRole('button', { name: '保存空间绑定' }).click()
      expect((await posted).status()).toBe(200)
      await expect(settings.getByText('已保存空间绑定。可打开对应正式场景查看。')).toBeVisible()
      // 保存通知经浏览器广播到同源的大屏，大屏随即重新读取布局。
      return (await (await refreshed).json()).slots[0]
    }

    // 两个线路上的节点多选，再排除左线的摆放、追加未选中的二段摆放。
    const draft = { id: 'scene-s0', spaceIds: [right, leftSegments[0].tagId], excludeSpaceIds: [], excludeModelIds: [],
      excludePlacementIds: [excluded.id], includeModelIds: [], includePlacementIds: [appended.id] }
    await field('沿用原场景范围').uncheck()
    await pickSpaces(settings, draft.spaceIds)
    await field('排除摆放').selectOption(String(excluded.id))
    await field('追加摆放').selectOption(String(appended.id))
    await settle(draft)
    const tunedPreview = await previewOf(draft)
    await expect(summary).toHaveText('共 1 个模型、2 个摆放实例。')
    await expect(settings.locator('#container-hit-issues')).toBeHidden()
    // 手机宽度下，已选了长名称摆放的多选列表和清单都不把页面撑出横向滚动。
    await settings.setViewportSize({ width: 390, height: 844 })
    for (const [kind, placement] of [['exclude', excluded], ['include', appended]]) {
      const selector = '#container-' + kind + '-placements'
      await expect(settings.locator(selector + ' option:checked')).toHaveAttribute('title', new RegExp(placement.name))
      const caption = settings.locator(selector + '-caption')
      await expect(caption).toBeVisible()
      await expect(caption).toContainText(placement.name)
      expect(await caption.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
    }
    expect(await settings.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0)
    await recordShot(testInfo, 'container-hit-summary-390', await settings.screenshot({ fullPage: true }))
    await settings.setViewportSize({ width: 1440, height: 900 })

    // 同一模型既排除又追加时，页面上就拦下，不给出保存入口。
    monitor.expectStatus('POST', bindingPath + '/preview', 400)
    await field('排除模型').selectOption(String(model.id))
    await field('追加模型').selectOption(String(model.id))
    await settle({ ...draft, excludeModelIds: [model.id], includeModelIds: [model.id] })
    await expect(summary).toHaveText('同一模型不能既排除又追加。')
    await expect(settings.getByRole('button', { name: '保存空间绑定' })).toBeDisabled()
    await field('排除模型').selectOption([])
    await field('追加模型').selectOption([])
    await settle(draft)
    const { revision } = await readBindings(base)
    for (const [body, status] of [
      [{ spaceIds: [right], excludeModelIds: [model.id], includeModelIds: [model.id] }, 400],
      [{ spaceIds: [2147483647] }, 400],
      [{ spaceIds: [right], includePlacementIds: [2147483647] }, 400],
      [{ spaceIds: [right], expectRevision: revision + 1 }, 409],
    ]) {
      must(await call(base, bindingPath, { method: 'POST', body: { id: 'scene-s0', expectRevision: revision, ...body } }), status, '拒绝 ' + JSON.stringify(body))
    }

    await recordShot(testInfo, 'container-hit-summary', await settings.screenshot())
    const slot = await save()
    await expect(canvas).toHaveAttribute('data-mounted-count', '2', { timeout: 60_000 })
    expect(identities(slot.geometries)).toEqual(identitiesOf(tunedPreview.models))
    evidence.saved = { draft, models: tunedPreview.models, geometries: identities(slot.geometries), mountedAfter: '2' }
    const stored = (await readBindings(base)).containers.find(row => row.id === 'scene-s0')
    expect([stored.usesOriginal, stored.spaceIds, stored.excludePlacementIds, stored.includePlacementIds])
      .toEqual([false, draft.spaceIds, [excluded.id], [appended.id]])
    // 重新打开页面时，沿用开关、树上勾选和排除的节点、各组规则都按保存的绑定回填。
    const selected = name => field(name).evaluate(node => [...node.selectedOptions].map(option => Number(option.value)))
    const treeIds = selector => settings.locator('#container-space ' + selector).evaluateAll(rows => rows.map(row => Number(row.dataset.id)))
    const chips = () => settings.locator('#container-exclude-spaces .space-chip').evaluateAll(nodes => nodes.map(node => Number(node.dataset.id)))
    await settings.reload()
    await expect(summary).toHaveText('共 1 个模型、2 个摆放实例。')
    expect(await field('沿用原场景范围').isChecked()).toBe(false)
    expect(await Promise.all([treeIds('.space-row[data-state="on"]'), treeIds('.space-row[data-state="excluded"]'), chips(),
      ...['排除模型', '排除摆放', '追加模型', '追加摆放'].map(selected)]))
      .toEqual([draft.spaceIds, [], [], [], [excluded.id], [], [appended.id]])

    // 把二段也选进来后，尚未定位的摆放只列入诊断，大屏几何不变。
    const widened = { ...draft, spaceIds: [right, next, ...draft.spaceIds.slice(1)] }
    await pickSpaces(settings, [next])
    await settle(widened)
    await expect(settings.locator('#container-hit-issues li')).toHaveText(['模型 ' + model.id + ' · 实例 ' + pending.id + ' · 尚未设置定位锚点。'])
    await expect(summary).toHaveText('共 1 个模型、2 个摆放实例。')
    await recordShot(testInfo, 'container-hit-issues', await settings.screenshot())
    const widenedPreview = await previewOf(widened)
    const widenedSlot = await save()
    expect(identities(widenedSlot.geometries)).toEqual(identities(slot.geometries))
    expect(widenedSlot.issues.slice(0, widenedPreview.issues.length)).toEqual(widenedPreview.issues)
    await expect(canvas).toHaveAttribute('data-mounted-count', '2', { timeout: 60_000 })
    evidence.unplaced = { issues: widenedPreview.issues, geometries: identities(widenedSlot.geometries) }
    // 排除模型后，显式追加的二段摆放仍命中；成功预览不能清掉待保存的排除规则。
    const modelRulePreview = settings.waitForResponse(response => response.url() === base + bindingPath + '/preview'
      && response.request().postDataJSON()?.excludeModelIds.includes(model.id))
    await field('排除模型').selectOption(String(model.id))
    expect((await modelRulePreview).status()).toBe(200)
    await expect(summary).toHaveText('共 1 个模型、1 个摆放实例。')
    await expect(field('排除模型')).toHaveValues([String(model.id)])
    const filteredSlot = await save()
    expect(identities(filteredSlot.geometries)).toEqual([[appended.id, model.id, tunedPreview.models[0].versionId]])
    expect((await readBindings(base)).containers.find(row => row.id === draft.id).excludeModelIds).toEqual([model.id])
    await expect(field('排除模型')).toHaveValues([String(model.id)])
    await record(testInfo, '容器命中清单', evidence)
  } finally {
    await settings?.close()
    const row = original.find(row => row.id === 'scene-s0')
    must(await call(base, bindingPath, { method: 'POST', body: {
      ...Object.fromEntries(ruleKeys.map(key => [key, row[key] ?? []])), id: 'scene-s0',
      spaceIds: row.usesOriginal ? null : row.spaceIds, expectRevision: (await readBindings(base)).revision,
    } }), 200, '恢复 scene-s0')
    for (const row of created) {
      must(await call(base, `${placementPath}/${row.id}`, { method: 'DELETE', body: { expectRevision: row.revision } }), 200, '清理测试摆放')
    }
  }
})

test('空间节点树按层级勾选，取消随上级进入的节点记入排除子空间，重新打开后按保存的绑定回填 @packed', async ({ page }, testInfo) => {
  await ensureModel(base)
  const id = 'scene-s1'
  const before = (await readBindings(base)).containers.find(row => row.id === id)
  const [right, next, left, far] = [segments[0].tagId, segments[1].tagId, leftSegments[0].tagId, leftSegments[1].tagId]
  const off = { [tunnel.id]: 'off', [line.tagId]: 'off', [right]: 'off', [next]: 'off', [leftLine.tagId]: 'off', [left]: 'off', [far]: 'off' }
  const rules = { excludeModelIds: [], excludePlacementIds: [], includeModelIds: [], includePlacementIds: [] }
  // 树上各节点的状态，按编号列出，不依赖目录顺序。
  const states = () => page.locator('#container-space .space-row').evaluateAll(rows =>
    Object.fromEntries(rows.map(row => [row.dataset.id, row.dataset.state])))
  const stat = page.locator('#container-space-stat')
  const search = page.getByLabel('搜索空间')
  const original = page.getByLabel('沿用原场景范围')
  // 树上每次改动都会重新预览；等这一次的预览返回，再读它带上去的草稿。
  const change = async action => {
    const [response] = await Promise.all([
      page.waitForResponse(response => response.url() === base + bindingPath + '/preview'), action()])
    expect(response.status()).toBe(200)
    const { layout, slot, ...draft } = response.request().postDataJSON()
    return draft
  }
  // 按编号搜到节点，再点它的复选框。
  const toggle = spaceId => change(async () => {
    await search.fill(String(spaceId))
    await page.locator(`#container-space .space-row[data-id="${spaceId}"] .space-box`).click()
  })
  const treeRows = selector => page.locator('#container-space .space-row' + selector).evaluateAll(rows => rows.map(row => Number(row.dataset.id)))
  try {
    must(await bindSpaces(base, id, null), 200, '恢复 scene-s1 的原场景范围')
    await page.goto(base + '/twin/scene-containers?container=' + id)
    await expect(page.locator('#container-space .space-row')).toHaveCount(7)
    if (await original.isVisible()) await original.uncheck()
    expect(await states()).toEqual(off)
    // 取消沿用也会重新预览：等它出结果，之后读到的预览才是点复选框触发的那一次。
    await expect(page.locator('#container-hit-summary')).toHaveText('请选择空间节点。')
    // 搜索命中的节点全部列出并各带上级；同一枝下多个命中不能只留第一个。
    await search.fill('ZK8')
    await expect(page.locator(`#container-space .space-row[data-id="${line.tagId}"]`)).toBeHidden()
    expect(await page.locator('#container-space .space-row:not([hidden])').evaluateAll(rows => rows.map(row => Number(row.dataset.id))))
      .toEqual([tunnel.id, leftLine.tagId, left, far])

    // 勾选左线：它和下级进入场景，上级显示部分选中；摆放都在右线，进入场景的仍是 0 个。
    expect(await toggle(leftLine.tagId)).toEqual({ id, spaceIds: [leftLine.tagId], excludeSpaceIds: [], ...rules })
    expect(await states()).toEqual({ ...off, [tunnel.id]: 'mixed', [leftLine.tagId]: 'on', [left]: 'on-inherit', [far]: 'on-inherit' })
    await expect(stat).toHaveText('已选 1 个节点 · 进入场景 0 / 1 个摆放 · 排除 0 个')
    // 取消「随上级进入」的分段：记入排除子空间，同级其余分段照旧；再点一次即恢复。
    expect(await toggle(left)).toEqual({ id, spaceIds: [leftLine.tagId], excludeSpaceIds: [left], ...rules })
    expect(await states()).toEqual({ ...off, [tunnel.id]: 'mixed', [leftLine.tagId]: 'on', [left]: 'excluded', [far]: 'on-inherit' })
    await expect(page.locator('#container-exclude-spaces .space-chip')).toContainText(['田东隧道 / 田东隧道左线 / ZK8_000-010'])
    await expect(stat).toHaveText('已选 1 个节点 · 进入场景 0 / 1 个摆放 · 排除 1 个')
    await recordShot(testInfo, 'container-space-tree-excluded', await page.screenshot({ fullPage: true }))
    expect(await toggle(left)).toEqual({ id, spaceIds: [leftLine.tagId], excludeSpaceIds: [], ...rules })
    expect((await states())[left]).toBe('on-inherit')
    expect(await toggle(left)).toEqual({ id, spaceIds: [leftLine.tagId], excludeSpaceIds: [left], ...rules })
    // 没有上级带入的已选节点，再点一次只是取消勾选，不会变成排除。
    expect(await toggle(line.tagId)).toEqual({ id, spaceIds: [line.tagId, leftLine.tagId], excludeSpaceIds: [left], ...rules })
    expect(await toggle(line.tagId)).toEqual({ id, spaceIds: [leftLine.tagId], excludeSpaceIds: [left], ...rules })
    expect((await states())[line.tagId]).toBe('off')
    // 先勾分段、再勾它所在的枝：分段由枝带入，不再单独计数；再点一次整枝取消。
    expect(await toggle(right)).toEqual({ id, spaceIds: [right, leftLine.tagId], excludeSpaceIds: [left], ...rules })
    expect(await toggle(line.tagId)).toEqual({ id, spaceIds: [line.tagId, leftLine.tagId], excludeSpaceIds: [left], ...rules })
    expect(await states()).toEqual({ ...off, [tunnel.id]: 'mixed', [line.tagId]: 'on', [right]: 'on-inherit', [next]: 'on-inherit',
      [leftLine.tagId]: 'on', [left]: 'excluded', [far]: 'on-inherit' })
    await expect(stat).toHaveText('已选 2 个节点 · 进入场景 1 / 1 个摆放 · 排除 1 个')
    expect(await toggle(line.tagId)).toEqual({ id, spaceIds: [leftLine.tagId], excludeSpaceIds: [left], ...rules })
    expect(await states()).toEqual({ ...off, [tunnel.id]: 'mixed', [leftLine.tagId]: 'on', [left]: 'excluded', [far]: 'on-inherit' })
    // 先点后段、再点前段：提交的选择仍按目录顺序排列。
    expect((await toggle(next)).spaceIds).toEqual([next, leftLine.tagId])
    expect((await toggle(right)).spaceIds).toEqual([right, next, leftLine.tagId])
    const expected = { id, spaceIds: [right, next, leftLine.tagId], excludeSpaceIds: [left], ...rules }
    await expect(stat).toHaveText('已选 3 个节点 · 进入场景 1 / 1 个摆放 · 排除 1 个')
    await expect(page.getByRole('button', { name: '保存空间绑定' })).toBeEnabled()
    const posted = page.waitForResponse(response => response.url() === base + bindingPath && response.request().method() === 'POST')
    await page.getByRole('button', { name: '保存空间绑定' }).click()
    const saved = await posted
    expect(saved.status()).toBe(200)
    const { expectRevision, ...stored } = saved.request().postDataJSON()
    expect(stored).toEqual(expected)
    await expect(page.getByText('已保存空间绑定。可打开对应正式场景查看。')).toBeVisible()
    // 保存后树不跳回顶部：搜索词和搜索结果原样保留。
    await expect(search).toHaveValue(String(right))
    expect(await page.locator('#container-space .space-row:not([hidden])').evaluateAll(rows => rows.map(row => Number(row.dataset.id))))
      .toEqual([tunnel.id, line.tagId, right])

    // 重新打开页面时，树上勾选、随上级进入和排除的节点都按保存的绑定回填。
    await page.reload()
    await expect(stat).toHaveText('已选 3 个节点 · 进入场景 1 / 1 个摆放 · 排除 1 个')
    await expect(search).toHaveValue('')
    expect(await states()).toEqual({ ...off, [tunnel.id]: 'mixed', [line.tagId]: 'mixed', [right]: 'on', [next]: 'on',
      [leftLine.tagId]: 'on', [left]: 'excluded', [far]: 'on-inherit' })
    expect([await treeRows('[data-state="on"]'), await treeRows('[data-state="excluded"]'),
      await page.locator('#container-exclude-spaces .space-chip').evaluateAll(nodes => nodes.map(node => Number(node.dataset.id)))])
      .toEqual([expected.spaceIds, [left], [left]])
    // 重新载入后的首次预览可能还在途：等它返回，再点标签。
    await expect(page.locator('#container-hit-summary')).not.toHaveText('正在解析命中的模型…')
    const binding = (await readBindings(base)).containers.find(row => row.id === id)
    expect([binding.usesOriginal, binding.spaceIds, binding.excludeSpaceIds]).toEqual([false, expected.spaceIds, [left]])
    // 点标签上的 × 恢复被排除的分段。
    expect(await change(() => page.locator('#container-exclude-spaces .space-chip button').click()))
      .toEqual({ id, spaceIds: expected.spaceIds, excludeSpaceIds: [], ...rules })
    expect((await states())[left]).toBe('on-inherit')
    await recordShot(testInfo, 'container-space-tree-restored', await page.screenshot({ fullPage: true }))

    // 勾选沿用后按原场景范围（整条田东隧道）显示；沿用时仍可排除其中的节点，保存的是「沿用 + 排除子空间」。
    const inherited = leftState => ({ [tunnel.id]: 'on', [line.tagId]: 'on-inherit', [right]: 'on-inherit', [next]: 'on-inherit',
      [leftLine.tagId]: 'on-inherit', [left]: leftState, [far]: 'on-inherit' })
    await original.check()
    await expect(page.locator('#container-space')).toHaveAttribute('data-locked', 'true')
    await expect(stat).toHaveText('沿用原场景范围（树上以「原场景范围」标记，共 1 个摆放）')
    expect(await states()).toEqual(inherited('on-inherit'))
    // 勾选沿用同样触发一次预览，等它返回：保存按钮在预览完成前不可用。
    await expect(page.getByRole('button', { name: '保存空间绑定' })).toBeEnabled()
    expect(await toggle(left)).toEqual({ id, spaceIds: null, excludeSpaceIds: [left], ...rules })
    await expect(stat).toHaveText('沿用原场景范围（树上以「原场景范围」标记，进入场景 1 / 1 个摆放 · 排除 1 个）')
    await expect(page.locator('#container-exclude-spaces .space-chip')).toContainText(['田东隧道 / 田东隧道左线 / ZK8_000-010'])
    const kept = page.waitForResponse(response => response.url() === base + bindingPath && response.request().method() === 'POST')
    await page.getByRole('button', { name: '保存空间绑定' }).click()
    expect((await kept).status()).toBe(200)
    await expect(page.getByText('已保存空间绑定。可打开对应正式场景查看。')).toBeVisible()
    // 重新打开时沿用仍勾选，排除的分段照旧标为已排除，与保存的绑定一致。
    await page.reload()
    await expect(stat).toHaveText('沿用原场景范围（树上以「原场景范围」标记，进入场景 1 / 1 个摆放 · 排除 1 个）')
    await expect(original).toBeChecked()
    expect(await states()).toEqual(inherited('excluded'))
    const reopened = (await readBindings(base)).containers.find(row => row.id === id)
    expect([reopened.usesOriginal, reopened.spaceIds, reopened.excludeSpaceIds]).toEqual([true, [tunnel.id], [left]])
    await recordShot(testInfo, 'container-space-tree-original-excluded', await page.screenshot({ fullPage: true }))
    await record(testInfo, '空间节点树', { expected, original: { excludeSpaceIds: [left] } })
  } finally {
    must(await call(base, bindingPath, { method: 'POST', body: {
      ...Object.fromEntries(Object.keys(rules).map(key => [key, before[key] ?? []])), id,
      spaceIds: before.usesOriginal ? null : before.spaceIds, expectRevision: (await readBindings(base)).revision,
    } }), 200, '恢复 scene-s1')
  }
})

test('AC3：全线与作业三屏按摆放描边、换选、清除并在指定格聚焦 @packed @webgl', async ({ page, browser }, testInfo) => {
  const { model, placement: first } = await ensureModel(base)
  const [segment, otherSegment] = lineSnapshot().segments.map(row => row.tagId)
  const original = (await readBindings(base)).containers
  const created = []
  const rebound = []
  const evidence = {}

  async function place(spaceId, name, position, rotation) {
    const saved = must(await call(base, placementPath, { method: 'POST', body: {
      name, modelId: model.id, spaceId, anchor: { kind: 'world', position, rotation },
    } }), 200, '创建测试摆放').body.data
    created.push(saved)
    return saved
  }

  try {
    const second = await place(segment, '同段第二次摆放', [214, 70, 270], [0, Math.PI / 4, 0])
    const other = await place(otherSegment, '另一段摆放', [-36, 70, 338], [0, 0, 0])
    const members = [first.id, second.id]
    const target = ref('segment', segment)
    const positions = [other, first, second].map(row => row.positioning.position)
    for (const [id, ids] of [
      ['scene-s0', [segment, otherSegment]], ['scene-s1', [segment]],
      ['scene-s2', [segment, otherSegment]], ['scene-s3', [otherSegment]],
    ]) {
      must(await bindSpaces(base, id, ids), 200, '绑定 ' + id)
      rebound.push(id)
    }

    await openBoard(page, '/twin/scene-overview')
    await page.getByLabel('取景预设').selectOption({ label: '恩上大桥' })
    const overview = canvasFor(page, 'screen-a')
    const overviewInitial = await canvasState(overview)
    const overviewClear = await overview.screenshot()
    const [left, middle, right] = await screenPositions(overview, positions)
    expect(left.x).toBeLessThan(middle.x)
    expect(middle.x).toBeLessThan(right.x)
    const cuts = [(left.x + middle.x) / 2, (middle.x + right.x) / 2]
    const reviewOverview = async (action, object, ids, label, visible) => {
      const receipt = await operate(page, 'layout-overview', 'screen-a', action, object)
      expect(receipt).toMatchObject({ status: 'applied', containerId: 'scene-s0', placementIds: ids,
        drawnPlacementIds: ids, camera: overviewInitial.camera })
      const { shot, pixels } = await checkPixels(page, overview, overviewClear, cuts, visible, label)
      await recordShot(testInfo, '全线-' + label, shot)
      return { receipt, pixels }
    }
    evidence.segment = await reviewOverview('select', target, members, '段成员', [false, true, true])
    evidence.first = await reviewOverview('select', ref('placement', first.id), [first.id], '第一次摆放', [false, true, false])
    evidence.second = await reviewOverview('select', ref('placement', second.id), [second.id], '第二次摆放', [false, false, true])
    evidence.cleared = await reviewOverview('clear', undefined, [], '清除', [false, false, false])

    // 原生拾取沿用同一摆放身份，点击空白清除时镜头也保持原位。
    const box = await overview.boundingBox()
    await overview.click({ position: { x: box.width * middle.x, y: box.height * middle.y } })
    await expect(overview).toHaveAttribute('data-selected-placement-ids', JSON.stringify([first.id]))
    await expect(page.locator('.formal-part')).toHaveAttribute('data-picked-placement', String(first.id))
    await overview.click({ position: { x: 20, y: 20 } })
    await expect(overview).toHaveAttribute('data-selected-placement-ids', '[]')
    expect((await canvasState(overview)).camera).toEqual(overviewInitial.camera)

    await openBoard(page, '/twin/scene-triple')
    const [leftSlot, middleSlot, rightSlot] = ['screen-a', 'screen-b', 'screen-c'].map(id => canvasFor(page, id))
    expect((await readParts(page)).map(part => [part.state, part.context])).toEqual(Array(3).fill(['ready', 'webgl2']))
    const triple = (slot, action, object) => operate(page, 'layout-work', slot, action, object)
    expect((await triple('screen-a', 'select', ref('placement', first.id))).status).toBe('applied')
    expect((await triple('screen-c', 'select', ref('placement', other.id))).status).toBe('applied')
    const siblingStates = await Promise.all([leftSlot, rightSlot].map(canvasState))
    const leftBefore = await leftSlot.screenshot()
    const rightBefore = await rightSlot.screenshot()
    const middleBefore = await canvasState(middleSlot)
    const middleClear = await middleSlot.screenshot()
    const [slotLeft, slotMiddle, slotRight] = await screenPositions(middleSlot, positions)
    expect(slotLeft.x).toBeLessThan(slotMiddle.x)
    expect(slotMiddle.x).toBeLessThan(slotRight.x)
    const slotCuts = [(slotLeft.x + slotMiddle.x) / 2, (slotMiddle.x + slotRight.x) / 2]
    const tripleSelections = []
    for (const [action, object, ids, visible, label] of [
      ['select', ref('placement', first.id), [first.id], [false, true, false], '第一次摆放'],
      ['select', ref('placement', second.id), [second.id], [false, false, true], '第二次摆放'],
      ['clear', undefined, [], [false, false, false], '清除'],
    ]) {
      const receipt = await triple('screen-b', action, object)
      expect(receipt).toMatchObject({ status: 'applied', placementIds: ids, drawnPlacementIds: ids, camera: middleBefore.camera })
      const { shot, pixels } = await checkPixels(page, middleSlot, middleClear, slotCuts, visible, label)
      await recordShot(testInfo, '三屏-' + label, shot)
      tripleSelections.push({ receipt, pixels })
    }

    const focused = await triple('screen-b', 'focus', target)
    expect(focused).toMatchObject({ status: 'applied', viewport: { layoutId: 'layout-work', slotId: 'screen-b' },
      containerId: 'scene-s2', action: 'focus', object: target, placementIds: members, drawnPlacementIds: members })
    expect(focused.camera.position).not.toEqual(middleBefore.camera.position)
    expect(focused.camera.target).not.toEqual(middleBefore.camera.target)
    // 旋转 45° 的第二次摆放在水平轴上覆盖 ±15√2，聚焦只取同段两次摆放的并集。
    const halfWidth = 15 * Math.SQRT2
    const expectedCenter = [(84 - 15 + 214 + halfWidth) / 2, 100, (270 - halfWidth + 300 + 15) / 2]
    for (const [index, coordinate] of expectedCenter.entries()) expect(focused.camera.target[index]).toBeCloseTo(coordinate, 4)
    expect(await canvasState(middleSlot)).toEqual({ camera: focused.camera, selected: members })
    const middleFocused = await middleSlot.screenshot()
    await recordShot(testInfo, '三屏-同段聚焦', await page.screenshot())
    expect((await outlinePixels(page, middleClear, middleFocused, []))[0]).toBeGreaterThan(18)

    const outside = await triple('screen-c', 'select', ref('placement', first.id))
    expect(outside).toMatchObject({ status: 'outside-viewport', containerId: 'scene-s3' })
    const wrongLayout = await operate(page, 'layout-overview', 'screen-a', 'clear')
    expect(wrongLayout.status).toBe('unavailable')
    expect(await Promise.all([leftSlot, rightSlot].map(canvasState))).toEqual(siblingStates)
    expect((await pixelDiff(browser, leftBefore, await leftSlot.screenshot())).count).toBe(0)
    expect((await pixelDiff(browser, rightBefore, await rightSlot.screenshot())).count).toBe(0)
    await record(testInfo, 'AC3 视口回执与边线像素', { ...evidence, tripleSelections, focused, outside, wrongLayout, siblingStates })
  } finally {
    for (const id of rebound) {
      const row = original.find(row => row.id === id)
      must(await bindSpaces(base, id, row.usesOriginal ? null : row.spaceIds), 200, '恢复 ' + id)
    }
    for (const row of created) {
      must(await call(base, `${placementPath}/${row.id}`, { method: 'DELETE', body: { expectRevision: row.revision } }), 200, '清理测试摆放')
    }
  }
})

test('自定义左右双格在窄屏纵向排列，停用容器在自己的格内提示 @packed', async ({ page }) => {
  const path = '/twin/api/formal-scene/layouts'
  const { body: layout } = must(await call(base, path, { method: 'POST', body: { name: '双格检查', gridTemplate: 'dual-h',
    slots: ['scene-s0', 'scene-s1'].map(containerId => ({ containerId })) } }), 200, '新建布局')
  try {
    // 正常保存会拒绝停用已被引用的容器。模拟历史布局里失效的一个槽位。
    await page.route('**/twin/api/formal-scene?layout=' + layout.id, async route => {
      const response = await route.fetch()
      const data = await response.json()
      data.slots[1].placeholder = '槽位引用的容器已停用或不存在。'
      await route.fulfill({ response, json: data })
    })
    await openBoard(page, '/twin/scene?layout=' + layout.id)
    const board = page.locator('#formal-board')
    await expect(board).toHaveAttribute('data-grid-template', 'dual-h')
    const parts = board.locator('.formal-part')
    await expect(parts.nth(1).locator('.formal-error')).toHaveText('槽位引用的容器已停用或不存在。')
    const [left, right] = await Promise.all([parts.first().boundingBox(), parts.last().boundingBox()])
    expect(right.x).toBeGreaterThan(left.x)
    await page.setViewportSize({ width: 390, height: 844 })
    const [top, bottom] = await Promise.all([parts.first().boundingBox(), parts.last().boundingBox()])
    expect(bottom.x).toBe(top.x)
    expect(bottom.y).toBeGreaterThan(top.y)
  } finally {
    must(await call(base, path, { method: 'DELETE', body: { id: layout.id, expectRevision: layout.revision } }), 200, '删除布局')
  }
})

test('在线槽位已换绑时拒绝操作旧容器并刷新页面内布局 @packed', async ({ page }) => {
  await ensureModel(base)
  const path = '/twin/api/formal-scene/layouts'
  let layout = must(await call(base, path, { method: 'POST', body: {
    name: '在线换绑', slots: [{ containerId: 'scene-s0' }],
  } }), 200, '新建单格布局').body
  try {
    const boardApi = '/twin/api/formal-scene?layout=' + layout.id
    const current = must(await call(base, boardApi), 200, '读取容器代号').body.slots[0].baseline.container.generation
    // 首次响应模拟仍显示同编号前一代的页面，刷新时返回服务器当前数据。
    await page.route('**' + boardApi, async route => {
      const response = await route.fetch()
      const data = await response.json()
      data.slots[0].baseline.container.generation = 'retired'
      await route.fulfill({ response, json: data })
    }, { times: 1 })
    await openBoard(page, '/twin/scene?layout=' + layout.id)
    const part = page.locator('.formal-part')
    await expect(part).toHaveAttribute('data-container', 'scene-s0')
    await expect(part).toHaveAttribute('data-state', 'ready')
    await expect(part).toHaveAttribute('data-container-generation', 'retired')
    const stale = await page.evaluate(async ({ path, layoutId, current }) => {
      const { operateFormalViewport } = await import(path)
      return operateFormalViewport({ viewport: { layoutId, slotId: 'screen-a' }, action: 'focus',
        expectedContainerId: 'scene-s0', containerGeneration: current, object: { kind: 'placement', id: 1 } })
    }, { path: formalViewportModuleUrl, layoutId: layout.id, current })
    expect(stale.status).toBe('unavailable')
    await expect(part).toHaveAttribute('data-container-generation', current)
    await expect(part).toHaveAttribute('data-state', 'ready')
    layout = must(await call(base, path, { method: 'PATCH', body: {
      id: layout.id, expectRevision: layout.revision, slots: [{ containerId: 'scene-s1' }],
    } }), 200, '换绑槽位').body
    const result = await page.evaluate(async ({ path, layoutId }) => {
      const { operateFormalViewport } = await import(path)
      return operateFormalViewport({ viewport: { layoutId, slotId: 'screen-a' }, action: 'focus',
        expectedContainerId: 'scene-s1', object: { kind: 'placement', id: 1 } })
    }, { path: formalViewportModuleUrl, layoutId: layout.id })
    expect(result.status).toBe('unavailable')
    await expect(part).toHaveAttribute('data-container', 'scene-s1')
  } finally {
    must(await call(base, path, { method: 'DELETE', body: { id: layout.id, expectRevision: layout.revision } }), 200, '删除换绑布局')
  }
})

test('正式容器装配台保存容器、镜头与自定义布局 @packed', async ({ page, monitor }) => {
  const stageRequests = []
  page.on('request', request => {
    if (new URL(request.url()).pathname.startsWith('/twin/api/scene-stage')) stageRequests.push(request.url())
  })
  await page.goto('/twin/scene-containers')
  const status = page.locator('#container-status')
  const dialog = page.getByRole('dialog')
  await page.getByText('新建容器', { exact: true }).click()
  await page.locator('#create-name').fill('工区试装')
  await page.locator('#create-save').click()
  await expect(status).toHaveText('已创建容器。')
  await page.locator('#rename').click()
  await dialog.getByLabel('新名称').fill('试装工区 A')
  await dialog.getByText('确认', { exact: true }).click()
  await expect(page.locator('#formal-container-name')).toHaveText('试装工区 A')
  const originalScope = page.locator('#container-space-original')
  // 新建的无原场景容器不再显示「沿用原场景范围」，空间树直接可用。
  await expect(originalScope).toBeHidden()
  const spaces = page.locator('#container-space')
  const draftSpace = await spaces.locator('.space-row').first().getAttribute('data-id')
  await spaces.locator('.space-row').first().locator('.space-box').click()
  // 空间草稿在切 Tab 后仍保留，切换配置页不再误报未保存。
  await page.getByRole('button', { name: '基础与镜头' }).click()
  await expect(page.locator('#add-camera')).toBeVisible()
  await page.locator('#add-camera').click()
  await page.getByLabel('镜头名称').fill('工区入口')
  await page.locator('#formal-layout').selectOption('')
  await page.locator('#layout-name').fill('临时双屏')
  await page.locator('#grid').selectOption('dual-h')
  await page.locator('#layout-slots select').last().selectOption({ label: '试装工区 A' })
  await page.locator('#save-layout').click()
  await expect(status).toHaveText('已保存布局。')
  await expect(page.locator('#open-layout')).toHaveAttribute('href', /\/twin\/scene\?layout=.+/)
  await expect(originalScope).toBeHidden()
  await expect(spaces.locator('.space-row[data-state="on"]')).toHaveAttribute('data-id', draftSpace)
  await expect(page.getByLabel('镜头名称')).toHaveValue('工区入口')
  await page.locator('#layout-name').fill('未保存的布局名称')
  await page.locator('#grid').selectOption('quad')
  await page.locator('#layout-slots select').last().selectOption({ label: '试装工区 A' })
  await page.locator('#save-cameras').click()
  await expect(status).toHaveText('已保存镜头预设。')
  await expect(page.locator('#layout-name')).toHaveValue('未保存的布局名称')
  await expect(page.locator('#grid')).toHaveValue('quad')
  await expect(page.locator('#layout-slots select').last().locator('option:checked')).toHaveText('试装工区 A')
  const id = new URL(page.url()).searchParams.get('container')
  monitor.expectStatus('PATCH', bindingPath + '?id=' + id, 409)
  // 停用前有二次确认，被布局引用时提示引用它的布局名。
  const toggleMessage = new Promise(resolve => page.once('dialog', dialog => {
    resolve(dialog.message())
    void dialog.accept()
  }))
  await page.locator('#toggle').click()
  expect(await toggleMessage).toContain('临时双屏')
  await expect(status).toHaveText('请先更换布局中引用此容器的槽位。')
  await page.locator('#remove-layout').click()
  await dialog.getByText('确认', { exact: true }).click()
  await expect(status).toHaveText('已删除布局。')
  // 模拟外部插件的绑定摘要；最终确认仍交给实包删除端点。
  const confirmations = []
  await page.route('**' + bindingPath + '?id=' + id, async route => {
    if (route.request().method() !== 'DELETE') return route.continue()
    const { confirm } = route.request().postDataJSON()
    confirmations.push(confirm)
    if (confirm) return route.continue()
    await route.fulfill({ json: { requiresConfirmation: true, bindings: [{ pluginId: 'mock', title: '测试插件', summary: '工区实例' }] } })
  })
  await page.locator('#remove').click()
  await dialog.getByText('确认', { exact: true }).click()
  await expect(dialog).toContainText('测试插件 · 工区实例')
  await dialog.getByText('确认', { exact: true }).click()
  await expect(status).toHaveText('已删除容器。')
  await expect(page.locator('#container-list')).not.toContainText('试装工区 A')
  expect(stageRequests).toEqual([])
  expect(confirmations).toEqual([false, true])
})

test('可卸载的容器插槽在切换和注销后中止并清理 @packed', async ({ page }) => {
  const panelModuleUrl = '/twin/test-container-slot.js'
  const contribution = { id: 'test', pluginId: 'test', title: '测试面板', order: 10, panelModuleUrl }
  const registered = new Map()
  // 服务端登记和序列化由路由集成测试覆盖；浏览器从实包目录读取在线描述。
  await page.route('**/twin/api/formal-scene/container-slots', async route => {
    const response = await route.fetch()
    const { slots } = await response.json()
    await route.fulfill({ response, json: { slots: [...slots, ...registered.values()] } })
  })
  await page.route('**' + panelModuleUrl, route => route.fulfill({ contentType: 'text/javascript', body: `
    export function mountContainerConfigPanel(host, { containerId, signal }) {
      host.textContent = containerId
      window.releases ??= []
      return () => window.releases.push([containerId, signal instanceof AbortSignal && signal.aborted])
    }
  ` }))
  await page.goto('/twin/scene-containers?container=scene-s0')
  const tab = page.getByRole('button', { name: '测试面板' })
  await expect(page.locator('#container-list button').first()).toBeVisible()
  await expect(tab).toHaveCount(0)
  registered.set(contribution.id, contribution)
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await tab.click()
  await expect(page.locator('#plugin-panel')).toHaveText('scene-s0')
  await page.locator('#save-layout').click()
  await expect(page.locator('#container-status')).toHaveText('已保存布局。')
  expect(await page.evaluate(() => window.releases)).toEqual([])
  await page.getByRole('button', { name: '基础与镜头' }).click()
  await tab.click()
  await expect(page.locator('#plugin-panel')).toHaveText('scene-s0')
  await page.locator('#container-list button').nth(1).click()
  await expect(page.getByRole('button', { name: '空间与模型' })).toHaveAttribute('aria-pressed', 'true')
  await tab.click()
  await expect(page.locator('#plugin-panel')).toHaveText('scene-s1')
  registered.delete(contribution.id)
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(tab).toHaveCount(0)
  expect(await page.evaluate(() => window.releases)).toEqual([['scene-s0', true], ['scene-s0', true], ['scene-s1', true]])
})


test('模块地址不在同源 /twin/ 下时在页内提示 @packed', async ({ page }) => {
  const paths = ['/demo-panel.js', '/twin/../evil.js', 'https://example.invalid/twin/panel.js',
    'data:text/javascript,export default 1', 'javascript:void(0)', 'blob:' + base + '/twin/test']
  const slots = paths.map((panelModuleUrl, order) => ({ id: 'invalid-' + order, title: '地址样例 ' + order, panelModuleUrl, order }))
  await page.route('**/twin/api/formal-scene/container-slots', route => route.fulfill({ json: { slots } }))
  await page.goto('/twin/scene-containers')
  for (const slot of slots) {
    await page.getByRole('button', { name: slot.title }).click()
    await expect(page.locator('#plugin-panel')).toHaveText('无法打开配置面板：模块须位于同源 /twin/ 路径下。')
  }
})

test('目录载入前与 503 失败后保持编辑控件隐藏 @packed', async ({ page, monitor }) => {
  const path = '/twin/api/formal-scene/layouts'
  monitor.expectStatus('GET', path, 503)
  const pending = Promise.withResolvers()
  await page.route('**' + path, async route => {
    await pending.promise
    await route.fulfill({ status: 503, json: { error: '目录暂不可用。' } })
  })
  await page.goto('/twin/scene-containers', { waitUntil: 'domcontentloaded' })
  try {
    await expect(page.locator('.settings')).toBeHidden()
  } finally { pending.resolve() }
  await expect(page.locator('#container-status')).toHaveText('目录暂不可用。')
  for (const id of ['rename', 'toggle', 'remove', 'create-save', 'save-layout', 'container-filter', 'tabs']) {
    await expect(page.locator('#' + id)).toBeHidden()
  }
})

test('两个会话交错保存布局、镜头和空间时保留原表单修订 @packed', async ({ page, request: peer, monitor }) => {
  const layoutsPath = '/twin/api/formal-scene/layouts'
  const json = async pending => {
    const response = await pending
    expect(response.ok(), await response.text()).toBe(true)
    return response.json()
  }
  const camera = name => ({ name, position: [1, 2, 3], target: [0, 0, 0] })
  const container = await json(peer.post(bindingPath, { data: { name: '并发编辑容器', cameras: [camera('近景'), camera('远景')] } }))
  const containerPath = bindingPath + '?id=' + container.id
  const layout = await json(peer.post(layoutsPath, { data: { name: '并发编辑布局', slots: [{ containerId: container.id }] } }))
  const layoutPath = layoutsPath + '?id=' + layout.id
  const status = page.locator('#container-status')
  const open = async () => {
    await page.goto('/twin/scene-containers?container=' + container.id)
    await page.locator('#formal-layout').selectOption(layout.id)
  }
  const submitExpectConflict = async (button, method, path, revision) => {
    monitor.expectStatus(method, path, 409)
    const pending = page.waitForResponse(response => response.url() === base + path && response.request().method() === method)
    await page.locator(button).click()
    const response = await pending
    expect(response.request().postDataJSON().expectRevision).toBe(revision)
    expect(response.status()).toBe(409)
    await expect(status).toHaveText((await response.json()).error)
  }
  const rename = async name => {
    await page.locator('#rename').click()
    await page.getByRole('dialog').getByLabel('新名称').fill(name)
    await page.getByRole('dialog').getByText('确认', { exact: true }).click()
    await expect(status).toHaveText('已更新容器名称。')
  }
  try {
    // A 尚未提交的布局仍引用测试容器；B 先把槽位换成 scene-s1。
    await open()
    await page.locator('#layout-name').fill('A 的布局草稿')
    const rebound = await json(peer.put(layoutPath, { data: { slots: [{ containerId: 'scene-s1' }], expectRevision: layout.revision } }))
    // 布局名称尚未保存，但切 Tab 不会丢弃布局表单，因此不再弹放弃确认。
    await page.getByRole('button', { name: '基础与镜头' }).click()
    await expect(page.locator('#add-camera')).toBeVisible()
    await page.locator('#save-cameras').click()
    await expect(status).toHaveText('已保存镜头预设。')
    await submitExpectConflict('#save-layout', 'PUT', layoutPath, layout.revision)
    expect(await json(peer.get(layoutPath))).toEqual(rebound)

    // A 和 B 分别改动镜头列表中的不同元素；整表提交必须检测冲突。
    await open()
    await page.getByRole('button', { name: '基础与镜头' }).click()
    const cameras = page.getByLabel('镜头名称')
    await cameras.first().fill('A 的近景')
    const before = await json(peer.get(containerPath))
    const changed = await json(peer.patch(containerPath, { data: {
      cameras: [before.cameras[0], camera('B 的远景')], expectRevision: before.revision,
    } }))
    await page.locator('#save-layout').click()
    await expect(status).toHaveText('已保存布局。')
    await submitExpectConflict('#save-cameras', 'PATCH', containerPath, before.revision)
    expect(await json(peer.get(containerPath))).toEqual(changed)
    await rename('A 已保存名称')
    await submitExpectConflict('#save-cameras', 'PATCH', containerPath, before.revision)
    expect((await json(peer.get(containerPath))).cameras).toEqual(changed.cameras)

    // 重新载入后，相邻属性保存只推进共享修订；没有第三方镜头改动，可提交草稿。
    await open()
    await page.getByRole('button', { name: '基础与镜头' }).click()
    await cameras.first().fill('A 的新近景')
    await rename('再次改名')
    await page.locator('#save-cameras').click()
    await expect(status).toHaveText('已保存镜头预设。')
    expect((await json(peer.get(containerPath))).cameras.map(row => row.name)).toEqual(['A 的新近景', 'B 的远景'])

    // 空间表单使用目录修订，两位操作者选不同的空间。
    await open()
    const directory = await json(peer.get(bindingPath))
    const [first, second] = directory.spaces
    // 新建容器默认不沿用原场景范围，直接选择空间节点。
    await page.locator(`#container-space .space-row[data-id="${first.id}"] .space-box`).click()
    const bound = await json(peer.post(bindingPath, { data: { id: container.id, spaceIds: [second.id], expectRevision: directory.revision } }))
    await page.locator('#save-layout').click()
    await expect(status).toHaveText('已保存布局。')
    await submitExpectConflict('#container-space-save', 'POST', bindingPath, directory.revision)
    const after = await json(peer.get(bindingPath))
    expect(after.revision).toBe(bound.revision)
    expect(after.containers.find(row => row.id === container.id).spaceIds).toEqual([second.id])
  } finally {
    await json(peer.delete(layoutPath, { data: { expectRevision: (await json(peer.get(layoutPath))).revision } }))
    await json(peer.delete(containerPath, { data: { expectRevision: (await json(peer.get(containerPath))).revision, confirm: true } }))
  }
})

test('植被插件详情可复制方案，容器页保存后仅重建三屏中的绑定槽 @packed', async ({ page, context, baseURL }) => {
  const editorPath = '/twin/plugins?plugin=vegetation&tab=config'
  const read = async (origin, path) => must(await call(origin, path), 200, path).body
  const root = '/twin/api/vegetation'
  const bindingPath = root + '/containers/scene-s2'
  const original = (await read(baseURL, bindingPath)).binding
  const name = 'E2E 植被方案 ' + randomUUID()
  const save = async (path, method, body) => {
    const { revision } = await read(baseURL, root + '/overview')
    return must(await call(baseURL, path, { method, body: { ...body, expectRevision: revision } }), 200, path)
  }
  let instanceId
  const board = await context.newPage()
  try {
    await page.goto(editorPath + '&source=mesh&container=scene-s2')
    await page.getByLabel('方案名称').fill(name)
    await page.getByRole('button', { name: '复制', exact: true }).click()
    await expect(page.getByText('方案已保存。')).toBeVisible()
    await expect(page.getByLabel('已有方案')).not.toHaveValue('default')
    instanceId = await page.getByLabel('已有方案').inputValue()
    await board.goto('/twin/scene-triple')
    const parts = board.locator('.formal-part[data-container]')
    await expect(parts).toHaveCount(3)
    await parts.evaluateAll(nodes => nodes.forEach(n => { n.dataset.beforeBinding = 'yes' }))
    await page.goto('/twin/scene-containers?container=scene-s2')
    await page.getByRole('button', { name: '植被', exact: true }).click()
    const panel = page.getByRole('group', { name: '植被绑定' })
    await panel.getByLabel('植被实例').selectOption(instanceId)
    await panel.getByRole('button', { name: '保存', exact: true }).click()
    await expect(panel.getByText('绑定已保存。')).toBeVisible()
    await expect(board.locator('.formal-part[data-container="scene-s2"]')).not.toHaveAttribute('data-before-binding', 'yes')
    expect(await parts.evaluateAll(nodes => nodes.filter(n => n.dataset.beforeBinding).map(n => n.dataset.container).sort()))
      .toEqual(['scene-s1', 'scene-s3'])
    await parts.evaluateAll(nodes => nodes.forEach(n => { n.dataset.beforeDisable = 'yes' }))
    await panel.getByLabel('启用植被').uncheck()
    const reply = page.waitForResponse(r => new URL(r.url()).pathname === bindingPath && r.request().method() === 'PUT')
    await panel.getByRole('button', { name: '保存', exact: true }).click()
    expect((await reply).status()).toBe(200)
    await expect(panel.locator('[data-summary]')).toContainText('已停用')
    await expect(board.locator('.formal-part[data-container="scene-s2"]')).not.toHaveAttribute('data-before-disable', 'yes')
    expect(await parts.evaluateAll(nodes => nodes.filter(n => n.dataset.beforeDisable).map(n => n.dataset.container).sort()))
      .toEqual(['scene-s1', 'scene-s3'])
    await page.getByRole('link', { name: '前往实例与容器 Mesh 绑定' }).click()
    await expect(page.getByLabel('已有方案')).toHaveValue(instanceId)
    await expect(page.getByLabel('容器筛选')).toHaveValue('scene-s2')
  } finally {
    await board.close()
    if (instanceId) {
      if (original) await save(bindingPath, 'PUT', { enabled: original.enabled, instanceId: original.instanceId })
      else await save(bindingPath, 'DELETE', {})
      await save(root + '/instances/' + instanceId, 'DELETE', {})
    }
  }
})
