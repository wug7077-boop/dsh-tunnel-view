// 02 工作台导航：管理页与正式大屏的菜单分组、顺序、可访问名称、目的地址、当前项与线路参数，以及窄屏抽屉。
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, record, recordShot, settle, test } from '../harness/assertions.mjs'
import { line } from '../harness/seed-minimal.mjs'
import { runContext } from '../harness/run-context.mjs'

const menu = [
  ['线路工程', [['线路与桩号查询', '/twin/line-query'], ['段布局查看', '/twin/segment-layout'],
    ['里程标定查看', '/twin/mileage-calibration'], ['线路诊断', '/twin/line-diagnostics']]],
  ['场景运维', [['场景验证', '/twin/scene-verification'],
    ['场景容器', '/twin/scene-containers']]],
  ['资源管理', [['元模型管理', '/twin/meta-models'], ['模型管理', '/twin/models'], ['空间与对象', '/twin/tags'],
    ['装配管理', '/twin/assembly-management'], ['网格目录', '/twin/models#/mesh-manager']]],
  ['系统管理', [['插件管理', '/twin/plugins'], ['数据字典', '/twin/dictionaries']]],
  ['可视化大屏', [['场景大屏', '/twin/scene-stage'], ['全线大屏', '/twin/scene-overview'], ['作业三屏', '/twin/scene-triple']]],
]
const adminPages = ['/twin/line-query',
  '/twin/scene-containers', '/twin/meta-models', '/twin/assembly-management', '/twin/plugins', '/twin/dictionaries']
const boards = ['/twin/scene-overview', '/twin/scene-triple']
const items = () => menu.flatMap(([, links]) => links)
const leaf = path => path.split('/').pop()

// 线路域页面把选中的线路透传进线路域菜单链接，其它菜单保持无参数。
const linePages = new Set(['/twin/line-query', '/twin/segment-layout', '/twin/mileage-calibration', '/twin/line-diagnostics'])
const expectedHref = (base, path, href) => {
  if (!linePages.has(path)) return href
  const url = new URL(href, base)
  if (!linePages.has(url.pathname)) return href
  url.searchParams.set('lineTagId', String(line.tagId))
  return url.pathname + url.search + url.hash
}

const readMenu = (page, clearCurrent = false) => page.evaluate(clear => {
  const menu = document.querySelector('#admin-menu')
  if (clear) menu.querySelectorAll('[aria-current]').forEach(node => node.removeAttribute('aria-current'))
  return [...menu.querySelectorAll(':scope > section')].map(group => ({
    title: group.querySelector('h2')?.textContent.trim(),
    links: [...group.querySelectorAll('a.admin-menu-link')].map(link => ({
      text: link.textContent.trim(), href: link.getAttribute('href'), current: link.getAttribute('aria-current') === 'page',
    })),
  }))
}, clearCurrent)

for (const path of [...adminPages, ...boards]) {
  test(`${path}：菜单分组、顺序、可访问名称与目的地址正确，当前项与线路参数单独成立 @packed @smoke @cross-page`,
    async ({ page }, testInfo) => {
      const base = (await runContext()).hosts.a.origin
      expect((await page.goto(base + path)).status()).toBe(200)
      const nav = page.getByRole('navigation', { name: '管理菜单' })
      await nav.waitFor()
      await settle(page)
      const groups = await readMenu(page)
      await record(testInfo, '菜单', { path, groups })
      expect(groups.map(group => group.title)).toEqual(menu.map(([title]) => title))
      expect(groups.flatMap(group => group.links.map(link => [link.text, link.href])))
        .toEqual(items().map(([text, href]) => [text, expectedHref(base, path, href)]))
      // 可访问名称与目的地址再按角色逐项核对；可视化大屏三项在新标签页打开。
      for (const [text, href] of items()) {
        await expect(nav.getByRole('link', { name: text, exact: true }), text).toHaveAttribute('href', expectedHref(base, path, href))
      }
      for (const [text] of menu.at(-1)[1]) {
        const link = nav.getByRole('link', { name: text, exact: true })
        await expect(link).toHaveAttribute('target', '_blank')
        await expect(link).toHaveAttribute('rel', 'noopener')
      }
      await expect(nav.getByRole('link', { name: '插件管理', exact: true })).not.toHaveAttribute('target', '_blank')
      expect(groups.flatMap(group => group.links.filter(link => link.current).map(link => link.href)))
        .toEqual([expectedHref(base, path, path)])
      const params = await nav.locator('a.admin-menu-link').evaluateAll(links =>
        links.map(link => new URL(link.href).searchParams.get('lineTagId')))
      expect(params).toEqual(items().map(([,href]) => new URL(expectedHref(base,path,href),base).searchParams.get('lineTagId')))
    })
}

test('390×844：抽屉能开合、链接可达，页面无横向溢出 @packed @smoke', async ({ page }, testInfo) => {
  const base = (await runContext()).hosts.a.origin
  const overflow = () => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  await page.setViewportSize({ width: 390, height: 844 })
  for (const [index, path] of [...adminPages, ...boards].entries()) {
    // 抽屉里点一个管理页链接，跟着它走到目的页。
    const destination = adminPages[(index + 1) % adminPages.length]
    const [text] = items().find(([, href]) => href === destination)
    await page.goto(base + path)
    const nav = page.getByRole('navigation', { name: '管理菜单' })
    const toggle = page.getByRole('button', { name: '页面导航' })
    await expect(toggle).toBeVisible()
    await expect(nav).toBeHidden()
    expect(await overflow(), path + ' 收起时').toBeLessThanOrEqual(0)
    await toggle.click()
    await expect(page.locator('body')).toHaveAttribute('data-menu-open')
    await expect(nav).toBeVisible()
    expect(await overflow(), path + ' 展开时').toBeLessThanOrEqual(0)
    await recordShot(testInfo, `narrow-${leaf(path)}`, await page.screenshot())
    await toggle.click()
    await expect(nav).toBeHidden()
    await toggle.click()
    await nav.getByRole('link', { name: text, exact: true }).click()
    await page.waitForURL(url => url.pathname === destination)
    // 跟随链接之后抽屉收起。
    await expect(nav).toBeHidden()
  }
})

test('去掉当前项后，各管理页的菜单导航与契约一致，菜单截图只留作诊断 @packed @cross-page', async ({ page }, testInfo) => {
  const base = (await runContext()).hosts.a.origin
  const sizes = []
  for (const path of adminPages) {
    await page.goto(base + path)
    await page.locator('#admin-menu').waitFor()
    await settle(page)
    await page.mouse.move(0, 0)
    const groups = await readMenu(page, true)
    const png = await page.locator('#admin-menu').screenshot()
    await recordShot(testInfo, `nav-${leaf(path)}`, png)
    // 判定只看导航契约：去掉当前项后，各页的分组、顺序、链接名称与目的地址仍等于约定清单，当前项一个不剩。
    expect(groups.map(group => [group.title, group.links.map(link => [link.text, link.href])]), path)
      .toEqual(menu.map(([title, links]) => [title, links.map(([text, href]) => [text, expectedHref(base, path, href)])]))
    expect(groups.flatMap(group => group.links.filter(link => link.current)), path).toEqual([])
    // PNG 的第 16 到 23 字节是宽和高：尺寸随截图留证，不参与判定。
    sizes.push({ path, width: png.readUInt32BE(16), height: png.readUInt32BE(20) })
  }
  await record(testInfo, '菜单截图', sizes)
})

test('插件管理与 Open Design 同尺寸对照，桌面三列、窄屏单列与抽屉可用 @packed @smoke', async ({ page, context }, testInfo) => {
  const draftPath = '/__e2e__/plugin-manager-prototype/'
  const draftDir = new URL('../../docs/explanation/design/plugin-manager-prototype/', import.meta.url)
  await context.route('**' + draftPath + '*', route => {
    const name = new URL(route.request().url()).pathname.split('/').at(-1)
    const types = { 'plugin-manager.html': 'text/html', 'plugin-manager.css': 'text/css' }
    if (!Object.hasOwn(types, name)) return route.abort()
    return route.fulfill({ path: fileURLToPath(new URL(name, draftDir)), contentType: types[name] + '; charset=utf-8' })
  })
  const draft = await context.newPage()
  const measure = (target, grid) => target.evaluate(selector => {
    const cards = document.querySelector(selector)
    return { width: innerWidth, height: innerHeight, overflow: document.documentElement.scrollWidth - innerWidth,
      columns: getComputedStyle(cards).gridTemplateColumns.split(' ').length,
      cardLeft: cards.firstElementChild.getBoundingClientRect().left }
  }, grid)
  const measurements = []
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    await Promise.all([page.setViewportSize(viewport), draft.setViewportSize(viewport)])
    await Promise.all([page.goto('/twin/plugins'), draft.goto(draftPath + 'plugin-manager.html')])
    const response = await page.request.get('/twin/api/plugins')
    const {data} = await response.json()
    const catalog = data.plugins.map(p => p.id).sort()
    expect(catalog).toEqual(expect.arrayContaining(['data-sources','device-simulator','device-gateway','device-linkage']))
    await expect(page.locator('.plugin-card')).toHaveCount(catalog.length)
    expect(await page.locator('.plugin-card').evaluateAll(cards => cards.map(c => c.dataset.plugin).sort())).toEqual(catalog)
    await expect(draft.locator('.card').first()).toBeVisible()
    await Promise.all([settle(page), settle(draft)])
    const [actual, prototype] = await Promise.all([measure(page, '.plugin-grid'), measure(draft, '.cards')])
    measurements.push({ actual, prototype })
    for (const metrics of [actual, prototype]) {
      expect(metrics.width).toBe(viewport.width)
      expect(metrics.height).toBe(viewport.height)
      expect(metrics.overflow).toBeLessThanOrEqual(0)
      expect(metrics.columns).toBe(viewport.width === 390 ? 1 : 3)
    }
    expect(Math.abs(actual.cardLeft - prototype.cardLeft)).toBeLessThanOrEqual(10)
    await recordShot(testInfo, `plugin-manager-open-design-${viewport.width}`, await draft.screenshot())
    await recordShot(testInfo, `plugin-manager-packed-${viewport.width}`, await page.screenshot())
  }
  const toggle = page.getByRole('button', { name: '页面导航' })
  await toggle.click()
  await draft.getByRole('button', { name: '打开导航' }).click()
  await expect(page.getByRole('navigation', { name: '管理菜单' })).toBeVisible()
  await expect(draft.getByRole('dialog', { name: '工作台导航' })).toBeVisible()
  expect((await measure(page, '.plugin-grid')).overflow).toBeLessThanOrEqual(0)
  expect((await measure(draft, '.cards')).overflow).toBeLessThanOrEqual(0)
  await recordShot(testInfo, 'plugin-manager-packed-drawer-390', await page.screenshot())
  await recordShot(testInfo, 'plugin-manager-open-design-drawer-390', await draft.screenshot())
  await record(testInfo, '插件管理布局', measurements)
})

test('启停资产即时刷新卡片、依赖和侧栏，保留 DSH Profile 配置 @packed @smoke', async ({ page }, testInfo) => {
  const host = (await runContext()).hosts.a
  const patch = join(host.profileDir, 'cordis.patch.yml')
  const before = await readFile(patch, 'utf8')
  const card = id => page.locator(`[data-plugin="${id}"]`)
  const status = id => card(id).locator('.plugin-badge')
  const nav = page.getByRole('navigation', { name: '管理菜单' })
  const assetsLink = nav.getByRole('link', { name: '模型管理', exact: true })
  await page.goto('/twin/plugins')
  await expect(status('assets')).toHaveText('运行中')
  await expect(status('seedthree-renderer')).toHaveText('运行中')
  await expect(status('legacy-bundle')).toHaveText('互斥不可用')
  await expect(card('plugin-manager').getByRole('button', { name: '停用 插件管理' })).toBeDisabled()
  await card('assets').getByText('服务、依赖与路由', { exact: true }).click()
  await expect(page).toHaveURL(/\/twin\/plugins$/)
  await expect(card('assets').getByRole('link', { name: '模型管理', exact: true })).toHaveAttribute('href', '/twin/models')
  await expect(card('assets')).toContainText('正式场景（进入等待依赖）')

  const prompt = page.waitForEvent('dialog')
  const disable = card('assets').getByRole('button', { name: '停用 资产与空间管理' }).click()
  const dialog = await prompt
  const confirmation = dialog.message()
  await dialog.accept()
  await disable
  const api = '/twin/api/plugins'
  const stages = []
  const inspect = async stage => {
    const response = await page.request.get(api)
    expect(response.ok()).toBe(true)
    const { data } = await response.json()
    const routes = await Promise.all(['/twin/models', '/twin/scene-containers'].map(async path =>
      [path, (await page.request.get(path)).status()]))
    const evidence = { stage, routes, assets: data.plugins.find(plugin => plugin.id === 'assets').status,
      formal: data.plugins.find(plugin => plugin.id === 'formal-scene').status, sameProfile: before === await readFile(patch, 'utf8') }
    stages.push(evidence)
    return evidence
  }
  try {
    expect(confirmation).toContain('正式场景（进入等待依赖）')
    await expect(status('assets')).toHaveText('已停用')
    await expect(status('formal-scene')).toHaveText('等待依赖')
    await expect(assetsLink).toHaveCount(0)
    await expect(card('assets').getByRole('link', { name: '模型管理', exact: true })).toHaveCount(0)
    const stopped = await inspect('停用')
    expect(stopped).toMatchObject({ sameProfile: true, assets: 'disabled', formal: 'pending' })
    expect(stopped.routes.map(([, code]) => code)).toEqual([404, 404])
    await expect(page).toHaveURL(/\/twin\/plugins$/)
    await recordShot(testInfo, 'plugin-manager-assets-disabled-1440', await page.screenshot())

    await card('formal-scene').getByRole('link', { name: '正式场景', exact: true }).click()
    const detail = page.locator('#plugin-detail-view')
    await expect(detail.locator('#plugin-detail-state')).toHaveText('等待依赖')
    await detail.getByRole('tab', { name: '调试与故障诊断' }).click()
    await expect(detail.locator('#plugin-diagnostic-missing')).toHaveText('tunnelSceneAssets')
    await detail.getByRole('link', { name: '返回插件列表' }).click()

    await page.setViewportSize({ width: 390, height: 844 })
    await page.getByRole('searchbox', { name: '搜索插件' }).fill('资产')
    await page.getByRole('combobox', { name: '筛选插件状态' }).selectOption('disabled')
    await expect(page.locator('.plugin-card')).toHaveCount(1)
    await page.getByRole('combobox', { name: '筛选插件状态' }).selectOption('')
    await card('assets').getByRole('link', { name: '资产与空间管理', exact: true }).click()
    await expect(detail.locator('#plugin-detail-state')).toHaveText('已停用')
    await expect(detail.locator('[data-node-id="consumer:formal-scene"]')).toHaveAttribute('data-status', 'pending')
    await detail.getByRole('tab', { name: '插件配置项' }).click()
    const profile = detail.getByRole('region', { name: '部署级 Profile 配置表' })
    await expect(profile.getByRole('row').filter({ hasText: 'dataDir' })).toContainText('字符串')
    await expect(profile.getByRole('columnheader', { name: '默认值' })).toBeVisible()
    await expect(detail.getByText('来源为停用前保留的 Profile 配置，当前未生效。')).toBeVisible()
    await expect(detail.getByText('插件已停用，业务配置面板不可用。', { exact: false })).toBeVisible()
    await detail.getByRole('button', { name: '一键启用' }).click()
    await expect(page).toHaveURL(/\/twin\/plugins\?plugin=assets&tab=config$/)
    await expect(detail.locator('#plugin-detail-state')).toHaveText('运行中')
    await expect(detail.getByText('当前未注册业务配置面板。')).toBeVisible()
    await detail.getByRole('tab', { name: '架构拓扑' }).click()
    await expect(detail.locator('[data-node-id="consumer:formal-scene"]')).toHaveAttribute('data-status', 'running')
    await detail.getByRole('link', { name: '返回插件列表' }).click()
    await expect(status('assets')).toHaveText('运行中')
    await page.getByRole('button', { name: '页面导航' }).click()
    await expect(assetsLink).toHaveAttribute('href', '/twin/models')
    const restored = await inspect('恢复')
    expect(restored).toMatchObject({ sameProfile: true, assets: 'running', formal: 'running' })
    expect(restored.routes.map(([, code]) => code)).toEqual([200, 200])
    await recordShot(testInfo, 'plugin-manager-assets-enabled-390', await page.screenshot())
  } finally {
    await record(testInfo, '插件启停与 Profile', stages)
    const { data } = await (await page.request.get(api)).json()
    if (data.plugins.some(plugin => plugin.id === 'assets' && plugin.status === 'disabled')) {
      expect((await page.request.post(`${api}/assets/enable`)).ok()).toBe(true)
    }
  }
})

test('插件详情恢复 URL，双图节点可交互并可在新标签页查看 @packed @smoke', async ({ page, context }, testInfo) => {
  await page.goto('/twin/plugins')
  const detail = page.locator('#plugin-detail-view')
  const card = id => page.locator(`.plugin-card[data-plugin="${id}"]`)
  await card('assets').getByRole('link', { name: '资产与空间管理', exact: true }).click()
  await expect(page).toHaveURL(/\/twin\/plugins\?plugin=assets&tab=topology$/)
  await expect(detail.locator('#plugin-detail-state')).toHaveText('运行中')

  const diagrams = []
  for (const [id, name, output] of [
    ['topology', '架构拓扑', 'consumer:formal-scene'],
    ['architecture', '功能架构图', 'api:api-meta'],
  ]) {
    const tab = detail.getByRole('tab', { name, exact: true })
    await tab.click()
    await expect(tab).toHaveAttribute('aria-selected', 'true')
    const panel = detail.getByRole('tabpanel', { name })
    const canvas = panel.getByRole('region', { name: `${name}画布` })
    const inspector = panel.getByRole('complementary', { name: '节点详情' })
    const hubId = id === 'topology' ? 'assets' : 'entry:register-management'
    const upstreamId = id === 'topology' ? 'dependency:webServer' : 'entry:apply'
    const inputId = id === 'topology' ? 'dependency:webServer' : 'entry:register-management'
    const hub = canvas.locator(`[data-node-id="${hubId}"]`)
    const upstream = canvas.locator(`[data-from="${upstreamId}"][data-to="${hubId}"]`)
    const downstream = canvas.locator(`[data-from="${hubId}"][data-to="${output}"]`)
    const input = canvas.locator(`[data-node-id="${inputId}"]`)
    await input.click()
    await expect(input).toHaveAttribute('aria-pressed', 'true')
    await expect(inspector.locator('.plugin-node-name')).toHaveText(id === 'topology' ? 'webServer' : '路由装配')
    await expect(inspector.locator('.plugin-node-downstream')).toHaveText(
      id === 'topology' ? '资产与空间管理' : '资产目录存储、业务实例存储、元模型 API')
    if (id === 'architecture') {
      // 专属图的下游对称性由单测核对结构，这里只核对节点选中与来源展示。
      await expect(inspector.locator('.plugin-node-source')).toHaveText('src/management/index.ts#registerManagement')
    } else {
      await expect(downstream).not.toHaveAttribute('data-connected', '')
    }
    await hub.focus()
    await hub.press('Enter')
    await expect(hub).toHaveAttribute('aria-pressed', 'true')
    await expect(inspector.locator('.plugin-node-upstream')).toContainText(id === 'topology' ? 'webServer' : '装配入口')
    if (id === 'architecture') await expect(downstream).toHaveAttribute('data-connected', '')
    await expect(upstream).toHaveCSS('stroke', 'rgb(23, 89, 167)')

    const [large] = await Promise.all([
      context.waitForEvent('page'), panel.getByRole('link', { name: '新标签页查看大图' }).click(),
    ])
    await expect(large).toHaveURL(`/twin/plugins?plugin=assets&tab=${id}&diagram=large`)
    await expect(large.locator('.plugin-graph-title')).toHaveText(name)
    await expect(large.getByRole('tablist')).toBeHidden()
    await large.locator(`[data-node-id="${inputId}"]`).click()
    await expect(large.locator('.plugin-node-name')).toHaveText(id === 'topology' ? 'webServer' : '路由装配')
    await expect(large.getByRole('link', { name: '返回插件详情' })).toHaveAttribute('href', `/twin/plugins?plugin=assets&tab=${id}`)
    diagrams.push({ tab: id, upstream: true, downstream: true, expanded: new URL(large.url()).search })
    await large.close()
  }
  await page.goBack()
  await expect(detail.getByRole('tab', { name: '架构拓扑' })).toHaveAttribute('aria-selected', 'true')
  await page.goForward()
  await expect(detail.getByRole('tab', { name: '功能架构图' })).toHaveAttribute('aria-selected', 'true')
  await page.reload()
  await expect(page).toHaveURL(/plugin=assets&tab=architecture$/)
  await expect(detail.getByRole('tab', { name: '功能架构图' })).toHaveAttribute('aria-selected', 'true')
  await detail.getByRole('tab', { name: '功能架构图' }).press('ArrowRight')
  await expect(page).toHaveURL(/plugin=assets&tab=config$/)
  await detail.getByRole('link', { name: '返回插件列表' }).click()
  await expect(page).toHaveURL(/\/twin\/plugins$/)

  for (const [id, name, status] of [
    ['dialogue-workbench', '会话能力工作台', '未装配'],
    ['legacy-bundle', '旧组合兼容', '互斥不可用'],
  ]) {
    await card(id).getByRole('link', { name, exact: true }).click()
    await expect(detail.getByRole('heading', { name, level: 1 })).toBeVisible()
    await expect(detail.locator('#plugin-detail-state')).toHaveText(status)
    await detail.getByRole('tab', { name: '插件配置项' }).click()
    await expect(detail.locator('#plugin-config-note')).toContainText(status)
    const enable = detail.getByRole('button', { name: '一键启用' })
    if (id === 'dialogue-workbench') await expect(enable).toBeEnabled()
    else await expect(enable).toBeDisabled()
    await detail.getByRole('link', { name: '返回插件列表' }).click()
  }
  await record(testInfo, '插件详情 URL 与图交互', { diagrams, history: '前进、后退、刷新与键盘切换均恢复正确 Tab' })
})

test('插件详情四 Tab 与 Open Design 同尺寸对照 @packed @smoke', async ({ page, context }, testInfo) => {
  const draftPath = '/__e2e__/plugin-detail-prototype/'
  const draftDir = new URL('../../docs/explanation/design/plugin-detail-prototype/', import.meta.url)
  await context.route('**' + draftPath + '*', route => {
    const name = new URL(route.request().url()).pathname.split('/').at(-1)
    const types = { 'plugin-detail.html': 'text/html', 'plugin-detail.css': 'text/css' }
    if (!Object.hasOwn(types, name)) return route.abort()
    return route.fulfill({ path: fileURLToPath(new URL(name, draftDir)), contentType: types[name] + '; charset=utf-8' })
  })
  const draft = await context.newPage()
  const measure = target => target.evaluate(() => {
    const tab = document.querySelector('[role="tab"][aria-selected="true"]')
    const panel = document.getElementById(tab.getAttribute('aria-controls'))
    const grid = panel.querySelector('.graph-grid, .plugin-graph-grid')
    const scroll = panel.querySelector('.canvas, .plugin-graph-canvas, .table-wrap, .plugin-table-scroll')
    const selected = grid?.querySelector('[aria-pressed="true"]')?.getBoundingClientRect()
    const frame = scroll?.getBoundingClientRect()
    const cards = panel.querySelectorAll(':scope > section')
    const columns = element => getComputedStyle(element).gridTemplateColumns.split(' ').length
    return { width: innerWidth, height: innerHeight, overflow: document.documentElement.scrollWidth - innerWidth,
      tabColumns: columns(tab.parentElement), graphColumns: grid ? columns(grid) : null,
      stackedCards: cards.length === 2 && cards[0].getBoundingClientRect().bottom < cards[1].getBoundingClientRect().top,
      scrollWidth: scroll?.scrollWidth, clientWidth: scroll?.clientWidth,
      selectedInFrame: selected && selected.x + selected.width / 2 >= frame.left && selected.x + selected.width / 2 <= frame.right
        && selected.y + selected.height / 2 >= frame.top && selected.y + selected.height / 2 <= frame.bottom,
      selectedColor: getComputedStyle(tab).backgroundColor, panelColor: getComputedStyle(cards[0] ?? panel).backgroundColor }
  })
  const measurements = []
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    await Promise.all([page.setViewportSize(viewport), draft.setViewportSize(viewport)])
    await Promise.all([page.goto('/twin/plugins?plugin=assets&tab=topology'), draft.goto(draftPath + 'plugin-detail.html')])
    await Promise.all([settle(page), settle(draft)])
    const narrow = viewport.width === 390
    for (const [id, name] of [
      ['topology', '架构拓扑'], ['architecture', '功能架构图'],
      ['config', '插件配置项'], ['diagnostics', '调试与故障诊断'],
    ]) {
      const graph = id === 'topology' || id === 'architecture'
      for (const target of [page, draft]) {
        const tab = target.getByRole('tab', { name, exact: true })
        await tab.click()
        await expect(tab).toHaveAttribute('aria-selected', 'true')
        await expect(target.getByRole('tabpanel', { name })).toBeVisible()
        await target.evaluate(() => scrollTo(0, 0))
        await target.mouse.move(0, 0)
      }
      const [actual, prototype] = await Promise.all([measure(page), measure(draft)])
      measurements.push({ viewport, tab: id, actual, prototype })
      for (const metrics of [actual, prototype]) {
        expect(metrics).toMatchObject({ ...viewport, tabColumns: narrow ? 2 : 4, overflow: 0,
          graphColumns: graph ? (narrow ? 1 : 2) : null, stackedCards: !graph })
        expect(metrics.panelColor).toBe('rgb(255, 255, 255)')
        expect(metrics.selectedColor).toBe('rgb(228, 239, 252)')
        if (narrow && graph) expect(metrics.scrollWidth).toBeGreaterThan(metrics.clientWidth)
      }
      if (graph) expect(actual.selectedInFrame).toBe(true)
      await recordShot(testInfo, `plugin-detail-open-design-${id}-${viewport.width}`, await draft.screenshot())
      await recordShot(testInfo, `plugin-detail-packed-${id}-${viewport.width}`, await page.screenshot())
    }
  }
  await record(testInfo, '插件详情同尺寸布局', measurements)
})

test('插件详情通过具名导出挂载配置，过滤、刷新及清空诊断 @packed @smoke', async ({ page }, testInfo) => {
  // A2 无业务提供方。保留已装实包的详情响应，只补示例扩展段及清空回执。
  const api = '/twin/api/plugins'
  const modulePath = '/twin/plugins/assets/e2e-config-panel.js'
  const timestamp = '2026-01-01T00:00:00Z'
  const makeEvent = (level, message) => ({ level, message, timestamp })
  let fixtureEvents = [makeEvent('debug', '调试样本'), makeEvent('info', '信息样本'), makeEvent('warn', '告警样本'), makeEvent('error', '故障样本')]
  let clearCalls = 0
  let failed = false
  const failure = '夹具模拟启动失败，请查看 DSH 日志。'
  const diagnostics = data => ({ ...data.diagnostics, canClear: !failed, events: fixtureEvents,
    ...(failed ? { status: 'failed', statusMessage: failure } : {}) })

  await page.route('**' + api, async route => {
    if (!failed) return route.continue()
    const response = await route.fetch()
    const payload = await response.json()
    const plugin = payload.data.plugins.find(row => row.id === 'dictionaries')
    Object.assign(plugin, { status: 'failed', statusMessage: failure })
    return route.fulfill({ response, json: payload })
  })
  await page.route('**' + api + '/dictionaries/detail', async route => {
    const response = await route.fetch()
    const payload = await response.json()
    const { data } = payload
    data.runtimeConfig.panelModuleUrl = modulePath
    data.runtimeConfig.values = { name: '示例配置' }
    data.runtimeConfig.profileValues.apiToken = '[已脱敏]'
    data.profileConfigSpecs.fields = [{ key: 'apiToken', description: '示例凭据字段' }]
    data.diagnostics = diagnostics(data)
    if (failed) Object.assign(data, { status: 'failed', statusMessage: failure })
    return route.fulfill({ response, json: payload })
  })
  await page.route('**' + api + '/dictionaries/diagnostics/clear', async route => {
    expect(route.request().method()).toBe('POST')
    clearCalls++
    fixtureEvents = []
    const response = await page.request.get(api + '/dictionaries/detail')
    const { data } = await response.json()
    return route.fulfill({ json: { code: 0, data: diagnostics(data) } })
  })
  await page.route('**' + modulePath, route => route.fulfill({
    contentType: 'text/javascript',
    body: `export function mountPluginConfigPanel(host, { pluginId, values, signal }) {
      const input = document.createElement('input')
      input.setAttribute('aria-label', '业务配置示例')
      input.value = values.name
      input.dataset.plugin = pluginId
      host.append(input)
      signal.addEventListener('abort', () => { input.dataset.aborted = 'true' }, { once: true })
      return () => { input.dataset.cleaned = 'true' }
    }`,
  }))

  await page.goto('/twin/plugins?plugin=dictionaries&tab=config')
  const detail = page.locator('#plugin-detail-view')
  const input = detail.getByRole('textbox', { name: '业务配置示例' })
  await expect(input).toHaveValue('示例配置')
  const profile = detail.locator('#plugin-profile-disclosure')
  await expect(profile).not.toHaveAttribute('open')
  await profile.locator('summary').click()
  await expect(profile.getByRole('row').filter({ hasText: 'apiToken' })).toContainText('[已脱敏]')
  await expect(input).toHaveAttribute('data-plugin', 'dictionaries')
  await input.fill('尚未保存的输入')
  const original = await input.elementHandle()
  const read = page.waitForResponse(response => response.url().endsWith('/dictionaries/detail'))
  await read
  await expect(input).toHaveValue('尚未保存的输入')
  await expect(profile).toHaveAttribute('open', '')
  expect(await original.evaluate(node => node.isConnected)).toBe(true)

  const diagnosticsTab = detail.getByRole('tab', { name: '调试与故障诊断' })
  await diagnosticsTab.click()
  expect(await original.evaluate(node => ({ mounted: node.isConnected, aborted: node.dataset.aborted, cleaned: node.dataset.cleaned })))
    .toEqual({ mounted: false, aborted: 'true', cleaned: 'true' })
  const level = detail.getByRole('combobox', { name: '级别' })
  const messages = detail.locator('#plugin-events li p')
  await expect(messages).toHaveText(['调试样本', '信息样本', '告警样本', '故障样本'])
  for (const [name, message] of [['调试', '调试样本'], ['信息', '信息样本'], ['告警', '告警样本'], ['故障', '故障样本']]) {
    await level.selectOption({ label: name })
    await expect(messages).toHaveText([message])
  }
  fixtureEvents = [...fixtureEvents, makeEvent('error', '手动刷新读到新故障')]
  await detail.getByRole('button', { name: '手动刷新' }).click()
  await expect(messages).toHaveText(['故障样本', '手动刷新读到新故障'])
  await expect(detail.getByText('诊断已刷新。')).toBeVisible()
  await detail.getByRole('button', { name: '清空' }).click()
  await expect(messages).toHaveCount(0)
  await expect(detail.getByText('调试事件已清空。')).toBeVisible()
  expect(clearCalls).toBe(1)

  failed = true
  await detail.getByRole('link', { name: '返回插件列表' }).click()
  const card = page.locator('.plugin-card[data-plugin="dictionaries"]')
  await expect(card.locator('.plugin-badge')).toHaveText('启动失败')
  // 启动失败时补第 5 格异常 KPI；点击在失败与等待依赖两个筛选间切换。
  const abnormal = page.locator('.plugin-stat-abnormal')
  const statusFilter = page.getByLabel('筛选插件状态')
  await expect(abnormal).toBeVisible()
  await expect(abnormal.locator('[data-stat="abnormal"]')).toHaveText('1')
  await abnormal.click()
  await expect(statusFilter).toHaveValue('failed')
  await expect(page.locator('.plugin-card')).toHaveCount(1)
  await expect(card).toBeVisible()
  await abnormal.click()
  await expect(statusFilter).toHaveValue('pending')
  await expect(page.locator('.plugin-card')).toHaveCount(0)
  await expect(page.locator('#plugin-empty')).toBeVisible()
  await statusFilter.selectOption('')
  await expect(card.locator('.plugin-badge')).toHaveText('启动失败')
  await card.getByRole('link', { name: '数据字典', exact: true }).click()
  await expect(detail.locator('#plugin-detail-state')).toHaveText('启动失败')
  await diagnosticsTab.click()
  await expect(detail.locator('#plugin-diagnostic-error')).toHaveText(failure)
  await expect(detail.getByRole('button', { name: '清空' })).toBeDisabled()
  await detail.getByRole('tab', { name: '插件配置项' }).click()
  await expect(input).toHaveCount(0)
  await expect(detail.getByRole('button', { name: '一键启用' })).toBeDisabled()
  await record(testInfo, '详情扩展槽夹具', { sameOrigin: true, retainedDraft: true, abortedAndCleaned: true, clearCalls,
    fixture: '在真实插件管理响应上补业务模块、事件和启动失败，清空回执由夹具返回' })
})
