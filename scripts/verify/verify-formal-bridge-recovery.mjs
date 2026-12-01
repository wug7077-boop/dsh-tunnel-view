#!/usr/bin/env node
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { launch, setup, captureRelease } from './verify-seedthree-performance-browser.mjs'
import { formalCoverage, explicitRelease } from './verify-seedthree-performance-summary.mjs'
import { observeFormalBridge, textureChunk } from './verify-formal-bridge-witness.mjs'

const [source, origin, root, seconds, ...flags] = process.argv.slice(2)
if (!source || !origin || !root || !seconds)
  throw Error(
    'Pass the bridge smoke manifest, the isolated local origin, the evidence directory and a 30–300 second window. Optional flags are --drag and --textures.',
  )
const cfg = JSON.parse(readFileSync(source)),
  target = new URL(origin),
  duration = Number(seconds)
assert.equal(cfg.overrideCamera, false)
assert.equal(cfg.new.workloadFilter, undefined)
assert.ok(
  ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname) &&
    !target.search &&
    !target.username &&
    !target.password,
)
assert.ok(duration >= 30 && duration <= 300)
assert.ok(flags.every((x) => ['--drag', '--textures'].includes(x)))
const interact = flags.includes('--drag'),
  saveTextures = flags.includes('--textures')
const site = {
  ...cfg.new,
  overview: new URL('/twin/scene-overview', target).href,
  triple: new URL('/twin/scene-triple', target).href,
}
if (process.env.BRIDGE_LOGIN_URL) site.authEnv = 'BRIDGE_LOGIN_URL'
mkdirSync(root, { recursive: true })
const dir = mkdtempSync(join(root, 'official-'))
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const started = Date.now(),
  log = join(dir, 'events.jsonl'),
  record = (type, data) =>
    appendFileSync(log, JSON.stringify({ elapsed: Date.now() - started, type, data }) + '\n')
const report = {
  dir,
  origin: target.origin,
  start: new Date().toISOString(),
  duration,
  interact,
  saveTextures,
  success: false,
  crashes: [],
  httpErrors: [],
}
report.manifestSha256 = sha(readFileSync(source))
report.toolSha256 = Object.fromEntries(
  ['verify-formal-bridge-recovery.mjs', 'verify-formal-bridge-witness.mjs'].map((f) => [
    f,
    sha(readFileSync(new URL(f, import.meta.url))),
  ]),
)
let browser,
  page,
  guard,
  releasing = false,
  stop,
  pollTimer
const fail = new Promise((_, reject) => {
  stop = (reason) => reject(Error(reason))
})
const protect = (work) => Promise.race([work, fail])
const fixed = (v) =>
  v?.position?.every((x, i) => Math.abs(x - cfg.camera.position[i]) < 0.02) &&
  v.target?.every((x, i) => Math.abs(x - cfg.camera.target[i]) < 0.02)
const stage = () =>
  page.evaluate(() => {
    const v = window.__ac4.views()[0],
      s = window.formalBridgeWitness
    return {
      time: performance.now(),
      view: v && {
        state: v.state,
        position: v.position,
        target: v.target,
        mounted: v.mounted,
        placements: v.placements,
        fov: v.optics?.fov,
        width: v.width,
        height: v.height,
        triangles: v.triangles,
        renderer: v.renderer,
      },
      vegetation: v?.dataset?.vegetation ? JSON.parse(v.dataset.vegetation) : null,
      forest: structuredClone(s.forest),
      bridge: structuredClone(s.bridge),
      frames: s.frames,
      sun: s.sun,
      contexts: s.contexts,
    }
  })
function ready(s) {
  const v = s.view
  if (
    v?.mounted !== 3675 ||
    v.placements !== 3675 ||
    !fixed(v) ||
    v.fov !== 45 ||
    v.width !== 1424 ||
    v.height !== 805 ||
    v.state !== 'ready' ||
    !s.vegetation
  )
    return false
  const covers = formalCoverage(s.vegetation)
  return (
    covers.length === 6 &&
    covers.filter((c) => c.slots > 0).length === 5 &&
    cfg.new.expectedMeshes.every((id) => covers.some((c) => c.mesh === id)) &&
    covers.every(
      (c) =>
        c.slots === cfg.new.expectedSlots[c.mesh] &&
        c.pending === 0 &&
        c.errors.length === 0 &&
        (!c.slots || (c.far > 0 && c.farDrawn && s.forest[c.mesh]?.calls > 0)),
    )
  )
}
async function snapshot() {
  const s = await stage()
  record('snapshot', s)
  report.last = s
  return s
}
async function dumpTextures() {
  const info = {}
  mkdirSync(join(dir, 'textures'), { recursive: true })
  for (const kind of ['albedo', 'normalAo']) {
    const levels = await page.evaluate(textureChunk, { kind, level: null })
    assert.ok(levels.length > 0, 'Missing mip chain from the bound ' + kind + ' texture')
    info[kind] = []
    for (const [level, row] of levels.entries()) {
      const file = kind + '-' + level + '.rgba',
        chunks = []
      for (let offset = 0; offset < row.bytes; offset += 524288)
        chunks.push(
          Buffer.from(await page.evaluate(textureChunk, { kind, level, offset, size: 524288 }), 'base64'),
        )
      const raw = Buffer.concat(chunks)
      assert.equal(raw.length, row.width * row.height * 4)
      writeFileSync(join(dir, 'textures', file), raw)
      info[kind].push({ ...row, file, sha256: sha(raw) })
    }
  }
  writeFileSync(join(dir, 'textures', 'manifest.json'), JSON.stringify(info, null, 2))
  return info
}
function kernelEvents() {
  const result = spawnSync(
    'journalctl',
    ['-k', '--since', '@' + Math.floor(started / 1000), '-o', 'short-iso', '--no-pager'],
    { encoding: 'utf8', timeout: 4000 },
  )
  if (result.status !== 0) throw Error('Could not read the kernel journal for the bridge observation window')
  return result.stdout
    .split('\n')
    .filter((line) => /ring gfx timeout|Process chrome pid|reset succeeded/i.test(line))
}
async function run() {
  browser = await launch()
  report.browser = browser.version()
  const ctx = await browser.newContext({ viewport: { width: 1424, height: 805 }, deviceScaleFactor: 1 })
  await setup(ctx, site)
  const data = await ctx.request.get(new URL('/twin/api/formal-scene?layout=layout-overview', target).href)
  assert.equal(data.status(), 200)
  const bytes = await data.body(),
    spec = JSON.parse(bytes)
  await data.dispose()
  const slot = spec.slots.find((s) => s.baseline.container.id === 'scene-s0')
  assert.equal(slot.geometries.length, 3675)
  report.spec = {
    sha256: sha(bytes),
    placements: slot.geometries.length,
    renderer: spec.vegetationRenderer,
    bridges: slot.geometries
      .filter((r) => [9770, 9773].includes(r.modelId))
      .map(({ modelId, versionId, position }) => ({ modelId, versionId, position })),
  }
  const cdp = await browser.newBrowserCDPSession(),
    info = await cdp.send('SystemInfo.getProcessInfo')
  const pid = info.processInfo.find((p) => p.type === 'GPU')?.id
  assert.ok(pid, 'Chromium reported no hardware GPU process')
  report.gpuPid = pid
  await ctx.addInitScript(observeFormalBridge)
  page = await ctx.newPage()
  page.on('console', (m) => {
    if (m.text().startsWith('FORMAL_BRIDGE_LOST') && !releasing)
      stop('WebGL context lost in the official scene')
  })
  page.on('crash', () => {
    report.crashes.push(Date.now())
    stop('Page crashed')
  })
  page.on('pageerror', (err) => record('pageerror', err.message))
  page.on('response', (r) => {
    if (r.status() >= 400) report.httpErrors.push({ path: new URL(r.url()).pathname, status: r.status() })
  })
  guard = setTimeout(() => stop('Formal scene reached its deadline'), (duration + 190) * 1000)
  pollTimer = setInterval(() => {
    try {
      const lines = kernelEvents()
      if (lines.some((s) => s.includes('chrome pid ' + pid + ' '))) {
        report.kernel = lines
        stop('Kernel GPU reset for the test browser')
      }
    } catch (error) {
      stop(error.message)
    }
  }, 4000)
  await page.goto(site.overview, { waitUntil: 'commit', timeout: 30000 })
  const select = page.getByRole('combobox', { name: '取景预设' })
  await select.selectOption({ label: cfg.camera.name }, { timeout: 80000 })
  let s
  do {
    s = await snapshot()
    if (!ready(s)) await delay(550)
  } while (!ready(s))
  report.readyAfterMs = Date.now() - started
  const begin = Date.now(),
    first = s
  do {
    await delay(700)
    s = await snapshot()
    assert.ok(ready(s), 'Full-scene requirements changed in the fixed window')
  } while (Date.now() - begin < duration * 1000)
  report.stableMs = Date.now() - begin
  report.frameDelta = s.frames - first.frames
  assert.ok(report.frameDelta >= 2, 'GPU submitted too few complete scene frames')
  for (const c of formalCoverage(s.vegetation).filter((c) => c.slots))
    assert.ok(s.forest[c.mesh].calls > (first.forest[c.mesh]?.calls ?? 0), 'No new far color draw ' + c.mesh)
  if (interact) {
    const canvas = page.locator('.formal-part canvas').first(),
      box = await canvas.boundingBox()
    assert.ok(box)
    const x = box.x + box.width * 0.52,
      y = box.y + box.height * 0.55
    await page.mouse.move(x, y)
    await page.mouse.down()
    try {
      await page.mouse.move(x + 36, y + 15, { steps: 4 })
    } finally {
      await page.mouse.up()
    }
    const until = Date.now() + 18000
    let dragged
    do {
      dragged = await snapshot()
      if (!fixed(dragged.view)) break
      await delay(350)
    } while (Date.now() < until)
    assert.ok(!fixed(dragged.view), 'Pointer drag did not move the real camera')
    // Selecting the preset invokes the same change handler as the user's camera menu.
    await select.selectOption({ label: cfg.camera.name })
    const untilReturn = Date.now() + 20000
    do {
      s = await snapshot()
      if (ready(s)) break
      await delay(400)
    } while (Date.now() < untilReturn)
    assert.ok(ready(s), 'Original camera and all far colors did not return')
    report.interaction = { dragged: dragged.view, restored: s.view }
  }
  const screen = await page.screenshot({ path: join(dir, 'full.png'), timeout: 25000 })
  assert.equal(screen.toString('ascii', 12, 16), 'IHDR')
  assert.deepEqual([screen.readUInt32BE(16), screen.readUInt32BE(20)], [1424, 805])
  report.screenshot = { sha256: sha(screen), bytes: screen.length }
  assert.ok(
    Object.values(s.bridge).some((x) => x.calls > 0),
    'No named bridge geometry submitted to the main color buffer',
  )
  report.final = s
  if (saveTextures) report.textures = await dumpTextures()
  releasing = true
  report.release = await captureRelease(page, 25000)
  assert.ok(explicitRelease(report.release), 'Formal route did not release its WebGL resources')
  report.success = true
}
console.log(dir)
try {
  await protect(run())
} catch (e) {
  report.error = e.message
  process.exitCode = 1
} finally {
  clearTimeout(guard)
  clearInterval(pollTimer)
  releasing = true
  await browser?.close().catch(() => {})
  try {
    report.kernel = kernelEvents()
    assert.equal(
      report.kernel.length,
      0,
      'Kernel recorded a GPU timeout or reset in the exclusive observation window',
    )
  } catch (error) {
    report.error ??= error.message
    report.success = false
    process.exitCode = 1
  }
  report.end = new Date().toISOString()
  writeFileSync(join(dir, 'report.json'), JSON.stringify(report, null, 2) + '\n')
}
console.log(
  JSON.stringify({
    dir,
    success: report.success,
    error: report.error,
    stableMs: report.stableMs,
    release: !!report.release,
  }),
)
