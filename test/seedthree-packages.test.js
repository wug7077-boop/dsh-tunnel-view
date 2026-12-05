import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import rendererPlugin from '../packages/dsh-seedthree-renderer/dist/index.js'
import { request } from 'playwright'
import {
  LEGACY_MODULE_PATH,
  LEGACY_TEXTURE_PATH,
  LAYOUTS,
  PROFILE_IDS,
  loadArtifactDigests,
  sha256,
  validateManifest,
  verifyProfile,
} from '../scripts/verify/verify-seedthree-packages-lib.mjs'

const acceptedPreset = 'f88c3723-45f4-4362-9d74-28256779dbf4'

test('渲染入口按内容摘要返回 304，旧摘要获得当前模块', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  let route
  ctx.provide('webServer', { register(entry) { route = entry; return () => {} } })
  await ctx.plugin(rendererPlugin).await()
  assert.equal(route.auth, 'required')
  const url = 'http://localhost' + ctx.get('seedThreeRenderer').describe().moduleUrl
  const cold = await route.resource(new Request(url, { headers: { 'if-none-match': '"previous-build"' } }))
  assert.equal(cold.status, 200)
  assert.equal(cold.headers.get('cache-control'), 'private, no-cache')
  const etag = '"' + sha256(Buffer.from(await cold.arrayBuffer())) + '"'
  assert.equal(cold.headers.get('etag'), etag)
  const cached = await route.resource(new Request(url, { headers: { 'if-none-match': 'W/' + etag } }))
  assert.equal(cached.status, 304)
  assert.equal(cached.headers.get('etag'), etag)
  assert.equal(cached.body, null)
})

const renderer = version => ({
  apiMajor: 1,
  version,
  moduleUrl: `/seedthree/${version}/renderer.js`,
  textureRoot: `/seedthree/${version}/seedthree-assets/`,
})
const paths = version => ({
  legacyModule: LEGACY_MODULE_PATH,
  legacyTexture: LEGACY_TEXTURE_PATH,
  canonicalModule: `/seedthree/${version}/renderer.js`,
  canonicalTexture: `/seedthree/${version}/seedthree-assets/bark/red_maple_albedo.png`,
})

function matrix(origin) {
  const profiles = PROFILE_IDS.map((id, index) => {
    const baseUrl = origin.replace(':4300', `:${4300 + index}`)
    const profile = {
      id,
      baseUrl,
      loginUrlEnv: `ISSUE8_${id.toUpperCase().replaceAll('-', '_')}_LOGIN`,
      kind: id === 'old-host-renderer' ? 'static-host' : 'scene',
      hostVersion: id === 'old-host-renderer' ? '0.1.0' : '0.2.0',
      expected: { renderer: false, apiMajor: null, legacyMode: 'missing' },
    }
    if (id === 'host-only') profile.expected.paths = paths('1.0.0')
    if (id === 'old-host-renderer') {
      profile.expected = { renderer: true, apiMajor: 1, version: '1.0.0', packageName: 'dsh-seedthree-renderer', legacyMode: 'original', paths: paths('1.0.0') }
      profile.expected.paths.legacyModule = '/twin/formal-scene/assets/seedthree-viewport.js'
      profile.expected.paths.legacyTexture = '/twin/formal-scene/assets/seedthree-assets/bark/red_maple_albedo.png'
    }
    if (id === 'no-renderer') profile.fixture = { terrainFile: 'terrain.glb', acceptancePresetIds: [acceptedPreset] }
    if (id === 'package-a') {
      profile.expected = { renderer: true, apiMajor: 1, packageName: 'dsh-seedthree-renderer', version: '1.0.0', legacyMode: 'redirect' }
      profile.fixture = { terrainFile: 'terrain.glb', acceptancePresetIds: [acceptedPreset] }
    }
    if (id === 'package-b') {
      profile.expected = { renderer: true, apiMajor: 1, packageName: 'dsh-seedthree-renderer', version: '1.0.1', legacyMode: 'redirect' }
      profile.fixture = { terrainFile: 'terrain.glb', acceptancePresetIds: [acceptedPreset] }
    }
    if (id === 'api-major-mismatch') {
      profile.expected = { renderer: false, apiMajor: 2, legacyMode: 'missing' }
      profile.fixture = { terrainFile: 'terrain.glb', acceptancePresetIds: [acceptedPreset] }
    }
    if (id === 'disabled') {
      profile.expected = { renderer: true, apiMajor: 1, packageName: 'dsh-seedthree-renderer', version: '1.0.0', legacyMode: 'redirect' }
      profile.fixture = { terrainFile: 'terrain.glb', acceptancePresetIds: [] }
    }
    return profile
  })
  return { hostVersion: '0.2.0', profiles }
}

test('manifest requires distinct hosts, fixed package versions, fixtures, and the separated legacy baseline', () => {
  const data = matrix('http://127.0.0.1:4300')
  assert.equal(validateManifest(data).size, 7)
  assert.throws(() => validateManifest({ ...data, profiles: data.profiles.slice(1) }), /exactly/)
  assert.throws(() => validateManifest({ ...data, hostVersion: '0.2.2-rc.5' }), /0.2.0/)
  assert.throws(() => validateManifest({ ...data, profiles: data.profiles.map((p, i) => i === 2
    ? { ...p, baseUrl: data.profiles[0].baseUrl } : p) }), /independent DSH origin/)
  assert.throws(() => validateManifest({ ...data, profiles: data.profiles.map((p, i) => i === 4
    ? { ...p, expected: { ...p.expected, version: '1.0.0' } } : p) }), /different semver/)
  assert.throws(() => validateManifest({ ...data, profiles: data.profiles.map(p => p.id === 'host-only'
    ? { ...p, fixture: { terrainFile: 'forbidden.glb' } } : p) }), /host-only.fixture/)
})

test('HTTP verifier requires auth, checks both layouts, legacy redirects and real module/texture bytes', async () => {
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 1, 2, 3])
  const server = createServer((req, res) => {
    if (req.url === '/login') {
      res.writeHead(204, { 'set-cookie': 'issue8=ok; Path=/; HttpOnly; SameSite=Lax' }).end()
      return
    }
    if (req.headers.cookie !== 'issue8=ok') { res.writeHead(401).end(); return }
    if (req.url === '/twin/scene-overview' || req.url === '/twin/scene-triple') {
      res.writeHead(200, { 'content-type': 'text/html' }).end('<script type="module" src="/twin/formal-scene/formal-scene.js"></script>')
      return
    }
    if (req.url?.startsWith('/twin/api/formal-scene?layout=')) {
      const id = new URL(req.url, 'http://localhost').searchParams.get('layout')
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id, vegetationRenderer: renderer('1.0.0') }))
      return
    }
    if (req.url === LEGACY_MODULE_PATH) { res.writeHead(307, { location: renderer('1.0.0').moduleUrl }).end(); return }
    if (req.url === LEGACY_TEXTURE_PATH) {
      res.writeHead(307, { location: renderer('1.0.0').textureRoot + 'bark/red_maple_albedo.png' }).end(); return
    }
    if (req.url === renderer('1.0.0').moduleUrl) {
      res.writeHead(200, { 'content-type': 'application/javascript' }).end('export const renderer = true'); return
    }
    if (req.url === paths('1.0.0').canonicalTexture) {
      res.writeHead(200, { 'content-type': 'image/png' }).end(png); return
    }
    res.writeHead(404).end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = `http://127.0.0.1:${server.address().port}`
  const profile = {
    id: 'package-a', baseUrl: origin, loginUrlEnv: 'ISSUE8_LOGIN', kind: 'scene',
    expected: { renderer: true, apiMajor: 1, packageName: 'dsh-seedthree-renderer', version: '1.0.0', legacyMode: 'redirect' },
    fixture: { terrainFile: 'terrain.glb', acceptancePresetIds: [acceptedPreset] },
  }
  try {
    const report = await verifyProfile(profile, request, { ISSUE8_LOGIN: `${origin}/login` }, {
      archivePath: '/packages/renderer-1.0.0.tgz',
      archiveSha256: 'a'.repeat(64),
      members: {
        module: createHash('sha256').update('export const renderer = true').digest('hex'),
        texture: createHash('sha256').update(png).digest('hex'),
      },
    })
    assert.equal(report.success, true)
    assert.deepEqual(report.layouts.map(row => row.id), LAYOUTS.map(row => row.id))
    assert.ok(report.authentication.anonymous.every(row => row.status === 401 && row.ok))
    assert.equal(report.legacy['legacy-module'].status, 307)
    assert.equal(report.resources.length, 2)
    assert.equal(report.resources[1].ok, true)
    assert.equal(report.resources[0].sha256, report.resources[0].expectedSha256)
    assert.equal(report.resources[1].sha256, report.resources[1].expectedSha256)
    assert.ok(report.authentication.anonymous.some(row => row.label === 'canonical-module' && row.status === 401))
  } finally {
    server.closeAllConnections()
    server.close()
    await once(server, 'close')
  }
})

test('host-only profile verifies both protected formal entries and absent canonical/legacy resources', async () => {
  const server = createServer((req, res) => {
    if (req.url === '/login') {
      res.writeHead(204, { 'set-cookie': 'issue8=ok; Path=/; HttpOnly; SameSite=Lax' }).end()
      return
    }
    if (req.url?.startsWith('/seedthree/')) { res.writeHead(404).end(); return }
    if (req.headers.cookie !== 'issue8=ok') { res.writeHead(401).end(); return }
    if (req.url === '/twin/scene-overview' || req.url === '/twin/scene-triple') {
      res.writeHead(200, { 'content-type': 'text/html' }).end('<script type="module" src="/twin/formal-scene/formal-scene.js"></script>')
      return
    }
    if (req.url?.startsWith('/twin/api/formal-scene?layout=')) {
      const id = new URL(req.url, 'http://localhost').searchParams.get('layout')
      const count = id === 'layout-overview' ? 1 : 3
      const slots = Array.from({ length: count }, (_, index) => ({
        subject: null, geometries: [], id: `empty-${index}`,
      }))
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id, slots, vegetationRenderer: null }))
      return
    }
    res.writeHead(404).end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = `http://127.0.0.1:${server.address().port}`
  const profile = {
    id: 'host-only', baseUrl: origin, loginUrlEnv: 'ISSUE8_HOST_ONLY_LOGIN', kind: 'static-host',
    expected: { renderer: false, apiMajor: null, legacyMode: 'missing', paths: paths('1.0.0') },
  }
  try {
    const report = await verifyProfile(profile, request, { ISSUE8_HOST_ONLY_LOGIN: `${origin}/login` })
    assert.equal(report.success, true)
    assert.deepEqual(report.layouts.map(row => row.id), LAYOUTS.map(row => row.id))
    assert.ok(report.layouts.every(row => row.page.status === 200 && row.api.status === 200))
    assert.ok(report.authentication.anonymous.filter(row => row.label.startsWith('page:') || row.label.startsWith('api:'))
      .every(row => row.status === 401 && row.ok))
    assert.equal(report.canonical.module.status, 404)
    assert.equal(report.canonical.texture.status, 404)
    assert.equal(report.legacy['legacy-module'].status, 404)
    assert.equal(report.legacy['legacy-texture'].status, 404)
  } finally {
    server.closeAllConnections()
    server.close()
    await once(server, 'close')
  }
})

test('old integrated host keeps protected legacy bytes beside authenticated canonical renderer routes', async () => {
  const module = Buffer.from('export const oldRenderer = true')
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 1, 2])
  const canonicalModule = Buffer.from('export const renderer = true')
  const canonicalPng = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 4, 5, 6])
  const server = createServer((req, res) => {
    if (req.url === '/login') {
      res.writeHead(204, { 'set-cookie': 'issue8=ok; Path=/; HttpOnly; SameSite=Lax' }).end()
      return
    }
    if (req.headers.cookie !== 'issue8=ok') { res.writeHead(401).end(); return }
    if (req.url === LEGACY_MODULE_PATH) { res.writeHead(200, { 'content-type': 'application/javascript' }).end(module); return }
    if (req.url === LEGACY_TEXTURE_PATH) { res.writeHead(200, { 'content-type': 'image/png' }).end(png); return }
    if (req.url === paths('1.0.0').canonicalModule) { res.writeHead(200, { 'content-type': 'application/javascript' }).end(canonicalModule); return }
    if (req.url === paths('1.0.0').canonicalTexture) { res.writeHead(200, { 'content-type': 'image/png' }).end(canonicalPng); return }
    res.writeHead(404).end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = `http://127.0.0.1:${server.address().port}`
  const profile = {
    id: 'old-host-renderer', baseUrl: origin, loginUrlEnv: 'ISSUE8_OLD_LOGIN', kind: 'static-host',
    expected: { renderer: true, apiMajor: 1, packageName: 'dsh-seedthree-renderer', version: '1.0.0',
      legacyMode: 'original', paths: paths('1.0.0') },
  }
  try {
    const report = await verifyProfile(profile, request, { ISSUE8_OLD_LOGIN: `${origin}/login` }, {
      archivePath: '/packages/old-host.tgz', archiveSha256: 'b'.repeat(64),
      members: {
        module: createHash('sha256').update(module).digest('hex'),
        texture: createHash('sha256').update(png).digest('hex'),
      },
      canonicalArtifact: { archivePath: '/packages/renderer-a.tgz', archiveSha256: 'c'.repeat(64) },
      canonicalMembers: {
        module: createHash('sha256').update(canonicalModule).digest('hex'),
        texture: createHash('sha256').update(canonicalPng).digest('hex'),
      },
      canonicalPaths: {
        module: paths('1.0.0').canonicalModule,
        texture: paths('1.0.0').canonicalTexture,
      },
    })
    assert.equal(report.success, true)
    assert.deepEqual(Object.fromEntries(report.resources.map(row => [row.name, row.sha256])), {
      legacyModule: createHash('sha256').update(module).digest('hex'),
      legacyTexture: createHash('sha256').update(png).digest('hex'),
    })
    assert.equal(report.canonical.module.status, 200)
    assert.equal(report.canonical.texture.status, 200)
    assert.equal(report.canonical.module.sha256, report.canonical.module.expectedSha256)
    assert.equal(report.canonical.texture.sha256, report.canonical.texture.expectedSha256)
    assert.ok(report.authentication.anonymous.filter(row => row.label.startsWith('canonical'))
      .every(row => row.status === 401 && row.ok))
  } finally {
    server.closeAllConnections()
    server.close()
    await once(server, 'close')
  }
})

test('artifact input digest loader verifies archive pins and extracts renderer resource hashes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'issue8-artifact-test-'))
  try {
    const packageRoot = join(root, 'package')
    const publicRoot = join(packageRoot, 'dist/public/seedthree-assets/bark')
    await mkdir(publicRoot, { recursive: true })
    const modulePath = join(packageRoot, 'dist/public/renderer.js')
    const texturePath = join(publicRoot, 'red_maple_albedo.png')
    const module = Buffer.from('export const renderer = true')
    const texture = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 5])
    await writeFile(modulePath, module)
    await writeFile(texturePath, texture)
    const archive = join(root, 'renderer.tgz')
    execFileSync('tar', ['-czf', archive, '-C', root, 'package'])
    const archiveSha256 = sha256(await readFile(archive))
    const artifactsFile = join(root, 'artifacts.json')
    const artifact = { path: archive, name: 'dsh-seedthree-renderer', version: '1.0.0', sha256: archiveSha256 }
    await writeFile(artifactsFile, JSON.stringify({ fixedArtifacts: { rendererA: artifact } }))
    const profiles = [{ id: 'package-a', expected: { renderer: true, packageName: artifact.name, version: artifact.version } }]
    const digests = await loadArtifactDigests(artifactsFile, profiles)
    assert.equal(digests.get('package-a').archiveSha256, archiveSha256)
    assert.equal(digests.get('package-a').members.module, sha256(module))
    assert.equal(digests.get('package-a').members.texture, sha256(texture))

    await writeFile(artifactsFile, JSON.stringify({ fixedArtifacts: { rendererA: { ...artifact, sha256: '0'.repeat(64) } } }))
    await assert.rejects(loadArtifactDigests(artifactsFile, profiles), /Artifact SHA-256 mismatch/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('incompatible apiMajor package exposes its own authenticated canonical version while descriptor stays null', async () => {
  const module = Buffer.from('export const incompatible = true')
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 9])
  const mismatch = { module: '/seedthree/1.0.2/renderer.js', texture: '/seedthree/1.0.2/seedthree-assets/bark/red_maple_albedo.png' }
  const server = createServer((req, res) => {
    if (req.url === '/login') {
      res.writeHead(204, { 'set-cookie': 'issue8=ok; Path=/; HttpOnly; SameSite=Lax' }).end()
      return
    }
    if (req.url === mismatch.module || req.url === mismatch.texture) {
      if (req.headers.cookie !== 'issue8=ok') { res.writeHead(401).end(); return }
      if (req.url === mismatch.module) res.writeHead(200, { 'content-type': 'application/javascript' }).end(module)
      else res.writeHead(200, { 'content-type': 'image/png' }).end(png)
      return
    }
    if (req.headers.cookie !== 'issue8=ok') { res.writeHead(401).end(); return }
    if (req.url === '/twin/scene-overview' || req.url === '/twin/scene-triple') {
      res.writeHead(200, { 'content-type': 'text/html' }).end('<script type="module" src="/twin/formal-scene/formal-scene.js"></script>')
      return
    }
    if (req.url?.startsWith('/twin/api/formal-scene?layout=')) {
      const id = new URL(req.url, 'http://localhost').searchParams.get('layout')
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id, vegetationRenderer: null }))
      return
    }
    res.writeHead(404).end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = `http://127.0.0.1:${server.address().port}`
  const profile = {
    id: 'api-major-mismatch', baseUrl: origin, loginUrlEnv: 'ISSUE8_MISMATCH_LOGIN', kind: 'scene',
    expected: { renderer: false, apiMajor: 2, legacyMode: 'missing' },
  }
  try {
    const report = await verifyProfile(profile, request, { ISSUE8_MISMATCH_LOGIN: `${origin}/login` }, {
      archivePath: '/packages/mismatch.tgz', archiveSha256: 'd'.repeat(64),
      canonicalPaths: mismatch,
      canonicalMembers: {
        module: createHash('sha256').update(module).digest('hex'),
        texture: createHash('sha256').update(png).digest('hex'),
      },
    })
    assert.equal(report.success, true)
    assert.equal(report.renderer, null)
    assert.equal(report.layouts[0].api.renderer, null)
    assert.ok(report.authentication.anonymous.filter(row => row.label.startsWith('canonical'))
      .every(row => row.status === 401 && row.ok))
    assert.equal(report.canonical.module.path, mismatch.module)
    assert.equal(report.canonical.texture.path, mismatch.texture)
    assert.equal(report.canonical.module.sha256, report.canonical.module.expectedSha256)
    assert.equal(report.canonical.texture.sha256, report.canonical.texture.expectedSha256)
  } finally {
    server.closeAllConnections()
    server.close()
    await once(server, 'close')
  }
})
