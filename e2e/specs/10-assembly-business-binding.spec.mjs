import { join } from 'node:path'
import { expect, record, recordShot, settle, test } from '../harness/assertions.mjs'
import { call, must } from '../harness/seed-minimal.mjs'

const assembly = '/twin/assembly-management'
const spaces = '/twin/api/spaces'
const business = '/twin/api/business-objects'
const prototypePath = '/__e2e__/space-assembly-binding/'
const data = async (baseURL, path, method, body) => must(await call(baseURL, path, { method, body }), 200, path).body.data
const businessDetail = page => page.getByRole('region', { name: '业务详情' })
const dialog = (page, name) => page.getByRole('dialog', { name, exact: true })

async function chooseSegment(page, tunnel, line, segment) {
  await page.goto(assembly)
  const tree = page.getByRole('region', { name: '空间对象' })
  const reveal = async name => {
    const branch = tree.getByRole('button', { name: new RegExp('^(展开|收起) ' + name + '$') })
    if (await branch.getAttribute('aria-expanded') === 'false') await branch.click()
  }
  await reveal(tunnel.name)
  await reveal(line.name)
  await tree.getByRole('button', { name: segment.name + ' 工程段', exact: true }).click()
  await expect(page.getByRole('heading', { name: segment.name, exact: true })).toBeVisible()
}

async function compareDesign(page, context, testInfo, prototypeSelection = 'space=segment:5117') {
  const source = process.env.TUNNEL_OPEN_DESIGN_BINDING_DIR
  const types = { 'assembly-management.html': 'text/html', 'binding.css': 'text/css', 'workbench.css': 'text/css', 'prototype.js': 'text/javascript' }
  const draft = source ? await context.newPage() : null
  if (draft) await draft.route('**' + prototypePath + '*', route => {
    const file = new URL(route.request().url()).pathname.split('/').at(-1)
    return types[file] ? route.fulfill({ path: join(source, file), contentType: types[file] + '; charset=utf-8' }) : route.abort()
  })

  const measurements = []
  for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
    const comparison = { viewport }
    if (draft) {
      await draft.setViewportSize(viewport)
      await draft.goto(prototypePath + 'assembly-management.html?' + prototypeSelection)
    }
    for (const [label, target] of [['packed', page], ['open-design', draft]]) {
      if (!target) continue
      await target.setViewportSize(viewport)
      const status = target.getByRole('region', { name: '业务状态', exact: true })
      const documents = target.getByRole('region', { name: '资料', exact: true })
      await expect(status.getByRole('button', { name: '登记状态' })).toBeVisible()
      await expect(documents.getByRole('button', { name: '添加资料' })).toBeVisible()
      await settle(target)
      const { statusBox, documentBox, overflow, types } = await target.evaluate(() => {
        const box = label => document.querySelector('section[aria-label="' + label + '"]').getBoundingClientRect().toJSON()
        const types = Array.from(document.querySelectorAll('dt'), node => node.textContent.trim())
        return { statusBox: box('业务状态'), documentBox: box('资料'), overflow: document.documentElement.scrollWidth - innerWidth, types }
      })
      expect(types).toEqual(expect.arrayContaining(['装配对象类型', '业务对象类型']))
      expect(overflow).toBeLessThanOrEqual(0)
      if (viewport.width > 1000) expect(statusBox.x + statusBox.width).toBeLessThan(documentBox.x)
      else expect(statusBox.y + statusBox.height).toBeLessThan(documentBox.y)
      comparison[label] = { statusBox, documentBox, overflow }
      await recordShot(testInfo, '业务详情-' + label + '-' + viewport.width, await target.screenshot({ fullPage: true }))
    }
    measurements.push(comparison)
  }
  await draft?.close()
  await record(testInfo, '业务详情同尺寸对照', measurements)
}

test('AC1：段绑定、双窗口冲突、刷新和失效重绑 @packed @smoke', async ({ page, context, baseURL, monitor }, testInfo) => {
  const tunnel = await data(baseURL, spaces, 'POST', { kind: 'tunnel', parentId: null, name: 'AC1 验收单体' })
  const line = await data(baseURL, spaces, 'POST', { kind: 'line', parentId: tunnel.id, name: 'AC1 验收线路' })
  const first = await data(baseURL, spaces, 'POST', { kind: 'segment', parentId: line.id, name: 'AC1 巡检段' })
  const second = await data(baseURL, spaces, 'POST', { kind: 'segment', parentId: line.id, name: 'AC1 复检段' })
  const another = await context.newPage()
  const instanceName = 'AC1 段巡检实例'
  const title = 'AC1 验收记录'
  const reference = 'https://example.invalid/segment-inspection'
  const status = '待复检'

  await Promise.all([page, another].map(target => chooseSegment(target, tunnel, line, first)))
  for (const target of [page, another]) {
    await expect(target.getByRole('table', { name: '直属成员' })).toHaveCount(0)
    await expect(target.getByText('当前范围没有成员。')).toBeVisible()
    await target.getByRole('button', { name: '绑定业务实例', exact: true }).click()
  }
  const pick = dialog(page, '绑定业务实例')
  await pick.getByRole('textbox', { name: '实例名称' }).fill(instanceName)
  const competitor = dialog(another, '绑定业务实例')
  await competitor.getByRole('textbox', { name: '实例名称' }).fill('AC1 不应落盘的重复绑定')
  await pick.getByRole('button', { name: '确认绑定' }).click()
  const id = await businessDetail(page).getByLabel('业务实例 ID').textContent()
  expect(id).toMatch(/^[0-9a-f-]{36}$/)
  monitor.expectStatus('POST', business, 409)
  await competitor.getByRole('button', { name: '确认绑定' }).click()
  await expect(competitor.getByRole('alert')).toContainText(instanceName + '」（' + id + '）')
  await competitor.getByRole('button', { name: /^取\s*消$/ }).click()

  await page.getByRole('button', { name: '登记状态', exact: true }).click()
  const state = dialog(page, '登记业务状态')
  await state.getByRole('textbox', { name: '当前状态' }).fill(status)
  await state.getByRole('button', { name: '保存状态' }).click()
  await expect(state).toBeHidden()
  await page.getByRole('button', { name: '添加资料', exact: true }).click()
  const entry = dialog(page, '添加资料')
  await entry.getByRole('textbox', { name: '资料标题' }).fill(title)
  await entry.getByRole('textbox', { name: '资料链接或文件引用' }).fill(reference)
  await entry.getByRole('button', { name: '保存资料' }).click()
  await expect(entry).toBeHidden()

  const verifyDetails = async target => {
    const details = businessDetail(target)
    await expect(details.getByLabel('业务实例 ID')).toHaveText(id)
    await expect(details.getByText(status, { exact: true })).toBeVisible()
    await expect(details.locator('time')).toHaveAttribute('datetime', /^\d{4}-\d{2}-\d{2}T/)
    await expect(details.getByText(title, { exact: true })).toBeVisible()
    await expect(details.getByRole('link', { name: reference })).toHaveAttribute('href', reference)
  }
  await verifyDetails(another)
  await another.getByRole('link', { name: '去空间管理', exact: true }).click()
  await expect(another.getByRole('region', { name: '空间详情' }).getByRole('heading', { name: first.name, exact: true })).toBeVisible()
  await expect(another.getByRole('navigation', { name: '管理菜单' }).getByRole('link', { name: '空间与对象' }))
    .toHaveAttribute('aria-current', 'page')
  await another.close()
  await page.reload()
  await verifyDetails(page)
  await compareDesign(page, context, testInfo)

  await page.getByRole('button', { name: '解除绑定', exact: true }).click()
  await dialog(page, '解除业务绑定').getByRole('button', { name: '解除绑定', exact: true }).click()
  await expect(page.getByRole('region', { name: '业务绑定', exact: true })).toContainText('未绑定')
  await page.getByRole('button', { name: '绑定业务实例', exact: true }).click()
  await pick.getByRole('combobox', { name: '同类型业务实例' }).selectOption(id)
  await expect(pick.getByText('状态 · ' + status, { exact: true })).toBeVisible()
  await expect(pick.getByText(title + ' · ' + reference, { exact: true })).toBeVisible()
  await pick.getByRole('button', { name: '确认绑定' }).click()
  await verifyDetails(page)

  await page.getByRole('button', { name: '业务实例', exact: true }).click()
  await page.getByRole('table', { name: '业务实例' }).getByRole('button', { name: instanceName, exact: true }).click()
  await expect(page).toHaveURL(new RegExp('business=' + id))
  await data(baseURL, spaces + '/' + first.id, 'DELETE', { expectRevision: first.revision })
  const details = businessDetail(page)
  await expect(details.getByText('空间引用已失效', { exact: true })).toBeVisible()
  await expect(details.getByText('segment:' + first.id, { exact: true })).toBeVisible()
  await verifyDetails(page)
  await recordShot(testInfo, '空间引用失效', await page.screenshot({ fullPage: true }))

  await details.getByRole('button', { name: '重新绑定', exact: true }).click()
  const rebind = dialog(page, '重新绑定')
  await rebind.getByRole('combobox', { name: '目标单体' }).selectOption(String(tunnel.id))
  await rebind.getByRole('combobox', { name: '目标线路' }).selectOption(String(line.id))
  await rebind.getByRole('combobox', { name: '目标工程段' }).selectOption(String(second.id))
  await rebind.getByRole('button', { name: '确认绑定' }).click()
  await details.getByRole('button', { name: '查看绑定空间' }).click()
  await expect(page.getByRole('heading', { name: second.name, exact: true })).toBeVisible()
  await verifyDetails(page)

  const final = await data(baseURL, business + '/' + id)
  expect(final.binding.object).toEqual({ kind: 'segment', id: second.id })
  expect((await data(baseURL, business + '?spaceKind=segment')).filter(row => row.id === id)).toHaveLength(1)
  await record(testInfo, '业务实例重绑回读', final)
})

test('AC3：同模型摆放分别定型，旧风机沿原实例号读取资料 @packed @smoke', async ({ page, context, baseURL, monitor }, testInfo) => {
  const tunnel = await data(baseURL, spaces, 'POST', { kind: 'tunnel', parentId: null, name: 'AC3 验收单体' })
  const line = await data(baseURL, spaces, 'POST', { kind: 'line', parentId: tunnel.id, name: 'AC3 验收线路' })
  const makeSegment = name => data(baseURL, spaces, 'POST', { kind: 'segment', parentId: line.id, name })
  const first = await makeSegment('AC3 风机原归属段')
  const second = await makeSegment('AC3 风机目标段')
  const placementPath = spaces + '/placements'
  const model = await data(baseURL, '/twin/api/models', 'POST', { name: 'AC3 通用标牌模型' })
  const makeSign = (name, spaceId) => data(baseURL, placementPath, 'POST', { modelId: model.id, name, spaceId, anchor: null })
  const evacuation = await makeSign('AC3 通用标牌 01', null)
  const speed = await makeSign('AC3 通用标牌 02', first.id)
  const detailURL = ref => assembly + '#/assembly-management?object=' + encodeURIComponent(ref)
  const placementURL = id => detailURL('placement:' + id)
  const binding = target => target.getByRole('region', { name: '业务绑定', exact: true })
  const picker = target => dialog(target, '绑定业务实例')
  const typeEditor = target => dialog(target, '设置业务对象类型')
  const openTypeEditor = target => binding(target).getByRole('button', { name: '设置业务对象类型' }).click()
  async function chooseType(target, name) {
    const editor = typeEditor(target)
    const option = editor.getByRole('option', { name: new RegExp('^' + name + ' · #\\d+$') })
    const id = await option.getAttribute('value')
    await editor.getByRole('combobox').selectOption(id)
    await editor.getByRole('button', { name: '保存类型' }).click()
    await expect(editor).toBeHidden()
  }

  async function addType(name) {
    await openTypeEditor(page)
    const choose = typeEditor(page)
    await choose.getByRole('button', { name: '新增对象类型' }).click()
    const create = dialog(page, '新增对象类型')
    await create.getByRole('textbox', { name: '类型名称' }).fill(name)
    await create.getByRole('button', { name: '新增类型', exact: true }).click()
    await expect(choose.getByRole('option', { name: new RegExp('^' + name + ' · #\\d+$') })).toHaveJSProperty('selected', true)
    await choose.getByRole('button', { name: '保存类型' }).click()
    await expect(choose).toBeHidden()
  }

  await page.goto(placementURL(evacuation.id))
  await expect(page).toHaveURL(new URL(placementURL(evacuation.id), baseURL).href)
  await expect(binding(page).getByText('待定型', { exact: true })).toBeVisible()
  await expect(binding(page).getByText('摆放实例', { exact: true })).toBeVisible()
  await expect(binding(page).getByRole('button', { name: '绑定业务实例', exact: true })).toHaveCount(0)
  // 疏散指示牌由数据字典预置，在类型编辑器里直接选用。
  await openTypeEditor(page)
  await chooseType(page, '疏散指示牌')
  await page.goto(placementURL(speed.id))
  // 自定义类型仍经新增流程维护，名称不与字典条目重名。
  await addType('轮廓标')
  await page.reload()
  await expect(binding(page).getByText('轮廓标', { exact: true })).toBeVisible()
  await page.goto(detailURL('segment:' + first.id))
  const member = page.getByRole('table', { name: '直属成员' }).getByRole('row').filter({ hasText: speed.name })
  await expect(member.getByRole('cell').filter({ hasText: '摆放实例' })).toBeVisible()
  await expect(member.getByRole('cell').filter({ hasText: '轮廓标' })).toBeVisible()

  const competing = await context.newPage()
  await Promise.all([page, competing].map(target => target.goto(placementURL(evacuation.id))))
  await Promise.all([page, competing].map(openTypeEditor))
  await chooseType(page, '轮廓标')
  monitor.expectStatus('PUT', business + '/placements/' + evacuation.id + '/type', 409)
  await typeEditor(competing).getByRole('button', { name: '保存类型' }).click()
  await expect(typeEditor(competing).getByRole('alert')).toContainText('资料已更新，请刷新后重新编辑')
  await typeEditor(competing).getByRole('button', { name: '载入最新修订', exact: true }).click()
  await expect(typeEditor(competing).getByRole('status')).toContainText('已载入最新修订')
  await expect(typeEditor(competing).getByRole('status')).toContainText('轮廓标')
  await typeEditor(competing).getByRole('button', { name: /^取\s*消$/ }).click()
  await expect(binding(competing).getByText('轮廓标', { exact: true })).toBeVisible()
  await openTypeEditor(page)
  await chooseType(page, '疏散指示牌')
  expect((await data(baseURL, placementPath + '/' + evacuation.id)).revision).toBe(evacuation.revision)

  for (const [target, name] of [[page, 'AC3 疏散指示牌实例'], [competing, 'AC3 重复占用']]) {
    await expect(binding(target).getByText('疏散指示牌', { exact: true })).toBeVisible()
    await binding(target).getByRole('button', { name: '绑定业务实例', exact: true }).click()
    await picker(target).getByRole('textbox', { name: '实例名称' }).fill(name)
  }
  await picker(page).getByRole('button', { name: '确认绑定' }).click()
  const signId = await businessDetail(page).getByLabel('业务实例 ID').textContent()
  monitor.expectStatus('POST', business, 409)
  await picker(competing).getByRole('button', { name: '确认绑定' }).click()
  await expect(picker(competing).getByRole('alert')).toContainText('该摆放已绑定「AC3 疏散指示牌实例」（' + signId + '）')
  await competing.close()
  await expect(binding(page)).toContainText('更换类型前请先解除当前业务绑定')
  await businessDetail(page).getByRole('button', { name: '解除绑定', exact: true }).click()
  await dialog(page, '解除业务绑定').getByRole('button', { name: '解除绑定', exact: true }).click()
  await binding(page).getByRole('button', { name: '绑定业务实例', exact: true }).click()
  await picker(page).getByRole('combobox', { name: '同类型业务实例' }).selectOption(signId)
  await picker(page).getByRole('button', { name: '确认绑定' }).click()
  await expect(businessDetail(page).getByLabel('业务实例 ID')).toHaveText(signId)

  const template = await data(baseURL, '/twin/api/meta-models', 'POST', { name: 'AC3 轴流风机', codePrefix: 'FAN' })
  const metaPath = '/twin/api/meta-models/' + template.id + '/instances'
  const fan1 = await data(baseURL, metaPath, 'POST', { tagName: 'FAN-017' })
  const fan2 = await data(baseURL, metaPath, 'POST', { tagName: 'FAN-018' })
  const fanId = String(fan1.instanceId)
  const fanPath = placementPath + '/' + fanId
  await data(baseURL, fanPath, 'PUT', { spaceId: first.id, anchor: null, expectRevision: 1 })
  await page.goto(placementURL(fanId))
  await expect(binding(page).getByText(template.name, { exact: true })).toBeVisible()
  await expect(binding(page).getByRole('button', { name: '设置业务对象类型' })).toHaveCount(0)
  await expect(businessDetail(page).getByLabel('业务实例 ID')).toHaveText(fanId)

  await businessDetail(page).getByRole('button', { name: '登记状态' }).click()
  const status = dialog(page, '登记业务状态')
  await status.getByRole('textbox', { name: '当前状态' }).fill('运行中')
  await status.getByRole('button', { name: '保存状态' }).click()
  await businessDetail(page).getByRole('button', { name: '添加资料' }).click()
  const entry = dialog(page, '添加资料')
  await entry.getByRole('textbox', { name: '资料标题' }).fill('FAN-017 设备档案')
  await entry.getByRole('textbox', { name: '资料链接或文件引用' }).fill('archive:fan-017')
  await entry.getByRole('button', { name: '保存资料' }).click()
  await expect(entry).toBeHidden()
  await compareDesign(page, context, testInfo, 'placement=placement:3021')

  const current = await data(baseURL, fanPath)
  await data(baseURL, fanPath, 'PUT', { spaceId: second.id, anchor: null, expectRevision: current.revision })
  await expect(page.getByRole('navigation', { name: '工程路径' })).toContainText(second.name)
  await expect(businessDetail(page).getByLabel('业务实例 ID')).toHaveText(fanId)
  await expect(businessDetail(page).getByText('FAN-017 设备档案')).toBeVisible()
  await businessDetail(page).getByRole('button', { name: '解除绑定', exact: true }).click()
  await dialog(page, '解除业务绑定').getByRole('button', { name: '解除绑定', exact: true }).click()
  await expect(binding(page)).toContainText('未绑定')
  await page.getByRole('button', { name: '业务实例', exact: true }).click()
  const directory = page.getByRole('table', { name: '业务实例' })
  await expect(directory.getByRole('row').filter({ hasText: fan2.tagName })).toContainText(String(fan2.instanceId))
  await directory.getByRole('button', { name: fan1.tagName, exact: true }).click()
  await page.reload()
  await expect(businessDetail(page).getByLabel('业务实例 ID')).toHaveText(fanId)
  await expect(businessDetail(page).getByText('运行中', { exact: true })).toBeVisible()
  await expect(businessDetail(page).getByText('FAN-017 设备档案')).toBeVisible()
  await expect(businessDetail(page).getByText('未绑定', { exact: true })).toBeVisible()
  const fans = await data(baseURL, business + '?type=meta-model:' + template.id)
  expect(fans.map(row => [row.id, row.binding?.object.id ?? null])).toEqual([[fanId, null], [String(fan2.instanceId), fan2.instanceId]])
  await record(testInfo, '元模型原实例号与解绑回读', fans)
})

test('AC2：摆放类业务实例重绑、删除、资料删除、状态清除与 409 弹窗刷新 @packed @smoke', async ({ page, context, baseURL, monitor }, testInfo) => {
  const tunnel = await data(baseURL, spaces, 'POST', { kind: 'tunnel', parentId: null, name: 'AC2 闭环单体' })
  const line = await data(baseURL, spaces, 'POST', { kind: 'line', parentId: tunnel.id, name: 'AC2 闭环线路' })
  const segment = await data(baseURL, spaces, 'POST', { kind: 'segment', parentId: line.id, name: 'AC2 闭环工程段' })
  const placementPath = spaces + '/placements'
  const model = await data(baseURL, '/twin/api/models', 'POST', { name: 'AC2 闭环标牌模型' })
  const signA = await data(baseURL, placementPath, 'POST', { modelId: model.id, name: 'AC2 闭环标牌 A', spaceId: segment.id, anchor: null })
  const signB = await data(baseURL, placementPath, 'POST', { modelId: model.id, name: 'AC2 闭环标牌 B', spaceId: segment.id, anchor: null })
  const types = await data(baseURL, business + '/types')
  const signType = types.find(row => row.name === '疏散指示牌') ?? await data(baseURL, business + '/types', 'POST', { name: 'AC2 闭环标牌类型' })
  await data(baseURL, business + '/placements/' + signA.id + '/type', 'PUT', { typeId: signType.id, expectRevision: 0 })
  await data(baseURL, business + '/placements/' + signB.id + '/type', 'PUT', { typeId: signType.id, expectRevision: 0 })
  const created = await data(baseURL, business, 'POST', { name: 'AC2 闭环标牌实例', object: { kind: 'placement', id: signA.id } })
  const id = created.id
  await data(baseURL, business + '/' + id, 'PATCH', {
    expectRevision: created.revision,
    status: '初始状态',
    documents: [
      { title: '旧资料', reference: 'https://example.invalid/old-doc' },
      { title: '保留资料', reference: 'https://example.invalid/keep-doc' },
    ],
  })

  await page.goto(assembly + '#/assembly-management?business=' + encodeURIComponent(id))
  const details = businessDetail(page)
  await expect(details.getByText('初始状态', { exact: true })).toBeVisible()
  await expect(details.getByText('旧资料', { exact: true })).toBeVisible()
  await expect(details.getByText('保留资料', { exact: true })).toBeVisible()

  // 1. 删除单条资料（二次确认），其余资料不受影响。
  await details.getByRole('button', { name: '删除资料 旧资料', exact: true }).click()
  const dropDoc = dialog(page, '删除资料')
  await expect(dropDoc).toContainText('旧资料')
  await dropDoc.getByRole('button', { name: /^删\s*除$/ }).click()
  await expect(dropDoc).toBeHidden()
  await expect(details.getByText('旧资料', { exact: true })).toHaveCount(0)
  await expect(details.getByText('保留资料', { exact: true })).toBeVisible()

  // 2. 清除业务状态。
  await details.getByRole('button', { name: '登记状态', exact: true }).click()
  const clearDialog = dialog(page, '登记业务状态')
  await clearDialog.getByRole('button', { name: '清除状态', exact: true }).click()
  await expect(clearDialog).toBeHidden()
  await expect(details.getByText('等待状态登记。', { exact: true })).toBeVisible()

  // 3. 弹窗内 409 载入最新修订：保留草稿并重提成功。
  await details.getByRole('button', { name: '登记状态', exact: true }).click()
  const statusDialog = dialog(page, '登记业务状态')
  const statusInput = statusDialog.getByRole('textbox', { name: '当前状态' })
  await statusInput.fill('草稿保留状态')
  const latestBeforePatch = await data(baseURL, business + '/' + id)
  await data(baseURL, business + '/' + id, 'PATCH', { expectRevision: latestBeforePatch.revision, status: '远端并发状态' })
  monitor.expectStatus('PATCH', business + '/' + id, 409)
  await statusDialog.getByRole('button', { name: '保存状态', exact: true }).click()
  await expect(statusDialog.getByRole('alert')).toContainText('请刷新后重新编辑')
  await statusDialog.getByRole('button', { name: '载入最新修订', exact: true }).click()
  await expect(statusDialog.getByRole('status')).toContainText('已载入最新修订')
  await expect(statusInput).toHaveValue('草稿保留状态')
  await statusDialog.getByRole('button', { name: '保存状态', exact: true }).click()
  await expect(statusDialog).toBeHidden()
  await expect(details.getByText('草稿保留状态', { exact: true })).toBeVisible()

  // 4. 资料编辑在载入最新修订后按内容重新对位：远端删改靠前资料后，保存仍落在原目标上。
  await details.getByRole('button', { name: '编辑资料 保留资料', exact: true }).click()
  const editDoc = dialog(page, '编辑资料')
  await editDoc.getByRole('textbox', { name: '资料标题' }).fill('保留资料（已改）')
  const beforeDocEdit = await data(baseURL, business + '/' + id)
  await data(baseURL, business + '/' + id, 'PATCH', { expectRevision: beforeDocEdit.revision, documents: [
    { title: '新增前置资料', reference: 'https://example.invalid/first-doc' },
    { title: '保留资料', reference: 'https://example.invalid/keep-doc' },
  ] })
  monitor.expectStatus('PATCH', business + '/' + id, 409)
  await editDoc.getByRole('button', { name: '保存资料', exact: true }).click()
  await expect(editDoc.getByRole('alert')).toContainText('请刷新后重新编辑')
  await editDoc.getByRole('button', { name: '载入最新修订', exact: true }).click()
  await expect(editDoc.getByRole('status')).toContainText('已载入最新修订')
  await expect(editDoc.getByRole('textbox', { name: '资料标题' })).toHaveValue('保留资料（已改）')
  await editDoc.getByRole('button', { name: '保存资料', exact: true }).click()
  await expect(editDoc).toBeHidden()
  expect((await data(baseURL, business + '/' + id)).documents).toEqual([
    { title: '新增前置资料', reference: 'https://example.invalid/first-doc' },
    { title: '保留资料（已改）', reference: 'https://example.invalid/keep-doc' },
  ])

  // 5. 目标资料在远端被删除时，载入最新修订后提示目标已失效并禁用删除，不会误删另一条。
  await expect(details.getByText('保留资料（已改）', { exact: true })).toBeVisible()
  await details.getByRole('button', { name: '删除资料 保留资料（已改）', exact: true }).click()
  const lostDoc = dialog(page, '删除资料')
  const beforeLost = await data(baseURL, business + '/' + id)
  await data(baseURL, business + '/' + id, 'PATCH', { expectRevision: beforeLost.revision, documents: [] })
  monitor.expectStatus('PATCH', business + '/' + id, 409)
  await lostDoc.getByRole('button', { name: /^删\s*除$/ }).click()
  await expect(lostDoc.getByRole('alert')).toContainText('请刷新后重新编辑')
  await lostDoc.getByRole('button', { name: '载入最新修订', exact: true }).click()
  await expect(lostDoc.getByRole('status')).toContainText('已载入最新修订')
  await expect(lostDoc.getByRole('alert')).toContainText('已被其他窗口修改或删除')
  await expect(lostDoc.getByRole('button', { name: /^删\s*除$/ })).toBeDisabled()
  await lostDoc.getByRole('button', { name: /^取\s*消$/ }).click()
  await expect(lostDoc).toBeHidden()
  expect((await data(baseURL, business + '/' + id)).documents).toEqual([])

  // 6. 「添加资料」在载入最新修订后追加到最新列表末尾，不覆盖远端新加的资料。
  await details.getByRole('button', { name: '添加资料', exact: true }).click()
  const addDoc = dialog(page, '添加资料')
  await addDoc.getByRole('textbox', { name: '资料标题' }).fill('A 窗口新资料')
  await addDoc.getByRole('textbox', { name: '资料链接或文件引用' }).fill('https://example.invalid/a-doc')
  const beforeAdd = await data(baseURL, business + '/' + id)
  await data(baseURL, business + '/' + id, 'PATCH', { expectRevision: beforeAdd.revision, documents: [
    { title: '远端新资料', reference: 'https://example.invalid/remote-doc' },
  ] })
  monitor.expectStatus('PATCH', business + '/' + id, 409)
  await addDoc.getByRole('button', { name: '保存资料', exact: true }).click()
  await expect(addDoc.getByRole('alert')).toContainText('请刷新后重新编辑')
  await addDoc.getByRole('button', { name: '载入最新修订', exact: true }).click()
  await expect(addDoc.getByRole('status')).toContainText('已载入最新修订')
  await addDoc.getByRole('button', { name: '保存资料', exact: true }).click()
  await expect(addDoc).toBeHidden()
  expect((await data(baseURL, business + '/' + id)).documents).toEqual([
    { title: '远端新资料', reference: 'https://example.invalid/remote-doc' },
    { title: 'A 窗口新资料', reference: 'https://example.invalid/a-doc' },
  ])

  // 7. 在空间管理删除已绑定摆放时预警业务引用失效，确认删除后实例进入「摆放引用已失效」并重绑到同类型未绑定摆放 B。
  const space = await context.newPage()
  await space.goto('/twin/tags#/tags?space=' + segment.id + '&view=placements')
  const rowA = space.getByRole('region', { name: '空间详情' }).getByRole('row')
    .filter({ has: space.getByText('placement:' + signA.id, { exact: true }) })
  await expect(rowA).toContainText('已绑定')
  await rowA.getByRole('button', { name: /^删\s*除$/ }).click()
  const pop = space.locator('.ant-popover:visible')
  await expect(pop).toContainText('已绑定业务实例「AC2 闭环标牌实例」')
  await expect(pop).toContainText('引用失效')
  await pop.getByRole('button', { name: /^确\s*定$/ }).click()
  await expect(rowA).toHaveCount(0)
  await space.close()

  await expect(details.getByText('摆放引用已失效', { exact: true })).toBeVisible()
  await details.getByRole('button', { name: '重新绑定', exact: true }).click()
  const rebind = dialog(page, '重新绑定')
  await rebind.getByRole('combobox', { name: '目标摆放' }).click()
  await page.locator('.ant-select-dropdown:visible').getByText(new RegExp(signB.name)).click()
  await rebind.getByRole('button', { name: '确认绑定', exact: true }).click()
  await expect(rebind).toBeHidden()
  await expect(details.getByText('已绑定', { exact: true })).toBeVisible()
  await expect(details.getByText('placement:' + signB.id, { exact: true })).toBeVisible()
  await expect(details.getByRole('button', { name: '删除业务实例', exact: true })).toHaveCount(0)

  // 8. 解绑后删除业务实例，返回目录且后端返回 404。
  await details.getByRole('button', { name: '解除绑定', exact: true }).click()
  await dialog(page, '解除业务绑定').getByRole('button', { name: '解除绑定', exact: true }).click()
  await expect(details.getByText('未绑定', { exact: true })).toBeVisible()
  await details.getByRole('button', { name: '删除业务实例', exact: true }).click()
  const removeDialog = dialog(page, '删除业务实例')
  await removeDialog.getByRole('button', { name: '删除业务实例', exact: true }).click()
  await expect(removeDialog).toBeHidden()
  // 删除后返回业务目录；详情查询会收到 404，随后前端失效查询再读一次。
  monitor.expectStatus('GET', business + '/' + id, 404)
  monitor.expectStatus('GET', business + '/' + id, 404)
  await expect(page.getByRole('heading', { level: 2, name: '业务实例', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'AC2 闭环标牌实例', exact: true })).toHaveCount(0)
  const gone = await call(baseURL, business + '/' + id)
  expect(gone.status).toBe(404)
  await record(testInfo, '摆放类业务实例完整闭环', { id, reboundTo: signB.id, deletedStatus: gone.status })
})
