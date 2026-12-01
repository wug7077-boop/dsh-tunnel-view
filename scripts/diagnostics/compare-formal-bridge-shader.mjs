import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { launch, setup, captureRelease } from '../verify/verify-seedthree-performance-browser.mjs'
import { explicitRelease } from '../verify/verify-seedthree-performance-summary.mjs'
import { observeBridgeShader } from '../fixtures/bridge-shader-timing.mjs'

const { values } = parseArgs({
  options: Object.fromEntries(
    ['manifest', 'origin', 'original', 'candidate', 'output', 'order'].map((k) => [k, { type: 'string' }]),
  ),
})
const origin = new URL(values.origin)
assert.equal(origin.origin, 'http://127.0.0.1:55827')
const config = JSON.parse(await readFile(values.manifest))
const site = {
  ...config.new,
  overview: new URL('/twin/scene-overview', origin).href,
  authEnv: 'BRIDGE_LOGIN_URL',
}
assert.ok(!site.workloadFilter && !config.overrideCamera)
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const tarMember = 'package/dist/public/renderer.js'
async function artifact(path) {
  const raw = await readFile(path)
  const body = execFileSync('tar', ['xzOf', path, tarMember], { maxBuffer: 4 * 1024 * 1024 })
  return { body, path, packageSha: sha(raw), moduleSha: sha(body), moduleBytes: body.length }
}
const artifacts = { A: await artifact(values.original), B: await artifact(values.candidate) }
assert.notEqual(artifacts.A.moduleSha, artifacts.B.moduleSha)
await mkdir(values.output, { recursive: true })
const dir = await mkdtemp(join(values.output, 'bridge-ab-'))
const report = {
  dir,
  origin: origin.origin,
  start: new Date().toISOString(),
  order: values.order ?? 'ABAB',
  artifacts: Object.fromEntries(Object.entries(artifacts).map(([k, { body, ...s }]) => [k, s])),
  runs: [],
}
console.log(dir)
let browser
async function sample(variant, index) {
  const run = { variant, index, http: [], errors: [] }
  report.runs.push(run)
  const ctx = await browser.newContext({ viewport: { width: 1424, height: 805 }, deviceScaleFactor: 1 })
  try {
    await setup(ctx, site)
    const specResponse = await ctx.request.get(
      new URL('/twin/api/formal-scene?layout=layout-overview', origin).href,
    )
    assert.equal(specResponse.status(), 200)
    const bytes = await specResponse.body(),
      spec = JSON.parse(bytes)
    await specResponse.dispose()
    const slot = spec.slots[0],
      moduleUrl = new URL(spec.vegetationRenderer.moduleUrl, origin).href
    assert.equal(slot.geometries.length, 3675)
    assert.equal(moduleUrl, new URL('/seedthree/1.1.0/renderer.js', origin).href)
    run.input = {
      responseSha: sha(bytes),
      placements: slot.geometries.length,
      geometrySha: sha(JSON.stringify(slot.geometries)),
      vegetationSha: sha(JSON.stringify(spec.vegetationInputs)),
      baselineSha: sha(JSON.stringify(slot.baseline)),
    }
    for (const field of ['geometrySha', 'vegetationSha', 'baselineSha']) {
      assert.equal(run.input[field], report.runs[0].input[field], 'Changed scene input: ' + field)
    }
    await ctx.route(moduleUrl, async (route) => {
      const response = await route.fetch()
      const hosted = await response.body()
      run.http.push({
        url: new URL(route.request().url()).pathname,
        status: response.status(),
        hostSha: sha(hosted),
        servedSha: artifacts[variant].moduleSha,
        bytes: artifacts[variant].moduleBytes,
      })
      if (response.status() !== 200 || sha(hosted) !== artifacts.A.moduleSha) {
        await route.abort()
        return
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/javascript',
        body: artifacts[variant].body,
      })
    })
    await ctx.addInitScript(observeBridgeShader)
    const page = await ctx.newPage()
    page.setDefaultTimeout(120000)
    page.on('pageerror', (e) => run.errors.push(e.message))
    page.on('crash', () => run.errors.push('crash'))
    const delivered = page
      .waitForResponse((r) => r.url() === moduleUrl)
      .then(async (r) => ({ status: r.status(), sha: sha(await r.body()) }))
    delivered.catch(() => {})
    await page.goto(site.overview, { waitUntil: 'commit' })
    await page.getByRole('combobox', { name: '取景预设' }).selectOption({ label: config.camera.name })
    await page.waitForFunction(
      ({ position, target }) => {
        const v = window.__ac4?.views()[0],
          covers = JSON.parse(v?.dataset.vegetation ?? '{"covers":[]}').covers
        return (
          v?.mounted === 3675 &&
          v?.placements === 3675 &&
          v.state === 'ready' &&
          v.width === 1424 &&
          v.height === 805 &&
          v.optics.fov === 45 &&
          position.every((s, i) => Math.abs(s - v.position[i]) < 0.002) &&
          target.every((s, i) => Math.abs(s - v.target[i]) < 0.002) &&
          covers.length === 6 &&
          covers.every((c) => !c.pending && !c.errors.length) &&
          covers.some((c) => c.slots === 74299 && c.tiers[0].far === 74299)
        )
      },
      config.camera,
      { timeout: 145000, polling: 300 },
    )
    run.delivered = await delivered
    assert.deepEqual(run.delivered, { status: 200, sha: artifacts[variant].moduleSha })
    run.view = await page.evaluate(() => {
      const v = window.__ac4.views()[0]
      return {
        mounted: v.mounted,
        position: v.position,
        target: v.target,
        fov: v.optics.fov,
        width: v.width,
        height: v.height,
        shadow: v.optics.shadow,
        renderer: v.renderer,
        vegetation: JSON.parse(v.dataset.vegetation).covers.map((c) => ({
          id: c.meshNodeId,
          slots: c.slots,
          tiers: c.tiers,
          pending: c.pending,
        })),
      }
    })
    await page.evaluate(() => {
      window.bridgeShaderTiming.armed = true
    })
    await page.waitForFunction(
      () => {
        const data = window.bridgeShaderTiming
        return data.lost || data.error || data.frames.length === 3
      },
      null,
      { timeout: 90000, polling: 250 },
    )
    run.timing = await page.evaluate(() => window.bridgeShaderTiming)
    assert.ok(!run.timing.lost && !run.timing.error && run.timing.captured)
    for (const frame of run.timing.frames) {
      assert.ok(!frame.disjoint)
      for (const key of ['main/color', 'main/depth', 'offscreen/color', 'offscreen/depth']) {
        assert.deepEqual(frame.counts[key], { calls: 64, indices: 228966 })
        assert.ok(frame.ms[key] > 0)
      }
    }
    const png = Buffer.from((await page.evaluate(() => window.bridgeShaderFrame)).split(',')[1], 'base64')
    run.image = { name: index + '-' + variant + '.png', bytes: png.length, sha: sha(png) }
    await writeFile(join(dir, run.image.name), png)
    run.release = await captureRelease(page, 25000)
    assert.ok(explicitRelease(run.release), 'Expected the formal viewport to release its resources')
    assert.deepEqual(run.errors, [])
    console.log(
      index,
      variant,
      run.timing.frames.map((f) => ['offscreen/color', 'main/color'].map((k) => Math.round(f.ms[k]))),
      run.image.sha,
    )
  } finally {
    await ctx.close()
  }
}
try {
  browser = await launch()
  report.browser = browser.version()
  const cdp = await browser.newBrowserCDPSession(),
    gpu = await cdp.send('SystemInfo.getInfo')
  report.gpu = gpu.gpu.devices.map(({ deviceString, vendorString, driverVersion }) => ({
    deviceString,
    vendorString,
    driverVersion,
  }))
  report.pid = (await cdp.send('SystemInfo.getProcessInfo')).processInfo.find((p) => p.type === 'GPU')?.id
  for (const [i, variant] of [...report.order].entries()) {
    assert.ok(artifacts[variant])
    await sample(variant, i + 1)
    await writeFile(join(dir, 'report.json'), JSON.stringify(report, null, 2) + '\n')
  }
  report.success = true
} catch (e) {
  report.failure = e.message
  console.error(e.message)
  process.exitCode = 1
} finally {
  await browser?.close()
  report.end = new Date().toISOString()
  await writeFile(join(dir, 'report.json'), JSON.stringify(report, null, 2) + '\n')
}
