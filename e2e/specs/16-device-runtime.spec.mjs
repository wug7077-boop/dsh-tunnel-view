// Exercise the installed plugins and real board. The GLB deliberately has only one
// mesh so pixel evidence exercises the lane indicator's material fallback.
import { expect, test, recordShot, pixelDiff } from '../harness/assertions.mjs'
import { openBoard, markCanvases } from '../harness/boards.mjs'
import { runContext } from '../harness/run-context.mjs'
import { call, minimalGlb, must, readBindings, segments } from '../harness/seed-minimal.mjs'

test('正式大屏热绑定设备、经 SSE 切色并在原画布降级 @packed @smoke @webgl', async ({ page, browser }, info) => {
  const base = runContext().hosts.a.origin, api = '/twin/api/device-runtime'
  const request = async (path, method = 'GET', body) => must(await call(base, path, { method, body }), path === api + '/commands' ? 202 : 200, path).body
  for (const plugin of ['device-linkage', 'device-gateway', 'device-simulator']) await request('/twin/api/plugins/' + plugin + '/enable', 'POST')
  const meta = (await request('/twin/api/meta-models', 'POST', { name: 'E2E 实时车道指示器' })).data
  const path = '/twin/api/meta-models/' + meta.id
  const bytes = minimalGlb()
  const version = (await request(path + '/versions/presign-upload', 'POST', { fileName: 'lane.glb', fileSize: bytes.length })).data
  must(await call(base, version.uploadUrl, { method: 'PUT', type: 'model/gltf-binary', body: bytes }), 204, '上传模型')
  await request('/twin/api/meta-models/versions/' + version.versionId + '/confirm', 'POST')
  await request(path + '/versions/' + version.versionId + '/publish', 'POST')
  const { instanceId } = (await request(path + '/instances', 'POST', { tagName: 'E2E Lane' })).data
  await request('/twin/api/spaces/import', 'POST')
  const spaceId = segments[0].tagId
  const detail = (await request('/twin/api/engineering-objects/placement/' + instanceId)).data
  await request('/twin/api/spaces/placements/' + instanceId, 'PUT', { spaceId, expectRevision: detail.object.revision,
    anchor: { kind: 'world', position: [0, 0, 0], rotation: [0, 0, 0] } })
  const selection = await readBindings(base)
  await request('/twin/api/formal-scene/containers', 'POST', {
    id: 'scene-s0', spaceIds: [spaceId], expectRevision: selection.revision,
  })
  await request('/twin/api/device-simulator/sources', 'PUT', { id: 'sim', name: '验收设备', enabled: true, expectRevision: 0,
    scenario: { devices: [{ id: 'lane', profileKey: 'lane_indicator' }, { id: 'fan', profileKey: 'jet_fan' }] } })
  for (const [id, profileKey] of [['lane', 'lane_indicator'], ['fan', 'jet_fan']]) {
    await request(api + '/devices', 'PUT', { id, name: id, profileKey, enabled: true, expectRevision: 0 })
    await request(api + '/endpoints', 'PUT', { id, deviceId: id, driverKind: 'simulator', sourceInstanceId: 'sim', externalDeviceKey: id, expectRevision: 0 })
  }
  const binding = { id: 'bound', businessId: String(instanceId), expectedPlacementId: instanceId, expectedTypeKey: 'meta-model:' + meta.id, enabled: true }
  async function command(action, rpm) {
    const { states: [row] } = (await request(api + '/snapshot?view=detail&bindingId=bound')).data
    const { queryUrl } = (await request(api + '/commands', 'POST', { bindingId: 'bound', clientRequestId: action, fingerprint: row.fingerprint, action, rpm })).data
    await expect.poll(async () => (await request(queryUrl)).data.status).toBe('executed')
  }
  await openBoard(page, '/twin/scene-overview')
  const canvas = page.locator('.formal-part canvas')
  await expect(page.locator('.formal-part')).toHaveAttribute('data-phase', 'settled')
  await markCanvases(page)
  await request(api + '/bindings', 'PUT', { ...binding, deviceId: 'lane', activeEndpointId: 'lane', expectRevision: 0 })
  for (const [action, channel] of [['green_arrow', 1], ['red_cross', 0]]) {
    await command(action)
    await expect.poll(async () => {
      const png = await canvas.screenshot()
      return page.evaluate(async ({ b64, channel }) => {
        const img = new Image()
        img.src = 'data:image/png;base64,' + b64
        await img.decode()
        const ctx = new OffscreenCanvas(img.width, img.height).getContext('2d')
        ctx.drawImage(img, 0, 0)
        const { data } = ctx.getImageData(0, 0, img.width, img.height)
        let colored = 0
        for (let i = 0; i < data.length; i += 4) {
          if (data[i + channel] > 100 && data[i + channel] > 1.5 * Math.max(data[i + 1 - channel], data[i + 2])) colored++
        }
        return colored
      }, { b64: png.toString('base64'), channel })
    }, { timeout: 30000 }).toBeGreaterThan(500)
    await recordShot(info, action, await canvas.screenshot())
  }
  await request(api + '/bindings', 'PUT', { ...binding, deviceId: 'fan', activeEndpointId: 'fan', expectRevision: 1,
    roleOverrides: { rotor: { pivot: [0, 0, 0], axis: [0, 0, 1] } } })
  await command('reverse', 36)
  const difference = async () => {
    const first = await canvas.screenshot()
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    return (await pixelDiff(browser, first, await canvas.screenshot())).count
  }
  await expect.poll(difference, { timeout: 30000 }).toBeGreaterThan(500)
  await recordShot(info, 'running-reverse', await canvas.screenshot())
  await command('stop')
  await expect.poll(difference).toBe(0)
  const installed = (await request('/twin/api/plugins')).data.plugins.find(row => row.id === 'device-linkage')
  const impacts = new URLSearchParams(installed.impacts.map(({ id, kind }) => ['impact', id + ':' + kind]))
  const layout = page.waitForResponse(res => res.url().includes('/twin/api/formal-scene?layout='))
  await request('/twin/api/plugins/device-linkage/disable?' + impacts, 'POST')
  const fresh = await (await layout).json()
  expect(fresh.contributors.map(row => row.key)).not.toContain('device-linkage')
  await expect(canvas).toHaveAttribute('data-e2e-kept', 'yes')
})
