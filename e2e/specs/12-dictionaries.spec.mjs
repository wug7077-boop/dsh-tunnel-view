// 12 数据字典：独立装配下的类别与条目维护、内置保护与原型同尺寸对照；与资产联动时的类型候选、停用与降级。
import { join } from 'node:path'
import { expect, record, recordShot, settle, test } from '../harness/assertions.mjs'
import { dictionariesScenario } from '../harness/dsh-sandbox.mjs'
import { call, must } from '../harness/seed-minimal.mjs'
import { runContext } from '../harness/run-context.mjs'

const state = runContext()
const standalone = state.hosts[dictionariesScenario]
const linked = state.hosts.a
const path = '/twin/dictionaries'
const api = '/twin/api/dictionaries'
const business = '/twin/api/business-objects'
const assembly = '/twin/assembly-management'
const desktop = { width: 1440, height: 1000 }
const narrow = { width: 390, height: 844 }
const small = { width: 320, height: 844 }
const dictionaryNames = ['射流风机', '灯具', '控制器', 'CO传感器', '车道指示器', '交通信号灯',
  '疏散指示牌', '限速标志', '护栏', '消防栓', '紧急电话', '可变情报板', '检修门']
const data = async (base, route, method = 'GET', body) => must(await call(base, route, { method, body }), 200, route).body.data
const items = async (base, code) => data(base, `${api}/${code}/items`)
/** 以当前修订保存条目的部分字段；changes 里给不出的字段沿用原值。 */
const setItem = (base, code, item, changes) => data(base, `${api}/${code}/items/${item.id}`, 'PUT', {
  label: item.label, sortOrder: item.sortOrder, enabled: item.enabled, expectRevision: item.revision, ...changes })
const types = async base => data(base, business + '/types')
const directory = async base => new Map((await types(base)).map(type => [type.name, type]))
const optionName = name => new RegExp('^' + name + ' · #\\d+$')

const dialog = (target, name) => target.getByRole('dialog', { name, exact: true })
const itemRow = (target, key) => target.locator('#item-rows tr').filter({ hasText: key })
const category = (target, name) => target.getByRole('option', { name: new RegExp(name) })
const toggleItem = async (target, key, action, state) => {
  await itemRow(target, key).getByRole('button', { name: action, exact: true }).click()
  await expect(itemRow(target, key).locator('.state')).toHaveText(state)
  await expect(target.locator('#dictionary-notice')).toHaveText(`字典条目已${action}。`)
}

test.describe.configure({ timeout: 240_000 })

test.describe('仅数据字典装配', () => {
  test.use({ baseURL: standalone?.origin })

  test('AC1：独立装配下维护类别与条目，内置可停用不可删除，重复与非法输入被拒绝 @packed @smoke', async ({ page, monitor }, info) => {
    const base = standalone.origin
    // 没有资产与线路域，字典的页面与接口照常服务，种子按类别幂等落盘。
    expect((await call(base, '/twin/meta-models')).status).toBe(404)
    expect((await call(base, business + '/types')).status).toBe(404)
    expect((await call(base, path)).status).toBe(200)
    expect((await data(base, api)).map(row => [row.code, row.itemCount, row.enabledItemCount, row.isBuiltin])).toEqual([
      ['assembly_type', 2, 2, true], ['point_quality', 3, 1, true], ['device_type', 6, 6, true],
      ['structure_type', 7, 7, true], ['point_value_type', 4, 4, true], ['point_access_mode', 2, 2, true],
      ['device_point_name', 9, 9, true], ['device_enum_label', 6, 6, true]])

    const nav = page.getByRole('navigation', { name: '管理菜单' })
    await page.goto(path)
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('数据字典')
    await expect(page.locator('#category-summary')).toHaveText('8 个类别 · 39 个条目')
    await expect(page.getByRole('option')).toHaveCount(8)
    await expect(category(page, '顶层类型')).toHaveAttribute('aria-selected', 'true')
    await expect(itemRow(page, 'device')).toContainText('设备')
    await expect(itemRow(page, 'structure')).toContainText('构件')
    // 只装配字典时，侧栏只有它的菜单项。
    await expect(nav.getByRole('link', { name: '数据字典', exact: true })).toHaveAttribute('aria-current', 'page')
    await expect(nav.getByRole('link', { name: '插件管理', exact: true })).toHaveCount(0)
    await expect(nav.getByRole('link', { name: '模型管理', exact: true })).toHaveCount(0)

    await category(page, '设备类型').click()
    await expect(category(page, '设备类型')).toHaveAttribute('aria-selected', 'true')
    await expect(page.locator('#item-rows tr')).toHaveCount(6)
    await expect(page.locator('#item-meta')).toHaveText('device_type · 共 6 个条目，启用 6 个 · 修订 1')
    await expect(page.getByRole('button', { name: '删除类别', exact: true })).toBeDisabled()
    // 内置条目可以停用，不能删除。
    await expect(itemRow(page, 'traffic_light').getByRole('button', { name: '删除', exact: true })).toBeDisabled()
    await toggleItem(page, 'traffic_light', '停用', '已停用')
    await expect(itemRow(page, 'traffic_light').getByRole('button', { name: '启用', exact: true })).toBeVisible()
    await expect(page.locator('#item-meta')).toHaveText('device_type · 共 6 个条目，启用 5 个 · 修订 1')

    await itemRow(page, 'lighting').getByRole('button', { name: '编辑', exact: true }).click()
    const editItem = dialog(page, '编辑字典条目')
    await expect(editItem.getByRole('textbox', { name: '条目键' })).toBeDisabled()
    await editItem.getByRole('textbox', { name: '显示名称' }).fill('照明灯具')
    await editItem.getByRole('spinbutton', { name: '排序' }).fill('25')
    await editItem.getByRole('button', { name: '保存修改' }).click()
    await expect(editItem).toBeHidden()
    await expect(itemRow(page, 'lighting')).toContainText('照明灯具')
    expect((await items(base, 'device_type')).find(row => row.key === 'lighting'))
      .toMatchObject({ label: '照明灯具', sortOrder: 25, enabled: true, revision: 2 })

    await category(page, '点位数据质量').click()
    await expect(page.locator('#item-linkage')).toContainText('固定协议键')
    const good = itemRow(page, 'good')
    await expect(good.locator('.state')).toHaveText('已停用')
    await toggleItem(page, 'good', '启用', '启用')
    const stale = itemRow(page, 'stale')
    await stale.getByRole('button', { name: '编辑', exact: true }).click()
    await expect(editItem.getByRole('checkbox')).toBeEnabled()
    await editItem.getByRole('checkbox').check()
    await editItem.getByRole('button', { name: '保存修改' }).click()
    await expect(editItem).toBeHidden()
    await expect(stale.locator('.state')).toHaveText('启用')
    expect((await items(base, 'point_quality')).every(row => row.enabled)).toBe(true)
    await expect(good.getByRole('button', { name: '停用', exact: true })).toBeDisabled()
    await expect(good.getByRole('button', { name: '删除', exact: true })).toBeDisabled()
    await good.getByRole('button', { name: '编辑', exact: true }).click()
    await expect(editItem.getByRole('checkbox')).toBeDisabled()
    await editItem.getByRole('button', { name: '取消' }).click()

    await data(base, api + '/point_value_type/items', 'POST', { key: 'type_probe', label: '试验类型' })
    await category(page, '点位数据类型').click()
    await itemRow(page, 'type_probe').getByRole('button', { name: '删除', exact: true }).click()
    const confirmProbe = dialog(page, '删除字典条目')
    await expect(confirmProbe).toContainText('仅用于字典台账维护，不影响物理工作台默认协议展示')
    await expect(confirmProbe).not.toContainText('设备模拟台的快捷选项')
    await confirmProbe.getByRole('button', { name: '删除', exact: true }).click()
    await expect(confirmProbe).toBeHidden()
    await expect(itemRow(page, 'type_probe')).toHaveCount(0)

    await page.getByRole('button', { name: '＋ 新增字典类别' }).click()
    const createCategory = dialog(page, '新增字典类别')
    await createCategory.getByRole('textbox', { name: '类别编码' }).fill('inspection_result')
    await createCategory.getByRole('textbox', { name: '类别名称' }).fill('巡检结果')
    await createCategory.getByRole('textbox', { name: '备注' }).fill('日常巡检结论')
    await createCategory.getByRole('button', { name: '新增类别' }).click()
    await expect(createCategory).toBeHidden()
    await expect(category(page, '巡检结果')).toHaveAttribute('aria-selected', 'true')
    await expect(page.locator('#item-empty')).toHaveText('该类别还没有条目。')
    // 重复编码与非法编码由接口拒绝，对话框留在原地并给出原因。
    monitor.expectStatus('POST', api, 409)
    monitor.expectStatus('POST', api, 400)
    for (const [code, reason] of [['inspection_result', '已存在'], ['Bad-Code', '小写字母']]) {
      await page.getByRole('button', { name: '＋ 新增字典类别' }).click()
      await createCategory.getByRole('textbox', { name: '类别编码' }).fill(code)
      await createCategory.getByRole('textbox', { name: '类别名称' }).fill('重复或非法')
      await createCategory.getByRole('button', { name: '新增类别' }).click()
      await expect(createCategory.locator('.dialog-error')).toContainText(reason)
      await createCategory.getByRole('button', { name: '取消' }).click()
      await expect(createCategory).toBeHidden()
      await expect(category(page, '巡检结果')).toHaveAttribute('aria-selected', 'true')
    }
    await expect(page.locator('#category-summary')).toHaveText('9 个类别 · 39 个条目')

    await page.getByRole('button', { name: '＋ 新增条目' }).click()
    const createItem = dialog(page, '新增字典条目')
    await expect(createItem.locator('#item-dialog-category')).toHaveText('类别：巡检结果 inspection_result')
    await createItem.getByRole('textbox', { name: '条目键' }).fill('pass')
    await createItem.getByRole('textbox', { name: '显示名称' }).fill('通过')
    await createItem.getByRole('button', { name: '新增条目' }).click()
    await expect(createItem).toBeHidden()
    await expect(itemRow(page, 'pass')).toContainText('通过')
    await expect(page.locator('#category-summary')).toHaveText('9 个类别 · 40 个条目')

    await page.getByRole('button', { name: '编辑类别', exact: true }).click()
    const editCategory = dialog(page, '编辑字典类别')
    await expect(editCategory.getByRole('textbox', { name: '类别编码' })).toBeDisabled()
    await editCategory.getByRole('textbox', { name: '类别名称' }).fill('巡检结论')
    await editCategory.getByRole('button', { name: '保存修改' }).click()
    await expect(editCategory).toBeHidden()
    await expect(page.locator('#item-title')).toHaveText('巡检结论')

    // 自定义条目与类别可以删除，删除前给出确认。
    await itemRow(page, 'pass').getByRole('button', { name: '删除', exact: true }).click()
    const confirmItem = dialog(page, '删除字典条目')
    await expect(confirmItem).toContainText('删除条目「通过」（pass）后不可恢复')
    await confirmItem.getByRole('button', { name: '删除', exact: true }).click()
    await expect(confirmItem).toBeHidden()
    await expect(itemRow(page, 'pass')).toHaveCount(0)
    await expect(page.getByRole('button', { name: '删除类别', exact: true })).toBeEnabled()
    await page.getByRole('button', { name: '删除类别', exact: true }).click()
    const confirmCategory = dialog(page, '删除字典类别')
    await expect(confirmCategory).toContainText('删除类别「巡检结论」')
    await confirmCategory.getByRole('button', { name: '删除', exact: true }).click()
    await expect(confirmCategory).toBeHidden()
    await expect(category(page, '巡检结论')).toHaveCount(0)
    await expect(page.locator('#category-summary')).toHaveText('8 个类别 · 39 个条目')
    const devices = await items(base, 'device_type')
    expect(devices.find(row => row.key === 'traffic_light').enabled).toBe(false)
    await record(info, '独立装配回读', { categories: await data(base, api), devices })
  })

  test('AC2：1440×1000 双栏、390×844 与 320×844 单栏，与 Open Design 原型同尺寸对照且无横向溢出 @packed @smoke', async ({ page, context }, info) => {
    const base = standalone.origin
    // 原型画的是种子原样加上「交通信号灯」停用；实际页面先回到同一状态。
    for (const [key, changes] of [['lighting', { label: '灯具', sortOrder: 20 }], ['traffic_light', { enabled: false }]]) {
      const item = (await items(base, 'device_type')).find(row => row.key === key)
      if (Object.entries(changes).some(([field, value]) => item[field] !== value)) await setItem(base, 'device_type', item, changes)
    }
    const prefix = '/__e2e__/dictionaries-prototype/'
    const dir = join(state.repoRoot, 'docs/explanation/design/dictionaries-prototype')
    const files = { 'dictionaries.html': 'text/html', 'dictionaries.css': 'text/css' }
    const prototype = await context.newPage()
    await prototype.route('**' + prefix + '*', route => {
      const name = new URL(route.request().url()).pathname.split('/').at(-1)
      return Object.hasOwn(files, name) ? route.fulfill({ path: join(dir, name), contentType: files[name] + '; charset=utf-8' }) : route.abort()
    })
    const targets = [['packed', page], ['open-design', prototype]]
    // 工作台壳层的主区内边距与原型不同，两栏的位置和宽度都相对主区内容盒度量。
    const measure = (target, selectors) => target.evaluate(selectors => {
      const main = document.querySelector('main'), style = getComputedStyle(main), padding = parseFloat(style.paddingLeft)
      return { frame: { left: main.getBoundingClientRect().left + padding, width: main.clientWidth - padding - parseFloat(style.paddingRight) },
        boxes: selectors.map(selector => document.querySelector(selector)?.getBoundingClientRect().toJSON()),
        width: innerWidth, height: innerHeight, overflow: document.documentElement.scrollWidth - innerWidth }
    }, selectors)
    const fits = (metrics, viewport, label) => {
      expect([metrics.width, metrics.height]).toEqual([viewport.width, viewport.height])
      expect(metrics.overflow, label).toBeLessThanOrEqual(0)
    }

    await page.goto(path)
    await category(page, '设备类型').click()
    await expect(page.locator('#item-rows tr')).toHaveCount(6)
    await prototype.goto(prefix + 'dictionaries.html')
    const layout = []
    for (const viewport of [desktop, narrow, small]) {
      const row = { viewport }
      for (const [label, target] of targets) {
        await target.setViewportSize(viewport)
        await settle(target)
        const metrics = await measure(target, ['.category-panel', '.item-panel'])
        const [list, detail] = metrics.boxes
        fits(metrics, viewport, label + ' 类别与条目')
        expect(Math.min(list.width, detail.width)).toBeGreaterThan(0)
        if (viewport === desktop) expect(detail.x).toBeGreaterThanOrEqual(list.right - 1)
        else expect(detail.y).toBeGreaterThanOrEqual(list.bottom - 1)
        row[label] = metrics
        await recordShot(info, `类别与条目-${label}-${viewport.width}x${viewport.height}`, await target.screenshot({ fullPage: true }))
      }
      // 同一尺寸下，两栏相对主区内容盒的左沿与宽度占比一致；纵向因原型的顶栏高度不同，不作比较。
      const columns = ({ frame, boxes: [list, detail] }) => [
        ['类别栏左沿', list.x - frame.left, 2], ['类别栏宽度占比', list.width / frame.width, 0.005],
        ['条目栏左沿占比', (detail.x - frame.left) / frame.width, 0.005], ['条目栏宽度占比', detail.width / frame.width, 0.005]]
      const actual = columns(row.packed), draft = columns(row['open-design'])
      actual.forEach(([name, value, tolerance], index) => {
        expect(Math.abs(value - draft[index][1]), `${viewport.width} ${name}：实际 ${value}，原型 ${draft[index][1]}`)
          .toBeLessThanOrEqual(tolerance)
      })
      layout.push(row)
    }

    const dialogs = []
    for (const viewport of [desktop, narrow, small]) {
      const row = { viewport }
      for (const [label, target] of targets) {
        await target.setViewportSize(viewport)
        const open = label === 'packed' ? target.getByRole('button', { name: '＋ 新增条目' })
          : target.locator('.head-actions [data-open="item-dialog"]')
        await open.click()
        const metrics = await measure(target, ['#item-dialog[open]'])
        fits(metrics, viewport, label + ' 新增条目对话框')
        const [box] = metrics.boxes
        expect(box.left).toBeGreaterThanOrEqual(0)
        expect(box.top).toBeGreaterThanOrEqual(0)
        expect(box.right).toBeLessThanOrEqual(viewport.width)
        row[label] = box
        await recordShot(info, `新增条目对话框-${label}-${viewport.width}x${viewport.height}`, await target.screenshot())
        await target.locator('#item-dialog').getByRole('button', { name: '取消' }).click()
        await expect(target.locator('#item-dialog')).toBeHidden()
      }
      expect(Math.abs(row.packed.width - row['open-design'].width), `${viewport.width} 对话框宽度`).toBeLessThanOrEqual(2)
      dialogs.push(row)
    }

    const drawers = []
    for (const viewport of [narrow, small]) {
      for (const [, target] of targets) await target.setViewportSize(viewport)
      await page.getByRole('button', { name: '页面导航' }).click()
      await prototype.getByRole('button', { name: '打开导航' }).click()
      const navigation = page.getByRole('navigation', { name: '管理菜单' })
      await expect(navigation).toBeVisible()
      await expect(navigation.getByRole('link', { name: '数据字典', exact: true })).toHaveAttribute('aria-current', 'page')
      await expect(prototype.getByRole('dialog', { name: '工作台导航' })).toBeVisible()
      const row = { viewport }
      for (const [label, target] of targets) {
        row[label] = await measure(target, [])
        fits(row[label], viewport, label + ' 导航抽屉')
        await recordShot(info, `导航抽屉-${label}-${viewport.width}x${viewport.height}`, await target.screenshot())
      }
      drawers.push(row)
      await page.getByRole('button', { name: '页面导航' }).click()
      await prototype.getByRole('button', { name: '关闭导航' }).click()
      await expect(navigation).toBeHidden()
      await expect(prototype.getByRole('dialog', { name: '工作台导航' })).toBeHidden()
    }
    await prototype.close()
    await record(info, '数据字典同尺寸对照', { layout, dialogs, drawers })
  })
})

const placementURL = id => assembly + '#/assembly-management?object=' + encodeURIComponent('placement:' + id)
const binding = target => target.getByRole('region', { name: '业务绑定', exact: true })
const editor = target => dialog(target, '设置业务对象类型')
const openEditor = async target => {
  await binding(target).getByRole('button', { name: '设置业务对象类型' }).click()
  await expect(editor(target)).toBeVisible()
}
/** 在已打开的类型编辑器里选一个类型并保存。 */
async function chooseType(target, name) {
  const option = editor(target).getByRole('option', { name: optionName(name) })
  await editor(target).getByRole('combobox').selectOption(await option.getAttribute('value'))
  await editor(target).getByRole('button', { name: '保存类型' }).click()
  await expect(editor(target)).toBeHidden()
}

test('AC3：字典条目与自定义类型并列为候选，停用条目退出新候选而已定型的摆放不变 @packed @smoke', async ({ page, monitor }, info) => {
  const base = linked.origin
  // 启用的字典条目各同步为一条稳定 id 的类型行，排在自定义类型之前；其余用例留下的自定义类型原样保留。
  const before = await types(base)
  expect(before.filter(type => type.source === 'dictionary').map(type => type.name)).toEqual(dictionaryNames)
  expect(before.filter(type => type.source !== 'dictionary').every(type => type.source === undefined)).toBe(true)
  const ids = new Map(before.map(type => [type.name, type.id]))
  expect((await types(base)).map(type => [type.name, type.id])).toEqual(before.map(type => [type.name, type.id]))
  const custom = await data(base, business + '/types', 'POST', { name: '巡检车' })
  expect(custom.source).toBeUndefined()
  // 与字典条目同名的类型由字典维护，不再作为自定义类型新增。
  expect((await call(base, business + '/types', { method: 'POST', body: { name: '疏散指示牌' } })).status).toBe(409)

  const model = await data(base, '/twin/api/models', 'POST', { name: '字典联动标牌模型' })
  const makeSign = name => data(base, '/twin/api/spaces/placements', 'POST', { modelId: model.id, name, spaceId: null, anchor: null })
  const kept = await makeSign('字典联动标牌 01')
  const fresh = await makeSign('字典联动标牌 02')
  await page.goto(placementURL(kept.id))
  await openEditor(page)
  const select = editor(page).getByRole('combobox')
  await expect(select.locator('optgroup[label="字典预置"] option')).toHaveCount(13)
  await expect(select.getByRole('option', { name: optionName('巡检车') })).toHaveCount(1)
  await expect(editor(page)).toContainText('字典预置类型在')
  await expect(editor(page).getByRole('link', { name: '数据字典', exact: true })).toHaveAttribute('href', path)
  await recordShot(info, '类型候选-字典预置与自定义类型', await page.screenshot())
  await chooseType(page, '交通信号灯')
  await expect(binding(page).getByText('交通信号灯', { exact: true })).toBeVisible()

  // 编辑器开着时另一处停用字典条目：已打开的候选随之刷新，停用的条目不能再保存。
  await page.goto(placementURL(fresh.id))
  await openEditor(page)
  await select.selectOption(await select.getByRole('option', { name: optionName('交通信号灯') }).getAttribute('value'))
  const traffic = (await items(base, 'device_type')).find(row => row.key === 'traffic_light')
  await setItem(base, 'device_type', traffic, { enabled: false })
  await expect(select.getByRole('option', { name: optionName('交通信号灯') })).toHaveCount(0)
  await expect(select.locator('optgroup[label="字典预置"] option')).toHaveCount(12)
  await expect(editor(page).getByRole('button', { name: '保存类型' })).toBeDisabled()
  expect((await directory(base)).has('交通信号灯')).toBe(false)
  const [summary] = await data(base, business + '/bindings?ref=placement:' + kept.id)
  expect([summary.businessType.id, summary.businessType.name]).toEqual([ids.get('交通信号灯'), '交通信号灯'])
  await page.goto(placementURL(kept.id))
  await expect(binding(page).getByText('交通信号灯', { exact: true })).toBeVisible()
  await recordShot(info, '停用后已定型的摆放', await page.screenshot({ fullPage: true }))

  // 自定义类型照常经「新增对象类型」维护，名称与字典条目重名时被拒绝。
  await page.goto(placementURL(fresh.id))
  await openEditor(page)
  await editor(page).getByRole('button', { name: '新增对象类型' }).click()
  const create = dialog(page, '新增对象类型')
  monitor.expectStatus('POST', business + '/types', 409)
  await create.getByRole('textbox', { name: '类型名称' }).fill('疏散指示牌')
  const submitType = create.getByRole('button', { name: /新增类型$/ })
  await submitType.click()
  await expect(create.getByRole('alert')).toHaveText('已存在同名业务对象类型。')
  await create.getByRole('textbox', { name: '类型名称' }).fill('防眩板')
  await submitType.click()
  await expect(editor(page).getByRole('option', { name: optionName('防眩板') })).toHaveJSProperty('selected', true)
  await expect(editor(page).locator('optgroup[label="自定义类型"]')).toContainText('巡检车')
  await editor(page).getByRole('button', { name: '保存类型' }).click()
  await expect(editor(page)).toBeHidden()
  await expect(binding(page).getByText('防眩板', { exact: true })).toBeVisible()

  // 字典页启用条目后，它以原来的 id 回到候选。
  await page.goto(path)
  await category(page, '设备类型').click()
  await expect(itemRow(page, 'traffic_light').locator('.state')).toHaveText('已停用')
  await toggleItem(page, 'traffic_light', '启用', '启用')
  const restored = await directory(base)
  expect(restored.get('交通信号灯')).toMatchObject({ id: ids.get('交通信号灯'), source: 'dictionary' })
  expect(restored.get('防眩板').source).toBeUndefined()
  const navigation = page.getByRole('navigation', { name: '管理菜单' })
  await expect(navigation.getByRole('link', { name: '数据字典', exact: true })).toHaveAttribute('aria-current', 'page')
  await expect(navigation.getByRole('link', { name: '插件管理', exact: true })).toBeVisible()
  await record(info, '联动回读', { before: before.length, ids: [...ids], after: [...restored].map(([name, type]) => [name, type.id, type.source]) })
})

test('AC4：经插件管理停用数据字典后页面与接口下线、候选退回自身类型表，启用后联动恢复 @packed @smoke', async ({ page }, info) => {
  const base = linked.origin
  const plugin = async () => (await data(base, '/twin/api/plugins')).plugins.find(row => row.id === 'dictionaries')
  const change = (action, impacts = []) => call(base, `/twin/api/plugins/dictionaries/${action}?` +
    new URLSearchParams(impacts.map(({ id, kind }) => ['impact', `${id}:${kind}`])), { method: 'POST' })
  const navigation = page.getByRole('navigation', { name: '管理菜单' })
  const card = page.locator('[data-plugin="dictionaries"]')
  // 先用字典类型给摆放定型，停用字典后核对它不受影响。
  const traffic = async () => (await items(base, 'device_type')).find(row => row.key === 'traffic_light')
  // 前一个用例中断时交通信号灯会留在停用状态，先恢复，目录才含全部字典条目。
  if (!(await traffic()).enabled) await setItem(base, 'device_type', await traffic(), { enabled: true })
  const before = await directory(base)
  expect([...before.keys()].filter(name => dictionaryNames.includes(name))).toEqual(dictionaryNames)
  const model = await data(base, '/twin/api/models', 'POST', { name: '字典降级标牌模型' })
  const sign = await data(base, '/twin/api/spaces/placements', 'POST', { modelId: model.id, name: '字典降级标牌', spaceId: null, anchor: null })
  await data(base, `${business}/placements/${sign.id}/type`, 'PUT', { typeId: before.get('消防栓').id, expectRevision: 0 })
  const running = await plugin()
  expect(running.status).toBe('running')
  // 停用会让资产失去可选能力，未确认依赖影响时不执行。
  expect(running.impacts).toEqual([{ id: 'assets', name: '资产与空间管理', kind: 'optional' }])
  expect((await change('disable')).status).toBe(409)
  await must(await change('disable', running.impacts), 200, '停用数据字典')
  try {
    for (const route of [path, api, path + '/assets/dictionaries.js']) expect((await call(base, route)).status, route).toBe(404)
    // 字典离线时类型目录退回资产自身类型表：已同步的条目保留原 id，不再标记来源。
    const degraded = await types(base)
    expect(degraded.map(type => [type.name, type.id])).toEqual([...before].map(([name, type]) => [name, type.id]))
    expect(degraded.every(type => type.source === undefined)).toBe(true)
    const [summary] = await data(base, business + '/bindings?ref=placement:' + sign.id)
    expect([summary.businessType.id, summary.businessType.name]).toEqual([before.get('消防栓').id, '消防栓'])
    await page.goto(placementURL(sign.id))
    await expect(binding(page).getByText('消防栓', { exact: true })).toBeVisible()
    await openEditor(page)
    await expect(editor(page).locator('optgroup[label="字典预置"]')).toHaveCount(0)
    await expect(editor(page).locator('optgroup[label="对象类型"]').getByRole('option', { name: optionName('消防栓') })).toHaveCount(1)
    await expect(editor(page).getByRole('link', { name: '数据字典', exact: true })).toHaveCount(0)
    await editor(page).getByRole('button', { name: /^取\s*消$/ }).click()
    await expect(navigation.getByRole('link', { name: '数据字典', exact: true })).toHaveCount(0)
    await expect(navigation.getByRole('link', { name: '插件管理', exact: true })).toBeVisible()
    await page.goto('/twin/plugins')
    await expect(card.locator('.plugin-badge')).toHaveText('已停用')
    await recordShot(info, '插件管理-数据字典已停用', await card.screenshot())
    await record(info, '停用后的类型目录', { impacts: running.impacts, degraded: degraded.map(type => [type.name, type.id]) })
  } finally {
    if ((await plugin()).status === 'disabled') await must(await change('enable'), 200, '启用数据字典')
  }
  expect((await call(base, path)).status).toBe(200)
  const restored = await directory(base)
  for (const name of dictionaryNames) {
    expect([restored.get(name).id, restored.get(name).source]).toEqual([before.get(name).id, 'dictionary'])
  }
  await page.goto('/twin/plugins')
  await expect(card.locator('.plugin-badge')).toHaveText('运行中')
  await expect(card.locator('.plugin-action-note')).toContainText('停用影响 资产与空间管理（失去可选能力）')

  // 启用后变更联动恢复：停用的条目仍即时退出已打开的候选，再启用又回到候选。
  await page.goto(placementURL(sign.id))
  await openEditor(page)
  const trafficOption = editor(page).getByRole('option', { name: optionName('交通信号灯') })
  await expect(trafficOption).toHaveCount(1)
  try {
    await setItem(base, 'device_type', await traffic(), { enabled: false })
    await expect(trafficOption).toHaveCount(0)
  } finally {
    await setItem(base, 'device_type', await traffic(), { enabled: true })
  }
  await expect(trafficOption).toHaveCount(1)
  await editor(page).getByRole('button', { name: /^取\s*消$/ }).click()
})
