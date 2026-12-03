import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium } from 'playwright'

const [address, prototype, directory] = process.argv.slice(2)
assert.ok(address && prototype && directory, '请指定 DSH 地址、原型 HTML 地址及截图目录。')
await mkdir(directory, { recursive: true })
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE, args: ['--no-proxy-server'] })
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
const reference = await browser.newPage({ viewport: { width: 1440, height: 900 } })
const errors = []
for (const target of [page, reference]) target.on('pageerror', error => errors.push(error.message))
const navigation = page.getByRole('navigation', { name: '管理菜单' })
const route = path => new URL('/twin/' + path, address).href
// 可单独传入容器原型，或在整套工作台对照中使用仓库内的容器原型。
async function compareContainers(source) {
  for (const target of [page, reference]) await target.setViewportSize({ width: 1440, height: 900 })
  await reference.goto(source)
  await page.goto(route('scene-containers'))
  await page.locator('#container-list button[aria-pressed="true"]').waitFor()
  assert.equal(await navigation.getByRole('link', { name: '图像调整', exact: true }).count(), 0)
  assert.equal(await navigation.getByRole('link').count(), await reference.locator('#admin-menu a').evaluateAll(links => links.filter(link => !link.getAttribute('href').includes('vegetation-config')).length))
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    for (const [target, label] of [[reference, 'prototype'], [page, 'live']]) {
      await target.setViewportSize({ width, height })
      const geometry = await target.evaluate(() => {
        const sidebar = document.querySelector('.admin-sidebar').getBoundingClientRect()
        const main = document.querySelector('main').getBoundingClientRect()
        return { overflow: document.documentElement.scrollWidth > innerWidth, overlap: sidebar.right > main.left && sidebar.bottom > main.top }
      })
      assert.deepEqual(geometry, { overflow: false, overlap: false }, label)
      await target.screenshot({ path: join(directory, `containers-${width}-${label}.png`) })
    }
  }
}

try {
  if (prototype.includes('vegetation-plugin-prototype')) {
    await reference.goto(prototype)
    await page.goto(route('plugins?plugin=vegetation&tab=config'))
    await page.locator('#fields input').first().waitFor()
    for (const [width, height] of [[1440, 1000], [390, 844]]) {
      for (const [name, liveSelector, draftSelector] of [
        ['预设库与 3D 预览', '#presetWorkspace', '#presets'],
        ['植被实例与容器 Mesh 绑定', '#meshWorkspace', '#bindings'],
      ]) {
        for (const [target, selector, label] of [[page, liveSelector, 'live'], [reference, draftSelector, 'prototype']]) {
          await target.setViewportSize({ width, height })
          await target.getByRole('button', { name }).click()
          const geometry = await target.locator(selector).evaluate(el => {
            const [left, right] = [...el.children].map(child => child.getBoundingClientRect())
            const controls = [...el.querySelectorAll('input,select,button,summary,a[href],textarea')].filter(node =>
              node.checkVisibility() && !node.closest('details:not([open]) > :not(summary)'))
            const overlaps = controls.flatMap((node, i) => controls.slice(i + 1).filter(other =>
              !node.contains(other) && !other.contains(node) && [...node.getClientRects()].some(a =>
                [...other.getClientRects()].some(b => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 &&
                  Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1))).map(other => [node.id || node.textContent, other.id || other.textContent]))
            return { overlaps, width: innerWidth, scrollWidth: document.documentElement.scrollWidth,
              stacked: right.top >= left.bottom, overlap: left.right > right.left && left.bottom > right.top }
          })
          if (target === page && selector === '#presetWorkspace') {
            assert.equal(await target.locator('#config header').evaluate(node => getComputedStyle(node).display), 'flex')
            if (width === 390) assert.equal(await target.locator('#copy').evaluate(node => getComputedStyle(node).minHeight), '44px')
          }
          assert.ok(geometry.scrollWidth <= width, JSON.stringify(geometry))
          assert.deepEqual(geometry.overlaps, [])
          assert.equal(geometry.overlap, false)
          assert.equal(geometry.stacked, width === 390)
          console.log(name, label, JSON.stringify(geometry))
          await target.screenshot({ path: join(directory, name + '-' + width + '-' + label + '.png') })
        }
      }
    }
    await page.goto(route('scene-containers?container=scene-s2'))
    await page.getByRole('button', { name: '植被', exact: true }).click()
    for (const [width, height] of [[1440, 1000], [390, 844]]) {
      for (const [target, selector, label] of [[page, '.vegetation-slot', 'live'], [reference, '.slot', 'prototype']]) {
        await target.setViewportSize({ width, height })
        const slot = target.locator(selector)
        await slot.scrollIntoViewIfNeeded()
        const result = await slot.evaluate(el => {
          const boxes = [...el.querySelectorAll('.slot-fields > *')].map(node => node.getBoundingClientRect())
          return { width: innerWidth, scrollWidth: document.documentElement.scrollWidth,
            overlap: boxes.some((a, i) => boxes.slice(i + 1).some(b =>
              a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top)) }
        })
        assert.ok(result.scrollWidth <= width)
        assert.equal(result.overlap, false)
        console.log('容器植被插槽', label, JSON.stringify(result))
        await target.screenshot({ path: join(directory, 'slot-' + width + '-' + label + '.png') })
      }
    }
    assert.deepEqual(errors, [])
  } else if (prototype.includes('scene-containers-prototype')) {
    await compareContainers(prototype)
    assert.deepEqual(errors, [])
    console.log('容器原型与正式页面桌面及窄屏对照通过。')
  } else {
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
    const destinations = await navigation.getByRole('link').evaluateAll(links => links.map(link => link.pathname + link.hash.split('?')[0]))
    const original = await reference.locator('#nav a').evaluateAll(links => links.map(link => link.hash.slice(1)))
    assert.ok(!destinations.includes('/twin/environment-presets'))
    assert.ok(!destinations.includes('/twin/image-adjustments'))
    const migrated = { '/twin/admin': '/twin/line-query', '/twin/mesh-manager': '/twin/models#/mesh-manager' }
    const retired = new Set(['/twin/environment-presets', '/twin/image-adjustments', '/twin/vegetation-config', '/twin/vegetation-config?source=mesh'])
    for (const path of original.filter(path => !retired.has(path))) assert.ok(destinations.includes(migrated[path] ?? path), path)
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
      ['plugins?plugin=environment&tab=config', '#env-detail:not([hidden])'],
      ['scene-containers', '#container-list button[aria-pressed="true"]'],
      ['meta-models', '#management-root .ant-table'],
      ['models', '#model-filters-heading'],
      ['tags', '#management-root .ant-table, #management-root h1'],
      ['models#/mesh-manager', '#mesh-model-select'],
    ]) {
      const response = await page.goto(route(path))
      assert.ok(!response || response.ok(), path)
      await page.locator(ready).first().waitFor()
      assert.equal(await page.locator('link[href$="/open-design.css"]').count(), 1)
      if (path.startsWith('plugins?plugin=environment')) {
        await page.screenshot({ path: join(directory, '环境实例配置-实际.png') })
      }
      if (path === 'scene-verification') {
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
    await compareContainers(new URL('../../docs/explanation/design/scene-containers-prototype/index.html', import.meta.url).href)
    assert.deepEqual(errors, [])
    console.log('原型与正式页面的导航尺寸和配色、真实桩号查询、管理页面和大屏新标签页通过。')
  }
} finally {
  await browser.close()
}
