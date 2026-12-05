// 01 双包装配：必备产物、A 显式装配的路由矩阵与资源一致性、验证视口的正式标记、B 兼容入口、C 重复挂载守卫。
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { expect, record, test } from '../harness/assertions.mjs'
import { guardEntry, guardMessage } from '../harness/dsh-sandbox.mjs'
import { call, line } from '../harness/seed-minimal.mjs'
import { runContext } from '../harness/run-context.mjs'
import { listTarball, readTarEntry } from '../harness/tarball.mjs'

const terrainExtension = 'dist/web/terrain/viewport-extension.js'
const required = [
  'dist/web/environment/config-panel.js', 'dist/web/environment/container-panel.js',
  ...['vegetation', 'image-adjustments', 'viewport-interaction'].flatMap(id => ['config-panel', 'container-panel'].map(panel => `dist/web/${id}/${panel}.js`)),
  'dist/web/scene-viewport.js', 'dist/web/verification-viewport.js', terrainExtension, 'dist/web/vegetation-editor.js',
  'dist/workspace-shell.js', 'dist/domain-error.js', 'dist/legacy-bundle-plugin.js',
  'dist/formal-scene-contract.js', 'dist/line-snapshots-contract.js', 'dist/scene-types.js',
]
const forbidden = ['dist/web/config-panel.js', 'dist/web/config-panel.css', 'dist/web/viewport-extension.js', 'web/viewport-core.js', 'web/verification-viewport.js', 'web/scene-viewport.js']
const pages = [
  '/twin/admin', '/twin/monomer-overview', '/twin/mileage-calibration',
  '/twin/line-query', '/twin/segment-layout', '/twin/line-diagnostics',
  '/twin/environment-presets', '/twin/image-adjustments', '/twin/vegetation-config', '/twin/scene-containers',
  '/twin/meta-models', '/twin/models', '/twin/tags', '/twin/assembly-management', '/twin/scene-verification', '/twin/scene-stage',
  '/twin/scene-overview', '/twin/scene-triple', '/twin/dictionaries',
]
// 每个装配条目各取一条接口，证明各条目都已生效（渲染入口在资源比对里取）。
const apis = [
  '/twin/api/lines', `/twin/api/linear-spans?lineTagId=${line.tagId}`, '/twin/api/meta-models', '/twin/api/models',
  '/twin/api/spaces', '/twin/api/engineering-objects', '/twin/api/formal-scene?layout=layout-overview', '/twin/api/formal-scene/containers',
  '/twin/api/scene-verification/runs', '/twin/api/scene-stage', '/twin/api/environment-presets',
  '/twin/api/vegetation/admin', '/twin/api/image-adjustments', '/twin/api/dictionaries',
]
// 先确认正式视口带着这些标记，再断言验证视口一个也没有：标记写错时两边都是零，不会误判通过。
const markers = {
  正式地形首帧: /firstFrameTerrain/g,
  植被覆盖: /mountSeedthreeCover|seedthreePrimitive|vegetationEnabled/g,
  图像调整: /imageAdjustmentsError|DisplayBloomTransfer|UnrealBloom/g,
  正式就绪时序: /mountedCount|allReadyAt|interactiveAt|firstFrameMesh/g,
  'glTF 图元身份': /gltfPrimitive/g,
}
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const probe = (origin, paths) => Promise.all(paths.map(async path => {
  const response = await call(origin, path, { redirect: 'manual' })
  return { path, status: response.status, location: response.headers.get('location') }
}))
const table = rows => rows.map(row => [row.path, row.status])

let context, entries, served

test.beforeAll(async () => {
  context = await runContext()
  const lists = await Promise.all(['main', 'renderer'].map(name => listTarball(context.tarballs[name].path)))
  entries = Object.fromEntries(['main', 'renderer'].map((name, index) =>
    [name, lists[index].map(entry => entry.replace(/^package\//, ''))]))
  const manifest = JSON.parse((await readTarEntry(context.tarballs.renderer.path, 'package/package.json')).toString('utf8'))
  // A 下发的三项资源：验证视口、正式视口与渲染入口。
  served = await Promise.all([
    { name: '验证视口', path: '/twin/scene-verification/assets/scene-viewport.js', tarball: 'main', inTarball: 'package/dist/web/verification-viewport.js' },
    { name: '正式视口', path: '/twin/formal-scene/assets/scene-viewport.js', tarball: 'main', inTarball: 'package/dist/web/scene-viewport.js' },
    { name: '渲染入口', path: `/seedthree/${manifest.version}/renderer.js`, tarball: 'renderer', inTarball: 'package/dist/public/renderer.js' },
  ].map(async resource => ({ ...resource, response: await call(context.hosts.a.origin, resource.path),
    packed: await readTarEntry(context.tarballs[resource.tarball].path, resource.inTarball) })))
})

test('主包包含正式视口、验证视口与独立地形扩展等必备产物 @packed @smoke', async ({}, testInfo) => {
  const present = entries.main.filter(entry => required.includes(entry))
  await record(testInfo, '主包条目', { entries: entries.main.length, webFiles: entries.main.filter(entry => entry.startsWith('web/')).length,
    required: present, forbidden: entries.main.filter(entry => forbidden.includes(entry)) })
  expect(present.sort()).toEqual(required.toSorted())
  expect(entries.main.filter(entry => forbidden.includes(entry))).toEqual([])
})

test('A 显式装配通过页面与接口路由矩阵，/twin/admin 转到单体总览并兼容旧线路地址 @packed @smoke', async ({}, testInfo) => {
  const rows = await probe(context.hosts.a.origin, [...pages, ...apis])
  await record(testInfo, 'A 路由矩阵', rows)
  const redirects = new Set([
    '/twin/line-query', '/twin/segment-layout', '/twin/line-diagnostics',
    '/twin/vegetation-config', '/twin/environment-presets', '/twin/image-adjustments',
  ])
  expect(table(rows)).toEqual([['/twin/admin', 302], ...rows.slice(1).map(({ path }) => [path, redirects.has(path) ? 302 : 200])])
  expect(rows.find(row => row.path === '/twin/environment-presets').location).toBe('/twin/plugins?plugin=environment&tab=config')
  expect(rows.find(row => row.path === '/twin/image-adjustments').location).toBe('/twin/plugins?plugin=image-adjustments&tab=config')
  expect(rows.find(row => row.path === '/twin/vegetation-config').location).toBe('/twin/plugins?plugin=vegetation&tab=config')
  expect(rows.find(row => row.path === '/twin/line-query').location).toBe('/twin/monomer-overview')
  expect(rows.find(row => row.path === '/twin/segment-layout').location).toBe('/twin/monomer-overview')
  expect(rows.find(row => row.path === '/twin/line-diagnostics').location).toBe('/twin/mileage-calibration?tab=diagnostics')
  expect(new URL(rows[0].location, context.hosts.a.origin).pathname).toBe('/twin/monomer-overview')
})

test('A 下发的验证视口、正式视口与渲染入口同包内文件逐字节一致 @packed @smoke', async ({}, testInfo) => {
  const rows = served.map(resource => ({ name: resource.name, path: resource.path, status: resource.response.status,
    servedBytes: resource.response.bytes.length, packedBytes: resource.packed.length,
    servedSha256: sha256(resource.response.bytes), packedSha256: sha256(resource.packed) }))
  await record(testInfo, '资源比对', rows)
  for (const row of rows) {
    expect(row.status, row.path).toBe(200)
    expect(row.servedSha256, row.path).toBe(row.packedSha256)
  }
})

test('弯曲着色器仅进入地形扩展，验证视口不含正式实现标记且只引用 three @packed @smoke', async ({}, testInfo) => {
  const [verification, formal] = served.map(resource => resource.response.text)
  const extension = (await readTarEntry(context.tarballs.main.path, 'package/' + terrainExtension)).toString('utf8')
  const uniforms = ['terrainBendEnabled', 'terrainBendStart', 'terrainBendRadius', 'terrainFadeStart', 'terrainFadeEnd']
  const staticImports = /\b(?:import|export)\s*(?:[^;"'`()]*?\bfrom\s*)?["']([^"']+)["']/g
  const verificationImports = [...new Set([...verification.matchAll(staticImports)].map(match => match[1]))]
  const counts = Object.entries(markers).map(([marker, pattern]) =>
    ({ marker, formal: (formal.match(pattern) ?? []).length, verification: (verification.match(pattern) ?? []).length }))
  const shaders = uniforms.map(uniform => ({ uniform, extension: extension.includes('uniform float ' + uniform),
    formal: formal.includes(uniform), verification: verification.includes(uniform) }))
  await record(testInfo, '标记核对', { counts, shaders, verificationImports })
  for (const row of shaders) expect(row, row.uniform).toMatchObject({ extension: true, formal: false, verification: false })
  expect(formal).toContain('terrainModuleUrl')
  expect(formal).not.toContain('formalBendActive')
  expect(verification).not.toMatch(/terrain|\bimport\s*\(/i)
  for (const row of counts) expect(row.formal, row.marker).toBeGreaterThan(0)
  expect(counts.map(row => row.verification)).toEqual(counts.map(() => 0))
  expect(verificationImports).toEqual(['./three.module.min.js'])
})

test('B legacy-bundle：元模型页、装配管理与总览页 200，孪生单体页与线路接口 404 @packed', async ({}, testInfo) => {
  const lineDomain = ['/twin/admin', '/twin/monomer-overview', '/twin/line-query', '/twin/segment-layout', '/twin/mileage-calibration',
    '/twin/line-diagnostics', '/twin/api/lines', '/twin/api/linear-spans',
    '/twin/api/mileage-config', '/twin/monomer-overview/twin-monomer.css', '/twin/mileage-calibration/mileage-calibration.css']
  const compatible = ['/twin/meta-models', '/twin/assembly-management', '/twin/scene-overview']
  const [absent, present] = await Promise.all([probe(context.hosts.b.origin, lineDomain), probe(context.hosts.b.origin, compatible)])
  await record(testInfo, 'B 路由矩阵', [...absent, ...present])
  expect(table(absent)).toEqual(lineDomain.map(path => [path, 404]))
  expect(table(present)).toEqual(compatible.map(path => [path, 200]))
})

for (const order of ['core-first', 'assets-first']) {
  test(`C ${order}：重复挂载被守卫拒绝，冲突项未激活 @packed`, async ({}, testInfo) => {
    const host = context.hosts['c-' + order]
    const log = await readFile(host.log, 'utf8')
    // 冲突项是主插件入口：它独有的线路域不应生效，其余条目照常服务。
    const [absent, present] = await Promise.all([
      probe(host.origin, ['/twin/monomer-overview', '/twin/line-query', '/twin/api/lines']), probe(host.origin, ['/twin/meta-models', '/twin/scene-overview'])])
    await record(testInfo, '守卫核对', { log: log.split('\n').filter(text => text.includes(guardMessage) || text.includes('did not activate')),
      absent, present })
    expect(log).toContain(`${guardEntry}: Error: ${guardMessage}`)
    expect(log).toContain('dsh: warning: 1 entry did not activate')
    expect(table(absent)).toEqual([['/twin/monomer-overview', 404], ['/twin/line-query', 404], ['/twin/api/lines', 404]])
    expect(table(present)).toEqual([['/twin/meta-models', 200], ['/twin/scene-overview', 200]])
  })
}
