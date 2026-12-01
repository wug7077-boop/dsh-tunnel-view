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
  ['场景运维', [['场景验证', '/twin/scene-verification'], ['环境预设', '/twin/environment-presets'],
    ['图像调整', '/twin/image-adjustments'], ['场景容器', '/twin/scene-containers'], ['植被配置', '/twin/vegetation-config']]],
  ['资源管理', [['元模型管理', '/twin/meta-models'], ['模型管理', '/twin/models'], ['空间与对象', '/twin/tags'],
    ['装配管理', '/twin/assembly-management'], ['网格目录', '/twin/models#/mesh-manager'], ['网格绑定', '/twin/vegetation-config?source=mesh']]],
  ['系统管理', [['插件管理', '/twin/plugins'], ['数据字典', '/twin/dictionaries']]],
  ['可视化大屏', [['场景大屏', '/twin/scene-stage'], ['全线大屏', '/twin/scene-overview'], ['作业三屏', '/twin/scene-triple']]],
]
const adminPages = ['/twin/line-query', '/twin/environment-presets', '/twin/image-adjustments',
  '/twin/vegetation-config', '/twin/scene-containers', '/twin/meta-models', '/twin/assembly-management', '/twin/plugins', '/twin/dictionaries']
const boards = ['/twin/scene-overview', '/twin/scene-triple']
const items = () => menu.flatMap(([, links]) => links)
const leaf = path => path.split('/').pop()

// 线路域页面把选中的线路透传进每个菜单链接，其它页面不带线路参数。
const expectedHref = (base, path, href) => {
  if (path !== '/twin/line-query') return href
  const url = new URL(href, base)
  url.searchParams.set('lineTagId', String(line.tagId))
  return url.pathname + url.search + url.hash
}

const readMenu = page => page.evaluate(() => [...document.querySelectorAll('#admin-menu > section')].map(group => ({
  title: group.querySelector('h2')?.textContent.trim(),
  links: [...group.querySelectorAll('a.admin-menu-link')].map(link => ({ text: link.textContent.trim(), href: link.getAttribute('href'),
    current: link.getAttribute('aria-current') === 'page' })),
})))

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
      expect([...new Set(params)]).toEqual([path === '/twin/line-query' ? String(line.tagId) : null])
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
    // 合上抽屉只核对再点开关：植被配置页沿用自带模板与脚本，不响应 Escape，开关也不带 aria-expanded。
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
    await page.evaluate(() => document.querySelectorAll('#admin-menu [aria-current]').forEach(node => node.removeAttribute('aria-current')))
    const png = await page.locator('#admin-menu').screenshot()
    await recordShot(testInfo, `nav-${leaf(path)}`, png)
    const groups = await readMenu(page)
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
    await expect(page.locator('.plugin-card')).toHaveCount(13)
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
    await recordShot(testInfo, 'plugin-manager-assets-disabled-1440', await page.screenshot())

    await page.setViewportSize({ width: 390, height: 844 })
    await page.getByRole('searchbox', { name: '搜索插件' }).fill('资产')
    await page.getByRole('combobox', { name: '筛选插件状态' }).selectOption('disabled')
    await expect(page.locator('.plugin-card')).toHaveCount(1)
    await page.getByRole('combobox', { name: '筛选插件状态' }).selectOption('')
    await card('assets').getByRole('button', { name: '启用 资产与空间管理' }).click()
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
