import assert from 'node:assert/strict'
import { chromium } from 'playwright'

const [origin, modelFile, scope = 'meta'] = process.argv.slice(2)
assert.ok(origin && modelFile, '请指定独立 DSH 实例和验收 GLB 文件。')
const base = new URL(origin)
assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(base.hostname))
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE })
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } })
page.on('pageerror', error => console.error(error.message))
const suffix = Date.now().toString(36)
const templateName = '验收元模型-' + suffix
const prefix = 'arch-' + suffix
const api = async (path, method = 'GET', data) => {
  const response = await page.request.fetch(new URL('/twin/api/' + path, base).href, { method, data })
  const body = await response.json()
  assert.equal(body.code, 0, response.status() + ' ' + body.message)
  return body.data
}
try {
  await page.goto(new URL('/twin/meta-models', base).href)
  await page.getByRole('button', { name: '新建元模型' }).click()
  const create = page.getByRole('dialog')
  await create.getByPlaceholder('元模型名称（如：摄像机）').fill(templateName)
  await create.getByPlaceholder('如：摄像机', { exact: true }).fill(prefix)
  await create.locator('input[type=file]').setInputFiles(modelFile)
  await create.getByRole('button', { name: /确\s*定/ }).click()
  const link = page.getByRole('link', { name: templateName, exact: true })
  await link.click()
  await page.getByRole('tab', { name: '实例管理' }).click()
  await page.getByRole('button', { name: /批量添加/ }).click()
  const batch = page.getByRole('dialog')
  await batch.locator('input[type=number]').fill('2')
  await batch.getByRole('button', { name: /确\s*定/ }).click()
  await page.getByText(prefix + '-2', { exact: true }).first().waitFor()
  const template = (await api('meta-models')).find(item => item.name === templateName)
  const detail = await api('meta-models/' + template.id)
  assert.ok(detail.currentVersion?.sha256)
  assert.equal(detail.instances.length, 2)
  assert.notEqual(detail.instances[0].id, detail.instances[1].id)
  assert.equal(detail.instances[0].modelId, detail.instances[1].modelId)
  const meshes = await api('models/' + detail.currentVersion.modelId + '/meshes')
  assert.ok(meshes.length > 0)
  await page.getByRole('tab', { name: '模块定义' }).click()
  await page.getByPlaceholder('如 lampHead（禁中文/空格）').fill('archBody')
  await page.getByPlaceholder('如 灯头').fill('拱圈主体')
  const pick = page.getByRole('combobox', { name: 'mesh 映射' })
  await pick.fill(String(meshes[0].id))
  await pick.press('Enter')
  await page.getByRole('button', { name: '创建模块' }).click()
  await page.getByRole('cell', { name: '拱圈主体', exact: true }).waitFor()
  await page.reload()
  await page.getByRole('tab', { name: '模块定义' }).click()
  await page.getByRole('cell', { name: '拱圈主体', exact: true }).waitFor()
  const modules = await api('meta-models/' + template.id + '/modules')
  assert.equal(modules[0].resourceVersionId, detail.currentVersion.id)
  assert.deepEqual(modules[0].meshPaths, [meshes[0].nodePath])
  console.log('元模型、真实 GLB 上传发布、模块保存和批量实例已通过浏览器验证')
  if (scope !== 'meta') {
    const name = '验收模型-' + suffix
    await page.goto(new URL('/twin/models', base).href)
    await page.getByRole('button', { name: '上传模型', exact: true }).click()
    const upload = page.getByRole('dialog')
    await upload.getByPlaceholder('例如：K12+200~K13+500 右线').fill(name)
    await upload.locator('input[type=file]').setInputFiles(modelFile)
    await upload.getByRole('button', { name: '开始上传' }).click()
    await upload.waitFor({ state: 'hidden' })
    const model = (await api('models')).find(item => item.name === name)
    assert.ok(model)
    await page.goto(new URL('/twin/models#/models/' + model.id, base).href)
    await page.getByRole('button', { name: '发布', exact: true }).click()
    await page.getByRole('button', { name: /确\s*认/, exact: true }).click()
    await page.getByRole('button', { name: /下\s*载/, exact: true }).waitFor()
    const published = await api('models/' + model.id)
    const version = published.currentVersion
    assert.equal(version.modelId, model.id)
    assert.notEqual(version.id, model.id)
    const metadata = await api('model-versions/' + version.id + '/metadata')
    assert.ok(metadata.meshCount > 0)
    assert.equal(metadata.boundingBox.size.length, 3)
    const transform = page.getByRole('spinbutton')
    await transform.fill('1.25')
    const saved = page.waitForResponse(response => response.url().endsWith('/transform') && response.request().method() === 'PUT')
    await page.getByRole('button', { name: /保\s*存/, exact: true }).click()
    const expected = { upAxis: 'y', forwardAxis: 'z', scale: 1.25, offset: [0, 0, 0] }
    assert.ok((await saved).ok())
    assert.deepEqual(await api('model-versions/' + version.id + '/transform'), expected)
    await page.getByRole('button', { name: 'Mesh 管理' }).click()
    await page.getByRole('heading', { name: '网格目录' }).waitFor()
    await page.getByRole('columnheader', { name: '模型内路径' }).waitFor()
    const resource = await api('model-versions/' + version.id + '/download-url')
    assert.ok((await page.request.get(new URL(resource.downloadUrl, base).href)).ok())
    console.log('普通模型上传、版本发布、坐标变换、网格目录和资源下载已通过浏览器验证')
    if (scope === 'spaces') {
      await page.goto(new URL('/twin/tags', base).href)
      await page.getByRole('button', { name: '导入已有隧道与线路' }).click()
      await page.getByRole('heading', { name: '田东隧道', exact: true }).waitFor()
      const tree = await api('spaces')
      assert.equal(tree.find(row => row.id === 2).kind, 'tunnel')
      assert.deepEqual(tree.filter(row => row.parentId === 2).map(row => row.id).sort(), [4983, 6035])
      for (const id of [4983, 6035]) assert.equal(tree.filter(row => row.parentId === id).length, 181)

      const right = await api('spaces/6035')
      const left = await api('spaces/4983')
      const first = detail.instances[0], second = detail.instances[1]
      const anchor = { kind: 'chainage', lineId: 6035, metres: 8005, lateral: 0, vertical: 0, heading: 0 }
      const a = await api('spaces/placements/' + first.id, 'PUT', { spaceId: 6830, expectRevision: first.revision, anchor })
      const b = await api('spaces/placements/' + second.id, 'PUT', {
        spaceId: 6830, expectRevision: second.revision, anchor: { ...anchor, lateral: 2 },
      })
      const c = await api('spaces/placements', 'POST', { name: '左线示范拱圈', spaceId: 6013, modelId: model.id,
        anchor: { ...anchor, lineId: 4983 } })
      assert.equal(right.children[0].id, 6830)
      assert.equal(left.children[0].id, 6013)
      assert.deepEqual(a.path.map(row => row.id), [2, 6035, 6830])
      assert.deepEqual(c.path.map(row => row.id), [2, 4983, 6013])
      assert.equal(a.positioning.position[0], -28.25)
      assert.equal(b.positioning.position[0], -30.25)
      assert.equal(c.positioning.position[0], 28.25)
      assert.equal(a.modelId, b.modelId)
      assert.notEqual(a.id, b.id)
      const conflict = await page.request.put(new URL('/twin/api/spaces/placements/' + a.id, base).href,
        { data: { spaceId: 6013, expectRevision: a.revision, anchor } })
      assert.equal(conflict.status(), 400)
      const deleteSegment = await page.request.delete(new URL('/twin/api/spaces/6830', base).href,
        { data: { expectRevision: tree.find(row => row.id === 6830).revision } })
      assert.equal(deleteSegment.status(), 409)

      await page.goto(new URL('/twin/tags#/tags?space=6830&view=placements', base).href)
      await page.getByRole('cell', { name: prefix + '-1', exact: true }).waitFor()
      await page.getByRole('cell', { name: prefix + '-2', exact: true }).waitFor()
      const aRow = page.getByRole('row').filter({ hasText: prefix + '-1' })
      await aRow.getByRole('button', { name: '调整归属与定位' }).click()
      const placementDialog = page.getByRole('dialog')
      await placementDialog.getByPlaceholder('K8+005 或 8005').fill('K8+000')
      await placementDialog.getByRole('button', { name: /确\s*定/ }).click()
      await placementDialog.waitFor({ state: 'hidden' })
      const updated = await api('spaces/placements/' + a.id)
      assert.equal(updated.anchor.metres, 8000)
      assert.equal(updated.positioning.segmentId, 6830)
      assert.ok(updated.positioning.candidateSegmentIds.length > 1)
      await page.reload()
      await aRow.getByRole('link', { name: /个网格/ }).click()
      await page.getByRole('button', { name: '核对实例定位' }).first().click()
      await page.getByText('已匹配实例资源版本', { exact: true }).waitFor()
      const stale = await api('spaces/placements/' + a.id + '?' + new URLSearchParams({
        versionId: String(version.id), meshPath: meshes[0].nodePath,
      }))
      assert.equal(stale.mesh.status, 'stale')
      await page.goto(new URL('/twin/tags#/tags?space=6013&view=placements', base).href)
      await page.getByRole('button', { name: '编辑空间' }).click()
      const spaceDialog = page.getByRole('dialog')
      await spaceDialog.getByPlaceholder('例如 0, 0, 0').fill('30, 105, -1305')
      await spaceDialog.getByRole('button', { name: '保存参考点' }).click()
      await spaceDialog.waitFor({ state: 'hidden' })
      const local = await api('spaces/placements/' + c.id, 'PUT', {
        spaceId: 6013, expectRevision: c.revision,
        anchor: { kind: 'space', spaceId: 6013, offset: [2, 1, 3], rotation: [0, 0, 0] },
      })
      assert.deepEqual(local.positioning.position, [32, 106, -1302])
      assert.equal((await api('spaces/6013')).referencePoint.offsetZ, -1305)
      console.log('单体隧道、两条线、同段多实例、交界桩号和版本网格核对已通过浏览器验证')
    }
  }
} catch (error) {
  console.error('验收页面', page.url(), (await page.locator('main').innerText().catch(() => '')).slice(0, 2500))
  throw error
} finally {
  await browser.close()
}
