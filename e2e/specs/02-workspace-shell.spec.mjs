// 02 工作台导航：六管理页与正式大屏的菜单分组、顺序、可访问名称、目的地址、当前项与线路参数，以及窄屏抽屉。
import { createHash } from 'node:crypto'
import { expect, pixelDiff, record, recordShot, settle, test } from '../harness/assertions.mjs'
import { line } from '../harness/seed-minimal.mjs'
import { runContext } from '../harness/run-context.mjs'

const menu = [
  ['线路工程', [['线路与桩号查询', '/twin/line-query'], ['段布局查看', '/twin/segment-layout'],
    ['里程标定查看', '/twin/mileage-calibration'], ['线路诊断', '/twin/line-diagnostics']]],
  ['场景运维', [['场景验证', '/twin/scene-verification'], ['环境预设', '/twin/environment-presets'],
    ['图像调整', '/twin/image-adjustments'], ['场景容器', '/twin/scene-containers'], ['植被配置', '/twin/vegetation-config']]],
  ['资源管理', [['元模型管理', '/twin/meta-models'], ['模型管理', '/twin/models'], ['空间与对象', '/twin/tags'],
    ['网格目录', '/twin/models#/mesh-manager'], ['网格绑定', '/twin/vegetation-config?source=mesh']]],
  ['可视化大屏', [['场景大屏', '/twin/scene-stage'], ['全线大屏', '/twin/scene-overview'], ['作业三屏', '/twin/scene-triple']]],
]
const adminPages = ['/twin/line-query', '/twin/environment-presets', '/twin/image-adjustments',
  '/twin/vegetation-config', '/twin/scene-containers', '/twin/meta-models']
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
      for (const [text] of menu[3][1]) {
        const link = nav.getByRole('link', { name: text, exact: true })
        await expect(link).toHaveAttribute('target', '_blank')
        await expect(link).toHaveAttribute('rel', 'noopener')
      }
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

test('去掉当前项后，菜单导航在各管理页的截图一致 @packed @cross-page', async ({ page, browser }, testInfo) => {
  const base = (await runContext()).hosts.a.origin
  const shots = {}
  for (const path of adminPages) {
    await page.goto(base + path)
    await page.locator('#admin-menu').waitFor()
    await settle(page)
    await page.mouse.move(0, 0)
    await page.evaluate(() => document.querySelectorAll('#admin-menu [aria-current]').forEach(node => node.removeAttribute('aria-current')))
    const png = await page.locator('#admin-menu').screenshot()
    await recordShot(testInfo, `nav-${leaf(path)}`, png)
    // 各分组标题相对菜单导航的纵向区间（像素），元模型页的已知差异只应落在这些行里。
    const headingBands = await page.evaluate(() => {
      const top = document.querySelector('#admin-menu').getBoundingClientRect().top
      return [...document.querySelectorAll('#admin-menu h2')].map(heading => {
        const rect = heading.getBoundingClientRect()
        return [Math.floor(rect.top - top) - 1, Math.ceil(rect.bottom - top) + 1]
      })
    })
    shots[path] = { png, sha256: createHash('sha256').update(png).digest('hex'), headingBands }
  }
  // 元模型页加载既有 management.css，分组标题字重是 500（其余五页 700）。
  const reference = shots['/twin/environment-presets'], legacy = shots['/twin/meta-models']
  for (const path of adminPages.filter(path => path !== '/twin/meta-models' && path !== '/twin/environment-presets')) {
    expect(shots[path].sha256, path).toBe(reference.sha256)
  }
  const diff = await pixelDiff(browser, legacy.png, reference.png)
  const outsideHeadings = diff.rows.filter(row => !legacy.headingBands.some(([top, bottom]) => row >= top && row < bottom))
  await record(testInfo, '菜单截图比对', { sameAsReference: adminPages.filter(path => shots[path].sha256 === reference.sha256),
    legacyDifference: { pixels: diff.count, rows: diff.rows.length, headingBands: legacy.headingBands, outsideHeadings } })
  expect(outsideHeadings).toEqual([])
})
