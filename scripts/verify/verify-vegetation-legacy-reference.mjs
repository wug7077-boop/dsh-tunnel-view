import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdtemp, readFile, writeFile, mkdir, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { build } from 'esbuild'
import { chromium } from 'playwright'

const { values } = parseArgs({ options: {
  legacy: { type: 'string' }, glb: { type: 'string' }, inputs: { type: 'string' },
  output: { type: 'string' }, only: { type: 'string' }, poses: { type: 'string' }, preflight: { type: 'boolean' },
  timeout: { type: 'string', default: '180000' }, help: { type: 'boolean' },
} })
if (values.help) {
  console.log('node scripts/verify/verify-vegetation-legacy-reference.mjs --legacy OLD_CHECKOUT --glb MODEL_9779.glb --inputs reference-inputs.json [--preflight] [--only redMaple,far-balanced] [--poses CASE_TO_EYE_TARGET_FOV.json] [--output EVIDENCE_DIR]')
  process.exit()
}
for (const key of ['legacy', 'glb', 'inputs']) assert.ok(values[key], 'Missing --' + key)
const legacy = resolve(values.legacy)
const upstream = 'febf821b4fd16f0f3168cd770b911662d2f5b6cc'
const git = (...args) => execFileSync('git', ['-C', legacy, ...args], { encoding: 'utf8' }).trim()
assert.equal(git('rev-parse', 'HEAD'), upstream)
git('diff', '--quiet', 'HEAD', '--', 'frontend', 'vendor/seedthree', 'dsh-plugin/src', 'tsconfig.json')
const bytes = await readFile(values.inputs)
const fixture = JSON.parse(bytes)
const sha = data => createHash('sha256').update(data).digest('hex')
const glbHash = createHash('sha256')
for await (const chunk of createReadStream(values.glb)) glbHash.update(chunk)
assert.equal(glbHash.digest('hex'), fixture.sha256)
assert.equal(fixture.sha256, '9aea5b9c9662000f4dbf7a546dcd0f85f6f88978a7c04c71a26e180f5c90ef67')
const { modelId, versionId, binding, target, offsets, size, environment, presetId } = fixture
const poses = values.poses ? JSON.parse(await readFile(values.poses, 'utf8')) : {}
for (const [id, pose] of Object.entries(poses)) {
  assert.ok(fixture.cases.some(item => item.id === id), 'Unknown pose ' + id)
  for (const vector of [pose.eye, pose.target]) assert.ok(Array.isArray(vector) && vector.length === 3 && vector.every(Number.isFinite))
  assert.ok(Number.isFinite(pose.fov) && pose.fov > 0 && pose.fov < 180)
}
assert.deepEqual([modelId, versionId, binding.meshNodeId, binding.gltfNodeIndex, binding.gltfMeshIndex, binding.primitiveIndex], [1, 9779, 1718569, 71, 61, 1])
const cases = fixture.cases.filter(row => row.kind !== 'failure' && (!values.only || values.only.split(',').includes(row.id)))
if (values.only) assert.deepEqual(cases.map(r => r.id).sort(), values.only.split(',').sort())
assert.ok(cases.length && cases.every(row => /^[a-zA-Z0-9-]+$/.test(row.id)))
const dir = values.output ? resolve(values.output) : await mkdtemp(join(tmpdir(), 'veg11-legacy-reference-'))
await mkdir(dir, { recursive: true })
console.log(dir)
const report = { upstream, glbSha256: fixture.sha256, inputsSha256: sha(bytes), modelId, versionId,
  binding, presetId, target, offsets, poses, size, environment, preflight: Boolean(values.preflight), cases: [] }
await writeFile(join(dir, 'reference-inputs.json'), bytes)
const save = () => writeFile(join(dir, 'legacy.json'), JSON.stringify(report, null, 2))

// Route singleton libraries through the package pins used by the old DSH plugin.
// The R3F root owns its canvas directly, so there is no test ReactDOM host.
const modules = join(legacy, 'dsh-plugin/node_modules')
const sourceRoot = join(legacy, 'frontend/src')
const bundle = await build({
  absWorkingDir: legacy,
  entryPoints: [fileURLToPath(new URL('../fixtures/vegetation-legacy-reference.jsx', import.meta.url))],
  bundle: true, write: false, minify: true, format: 'esm', platform: 'browser', target: 'chrome110',
  jsx: 'automatic', tsconfig: join(legacy, 'tsconfig.json'), metafile: true,
  define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env.VITE_API_BASE': '"/api"', 'import.meta.env.DEV': 'false', 'import.meta.env': '{}' },
  alias: { legacy: sourceRoot, '@shared': join(sourceRoot, 'shared'), '@': sourceRoot },
  nodePaths: [modules, join(legacy, 'node_modules')],
  plugins: [{ name: 'legacy-renderer-package-pins', setup(api) {
    api.onResolve({ filter: /^(?:three|react|@react-three\/fiber|@tanstack\/react-query)(?:\/|$)/ }, args => {
      if (args.pluginData?.pinned) return
      return api.resolve(args.path, { kind: args.kind, resolveDir: join(legacy, 'dsh-plugin'), pluginData: { pinned: true } })
    })
  } }],
})
report.bundleSha256 = sha(bundle.outputFiles[0].contents)
report.legacyComponents = Object.keys(bundle.metafile.inputs).filter(path =>
  /\/material\/(?:SeedThreeRenderer|MaterialRenderer|GroundTerrainRenderer)\.tsx$/.test(path)).sort()
assert.equal(report.legacyComponents.length, 3)
report.packages = {}
for (const name of ['three', 'react', '@react-three/fiber']) {
  report.packages[name] = JSON.parse(await readFile(join(modules, name, 'package.json'))).version
}
const html = '<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,"><style>html,body{margin:0}canvas{display:block}</style><canvas></canvas><script type="module" src="/old.js"></script>'
const server = createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://127.0.0.1')
  if (pathname === '/') return res.writeHead(200, { 'content-type': 'text/html' }).end(html)
  if (pathname === '/old.js') return res.writeHead(200, { 'content-type': 'text/javascript' }).end(bundle.outputFiles[0].contents)
  const png = /^\/seedthree-assets\/((?:bark|leaves|ground)\/[a-z0-9_]+\.png)$/.exec(pathname)
  const path = png ? join(legacy, 'frontend/public/seedthree-assets', png[1]) : pathname === '/terrain.glb' ? values.glb : null
  if (!path || !await stat(path).then(s => s.isFile(), () => false)) return res.writeHead(404).end()
  res.writeHead(200, { 'content-type': png ? 'image/png' : 'model/gltf-binary' })
  const stream = createReadStream(path)
  res.on('close', () => stream.destroy())
  stream.on('error', error => res.destroy(error)).pipe(res)
})
await new Promise(done => server.listen(0, '127.0.0.1', done))
const base = 'http://127.0.0.1:' + server.address().port
const timeout = Number(values.timeout)
assert.ok(Number.isFinite(timeout) && timeout > 0)
let browser
try {
  browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
    args: values.preflight ? ['--disable-gpu', '--disable-software-rasterizer'] :
      ['--enable-gpu', '--use-angle=vulkan', '--enable-features=Vulkan', '--use-vulkan=native',
        '--ignore-gpu-blocklist', '--disable-back-forward-cache', '--disable-renderer-backgrounding'] })
  report.browser = browser.version()
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
  for (const item of values.preflight ? cases.slice(0, 1) : cases) {
    const page = await context.newPage()
    const row = { id: item.id, kind: item.kind, camera: item.camera, layer: item.layer,
      configSha256: sha(JSON.stringify(item.config)), requests: [], errors: [] }
    report.cases.push(row)
    const started = performance.now()
    page.on('pageerror', error => { row.errors.push(error.message); console.error(error.message.slice(0, 400)) })
    page.on('console', entry => {
      if (entry.type() === 'error') row.errors.push(entry.text().slice(0, 1000))
    })
    page.on('response', response => {
      const path = new URL(response.url()).pathname
      if (path.startsWith('/seedthree-assets/')) row.requests.push({ path, status: response.status() })
    })
    try {
      await page.goto(base)
      await page.waitForFunction(() => typeof window.prepareLegacy === 'function', null, { timeout: 10000 })
      row.geometry = await page.evaluate(binding => window.prepareLegacy(binding), binding)
      assert.equal(row.geometry.vertices, binding.vertexCount)
      assert.equal(row.geometry.triangles, binding.triangleCount)
      assert.deepEqual(row.geometry.target, target)
      if (!values.preflight) {
        const pose = poses[item.id] ?? { target, eye: target.map((n, i) => n + offsets[item.camera][i]), fov: 55 }
        row.view = await page.evaluate(input => window.startLegacy(input),
          { item, size, pose, environment, fixture: { modelId, preset: presetId } })
        assert.deepEqual([row.view.width, row.view.height, row.view.toneMapping], [size.width, size.height, 0])
        assert.deepEqual(row.view.eye, pose.eye)
        assert.deepEqual(row.view.target, pose.target)
        await page.waitForFunction(({ layer, kind }) => {
          const s = window.legacyStats()
          if (s.pendingBuckets !== 0) return false
          if (kind === 'surface') return ['shader', 'ground', 'coordination', 'overlay'].includes(s.materialMode)
          if (!s.populatedRows.length) return false
          if (kind === 'element') return true
          if (!s.farCards.length || s.farCards.some(card => card.pending || card.state === 'pending')) return false
          if (kind === 'outer') return s.outer.some(n => n > 0)
          return s.tiers.length > 0 && s.tiers.every(t => t[layer] > 0)
        }, { layer: item.layer, kind: item.kind }, { timeout, polling: 250 })
        await page.evaluate(() => new Promise(done => {
          let frames = 0
          const tick = () => ++frames >= 12 ? done() : requestAnimationFrame(tick)
          requestAnimationFrame(tick)
        }))
        row.snapshot = await page.evaluate(() => window.legacyStats())
        const { image, baseline, ...receipt } = await page.evaluate(() => window.legacyCapture())
        row.receipt = receipt
        if (!receipt.changedPixels) row.batches = await page.evaluate(() => window.legacyBatchBounds())
        for (const [suffix, url] of [['', image], ['-hidden', baseline]]) {
          await writeFile(join(dir, item.id + suffix + '.png'), Buffer.from(url.split(',')[1], 'base64'))
        }
        assert.ok(receipt.colorDraws > 0 && receipt.changedPixels > 0, item.id + ' has no isolated color contribution')
        if (item.kind === 'species') {
          assert.equal(row.snapshot.slots, 71)
          assert.equal(row.snapshot.tiers[0].near, 48)
        }
        await page.evaluate(() => window.stopLegacy())
      }
      assert.deepEqual(row.errors, [])
      assert.ok(row.requests.every(r => r.status === 200 || r.status === 304))
      row.passed = true
    } catch (error) {
      row.error = error.message
      row.snapshot ??= await page.evaluate(() => window.legacyStats?.()).catch(() => null)
      row.passed = false
    } finally {
      await page.close()
      row.ms = Math.round(performance.now() - started)
      await save()
    }
    console.log(item.id, row.passed ? 'passed' : 'failed', row.ms, row.error ?? '')
    if (values.preflight && !row.passed) break
  }
  assert.ok(report.cases.every(row => row.passed), 'Failed reference cases in ' + dir)
} finally {
  await browser?.close()
  await new Promise(done => server.close(done))
}
