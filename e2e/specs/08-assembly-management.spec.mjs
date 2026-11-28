// AC2：只经打包插件公开页面与接口，核对摆放归属、定位、刷新回读及 Open Design 底稿。
import { fileURLToPath } from 'node:url'
import { expect, record, recordShot, settle, test } from '../harness/assertions.mjs'
import { call, ensureModel, leftLine, leftSegments, line, must, segments, tunnel } from '../harness/seed-minimal.mjs'

const pagePath = '/twin/assembly-management'
const objects = '/twin/api/engineering-objects'
const placements = '/twin/api/spaces/placements'
const metaModels = '/twin/api/meta-models'
const prototypePath = '/__e2e__/assembly-management-prototype/'
const prototypeDir = new URL('../../docs/explanation/design/assembly-management-prototype/', import.meta.url)
const data = async (origin, url, method, body) => must(await call(origin, url, { method, body }), 200, url).body.data
const view = page => page.getByRole('region', { name: '装配明细' })
const member = (region, ref) => region.getByRole('row').filter({ has: region.page().getByRole('cell', { name: ref, exact: true }) })
const chainage = (lineId, metres) => ({ kind: 'chainage', lineId, metres, lateral: 0, vertical: 0, heading: 0 })

async function layout(page) {
  return page.evaluate(() => ({
    viewport: [window.innerWidth, window.innerHeight],
    overflow: document.documentElement.scrollWidth - window.innerWidth,
    boxes: Object.fromEntries(['.assembly-page-head', '.assembly-tree', '.assembly-surface'].map(selector => {
      const { x, y, width, height } = document.querySelector(selector).getBoundingClientRect()
      return [selector, { x, y, width, height }]
    })),
  }))
}

test('AC2：底稿与实包页面在 1440×1000 和 390×844 保持对应布局 @packed @smoke', async ({ page, context, baseURL }, testInfo) => {
  await data(baseURL, '/twin/api/spaces/import', 'POST')
  await context.route('**' + prototypePath + '*', async route => {
    const name = new URL(route.request().url()).pathname.split('/').at(-1)
    const types = { 'assembly-management.html': 'text/html', 'assembly-management.css': 'text/css', 'workbench.css': 'text/css' }
    const type = types[name]
    if (!type) return route.abort()
    await route.fulfill({ path: fileURLToPath(new URL(name, prototypeDir)), contentType: type + '; charset=utf-8' })
  })
  const draft = await context.newPage()
  const measurements = []
  for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(viewport)
    await draft.setViewportSize(viewport)
    await page.goto(pagePath)
    await draft.goto(prototypePath + 'assembly-management.html')
    for (const target of [draft, page]) {
      await expect(target.getByRole('heading', { name: '装配管理', exact: true })).toBeVisible()
      await expect(view(target).getByRole('table', { name: '直属成员' }).getByRole('row', { includeHidden: true })).toHaveCount(3)
      await settle(target)
    }
    const expected = await layout(draft)
    const actual = await layout(page)
    measurements.push({ expected, actual })
    for (const [name, target] of [['open-design', draft], ['packed', page]]) {
      await recordShot(testInfo, name + '-' + viewport.width, await target.screenshot())
    }
    expect(actual.viewport).toEqual(expected.viewport)
    expect(actual.overflow).toBeLessThanOrEqual(0)
    expect(expected.overflow).toBeLessThanOrEqual(0)
    for (const selector of Object.keys(expected.boxes)) {
      const box = actual.boxes[selector]
      const draftBox = expected.boxes[selector]
      // 共用壳层和原型内容栅格应对齐，容许真实控件和字体排版的高度差。
      expect(Math.abs(box.x - draftBox.x), selector + ' x').toBeLessThanOrEqual(2)
      expect(Math.abs(box.width - draftBox.width), selector + ' width').toBeLessThanOrEqual(2)
      expect(Math.abs(box.y - draftBox.y), selector + ' y').toBeLessThanOrEqual(16)
    }
    const tree = actual.boxes['.assembly-tree']
    const surface = actual.boxes['.assembly-surface']
    if (viewport.width > 1000) expect(tree.x + tree.width).toBeLessThan(surface.x)
    else expect(tree.y + tree.height).toBeLessThan(surface.y)
  }
  await record(testInfo, '同尺寸对照', measurements)
  await draft.close()
})

test('AC2：双线树、反查、待归属分配、跨线改段和定位诊断可刷新回读 @packed @smoke',
  async ({ page, baseURL, monitor }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 1000 })
    const ordinary = await ensureModel(baseURL)
    const first = segments[0]
    const destination = leftSegments[1]
    const duplicate = await data(baseURL, placements, 'POST', { modelId: ordinary.model.id, name: ordinary.placement.name,
      spaceId: leftSegments[0].tagId, anchor: chainage(leftLine.tagId, 8005) })
    const template = await data(baseURL, metaModels, 'POST', { name: 'AC2 车道指示器' })
    const { instanceId, tagName } = await data(baseURL, metaModels + '/' + template.id + '/instances', 'POST', { tagName: '车道指示器-AC2' })
    const ordinaryRef = 'placement:' + ordinary.placement.id
    const duplicateRef = 'placement:' + duplicate.id
    const instanceRef = 'placement:' + instanceId
    const instancePath = placements + '/' + instanceId
    const engineeringPath = objects + '/placement/' + instanceId
    const initial = (await data(baseURL, engineeringPath)).object

    await page.goto('/twin/meta-models')
    await page.getByRole('navigation', { name: '管理菜单' }).getByRole('link', { name: '装配管理', exact: true }).click()
    await expect(page.getByRole('heading', { name: '装配管理', exact: true })).toBeVisible()
    const tree = page.getByRole('region', { name: '工程对象' })
    const detail = view(page)
    const pickTree = name => tree.getByRole('button', { name: new RegExp('^' + name + ' ') }).click()
    const lists = () => detail.getByRole('table', { name: '直属成员' })
    const expand = () => detail.getByRole('button', { name: '递归摆放' }).click()
    const pathBar = detail.getByRole('navigation', { name: '工程路径' })
    const assertPath = async names => expect(pathBar.getByRole('button')).toHaveText(names)

    await expect(lists().getByRole('row').nth(1)).toContainText(line.name)
    await expect(lists().getByRole('row').nth(2)).toContainText(leftLine.name)
    await tree.getByRole('button', { name: '收起 ' + tunnel.name }).click()
    await expect(tree.getByRole('button', { name: '展开 ' + line.name })).toBeHidden()
    await tree.getByRole('button', { name: '展开 ' + tunnel.name }).click()
    for (const [branch, ordered] of [[line, segments], [leftLine, leftSegments]]) {
      await tree.getByRole('button', { name: '展开 ' + branch.name }).click()
      await pickTree(branch.name)
      await expect(lists().getByRole('row').nth(1)).toContainText(ordered[0].name)
      await expect(lists().getByRole('row').nth(2)).toContainText(ordered[1].name)
      await expect(tree.getByRole('button', { name: ordered[1].name + ' 段' })).toBeVisible()
    }

    await pickTree(tunnel.name)
    await expand()
    const all = detail.getByRole('table', { name: '递归摆放' })
    await expect(member(all, duplicateRef)).toContainText('普通模型')
    await expect(member(all, ordinaryRef)).toContainText('普通模型')
    await expect(member(all, instanceRef)).toHaveCount(0)
    await member(all, ordinaryRef).getByRole('button', { name: ordinary.placement.name }).click()
    await assertPath([tunnel.name, line.name, first.name])
    await expect(detail.getByText(ordinaryRef, { exact: true })).toBeVisible()
    await expect(detail.getByText('已校验 · XYZ 84, 70, 300 米', { exact: true })).toBeVisible()

    await page.getByRole('button', { name: '待归属摆放（1）' }).click()
    const pending = detail.getByRole('table', { name: '待归属摆放' })
    await expect(member(pending, instanceRef)).toContainText('元模型 · ' + template.name)
    await expect(member(pending, instanceRef)).toContainText('尚未分配工程段')
    await member(pending, instanceRef).getByRole('button', { name: tagName }).click()
    await expect(pathBar).toHaveCount(0)
    const editor = detail.getByRole('form', { name: '调整归属' })
    const edit = () => detail.getByRole('button', { name: '调整归属', exact: true }).click()
    const target = async (branch, segment) => {
      await editor.getByLabel(/^线路/).selectOption(String(branch.tagId))
      await editor.getByLabel('目标工程段').selectOption(String(segment.tagId))
    }
    const save = () => editor.getByRole('button', { name: '保存归属' }).click()
    const metres = editor.getByLabel('工程桩号')

    await edit()
    await target(line, first)
    await editor.getByLabel('定位方式').selectOption('chainage')
    await metres.fill('桩号误录')
    monitor.expectStatus('PUT', instancePath, 400)
    await save()
    await expect(editor.getByRole('alert')).toContainText('桩号无效')
    await expect(editor.getByLabel('目标工程段')).toHaveValue(String(first.tagId))
    expect((await data(baseURL, engineeringPath)).object).toEqual(initial)
    await metres.fill('K8+005')
    await save()
    await expect(detail.getByRole('status')).toContainText('归属已保存，定位已校验')
    await expect(page.getByRole('button', { name: '待归属摆放（0）' })).toBeVisible()
    await assertPath([tunnel.name, line.name, first.name])
    await page.reload()
    await assertPath([tunnel.name, line.name, first.name])
    await expect(detail.getByText(instanceRef, { exact: true })).toBeVisible()
    await expect(detail.getByText('已校验 · XYZ 84, 70, 300 米', { exact: true })).toBeVisible()
    await pickTree(first.name)
    await expect(member(lists(), ordinaryRef)).toContainText('普通模型')
    await expect(member(lists(), instanceRef)).toContainText('元模型 · ' + template.name)
    await member(lists(), instanceRef).getByRole('button', { name: tagName }).click()

    // 服务允许保留已保存的归属并返回定位待处理；管理员用同一表单更正桩号。
    await edit()
    await target(leftLine, destination)
    await expect(metres).toHaveValue('8005')
    await save()
    await expect(detail.getByRole('status')).toContainText('归属已保存，定位待处理。请核对所选工程段和定位锚点')
    await expect(detail.getByText(/桩号未命中所属段/)).toBeVisible()
    await assertPath([tunnel.name, leftLine.name, destination.name])
    await edit()
    await metres.fill('K8+015')
    await save()
    await expect(detail.getByRole('status')).toContainText('归属已保存，定位已校验')
    await page.reload()
    await assertPath([tunnel.name, leftLine.name, destination.name])
    await expect(detail.getByText(instanceRef, { exact: true })).toBeVisible()
    await expect(detail.getByText(/线路 #7035 · 8015 米/)).toBeVisible()
    await expect(detail.getByText('已校验 · XYZ 102, 70, 310 米', { exact: true })).toBeVisible()
    await recordShot(testInfo, '刷新后摆放路径和定位', await page.screenshot())

    const result = await data(baseURL, engineeringPath)
    expect(result.object).toMatchObject({ ref: initial.ref, modelId: initial.modelId, businessType: initial.businessType,
      anchor: chainage(leftLine.tagId, 8015), revision: initial.revision + 3 })
    expect(result.ancestors.map(row => row.ref.id)).toEqual([tunnel.id, leftLine.tagId, destination.tagId])
    const located = await data(baseURL, instancePath)
    expect(located.positioning).toMatchObject({ status: 'resolved', segmentId: destination.tagId, position: [102, 70, 310] })

    await pickTree(destination.name)
    await expect(member(lists(), instanceRef)).toHaveCount(1)
    await expect(lists().getByRole('row')).toHaveCount(2)
    await tree.getByRole('button', { name: '展开 ' + line.name }).click()
    await pickTree(first.name)
    await expect(member(lists(), ordinaryRef)).toHaveCount(1)
    await expect(member(lists(), instanceRef)).toHaveCount(0)
    await pickTree(leftLine.name)
    await expand()
    await expect(member(all, instanceRef)).toHaveCount(1)
    await expect(member(all, duplicateRef)).toHaveCount(1)
    await pickTree(tunnel.name)
    await expand()
    await expect(all.getByRole('row')).toHaveCount(4)
    await record(testInfo, 'AC2 归属和定位回读', { initial, ...result, positioning: located.positioning })
  })
