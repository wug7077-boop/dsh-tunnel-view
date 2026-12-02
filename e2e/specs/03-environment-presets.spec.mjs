// 03 环境预设：浏览器保存与预览、修订冲突，以及跨插件容器引用的生命周期。
import { expect, record, recordShot, test } from '../harness/assertions.mjs'
import { bindSpaces, call, ensureModel, must, readBindings, verificationModelId } from '../harness/seed-minimal.mjs'

const editorPath = '/twin/environment-presets'
const api = '/twin/api/environment-presets'
const savePath = api + '/save'
const nameInput = page => page.getByLabel('预设名称')
const button = (page, name) => page.getByRole('button', { name, exact: true })
const heading = (page, name) => page.getByRole('heading', { name, exact: true })
const readPreset = async (baseURL, id, view = {}) => must(await call(baseURL,
  api + '?' + new URLSearchParams({ id, ...view })), 200, '读取环境预设').body
const gradient = page => page.getByTestId('st3-bg-gradient-type').getByText('线性', { exact: true }).click()
const numberInput = (page, key) => page.locator(`[data-st3-field="${key}"]`).getByRole('spinbutton')

async function fillNumber(page, key, value) {
  const field = numberInput(page, key)
  await field.fill(value)
  await field.press('Tab')
}

async function writeInPage(page, name, status = 200) {
  const [response] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === savePath && response.request().method() === 'POST'),
    button(page, name).click(),
  ])
  expect(response.status(), name).toBe(status)
  return response.json()
}

async function createPreset(page, name, edit) {
  await page.goto(editorPath)
  await button(page, '新建').click()
  await nameInput(page).fill(name)
  if (edit) await edit(page)
  const created = await writeInPage(page, '保存预设')
  expect(created).toMatchObject({ name, revision: 1 })
  await expect(heading(page, name)).toBeVisible()
  return created
}

test('新建、编辑、复制预设后按已保存修订预览合成模型 @packed @smoke @cross-page @webgl', async ({ page, baseURL }, testInfo) => {
  const name = 'E2E 环境预览'
  const created = await createPreset(page, name, async editor => {
    await gradient(editor)
    await fillNumber(editor, 'env.lighting.zones.overview.directional.intensity', '2')
    await button(editor, '雾与云').click()
    await fillNumber(editor, 'env.atmosphere.fog.mountain.start', '80')
  })
  const workbench = page.locator('.env-workbench')
  await expect(workbench).toBeVisible()
  const [directoryWidth, editorWidth] = await workbench.locator(':scope > section').evaluateAll(nodes =>
    nodes.map(node => node.getBoundingClientRect().width))
  expect(editorWidth).toBeGreaterThan(directoryWidth)
  await expect(workbench.locator(':scope > section').first().locator('#env-copy, #env-delete')).toHaveCount(2)
  await expect(workbench.locator('pre, textarea'), '环境预设工作台的原始配置展示和文本编辑入口数量应为零').toHaveCount(0)
  await button(page, '编辑预设').click()
  const renamed = name + ' 已重命名'
  await nameInput(page).fill(renamed)
  expect(await writeInPage(page, '保存预设')).toMatchObject({ id: created.id, name: renamed, revision: 2 })
  await page.reload()
  await expect(heading(page, renamed)).toBeVisible()

  const copied = await writeInPage(page, '复制已保存预设')
  expect(copied).toMatchObject({ name: renamed + ' 副本', revision: 1 })
  expect(copied.id).not.toBe(created.id)
  const saved = await readPreset(baseURL, copied.id)
  expect(saved.original).toEqual((await readPreset(baseURL, created.id)).original)
  await expect(heading(page, copied.name)).toBeVisible()
  await page.getByRole('link', { name: '在场景中预览' }).click()
  const url = new URL(page.url())
  expect(url.pathname).toBe('/twin/scene-verification')
  expect(url.searchParams.get('presetId')).toBe(copied.id)
  expect(url.searchParams.get('presetRevision')).toBe(String(copied.revision))

  const [response] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === '/twin/api/scene-verification/runs' &&
      response.request().method() === 'POST'),
    page.locator('#scene-run').click(),
  ])
  expect(response.status(), '创建预览轮次').toBe(201)
  const run = await response.json()
  expect(run.baseline).toMatchObject({
    model: { id: verificationModelId }, environmentPreset: copied,
    lighting: { directional: { intensity: 2 } }, background: { gradientType: 'linear' }, fog: { start: 80 },
  })
  const viewport = page.locator('#scene-viewport')
  await expect(viewport).toHaveAttribute('data-run-id', run.id)
  const canvas = viewport.locator(`canvas[data-model-id="${verificationModelId}"]`)
  await expect(canvas).toHaveAttribute('data-triangles', /^[1-9]\d*$/, { timeout: 30_000 })
  await expect(viewport).toHaveCSS('background-image', /^linear-gradient/)
  const drawn = await canvas.evaluate(el => ({
    webgl2: el.getContext('webgl2')?.isContextLost() === false, triangles: Number(el.dataset.triangles),
  }))
  expect(drawn.webgl2).toBe(true)
  await record(testInfo, '预设修订与预览', { created, copied, runId: run.id, model: run.baseline.model.id, drawn })
  await recordShot(testInfo, '已保存预设预览', await page.screenshot())
})

test('主题字段支持覆盖、恢复继承和保留未保存的编辑 @packed', async ({ page, baseURL }, testInfo) => {
  await page.goto(editorPath)
  await page.getByRole('button', { name: /旧原生灯光/ }).click()
  await button(page, '编辑预设').click()
  await expect(page.getByText('场景明暗外观', { exact: true })).toBeVisible()
  await button(page, '取消').click()

  const preset = await createPreset(page, 'E2E 深浅主题覆盖', async editor => {
    await editor.locator('[data-st3-field="env.appearance.mode"]').getByText('跟随页面', { exact: true }).click()
    const summary = name => editor.locator('.st3-env-overrides > summary').getByText(name, { exact: true })
    await summary('深浅主题参数').click()
    await summary('背景与暗角覆盖').click()
    const colors = editor.locator('[data-st3-field="env.appearance.dark.background.gradient.colors"]')
    await button(colors, '添加渐变色').click()
    await expect(button(colors, '移除渐变色 1')).toHaveCount(1)
    await summary('灯光覆盖').click()
    const intensity = (theme, zone) => `env.appearance.${theme}.lighting.zones.${zone}.directional.intensity`
    await fillNumber(editor, intensity('dark', 'overview'), '3')
    await editor.locator('.st3-env-overrides').getByText('详情档', { exact: true }).click()
    await fillNumber(editor, intensity('dark', 'detail'), '5')
    await button(editor, '太阳光强度恢复继承').click()
    await expect(numberInput(editor, intensity('dark', 'detail'))).toHaveValue('')
    await editor.locator('.st3-env-overrides').getByText('浅色主题', { exact: true }).click()
    const lightDetail = intensity('light', 'detail')
    await fillNumber(editor, lightDetail, '4')
    editor.once('dialog', dialog => dialog.dismiss())
    await button(editor, '取消').click()
    await expect(numberInput(editor, lightDetail)).toHaveAttribute('aria-valuenow', '4')
    await recordShot(testInfo, '深浅主题灯光参数', await editor.screenshot())
  })
  const dark = await readPreset(baseURL, preset.id, { zone: 'overview', theme: 'dark' })
  const light = await readPreset(baseURL, preset.id, { zone: 'detail', theme: 'light' })
  expect(dark.original.appearance.dark.background.gradient.colors).toEqual(['#ffffff'])
  expect(dark.original.appearance.dark.lighting.zones.detail).toBeUndefined()
  expect(dark.resolved.lighting.directional.intensity).toBe(3)
  expect(light.resolved.lighting.directional.intensity).toBe(4)
})

test('另一页先保存时，旧修订返回 409 并保留浏览器草稿 @packed @cross-page', async ({ page, context, baseURL, monitor }, testInfo) => {
  const created = await createPreset(page, 'E2E 并发环境预设')
  const stale = await context.newPage()
  await stale.goto(page.url())
  await button(stale, '编辑预设').click()
  const draft = 'E2E 尚未保存的旧草稿'
  await nameInput(stale).fill(draft)

  await button(page, '编辑预设').click()
  const name = created.name + ' 最新'
  await nameInput(page).fill(name)
  const update = await writeInPage(page, '保存预设')
  expect(update).toMatchObject({ id: created.id, revision: 2, name })
  monitor.expectStatus('POST', savePath, 409)
  const conflict = await writeInPage(stale, '保存预设', 409)
  await expect(stale.getByText(/草稿未保存/)).toBeVisible()
  await expect(nameInput(stale)).toHaveValue(draft)
  stale.once('dialog', dialog => dialog.dismiss())
  await button(stale, created.name).click()
  await expect(nameInput(stale)).toHaveValue(draft)
  expect(await readPreset(baseURL, created.id)).toMatchObject(update)
  await record(testInfo, '旧修订冲突', { update, conflict, retainedDraft: await nameInput(stale).inputValue() })
})

test('正式与验证容器读取绑定预设，有引用时拒删，解绑后可删除 @packed @cross-page @webgl', async ({ page, baseURL }, testInfo) => {
  const created = await createPreset(page, 'E2E 容器绑定预设', gradient)
  const { original } = await readPreset(baseURL, created.id)
  original.lighting.zones.overview.directional.intensity = 1
  original.lighting.zones.detail.directional.intensity = 7
  const preset = must(await call(baseURL, savePath, { method: 'POST', body: {
    action: 'update', id: created.id, name: created.name, expectRevision: created.revision, config: original,
  } }), 200, '为总览与详情配置不同的光强').body
  const { placement } = await ensureModel(baseURL)
  const formalId = 'scene-s3'
  const stageId = 'tunnel-overview'
  const formalInstance = '/twin/api/formal-scene?layout=layout-work'
  const stageInstance = '/twin/api/scene-stage/instance?layoutId=single&slotId=screen-a&containerId=' + stageId
  const formalBaseline = data => data.slots.find(slot => slot.baseline.container.id === formalId)?.baseline
  const list = async query => must(await call(baseURL, api + '?' + query), 200, '读取预设引用').body
  const bindings = async () => (await list('bindings=1')).containers
  const targets = (await bindings()).filter(row =>
    (row.kind === 'formal' && row.id === formalId) || (row.kind === 'stage' && row.id === stageId))
  expect(targets).toHaveLength(2)
  const editor = page.url()
  await expect(page.getByLabel('绑定场景容器')).toHaveCount(0)
  const bind = async (row, presetId) => {
    if (row.kind === 'stage') {
      const current = (await bindings()).find(r => r.kind === row.kind && r.id === row.id)
      must(await call(baseURL, savePath, { method: 'POST', body: { action: 'bind', kind: row.kind,
        containerId: row.id, presetId, expectRevision: current.revision } }), 200, '绑定验证容器')
      return
    }
    await page.goto('/twin/scene-containers?container=' + row.id)
    await page.locator('#container-list button').filter({ hasText: row.name }).click()
    await button(page, '环境').click()
    await page.getByRole('combobox', { name: '环境实例', exact: true }).selectOption(presetId ?? '')
    if (presetId) {
      await expect(page.getByLabel('环境参数')).toContainText('背景 线性渐变')
      await expect(page.getByLabel('环境参数')).toContainText('太阳光强度 7')
      await writeInPage(page, '保存绑定')
      return
    }
    // Hold the committed response while switching to another tab in the same container.
    const committed = Promise.withResolvers(), deliver = Promise.withResolvers()
    await page.route('**' + savePath, async route => {
      const response = await route.fetch()
      committed.resolve(response.status())
      await deliver.promise
      await route.fulfill({ response })
    }, { times: 1 })
    try {
      await button(page, '保存绑定').click()
      expect(await committed.promise).toBe(200)
      await button(page, '空间与模型').click()
      await expect(page.getByLabel('环境参数')).toHaveCount(0)
    } finally { deliver.resolve() }
  }
  const remove = button(page, '删除预设')
  const spaces = (await readBindings(baseURL)).containers.find(row => row.id === formalId)
  must(await bindSpaces(baseURL, formalId, [placement.spaceId]), 200, '为正式容器绑定合成模型的空间')

  try {
    for (const row of targets) await bind(row, preset.id)
    await page.goto(editor)
    await expect(remove).toBeDisabled()
    const { references } = await list(new URLSearchParams({ id: preset.id, references: '1' }))
    expect(references.map(({ kind, id }) => kind + ':' + id).sort()).toEqual(['formal:scene-s3', 'stage:tunnel-overview'])
    const guarded = must(await call(baseURL, savePath, { method: 'POST',
      body: { action: 'delete', id: preset.id, expectRevision: preset.revision } }), 409, '阻止删除仍被引用的预设')
    expect(guarded.body.error).toContain('仍被场景容器引用')
    expect(await readPreset(baseURL, preset.id)).toMatchObject(preset)

    const stage = must(await call(baseURL, stageInstance), 200, '验证容器读取已绑定预设').body
    expect(stage.baseline.environmentPreset).toMatchObject(preset)
    const board = await page.context().newPage()
    const [formal] = await Promise.all([
      board.waitForResponse(response => response.url() === baseURL + formalInstance),
      board.goto('/twin/scene-triple'),
    ])
    await expect(board).toHaveURL(/\/twin\/scene-triple/)
    expect(formal.status()).toBe(200)
    const originalLayout = await formal.json()
    expect(formalBaseline(originalLayout)?.environmentPreset).toMatchObject(preset)
    expect(formalBaseline(originalLayout)?.lighting.directional.intensity).toBe(7)
    const slot = board.locator(`.formal-part[data-container="${formalId}"]`)
    await expect(slot).toHaveAttribute('data-state', 'ready', { timeout: 60_000 })
    await expect(slot.locator('.formal-viewport')).toHaveCSS('background-image', /^linear-gradient/)
    await expect(slot.locator('canvas')).toHaveAttribute('data-triangles', /^[1-9]\d*$/)
    await recordShot(testInfo, '正式容器绑定预设', await slot.screenshot())

    const canvas = await slot.locator('canvas').elementHandle()
    await button(page, '编辑预设').click()
    await page.getByTestId('st3-bg-gradient-type').getByText('径向', { exact: true }).click()
    await writeInPage(page, '保存预设')
    await expect(slot.locator('.formal-viewport')).toHaveCSS('background-image', /^radial-gradient/)
    expect(await canvas.evaluate(el => el.isConnected)).toBe(true)

    // Deliver an earlier initial layout only after a broadcast has fetched the new preset revision.
    const loading = Promise.withResolvers(), deliverLayout = Promise.withResolvers()
    await board.route('**/api/formal-scene?layout=layout-work', async route => {
      loading.resolve()
      await deliverLayout.promise
      await route.fulfill({ json: originalLayout })
    }, { times: 1 })
    await board.reload({ waitUntil: 'domcontentloaded' })
    try {
      await loading.promise
      const refresh = board.waitForResponse(response => response.url() === baseURL + formalInstance)
      await page.evaluate(() => {
        const channel = new BroadcastChannel('tunnel-environment')
        channel.postMessage({})
        channel.close()
      })
      expect(formalBaseline(await (await refresh).json()).environmentPreset.revision).toBe(preset.revision + 1)
    } finally { deliverLayout.resolve() }
    await expect(slot.locator('.formal-viewport')).toHaveCSS('background-image', /^radial-gradient/, { timeout: 60_000 })
    const refreshedCanvas = await slot.locator('canvas').elementHandle()
    for (const row of targets) await bind(row, null)
    await expect(slot.locator('.formal-viewport')).toHaveCSS('background-image', 'none')
    expect(await refreshedCanvas.evaluate(el => el.isConnected)).toBe(true)
    await board.close()
    await page.goto(editor)
    expect((await list(new URLSearchParams({ id: preset.id, references: '1' }))).references).toEqual([])
    const formalAfter = formalBaseline(must(await call(baseURL, formalInstance), 200, '读取解绑后的正式容器').body)
    expect(formalAfter.container.id).toBe(formalId)
    expect(formalAfter.environmentPreset).toBeUndefined()
    const stageAfter = must(await call(baseURL, stageInstance), 200, '读取解绑后的验证容器').body
    expect(stageAfter.baseline.environmentPreset).toBeUndefined()
    await expect(remove).toBeEnabled()
    page.once('dialog', dialog => dialog.accept())
    expect(await writeInPage(page, '删除预设')).toEqual({ id: preset.id })
    must(await call(baseURL, api + '?id=' + preset.id), 404, '删除后找不到预设')
    await record(testInfo, '容器引用生命周期', { preset, references, blocked: guarded.status, deleted: true })
  } finally {
    // 后续大屏与验证用例应从自己的原始容器配置起步。
    for (const row of targets) {
      const current = (await bindings()).find(item => item.kind === row.kind && item.id === row.id)
      if (current.presetId !== row.presetId) {
        must(await call(baseURL, savePath, { method: 'POST', body: { action: 'bind', kind: row.kind,
          containerId: row.id, presetId: row.presetId, expectRevision: current.revision } }), 200, '还原容器预设')
      }
    }
    must(await bindSpaces(baseURL, formalId, spaces.usesOriginal ? null : spaces.spaceIds), 200, '还原正式容器空间范围')
  }
})
