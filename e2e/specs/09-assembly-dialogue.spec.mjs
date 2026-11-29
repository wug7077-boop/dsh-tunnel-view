// AC4/AC5：从真实 DSH Web 对话发令，核对正式大屏执行回执和画布。
import { expect, record, recordShot, test } from '../harness/assertions.mjs'
import { openBoard } from '../harness/boards.mjs'
import { readWebLaunch } from '../harness/dsh-sandbox.mjs'
import { bindSpaces, call, clearPlacements, ensureModel, leftLine, leftSegments, line, minimalGlb, must, segments, tunnel } from '../harness/seed-minimal.mjs'
import { runContext } from '../harness/run-context.mjs'

const overviewPath = '/twin/scene-overview'
const workPath = '/twin/scene-triple'
const clientPath = '/twin/api/formal-scene/client'
const placementsPath = '/twin/api/spaces/placements'
const ref = (kind, id) => ({ kind, id })
const ids = rows => rows.map(row => row.id).sort((a, b) => a - b)
const world = position => ({ kind: 'world', position, rotation: [0, 0, 0] })
const replyPrefix = 'E2E_ASSEMBLY_RESULT '
let seed

test.use({ locale: 'en-US' })
// Software WebGL makes the sequence of full DSH turns slower on shared hosts.
test.describe.configure({ timeout: 300_000 })

async function seedObjects(origin) {
  const data = async (path, method, body) => must(await call(origin, path, { method, body }), 200, path).body.data
  await clearPlacements(origin)
  const { model, placement: rightA } = await ensureModel(origin)
  const makePlacement = (name, spaceId, position) =>
    data(placementsPath, 'POST', { modelId: model.id, name, spaceId, anchor: world(position) })
  const rightB = await makePlacement('右线第二段模型', segments[1].tagId, [200, 70, 380])
  const leftA = await makePlacement('左线第一段模型', leftSegments[0].tagId, [85, 70, 460])

  const templates = '/twin/api/meta-models'
  const templateName = 'AC4 车道指示器'
  const template = (await data(templates)).find(row => row.name === templateName) ??
    await data(templates, 'POST', { name: templateName })
  const path = templates + '/' + template.id
  const bytes = minimalGlb()
  const reserved = await data(path + '/versions/presign-upload', 'POST', { fileName: 'indicator.glb', fileSize: bytes.length })
  must(await call(origin, reserved.uploadUrl, { method: 'PUT', body: bytes, type: 'model/gltf-binary' }), 204, '上传元模型')
  await data(templates + '/versions/' + reserved.versionId + '/confirm', 'POST')
  await data(path + '/versions/' + reserved.versionId + '/publish', 'POST')
  const { instanceId, tagName } = await data(path + '/instances', 'POST', { tagName: '车道指示器-AC4' })
  const placementPath = placementsPath + '/' + instanceId
  const { object } = await data('/twin/api/engineering-objects/placement/' + instanceId)
  await data(placementPath, 'PUT', {
    spaceId: leftSegments[1].tagId, expectRevision: object.revision, anchor: world([220, 70, 510]),
  })
  const leftB = { id: instanceId, name: tagName, templateId: template.id }

  for (const [container, spaceId] of [['scene-s0', tunnel.id], ['scene-s1', tunnel.id],
    ['scene-s2', segments[0].tagId], ['scene-s3', leftSegments[0].tagId]]) {
    must(await bindSpaces(origin, container, [spaceId]), 200, '绑定 ' + container)
  }
  return { rightA, rightB, leftA, leftB }
}

async function dialogue(chat) {
  await chat.goto(readWebLaunch(runContext().hosts.a))
  const preview = chat.getByRole('dialog', { name: 'Preview Notice' })
  const composer = chat.locator('[data-composer-input][contenteditable="true"]')
  await expect(preview.or(composer).first()).toBeVisible({ timeout: 30_000 })
  if (await preview.isVisible()) await preview.getByRole('button', { name: 'Continue', exact: true }).click()
  await expect(composer).toBeEditable({ timeout: 30_000 })
  const output = chat.locator('pre code').filter({ hasText: replyPrefix })
  const send = chat.getByRole('button', { name: 'Send message', exact: true })
  let lastCall
  return async prompt => {
    await chat.bringToFront()
    await composer.click({ timeout: 15_000 })
    await chat.keyboard.insertText(prompt)
    await expect(send).toBeEnabled({ timeout: 15_000 })
    await send.click()
    let reply
    await expect.poll(async () => {
      const rendered = (await output.allTextContents()).at(-1)
      if (!rendered?.startsWith(replyPrefix)) return false
      try { reply = JSON.parse(rendered.slice(replyPrefix.length)) } catch { return false }
      return Boolean(reply.callId && reply.callId !== lastCall)
    }, { timeout: 35_000, message: 'DSH 工具回执 · ' + prompt }).toBe(true)
    lastCall = reply.callId
    expect(reply.tool).toBe('tw_assembly_view')
    return { prompt, ...reply }
  }
}

async function board(page, path) {
  const layoutId = path === overviewPath ? 'layout-overview' : 'layout-work'
  const connection = page.waitForResponse(response => response.url().includes(clientPath + '?') && response.ok())
  const scene = page.waitForResponse(response => response.url().endsWith('/twin/api/formal-scene?layout=' + layoutId))
  await openBoard(page, path)
  await connection
  await expect(page.locator('.formal-part:not([data-phase="settled"])')).toHaveCount(0)
  const slots = (await (await scene).json()).slots
  return { page, path, layoutId, slots: Object.fromEntries(slots.map(slot => [slot.baseline.slot.id, slot])) }
}

const canvas = (board, slot = 'screen-a') => board.page.locator(`.formal-part[data-slot="${slot}"] canvas`)
const state = locator => locator.evaluate(({ dataset }) => ({
  position: JSON.parse(dataset.cameraPosition), target: JSON.parse(dataset.cameraTarget),
  selected: JSON.parse(dataset.selectedPlacementIds ?? '[]'),
}))

function collectReceipts(context) {
  const receipts = []
  context.on('response', response => {
    if (response.url().endsWith(clientPath) && response.request().method() === 'POST' && response.ok()) {
      receipts.push({ path: new URL(response.request().frame().url()).pathname, ...response.request().postDataJSON() })
    }
  })
  return receipts
}

async function applied(row, receipts, board, slot, action, object, expected, previous) {
  const { result } = row
  const { instanceId, placementIds, drawnPlacementIds, camera } = result.receipt?.result ?? {}
  expect(result).toMatchObject({ status: 'applied', object: { ref: object }, receipt: {
    commandId: expect.any(String), pageId: expect.any(String),
    viewport: { path: board.path, layoutId: board.layoutId, slotId: slot },
    result: { status: 'applied', action, object, containerId: board.slots[slot].baseline.container.id },
  } })
  expect(instanceId).toBe(board.slots[slot].id)
  expect([...placementIds].sort((a, b) => a - b)).toEqual(expected)
  if (action === 'select') expect(camera).toEqual({ position: previous.position, target: previous.target })
  else expect([...drawnPlacementIds].sort((a, b) => a - b)).toEqual(expected)
  const current = await state(canvas(board, slot))
  expect(current).toEqual({ ...camera, selected: placementIds })
  await expect.poll(() => receipts.find(receipt => receipt.id === result.receipt.commandId)).toEqual({
    id: result.receipt.commandId, pageId: result.receipt.pageId, path: board.path, result: result.receipt.result,
  })
}

test.beforeAll(async () => { seed = await seedObjects((await runContext()).hosts.a.origin) })

test('AC4：单体、左右线、工程段、ZK/YK 和两类摆放可在全线大屏选中及聚焦 @packed @smoke @webgl',
  async ({ context, page }, testInfo) => {
    const { rightA, rightB, leftA, leftB } = seed
    const receipts = collectReceipts(context)
    const overview = await board(await context.newPage(), overviewPath)
    const send = await dialogue(page)
    const evidence = []
    const targets = [
      [tunnel.name, ref('tunnel', tunnel.id), [rightA, rightB, leftA, leftB]],
      ['左线', ref('line', leftLine.tagId), [leftA, leftB]],
      ['右线', ref('line', line.tagId), [rightA, rightB]],
      [segments[1].name, ref('segment', segments[1].tagId), [rightB]],
      ['ZK8+005', ref('segment', leftSegments[0].tagId), [leftA]],
      ['YK8+005', ref('segment', segments[0].tagId), [rightA]],
      [rightA.name, ref('placement', rightA.id), [rightA], 'ordinary-model'],
      [leftB.name, ref('placement', leftB.id), [leftB], 'meta-model'],
    ]
    for (const [target, object, members, businessType] of targets) {
      for (const [verb, action] of [['选中', 'select'], ['聚焦', 'focus']]) {
        const before = await state(canvas(overview))
        const row = await send(verb + target)
        evidence.push(row)
        expect(row.arguments).toEqual({ target, action })
        await applied(row, receipts, overview, 'screen-a', action, object, ids(members), before)
        if (businessType) expect(row.result.object.businessType.kind).toBe(businessType)
      }
    }
    expect(new Set(evidence.map(row => row.result.receipt.pageId)).size).toBe(1)
    expect(new Set(evidence.map(row => row.result.receipt.commandId)).size).toBe(evidence.length)
    await record(testInfo, '对象命令与实际回执', { dialogue: evidence, browser: receipts })
    await recordShot(testInfo, '全线聚焦元模型摆放', await overview.page.screenshot())
  })

test('AC4：重叠消歧续办及指定格，误指范围、多窗口和未打开页面有实际反馈 @packed @smoke @webgl',
  async ({ context, page, baseURL }, testInfo) => {
    const { rightA, leftA, leftB } = seed
    const receipts = collectReceipts(context)
    const send = await dialogue(page)
    const evidence = []
    const issue = async prompt => {
      const row = await send(prompt)
      evidence.push(row)
      return row
    }
    const explicit = 'placement:' + leftB.id
    expect((await issue('选中' + explicit)).result).toMatchObject({ status: 'page-not-open', viewport: { path: overviewPath } })
    const triple = await board(await context.newPage(), workPath)
    expect((await issue('聚焦' + explicit)).result).toMatchObject({ status: 'page-not-open', viewport: { path: overviewPath } })
    const overview = await board(await context.newPage(), overviewPath)
    const allStates = () => Promise.all([canvas(overview), canvas(triple), canvas(triple, 'screen-b'), canvas(triple, 'screen-c')].map(state))
    const original = await allStates()

    const ambiguousViewport = (await issue('在作业三屏，选中' + explicit)).result
    expect(ambiguousViewport).toMatchObject({ status: 'ambiguous-viewport', viewports: [
      { slotId: 'screen-a', name: '单体' }, { slotId: 'screen-b', name: '分段' }, { slotId: 'screen-c', name: '构件·设备' },
    ] })
    expect(receipts).toEqual([])
    expect(await allStates()).toEqual(original)
    const outside = (await issue('在作业三屏的分段格，聚焦' + explicit)).result
    expect(outside).toMatchObject({ status: 'outside-viewport', object: { ref: ref('placement', leftB.id) },
      receipt: { viewport: { path: workPath, slotId: 'screen-b' }, result: { status: 'outside-viewport', containerId: 'scene-s2' } },
      availableViewports: [{ path: overviewPath, slotId: 'screen-a' }, { path: workPath, slotId: 'screen-a' }] })
    expect(await allStates()).toEqual(original)

    const beforeOverlap = receipts.length
    const overlap = (await issue('在作业三屏的单体格，聚焦ZK8+009')).result
    expect(overlap.status).toBe('ambiguous')
    expect(overlap.message).toContain('重叠')
    expect(overlap.candidates).toMatchObject([
      { name: leftSegments[0].name, ref: ref('segment', leftSegments[0].tagId), mileage: { start: 8000, end: 8010 } },
      { name: leftSegments[1].name, ref: ref('segment', leftSegments[1].tagId), mileage: { start: 8008, end: 8022 } },
    ])
    expect(overlap.continuationId).toBeTruthy()
    expect((await issue('就用' + segments[0].name + '这段')).result.status).toBe('invalid-request')
    expect(receipts).toHaveLength(beforeOverlap)
    expect(await allStates()).toEqual(original)

    // 真实页面发回结果之前，尝试用错误的页面 ID 或槽位提交同一命令的回执。
    const rejected = []
    await triple.page.route('**' + clientPath, async route => {
      const request = route.request()
      if (request.method() === 'POST' && request.postDataJSON().result?.action === 'focus') {
        const body = request.postDataJSON()
        for (const [name, spoofed, status] of [
          ['other-page', { ...body, pageId: outside.receipt.pageId + '-other' }, 409],
          ['other-slot', { ...body, result: { ...body.result, viewport: { ...body.result.viewport, slotId: 'screen-b' } } }, 400],
        ]) {
          const response = must(await call(baseURL, clientPath, { method: 'POST', body: spoofed }), status, name)
          rejected.push({ name, status: response.status })
        }
      }
      await route.continue()
    })
    const choice = await issue('就用' + leftSegments[1].name + '这段')
    expect(choice.arguments).toEqual({ target: leftSegments[1].name, continuationId: overlap.continuationId })
    await applied(choice, receipts, triple, 'screen-a', 'focus', ref('segment', leftSegments[1].tagId), ids([leftB]), original[1])
    const focused = await allStates()
    expect(focused[1].target).not.toEqual(original[1].target)
    expect([focused[0], ...focused.slice(2)]).toEqual([original[0], ...original.slice(2)])
    expect(rejected).toEqual([{ name: 'other-page', status: 409 }, { name: 'other-slot', status: 400 }])

    const repeat = (await issue('就用' + leftSegments[0].name + '这段')).result
    expect(repeat.status).toBe('invalid-request')
    const duplicate = await board(await context.newPage(), overviewPath)
    expect((await issue('聚焦' + explicit)).result.status).toBe('ambiguous-window')
    expect(await allStates()).toEqual(focused)
    expect((await state(canvas(duplicate))).selected).toEqual([])
    await duplicate.page.close()
    const workSelect = await issue('在作业三屏的screen-c格，选中' + leftA.name)
    await applied(workSelect, receipts, triple, 'screen-c', 'select', ref('placement', leftA.id), ids([leftA]), focused[3])
    const final = await issue('选中placement:' + rightA.id)
    await applied(final, receipts, overview, 'screen-a', 'select', ref('placement', rightA.id), ids([rightA]), focused[0])
    await record(testInfo, '路由歧义与实际回执', { dialogue: evidence, browser: receipts, rejected })
    await recordShot(testInfo, '指定格聚焦及选中', await triple.page.screenshot())
  })
