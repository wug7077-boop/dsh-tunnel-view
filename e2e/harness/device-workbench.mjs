// UI-only writes use the installed source panels and workbench. The canonical
// prototypes are opened in an isolated browser context, separate from DSH.
import { expect, recordShot, record } from './assertions.mjs'

import { call, minimalGlb, must, readBindings, segments } from './seed-minimal.mjs'
export async function placeDevice(base, tagName, spaceId = segments[0].tagId) {
  const request = async (path, method = 'GET', body) =>
    must(await call(base, path, { method, body }), 200, path).body
  const meta = (await request('/twin/api/meta-models', 'POST', { name: tagName })).data
  const path = '/twin/api/meta-models/' + meta.id
  const bytes = minimalGlb()
  const version = (
    await request(path + '/versions/presign-upload', 'POST', {
      fileName: 'device.glb',
      fileSize: bytes.length,
    })
  ).data
  must(
    await call(base, version.uploadUrl, { method: 'PUT', type: 'model/gltf-binary', body: bytes }),
    204,
    '上传模型',
  )
  await request('/twin/api/meta-models/versions/' + version.versionId + '/confirm', 'POST')
  await request(path + '/versions/' + version.versionId + '/publish', 'POST')
  const { instanceId } = (await request(path + '/instances', 'POST', { tagName: tagName })).data
  await request('/twin/api/spaces/import', 'POST')
  const detail = (await request('/twin/api/engineering-objects/placement/' + instanceId)).data
  await request('/twin/api/spaces/placements/' + instanceId, 'PUT', {
    spaceId,
    expectRevision: detail.object.revision,
    anchor: { kind: 'world', position: [0, 0, 0], rotation: [0, 0, 0] },
  })
  const selection = await readBindings(base)
  await request('/twin/api/formal-scene/containers', 'POST', {
    id: 'scene-s0',
    spaceIds: [spaceId],
    expectRevision: selection.revision,
  })
  return { instanceId, metaId: meta.id }
}
export async function configureSources(page, base) {
  for (const [kind, id] of [
    ['simulator', 'sim'],
    ['gateway', 'gw'],
  ]) {
    await page.goto(base + '/twin/plugins?plugin=device-' + kind + '&tab=config')
    await page.getByLabel('源 ID', { exact: true }).fill(id)
    await page.getByLabel('源名称').fill(kind === 'simulator' ? '验收模拟源' : '验收网关')
    if (kind === 'gateway') {
      await page.getByLabel('网关 baseUrl').fill('https://gateway.invalid')
      await page.getByLabel('凭据引用 secretRef').fill('E2E_REF')
    } else {
      await page
        .getByLabel('设备种子 JSON')
        .fill(JSON.stringify([{ id: 'lane', profileKey: 'lane_indicator' }]))
      await page.getByLabel('回执延迟（毫秒）').fill('650')
    }
    await page.getByRole('button', { name: '保存数据源' }).click()
    await expect(page.getByText('已保存数据源 · r1')).toBeVisible()
    if (kind === 'simulator') {
      await page.getByLabel('注册物理设备 ID').fill('fan')
      await page.getByRole('button', { name: '注册模拟设备' }).click()
      await expect(page.getByText('fan · jet_fan · 在线')).toBeVisible()
    } else await expect(page.getByLabel('凭据引用 secretRef')).toHaveValue('')
    await page.getByRole('tab', { name: '调试与故障诊断' }).click()
    const diagnostics = page.getByRole('tabpanel', { name: '调试与故障诊断' })
    await diagnostics.getByRole('button', { name: '手动刷新' }).click()
    await expect(diagnostics.getByText('诊断已刷新。', { exact: true })).toBeVisible()
    await expect(
      diagnostics.getByText(kind === 'simulator' ? '模拟源配置变更' : '网关源配置变更').first(),
    ).toBeVisible()
    await page.locator('#plugin-diagnostic-clear').click()
    await expect(page.getByText('调试事件已清空。')).toBeVisible()
  }
}
export async function makeEndpoint(page, id, profile) {
  await page.getByRole('button', { name: '新建设备', exact: true }).click()
  const f = page.getByRole('form', { name: '新建设备' })
  await f.getByLabel('逻辑设备 ID').fill(id)
  await f.getByLabel('设备名称').fill(id)
  await f.getByLabel('设备档案').selectOption(profile)
  await f.getByRole('button', { name: '保存设备' }).click()
  await expect(f).toHaveCount(0)
  await page.getByRole('button', { name: '新建端点', exact: true }).click()
  const e = page.getByRole('form', { name: '新建端点' })
  await e.getByLabel('端点 ID').fill(id)
  await e.getByLabel('数据源实例').selectOption('sim')
  await e.getByLabel('物理设备 ID').fill(id)
  await e.getByRole('button', { name: '保存端点' }).click()
  await expect(e).toHaveCount(0)
  await page.getByRole('button', { name: '保存绑定', exact: true }).click()
  await expect(page.locator('.band .strap')).toContainText('模拟端点', { timeout: 15000 })
  await expect(page.locator('.points tbody')).toContainText(profile === 'jet_fan' ? 'rpm' : 'mode')
}
export async function commandFrom(page, action, rpm) {
  if (rpm) await page.getByLabel('目标 RPM').fill(String(rpm))
  const accepted = page.waitForResponse(
    (r) => r.url().endsWith('/api/device-runtime/commands') && r.request().method() === 'POST',
  )
  await page.getByRole('button', { name: action, exact: true }).click()
  const response = await accepted
  expect(response.status()).toBe(202)
  await expect(page.locator('.receipt')).toContainText('等待设备执行回执')
  await expect(page.locator('.receipt')).toContainText('执行成功 (executed)')
  return (await response.json()).data.commandId
}
async function dimensions(page) {
  return page.evaluate(() => ({
    viewport: innerWidth,
    document: document.documentElement.scrollWidth,
    h1: document.querySelector('h1')?.textContent,
    white: [...document.querySelectorAll('section,article,div')].some(
      (e) => getComputedStyle(e).backgroundColor === 'rgb(255, 255, 255)',
    ),
  }))
}
export async function compareScreens(browser, name, page, info) {
  const ref = await browser.newPage()
  const measurements = []
  try {
    for (const [width, height] of [
      [1440, 1000],
      [390, 844],
      [320, 844],
    ]) {
      await ref.setViewportSize({ width, height })
      await page.setViewportSize({ width, height })
      await ref.goto(
        new URL('../../docs/explanation/design/device-linkage-prototype/' + name + '.html', import.meta.url)
          .href,
      )
      if (name === 'device-linkage') {
        if (width < 840) {
          for (const target of [ref, page]) {
            await target.getByRole('button', { name: '联动台账', exact: true }).click()
            await expect(target.locator('#ledger')).toBeVisible()
            await target.getByRole('button', { name: '单台详情', exact: true }).click()
            await expect(target.locator('#workspace')).toBeVisible()
          }
        }
        const positions = async (p) =>
          p.evaluate(() => {
            const ledger = document.querySelector('#ledger'),
              detail = document.querySelector('#workspace')
            return {
              split:
                ledger.getBoundingClientRect().right <= detail.getBoundingClientRect().left + 1 &&
                ledger.offsetWidth > 0,
              color: getComputedStyle(document.querySelector('.band')).backgroundColor,
            }
          })
        expect(await positions(page)).toEqual(await positions(ref))
      }
      for (const [surface, target] of [
        ['prototype', ref],
        ['packed', page],
      ]) {
        const metrics = await dimensions(target)
        expect(metrics.document, name + ' ' + surface + ' ' + width).toBe(width)
        expect(metrics.white).toBe(true)
        measurements.push({ name, surface, width, height, ...metrics })
        const card =
          target === ref ? target.locator('.phys') : target.getByRole('region', { name: '物理实时状态' })
        if (name === 'assembly-status-card') {
          await card.scrollIntoViewIfNeeded()
          const manual =
            target === ref
              ? target.locator('.manual')
              : target.getByRole('region', { name: '业务状态', exact: true })
          const above = await manual.boundingBox()
          const below = await card.boundingBox()
          expect(below.y).toBeGreaterThanOrEqual(above.y + above.height - 1)
          expect(await card.evaluate((element) => getComputedStyle(element).backgroundColor)).toBe(
            'rgb(242, 247, 252)',
          )
        }
        if (name === 'device-linkage') {
          // Earlier controls can leave the real page scrolled far below its prototype.
          await target.evaluate(() => scrollTo({ top: 0, behavior: 'instant' }))
          await expect(target.locator('h1')).toBeInViewport()
        }
        await recordShot(info, name + '-' + surface + '-' + width, await target.screenshot())
      }
    }
    await record(info, name + '-prototype-comparison', measurements)
  } finally {
    await ref.close()
    await page.setViewportSize({ width: 1440, height: 1000 })
  }
}
export async function verifyCardPolling(page) {
  const matches = (r) => r.url().includes('/business-detail-contributions?businessId=')
  const samples = []
  const collect = (r) => {
    if (matches(r)) samples.push(Date.now())
  }
  page.on('response', collect)
  try {
    await expect.poll(() => samples.length, { timeout: 14000 }).toBeGreaterThanOrEqual(2)
    expect(samples[1] - samples[0]).toBeGreaterThan(4200)
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true })
      document.dispatchEvent(new Event('visibilitychange'))
    })
    const count = samples.length
    await new Promise((resolve) => setTimeout(resolve, 5700))
    expect(samples.length).toBe(count)
    const restored = page.waitForResponse(matches, { timeout: 3500 })
    await page.evaluate(() => {
      delete document.hidden
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await restored
  } finally {
    page.off('response', collect)
  }
}
