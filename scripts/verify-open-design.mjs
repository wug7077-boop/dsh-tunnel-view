import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium } from 'playwright'

const [address, prototype, directory] = process.argv.slice(2)
assert.ok(address && prototype && directory, '请指定 DSH 地址、原型 HTML 地址及截图目录。')
await mkdir(directory, { recursive: true })
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE })
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
const reference = await browser.newPage({ viewport: { width: 1440, height: 900 } })
const errors = []
page.on('pageerror', error => errors.push(error.message))
const navigation = page.getByRole('navigation', { name: '管理菜单' })
const route = path => new URL('/twin/' + path, address).href
try {
  await reference.goto(prototype + '#/twin/admin')
  await reference.locator('#nav a').first().waitFor()
  await page.goto(route('admin'))
  await page.locator('#line:not([disabled])').waitFor()
  const layout = async (target, selector) => target.locator(selector).evaluate(sidebar => {
    const top = document.querySelector('.top')
    const button = document.querySelector('[data-variant="primary"], .primary')
    return [Math.round(sidebar.getBoundingClientRect().width), Math.round(top.getBoundingClientRect().height),
      getComputedStyle(document.body).backgroundColor, getComputedStyle(button).backgroundColor]
  })
  assert.deepEqual(await layout(page, '.admin-sidebar'), await layout(reference, '.shell aside'))
  assert.equal(await navigation.getByRole('link').count(), await reference.locator('#nav a').count())
  await page.locator('#line').selectOption('6035')
  await page.locator('#chainage').fill('K8+005')
  await page.locator('#search').click()
  await page.locator('#hits button').first().click()
  await page.locator('#detail:not([hidden])').waitFor()
  assert.ok(await page.locator('#hits-diagram .selected').isVisible())
  await reference.screenshot({ path: join(directory, '线路查询-原型.png') })
  await page.screenshot({ path: join(directory, '线路查询-实际.png') })
  for (const [title, path] of [['场景大屏', 'scene-stage'], ['全线大屏', 'scene-overview'], ['作业三屏', 'scene-triple']]) {
    const source = page.url()
    const pending = page.waitForEvent('popup')
    await navigation.getByRole('link', { name: title, exact: true }).click()
    const display = await pending
    await display.waitForURL(url => url.pathname === new URL(route(path)).pathname)
    assert.equal(page.url(), source)
    await display.close()
  }
  for (const [path, ready] of [
    ['segment-layout', '#layout-line:not([disabled])'],
    ['mileage-calibration', '#calibration-line:not([disabled])'],
    ['line-diagnostics', '#diagnostic-line:not([disabled])'],
    ['scene-verification', '#scene-run:not([disabled])'],
    ['environment-presets', '#env-detail:not([hidden])'],
    ['scene-containers', '#container-list input[type="radio"]'],
    ['meta-models', '#management-root .ant-table'],
    ['models', '#model-filters-heading'],
    ['tags', '#management-root .ant-table, #management-root h1'],
    ['models#/mesh-manager', '#mesh-model-select'],
  ]) {
    const response = await page.goto(route(path))
    assert.ok(!response || response.ok(), path)
    await page.locator(ready).first().waitFor()
    assert.equal(await page.locator('link[href$="/open-design.css"]').count(), 1)
    if (path === 'environment-presets' || path === 'scene-verification') {
      await reference.goto(prototype + '#/twin/' + path)
      await reference.locator(`#nav a[href='#/twin/${path}'][aria-current='page']`).waitFor()
      await reference.screenshot({ path: join(directory, path + '-原型.png') })
      await page.screenshot({ path: join(directory, path + '-实际.png') })
    }
  }
  await page.setViewportSize({ width: 390, height: 844 })
  const menu = page.getByRole('button', { name: '页面导航' })
  assert.equal(await navigation.isVisible(), false)
  await menu.click()
  assert.equal(await menu.getAttribute('aria-expanded'), 'true')
  await page.keyboard.press('Escape')
  assert.equal(await navigation.isVisible(), false)
  assert.deepEqual(errors, [])
  console.log('原型与正式页面的导航尺寸和配色、真实桩号查询、管理页面和大屏新标签页通过。')
} finally {
  await browser.close()
}
