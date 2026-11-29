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
  const tree = page.getByRole('region', { name: '工程对象' })
  const reveal = async name => {
    const branch = tree.getByRole('button', { name: new RegExp('^(展开|收起) ' + name + '$') })
    if (await branch.getAttribute('aria-expanded') === 'false') await branch.click()
  }
  await reveal(tunnel.name)
  await reveal(line.name)
  await tree.getByRole('button', { name: segment.name + ' 段', exact: true }).click()
  await expect(page.getByRole('heading', { name: segment.name, exact: true })).toBeVisible()
}

async function compareDesign(page, context, testInfo) {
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
      await draft.goto(prototypePath + 'assembly-management.html?space=segment:5117')
    }
    for (const [label, target] of [['packed', page], ['open-design', draft]]) {
      if (!target) continue
      await target.setViewportSize(viewport)
      const status = target.getByRole('region', { name: '业务状态', exact: true })
      const documents = target.getByRole('region', { name: '资料', exact: true })
      await expect(status.getByRole('button', { name: '登记状态' })).toBeVisible()
      await expect(documents.getByRole('button', { name: '添加资料' })).toBeVisible()
      await settle(target)
      const { statusBox, documentBox, overflow } = await target.evaluate(() => {
        const box = label => document.querySelector('section[aria-label="' + label + '"]').getBoundingClientRect().toJSON()
        return { statusBox: box('业务状态'), documentBox: box('资料'), overflow: document.documentElement.scrollWidth - innerWidth }
      })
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
