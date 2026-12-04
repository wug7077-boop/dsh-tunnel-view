// AC2：只经打包插件公开页面与接口，核对摆放归属、定位、刷新回读及 Open Design 底稿。
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { expect, record, recordShot, settle, test } from '../harness/assertions.mjs'
import { call, ensureModel, leftLine, leftSegments, line, must, segments, tunnel } from '../harness/seed-minimal.mjs'

const pagePath = '/twin/assembly-management'
const assemblyHrefWith = (query = '') => pagePath + '#/assembly-management' + (query ? '?' + query : '')
const spacePath = '/twin/tags#/tags'
const objects = '/twin/api/engineering-objects'
const placements = '/twin/api/spaces/placements'
const business = '/twin/api/business-objects'
const metaModels = '/twin/api/meta-models'
const prototypePath = '/__e2e__/assembly-management-prototype/'
const prototypeDir = new URL('../../docs/explanation/design/assembly-management-prototype/', import.meta.url)
const bindingPrototypePath = '/__e2e__/space-assembly-binding/'
const data = async (origin, url, method, body) => must(await call(origin, url, { method, body }), 200, url).body.data
const view = page => page.getByRole('region', { name: '装配明细' })
const member = (region, ref) => region.getByRole('row').filter({ has: region.page().getByText(ref, { exact: true }) })
const chainage = (lineId, metres) => ({ kind: 'chainage', lineId, metres, lateral: 0, vertical: 0, heading: 0 })
const assemblyHref = ref => pagePath + '#/assembly-management?object=' + ref
const spaceHref = (id, view) => spacePath + '?space=' + id + '&view=' + view
const spaceView = page => page.getByRole('region', { name: '空间详情' })
const objectHead = page => view(page).locator('.assembly-object-head').filter({ has: page.getByRole('heading', { level: 2 }) })

test.use({ actionTimeout: 10000 })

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

test('AC2：动态分组经接口创建后按自定义层级展示，不与空间对象树混排 @packed @smoke',
  async ({ page, baseURL }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 1000 })
    const template = await data(baseURL, metaModels, 'POST', { name: 'AC2 分组风机' })
    const models = []
    let grouping
    try {
      const created = []
      for (const [route, segment, fan] of [[leftLine, leftSegments[0], 'AC2-左风机'], [line, segments[0], 'AC2-右风机']]) {
        const { instanceId } = await data(baseURL, metaModels + '/' + template.id + '/instances', 'POST', { tagName: fan })
        const row = await data(baseURL, placements + '/' + instanceId)
        await data(baseURL, placements + '/' + instanceId, 'PUT', { spaceId: segment.tagId,
          anchor: chainage(route.tagId, 8005), expectRevision: row.revision })
        models.push(instanceId)
        created.push({ id: instanceId, name: fan })
      }
      grouping = await data(baseURL, '/twin/api/assembly-groupings', 'POST', {
        name: 'AC2 动态分组', levels: ['单体', '线路', '设备'],
        nodes: [
          { id: -1, parentId: null, name: tunnel.name, devices: [] },
          { id: -2, parentId: -1, name: leftLine.name, devices: [created[0].id] },
          { id: -3, parentId: -1, name: line.name, devices: [created[1].id] },
        ],
      })
      await page.goto(assemblyHrefWith('group=' + grouping.id))
      const tree = page.getByRole('region', { name: 'AC2 动态分组' })
      await expect(tree.getByRole('heading', { level: 2, name: 'AC2 动态分组', exact: true })).toBeVisible()
      await expect(tree.getByRole('button', { name: new RegExp(leftLine.name + '.*线路') })).toBeVisible()
      await expect(tree.getByRole('button', { name: /AC2-左风机/ })).toBeVisible()
      await expect(tree.getByRole('button', { name: /AC2-右风机/ })).toBeVisible()
      await tree.getByRole('button', { name: /AC2-左风机/ }).click()
      await expect(view(page).getByRole('heading', { level: 2, name: /AC2-左风机/ })).toBeVisible()
      await tree.getByRole('combobox', { name: '装配分组' }).selectOption('')
      await expect(page.getByRole('region', { name: '空间对象' })
        .getByRole('button', { name: /AC2-左风机/ })).toHaveCount(0)
      await record(testInfo, '动态装配分组视图', { template: template.id, grouping: grouping.id, instances: models })
      await page.goto(assemblyHrefWith('group=' + grouping.id))
      await expect(page.getByRole('region', { name: 'AC2 动态分组' })
        .getByRole('button', { name: /AC2-左风机/ })).toBeVisible()
      // 带动态分组上下文去空间管理，再按 returnTo 一键回跳，分组与选中摆放都不丢。
      await page.getByRole('region', { name: 'AC2 动态分组' }).getByRole('button', { name: /AC2-左风机/ }).click()
      await expect(page).toHaveURL(/[?&]object=/)
      const groupedPlacementUrl = page.url()
      await view(page).getByRole('link', { name: '调整归属与定位', exact: true }).click()
      const placementEditor = page.getByRole('dialog', { name: '调整归属与定位' })
      await expect(placementEditor).toBeVisible()
      await expect(page.getByRole('link', { name: '← 返回装配管理' }).first()).toBeVisible()
      await placementEditor.getByRole('button', { name: '取消', exact: true }).click()
      await expect(placementEditor).toBeHidden()
      await page.getByRole('link', { name: '← 返回装配管理' }).first().click()
      await expect(page).toHaveURL(groupedPlacementUrl)
      await expect(page.getByRole('region', { name: 'AC2 动态分组' })).toBeVisible()
      await expect(view(page).getByRole('heading', { level: 2, name: /AC2-左风机/ })).toBeVisible()
      // 分组详情里的设备名由服务端按摆放现算：空间管理改名后应随 space 事件重读，不用刷新页面。
      const beforeRename = await data(baseURL, placements + '/' + created[0].id)
      await data(baseURL, placements + '/' + created[0].id, 'PUT', {
        name: 'AC2-改名风机', spaceId: beforeRename.spaceId, anchor: beforeRename.anchor, expectRevision: beforeRename.revision,
      })
      const renamedTree = page.getByRole('region', { name: 'AC2 动态分组' })
      await expect(renamedTree.getByRole('button', { name: /AC2-改名风机/ })).toBeVisible()
      await expect(renamedTree.getByRole('button', { name: /AC2-左风机/ })).toHaveCount(0)
    } finally {
      await page.goto(pagePath + '#/assembly-management?view=pending')
      if (grouping) await data(baseURL, '/twin/api/assembly-groupings/' + grouping.id, 'DELETE', { expectRevision: grouping.revision })
      for (const instanceId of models) await data(baseURL, metaModels + '/instances/' + instanceId, 'DELETE')
      await data(baseURL, metaModels + '/' + template.id, 'DELETE')
    }
  })

test('AC2：装配分组弹窗从页面新建、勾选设备、保存并回退空间对象 @packed @smoke',
  async ({ page, baseURL }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 1000 })
    await data(baseURL, '/twin/api/spaces/import', 'POST')
    const template = await data(baseURL, metaModels, 'POST', { name: 'AC2 弹窗风机' })
    const { instanceId, tagName } = await data(baseURL, metaModels + '/' + template.id + '/instances',
      'POST', { tagName: '弹窗风机-AC2' })
    const row = await data(baseURL, placements + '/' + instanceId)
    await data(baseURL, placements + '/' + instanceId, 'PUT', { spaceId: leftSegments[0].tagId,
      anchor: chainage(leftLine.tagId, 8005), expectRevision: row.revision })
    const name = 'AC2 弹窗分组'
    try {
      await page.goto(pagePath)
      const tree = page.getByRole('region', { name: '空间对象' })
      const select = tree.getByRole('combobox', { name: '装配分组' })
      // 默认页未选中分组时详情查询处于 skipToken：下拉必须仍可选。
      await expect(select).toBeEnabled()
      await expect(select.locator('option')).toHaveCount(1)
      await tree.getByRole('button', { name: '管理', exact: true }).click()
      const manager = page.getByRole('dialog', { name: '装配分组' })
      await manager.getByRole('button', { name: '新建分组', exact: true }).click()
      const editor = page.getByRole('dialog', { name: '新建分组' })
      await editor.getByRole('textbox', { name: '分组名称' }).fill(name)
      await editor.getByRole('button', { name: '添加下级', exact: true }).click()
      await editor.getByRole('button', { name: /^新节点/ }).click()
      await editor.getByRole('textbox', { name: '节点名称' }).fill(leftLine.name)
      await recordShot(testInfo, '分组编辑新建', await page.screenshot())
      // 按设备名搜索时自动展开空间 ancestors，末层节点可直接勾选。
      await editor.getByRole('searchbox', { name: '添加设备' }).fill(tagName)
      await editor.getByRole('list', { name: '可选设备' }).getByRole('checkbox', { name: '勾选 ' + tagName }).check()
      await expect(editor.getByRole('list', { name: '已勾选设备' })).toContainText(tagName)
      // 编辑弹窗固定八成视口高、按钮区不出视口；窄屏全屏且按钮区贴底。
      const desktop = await editor.boundingBox()
      expect(desktop.y).toBeCloseTo(100, 0)
      expect(desktop.height).toBeCloseTo(800, 0)
      expect(desktop.y + desktop.height).toBeLessThanOrEqual(1000)
      await page.setViewportSize({ width: 390, height: 844 })
      const narrow = await editor.boundingBox()
      expect(narrow.x).toBeCloseTo(0, 0)
      expect(narrow.width).toBeCloseTo(390, 0)
      const narrowFoot = await editor.locator('.ant-modal-footer').boundingBox()
      expect(narrowFoot.y + narrowFoot.height).toBeCloseTo(844, 0)
      await recordShot(testInfo, '分组编辑窄屏', await page.screenshot())
      await page.setViewportSize({ width: 1440, height: 1000 })
      await editor.getByRole('button', { name: '保存', exact: true }).click()
      await expect(page.getByRole('dialog', { name: '装配分组' })).toBeVisible()
      await manager.getByRole('button', { name: '关闭', exact: true }).click()
      await select.selectOption({ label: name })
      const grouped = page.getByRole('region', { name })
      await expect(grouped.getByRole('button', { name: new RegExp(tagName) })).toBeVisible()
      await grouped.getByRole('button', { name: new RegExp(tagName) }).click()
      await expect(view(page).getByRole('heading', { level: 2, name: tagName, exact: true })).toBeVisible()
      await recordShot(testInfo, '分组页面展示', await page.screenshot())

      // 删除确认取消后仍留在编辑器；确认删除后 URL 清掉 group，树回退空间对象。
      await grouped.getByRole('button', { name: '管理', exact: true }).click()
      await manager.getByRole('button', { name: '编辑', exact: true }).first().click()
      const editDialog = page.getByRole('dialog', { name: '编辑分组「' + name + '」' })
      await expect(editDialog).toBeVisible()
      await editDialog.getByRole('button', { name: '删除分组', exact: true }).click()
      await page.getByRole('dialog', { name: '删除分组「' + name + '」' })
        .getByRole('button', { name: '取 消' }).click()
      await expect(editDialog).toBeVisible()
      await editDialog.getByRole('button', { name: '删除分组', exact: true }).click()
      await page.getByRole('dialog', { name: '删除分组「' + name + '」' })
        .getByRole('button', { name: '删 除' }).click()
      await expect(manager).toContainText('暂无动态分组。')
      await expect(select.locator('option')).toHaveCount(1)
      await expect(page).toHaveURL(assemblyHrefWith())
      await manager.getByRole('button', { name: '关闭', exact: true }).click()
      await expect(page.getByRole('region', { name: '空间对象' })).toBeVisible()
      await record(testInfo, '弹窗分组全流程', { name, device: instanceId, url: page.url() })
    } finally {
      await page.goto(pagePath + '#/assembly-management?view=pending')
      const rows = await data(baseURL, '/twin/api/assembly-groupings', 'GET')
      const leftover = rows.find(item => item.name === name)
      if (leftover) await data(baseURL, '/twin/api/assembly-groupings/' + leftover.id, 'DELETE', { expectRevision: leftover.revision })
      await data(baseURL, metaModels + '/instances/' + instanceId, 'DELETE')
      await data(baseURL, metaModels + '/' + template.id, 'DELETE')
    }
  })

test('AC2：空间管理保存待归属和跨线改段，装配成员与定位明细自动回读 @packed @smoke',
  async ({ page, context, baseURL, monitor }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 1000 })
    const ordinary = await ensureModel(baseURL)
    const first = leftSegments[0]
    const destination = segments[1]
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
    const tree = page.getByRole('region', { name: '空间对象' })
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
      await expect(tree.getByRole('button', { name: ordered[1].name + ' 工程段' })).toBeVisible()
    }

    await pickTree(tunnel.name)
    await expand()
    const all = detail.getByRole('table', { name: '递归摆放' })
    await expect(member(all, duplicateRef)).toContainText('普通模型')
    await expect(member(all, ordinaryRef)).toContainText('普通模型')
    await expect(member(all, instanceRef)).toHaveCount(0)
    await member(all, ordinaryRef).getByRole('button', { name: ordinary.placement.name }).click()
    await assertPath([tunnel.name, line.name, segments[0].name])
    await expect(objectHead(page).getByText(ordinaryRef, { exact: true })).toBeVisible()
    await expect(detail.getByText('已校验 · XYZ 84, 70, 300 米', { exact: true })).toBeVisible()
    await expect(detail.getByRole('link', { name: ordinary.model.name, exact: true }))
      .toHaveAttribute('href', '/twin/models#/models/' + ordinary.model.id)
    await expect(detail.getByRole('link', { name: '查看网格目录', exact: true }))
      .toHaveAttribute('href', new RegExp('/twin/models#/mesh-manager\\?modelId=' + ordinary.model.id + '&placementId=' + ordinary.placement.id + '&versionId='))

    await page.getByRole('button', { name: /^待归属摆放/ }).click()
    const pending = detail.getByRole('table', { name: '待归属摆放' })
    await expect(member(pending, instanceRef)).toContainText('元模型 · ' + template.name)
    await expect(member(pending, instanceRef)).toContainText('尚未分配工程段')
    await member(pending, instanceRef).getByRole('button', { name: tagName }).click()
    // 实例的模型与元模型同名，明细里有两个同名链接；按目标地址锁定元模型链接。
    await expect(detail.locator('a[href="/twin/meta-models#/meta-models/' + template.id + '"]'))
      .toHaveAccessibleName(template.name)
    await expect(pathBar).toHaveCount(0)
    const space = await context.newPage()
    const sourceAssembly = await context.newPage()
    const destinationAssembly = await context.newPage()
    await Promise.all([
      space.goto(page.url()),
      sourceAssembly.goto(assemblyHref('segment:' + first.tagId)),
      destinationAssembly.goto(assemblyHref('segment:' + destination.tagId)),
    ])
    const sourceMembers = view(sourceAssembly).getByRole('table', { name: '直属成员' })
    const destinationMembers = view(destinationAssembly).getByRole('table', { name: '直属成员' })
    await expect(member(sourceMembers, duplicateRef)).toBeVisible()
    await expect(view(destinationAssembly).getByText('当前范围没有成员。')).toBeVisible()

    const editor = space.getByRole('dialog', { name: '调整归属与定位' })
    const edit = () => view(space).getByRole('link', { name: '调整归属与定位', exact: true }).click()
    const pick = async (label, option) => {
      await editor.getByRole('combobox', { name: label, exact: true }).click()
      await space.locator('.ant-select-dropdown:visible').getByText(option, { exact: true }).click()
    }
    const target = async (branch, segment) => {
      await pick('归属空间', branch.name + ' / ' + segment.name)
    }
    const save = () => editor.getByRole('button', { name: '保存归属' }).click()
    const metres = editor.getByLabel('工程桩号')
    const selectedPlacement = () => spaceView(space).getByRole('row').filter({ has: space.getByText(instanceRef, { exact: true }) })

    await edit()
    await expect(space).toHaveURL(new RegExp('/twin/tags#/tags\\?placement=' + instanceId + '&edit=1&returnTo='))
    await expect(editor.getByText(instanceRef, { exact: true })).toBeVisible()
    await expect(space.getByRole('link', { name: '← 返回装配管理' }).first()).toBeVisible()
    await expect(spaceView(space).getByRole('tab', { name: '待归属实例' })).toHaveAttribute('aria-selected', 'true')
    await expect(selectedPlacement()).toContainText(template.name)
    await expect(selectedPlacement().locator('td[data-label="待归属原因"]')).toContainText('尚未分配工程段')
    const summaries = await data(baseURL, business + '/bindings?' + new URLSearchParams({ ref: instanceRef }))
    expect(summaries).toHaveLength(1)
    const binding = summaries[0].binding
    const bindingCell = selectedPlacement().locator('td[data-label="业务绑定"]')
    if (binding) {
      expect(binding.status).toBe('bound')
      await expect(bindingCell).toContainText('已绑定')
      await expect(bindingCell.getByText(binding.business.name, { exact: true })).toBeVisible()
    } else {
      await expect(bindingCell).toContainText('未绑定')
    }
    await target(leftLine, first)
    await pick('定位方式', '线路桩号')
    await metres.fill('桩号误录')
    monitor.expectStatus('PUT', instancePath, 400)
    await save()
    await expect(editor.getByRole('alert')).toContainText('桩号无效')
    await expect(editor.getByText(leftLine.name + ' / ' + first.name, { exact: true })).toBeVisible()
    expect((await data(baseURL, engineeringPath)).object).toEqual(initial)
    await metres.fill('K8+005')
    await save()
    await expect(editor).toBeHidden()
    await expect(member(sourceMembers, instanceRef)).toBeVisible()
    await expect(spaceView(space).getByRole('tab', { name: '摆放实例' })).toHaveAttribute('aria-selected', 'true')
    await assertPath([tunnel.name, leftLine.name, first.name])
    await expect(objectHead(page).getByText(instanceRef, { exact: true })).toBeVisible()
    await expect(detail.getByText('已校验 · XYZ 102, 70, 300 米', { exact: true })).toBeVisible()
    await expect(member(sourceMembers, instanceRef)).toContainText('元模型 · ' + template.name)
    await expect(member(spaceView(space), duplicateRef)).toContainText('待定型')

    // 服务允许保留已保存的归属并返回定位待处理；管理员用同一表单更正桩号。
    await selectedPlacement().getByRole('button', { name: '调整归属与定位' }).click()
    await target(line, destination)
    await expect(metres).toHaveValue('8005')
    await save()
    await expect(editor).toBeHidden()
    await expect(selectedPlacement()).toContainText('桩号未命中所属段')
    await expect(member(sourceMembers, instanceRef)).toHaveCount(0)
    await expect(member(sourceMembers, duplicateRef)).toBeVisible()
    await expect(member(destinationMembers, instanceRef)).toBeVisible()
    await assertPath([tunnel.name, line.name, destination.name])

    await space.setViewportSize({ width: 390, height: 844 })
    await selectedPlacement().getByRole('link', { name: '查看装配详情' }).click()
    await expect(objectHead(space).getByRole('heading', { name: tagName, exact: true })).toBeVisible()
    await expect(objectHead(space).getByText(instanceRef, { exact: true })).toBeVisible()
    await edit()
    await expect(editor.getByText(line.name + ' / ' + destination.name, { exact: true })).toBeVisible()
    await expect(editor.getByText(instanceRef, { exact: true })).toBeVisible()
    await recordShot(testInfo, '窄屏从同一摆放回到归属表单', await space.screenshot())

    const beforeConflict = await data(baseURL, instancePath)
    const refreshPlacement = space.waitForResponse(response => new URL(response.url()).pathname === instancePath &&
      response.request().method() === 'GET' && response.ok())
    await data(baseURL, instancePath, 'PUT', { spaceId: destination.tagId,
      expectRevision: beforeConflict.revision, anchor: beforeConflict.anchor })
    await refreshPlacement
    await metres.fill('K8+015')
    monitor.expectStatus('PUT', instancePath, 409)
    await save()
    await expect(editor.getByRole('alert')).toContainText('资料已更新')
    await expect(metres).toHaveValue('K8+015')
    await editor.getByRole('button', { name: '载入最新修订', exact: true }).click()
    await expect(editor.getByRole('status')).toContainText('已载入最新修订')
    await expect(metres).toHaveValue('K8+015')
    await save()
    await expect(editor).toBeHidden()
    await expect(space.locator('.space-management-saved').getByRole('link', { name: '← 返回装配管理' })).toBeVisible()
    await expect(detail.getByText('已校验 · XYZ 84, 70, 310 米', { exact: true })).toBeVisible()
    await page.reload()
    await assertPath([tunnel.name, line.name, destination.name])
    await expect(objectHead(page).getByText(instanceRef, { exact: true })).toBeVisible()
    await expect(detail.getByText(/线路 #6035 · 8015 米/)).toBeVisible()
    await expect(detail.getByText('已校验 · XYZ 84, 70, 310 米', { exact: true })).toBeVisible()
    await recordShot(testInfo, '刷新后摆放路径和定位', await page.screenshot())

    const result = await data(baseURL, engineeringPath)
    expect(result.object).toMatchObject({ ref: initial.ref, modelId: initial.modelId, businessType: initial.businessType,
      anchor: chainage(line.tagId, 8015), revision: initial.revision + 4 })
    expect(result.ancestors.map(row => row.ref.id)).toEqual([tunnel.id, line.tagId, destination.tagId])
    const located = await data(baseURL, instancePath)
    expect(located.positioning).toMatchObject({ status: 'resolved', segmentId: destination.tagId, position: [84, 70, 310] })

    await view(destinationAssembly).getByRole('link', { name: '去空间管理', exact: true }).click()
    await expect(spaceView(destinationAssembly).getByRole('heading', { name: destination.name, exact: true })).toBeVisible()
    await expect(spaceView(destinationAssembly).getByRole('tab', { name: '摆放实例' })).toHaveAttribute('aria-selected', 'true')
    await spaceView(destinationAssembly).getByRole('link', { name: '查看空间的装配详情' }).click()
    await expect(member(view(destinationAssembly).getByRole('table', { name: '直属成员' }), instanceRef)).toBeVisible()

    await pickTree(destination.name)
    await expect(member(lists(), instanceRef)).toHaveCount(1)
    await expect(lists().getByRole('row')).toHaveCount(2)
    await tree.getByRole('button', { name: '展开 ' + leftLine.name }).click()
    await pickTree(first.name)
    await expect(member(lists(), duplicateRef)).toHaveCount(1)
    await expect(member(lists(), instanceRef)).toHaveCount(0)
    await pickTree(line.name)
    await expand()
    await expect(member(all, instanceRef)).toHaveCount(1)
    await expect(member(all, ordinaryRef)).toHaveCount(1)
    await pickTree(tunnel.name)
    await expand()
    await expect(all.getByRole('row')).toHaveCount(4)

    await space.goto(spaceHref(tunnel.id, 'children'))
    const child = spaceView(space).getByRole('row').filter({ has: space.getByRole('button', { name: line.name, exact: true }) })
    await expect(child).toContainText('未绑定')
    const businessName = 'AC2 线路巡检'
    await data(baseURL, business, 'POST', { name: businessName, object: { kind: 'line', id: line.tagId } })
    await expect(child).toContainText('已绑定')
    await expect(child).toContainText(businessName)
    await child.getByRole('button', { name: line.name, exact: true }).click()
    await expect(spaceView(space).locator('dl').getByText(businessName, { exact: true })).toBeVisible()
    await space.setViewportSize({ width: 1440, height: 1000 })
    // 已绑定空间的删除确认必须预警业务引用失效。
    await spaceView(space).getByRole('button', { name: '删除空间', exact: true }).click()
    const spaceDeleteTip = space.locator('.ant-popover:visible')
    await expect(spaceDeleteTip).toContainText('已绑定业务实例「' + businessName + '」')
    await expect(spaceDeleteTip).toContainText('引用失效')
    await spaceDeleteTip.getByRole('button', { name: /^取\s*消$/ }).click()

    // 工程段不在生效段序中时，空间管理应提示并给出待归属实例快捷跳转。
    const outsideRoute = '**' + placements + '?pending=true'
    await space.route(outsideRoute, async route => {
      const response = await route.fetch()
      const payload = await response.json()
      payload.data = [...(payload.data ?? []), {
        id: 999901, name: '模拟段序外摆放', modelId: ordinary.model.id, spaceId: segments[0].tagId, revision: 1,
        ownership: { status: 'pending', storedSpaceId: segments[0].tagId, reason: 'segment-outside-layout' },
        anchor: null, path: [], positioning: { status: 'unplaced' }, resource: null,
        model: { id: ordinary.model.id, name: ordinary.model.name },
      }]
      await route.fulfill({ response, json: payload })
    })
    try {
      // 只改 hash 不会重新读待归属表；整页重载后模拟数据才生效。
      await space.goto(spaceHref(segments[0].tagId, 'placements'))
      await space.reload()
      const banner = spaceView(space).getByRole('alert').filter({ hasText: '当前工程段未纳入线路生效段序' })
      await expect(banner).toBeVisible()
      await banner.getByRole('button', { name: '待归属实例', exact: true }).click()
      await expect(spaceView(space).getByRole('tab', { name: '待归属实例' })).toHaveAttribute('aria-selected', 'true')
      await expect(spaceView(space)).toContainText('原归属段不在生效段序中')
    } finally {
      await space.unroute(outsideRoute)
    }
    await record(testInfo, 'AC2 归属和定位回读', { initial, ...result, positioning: located.positioning })
  })

test('AC2：空间与装配页面从断开的事件流重连后补读当前归属 @packed @smoke',
  async ({ page, context, baseURL }, testInfo) => {
    const { model } = await ensureModel(baseURL)
    const segment = segments[1]
    const row = await data(baseURL, placements, 'POST', { modelId: model.id, name: 'AC2 重连摆放',
      spaceId: segment.tagId, anchor: chainage(line.tagId, 8015) })
    const ref = 'placement:' + row.id
    const space = await context.newPage()
    const reconnect = Promise.withResolvers()
    const connections = { assembly: 0, space: 0 }
    for (const [key, target] of [['assembly', page], ['space', space]]) {
      await target.route('**' + business + '/events', async route => {
        // Close the initial stream and hold the real reconnect until after a committed change.
        if (++connections[key] === 1) {
          await route.fulfill({ contentType: 'text/event-stream', body: 'retry: 50\n\n' })
          return
        }
        await reconnect.promise
        await route.continue()
      })
    }
    const assemblyRow = member(view(page), ref)
    const spaceRow = spaceView(space).getByRole('row').filter({ has: space.getByText(ref, { exact: true }) })
    const url = spacePath + '?placement=' + row.id
    try {
      await Promise.all([page.goto(assemblyHref('segment:' + segment.tagId)), space.goto(url)])
      await expect(assemblyRow).toBeVisible()
      await expect(spaceRow).toContainText(segment.name)
      await expect.poll(() => connections).toEqual({ assembly: 2, space: 2 })
      await expect(page.getByText('实时更新已中断，正在重新连接；恢复后会自动刷新。')).toBeVisible()
      await expect(space.getByText('实时更新已中断，正在重新连接；恢复后会自动刷新。')).toBeVisible()
      await data(baseURL, placements + '/' + row.id, 'PUT', { spaceId: null, anchor: null, expectRevision: row.revision })
      await expect(assemblyRow).toBeVisible()
      await expect(spaceView(space).getByRole('tab', { name: '摆放实例' })).toHaveAttribute('aria-selected', 'true')
    } finally {
      reconnect.resolve()
    }
    await expect(page.getByText('实时更新已中断，正在重新连接；恢复后会自动刷新。')).toBeHidden()
    await expect(space.getByText('实时更新已中断，正在重新连接；恢复后会自动刷新。')).toBeHidden()
    await expect(assemblyRow).toHaveCount(0)
    await page.getByRole('button', { name: /^待归属摆放/ }).click()
    await expect(member(view(page).getByRole('table', { name: '待归属摆放' }), ref)).toBeVisible()
    await expect(spaceView(space).getByRole('tab', { name: '待归属实例' })).toHaveAttribute('aria-selected', 'true')
    await expect(spaceRow).toContainText('待归属')
    await expect(space).toHaveURL(new RegExp('placement=' + row.id + '$'))
    await record(testInfo, '事件流重连后的原摆放引用', { ref, connections })
    const latest = await data(baseURL, placements + '/' + row.id)
    await data(baseURL, placements + '/' + row.id, 'DELETE', { expectRevision: latest.revision })
  })

test('AC2：空间和装配页面在桌面并排，窄屏堆叠且表格可读 @packed @smoke',
  async ({ page, context, baseURL }, testInfo) => {
    await ensureModel(baseURL)
    const source = process.env.TUNNEL_OPEN_DESIGN_BINDING_DIR
    const prototype = source ? await context.newPage() : null
    if (prototype) {
      const types = { 'space-management.html': 'text/html', 'assembly-management.html': 'text/html',
        'binding.css': 'text/css', 'workbench.css': 'text/css', 'prototype.js': 'text/javascript' }
      await prototype.route('**' + bindingPrototypePath + '*', route => {
        const name = new URL(route.request().url()).pathname.split('/').at(-1)
        return types[name] ? route.fulfill({ path: join(source, name), contentType: types[name] + '; charset=utf-8' }) : route.abort()
      })
    }
    const screens = [
      { name: 'space', title: '空间管理', url: spaceHref(segments[0].tagId, 'placements'),
        tree: '.space-management-grid aside', details: 'section[aria-label="空间详情"]' },
      { name: 'assembly', title: '装配管理', url: assemblyHref('segment:' + segments[0].tagId),
        tree: '.assembly-tree', details: '.assembly-surface' },
    ]
    const measurements = []
    for (const screen of screens) {
      for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }, { width: 320, height: 844 }]) {
        const targets = [{ label: 'packed', page, url: screen.url, tree: screen.tree, details: screen.details }]
        if (prototype) targets.push({ label: 'open-design', page: prototype,
          url: bindingPrototypePath + screen.name + '-management.html?space=segment:5117',
          tree: '.binding-space-tree', details: '.binding-body > section:first-child' })
        for (const target of targets) {
          await target.page.setViewportSize(viewport)
          await target.page.goto(target.url)
          const heading = target.page.getByRole('heading', { name: screen.title, exact: true })
          await expect(heading).toBeVisible()
          if (screen.name === 'assembly') {
            await expect(target.page.locator(target.tree).getByRole('heading', { level: 2, name: '空间对象', exact: true })).toBeVisible()
          }
          const details = target.page.locator(target.details)
          await expect(details.locator('tbody tr').first()).toBeVisible()
          if (viewport.width < 900 && screen.name === 'space' && target.label === 'packed') {
            const reveal = target.page.getByRole('button', { name: '展开空间树' })
            await expect(reveal).toHaveAttribute('aria-expanded', 'false')
            await reveal.click()
            await expect(target.page.locator('#space-management-tree-content')).toBeVisible()
            await target.page.getByRole('button', { name: '收起空间树' }).click()
          }
          await settle(target.page)
          const tree = await target.page.locator(target.tree).boundingBox()
          const panel = await details.boundingBox()
          const sizes = await details.evaluate(node => {
            const table = node.querySelector('.ant-table-wrapper') ?? node.querySelector('table')
            return { overflow: document.documentElement.scrollWidth - innerWidth, tableOverflow: table.scrollWidth - table.clientWidth }
          })
          expect(sizes.overflow).toBeLessThanOrEqual(1)
          expect(sizes.tableOverflow).toBeLessThanOrEqual(1)
          if (viewport.width === 1440) expect(tree.x + tree.width).toBeLessThan(panel.x)
          else expect(tree.y + tree.height).toBeLessThanOrEqual(panel.y)
          measurements.push({ screen: screen.name, target: target.label, viewport, tree, panel, ...sizes })
          await recordShot(testInfo, screen.name + '-' + target.label + '-' + viewport.width, await target.page.screenshot())
        }
      }
    }
    await record(testInfo, '空间和装配同尺寸原型对照', measurements)
  })
