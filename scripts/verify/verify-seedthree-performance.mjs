import { sampleOrbit, mainView, readViews, drag, isMoved } from './verify-seedthree-performance-orbit.mjs'
// Usage and input contract: verify-seedthree-performance.md
import { launch, setup, installCamera, captureRelease } from './verify-seedthree-performance-browser.mjs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import os from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import {
  distribution,
  explicitRelease,
  inputComparison,
  forestState,
  formalCoverage,
  studyReady,
  stableWindow,
  order,
  poseMatches,
} from './verify-seedthree-performance-summary.mjs'

const [file, output] = process.argv.slice(2)
if (!file || !output)
  throw Error('Usage: node scripts/verify/verify-seedthree-performance.mjs PROFILE.json OUTPUT_DIR')
const cfg = JSON.parse(await readFile(file, 'utf8'))

const camera = cfg.camera ?? { name: '恩上大桥', position: [-240, 283, 620], target: [94, 82, 300] }
const viewport = { width: 1424, height: 805 }
const timeout = cfg.timeoutMs ?? 90000
for (const key of ['old', 'new']) {
  const site = cfg[key]
  if (
    !site?.profile ||
    !/^[a-f0-9]{7,40}$/.test(site.commit) ||
    !/^[a-f0-9]{64}$/.test(site.inputSha256) ||
    !/^[a-f0-9]{64}$/.test(site.artifactSha256) ||
    !Array.isArray(site.expectedMeshes)
  )
    throw Error('Incomplete deployment manifest: ' + key)
  for (const url of [site.overview, site.triple]) {
    if (
      !['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname) ||
      new URL(url).searchParams.has('token')
    )
      throw Error('Use an isolated loopback profile and separate auth URL')
  }
}
if (
  cfg.old.profile === cfg.new.profile ||
  new URL(cfg.old.overview).origin === new URL(cfg.new.overview).origin
)
  throw Error('Old and new require independent profiles and origins')
const dir = join(output, randomUUID())
await mkdir(dir, { recursive: true, mode: 0o700 })
const report = {
  id: dir.split('/').at(-1),
  started: new Date().toISOString(),
  protocol: 'ABBAAB-orbit-v1',
  camera,
  viewport,
  dpr: 1,
  config: cfg,
  cpu: os.cpus()[0]?.model,
  platform: os.platform(),
  kernel: os.release(),
  browser: null,
  pins: {},
  groups: [],
  triple: {},
  failures: [],
}
const save = () => writeFile(join(dir, 'report.json'), JSON.stringify(report, null, 2))
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
report.toolSha256 = {}
for (const name of [
  'verify-seedthree-performance.mjs',
  'verify-seedthree-performance-probe.mjs',
  'verify-seedthree-performance-browser.mjs',
  'verify-seedthree-performance-orbit.mjs',
  'verify-seedthree-performance-summary.mjs',
])
  report.toolSha256[name] = hash(await readFile(new URL(name, import.meta.url)))
report.manifestSha256 = hash(await readFile(file))
async function systemSample() {
  return {
    at: new Date().toISOString(),
    freeBytes: os.freemem(),
    load: os.loadavg(),
    gpuBusyPercent: cfg.gpuBusyFile
      ? await readFile(cfg.gpuBusyFile, 'utf8')
          .then((s) => Number(s.trim()))
          .catch(() => null)
      : null,
  }
}
console.log(dir)
async function until(read, test, deadline = Date.now() + timeout) {
  let value
  do {
    value = await read()
    if (test(value)) return value
    await sleep(200)
  } while (Date.now() < deadline)
  throw Error(
    'Witness timed out: ' +
      JSON.stringify(
        Array.isArray(value)
          ? value.map((v) => ({
              position: v.position,
              target: v.target,
              width: v.width,
              height: v.height,
              direction: v.direction,
            }))
          : value,
      ).slice(0, 900),
  )
}
const safePath = (url) => {
  try {
    return new URL(url).pathname
  } catch {
    return '(unknown)'
  }
}
async function verifyPins(browser, site) {
  const ctx = await browser.newContext()
  try {
    await setup(ctx, site)
    const pins = {}
    for (const pin of site.proofs ?? []) {
      const url = new URL(pin.path, site.overview)
      if (url.origin !== new URL(site.overview).origin || !/^[a-f0-9]{64}$/.test(pin.sha256))
        throw Error('Invalid deployment proof')
      let res = await ctx.request.get(url.href, { maxRedirects: 0, timeout })
      if (pin.resolveDownloadUrl && res.ok()) {
        const body = await res.json()
        const asset = new URL(body.data.downloadUrl, url)
        if (asset.origin !== url.origin) throw Error('Deployment asset origin changed')
        res = await ctx.request.get(asset.href, { maxRedirects: 0, timeout })
      }
      if (!res.ok()) throw Error('Deployment proof returned HTTP ' + res.status())
      const bytes = await res.body(),
        sha256 = createHash('sha256').update(bytes).digest('hex')
      if (sha256 !== pin.sha256) throw Error('Deployment proof mismatch: ' + pin.kind)
      pins[pin.kind] = { sha256, bytes: bytes.length }
    }
    return pins
  } finally {
    await ctx.close()
  }
}
async function aim(page, canvas, legacy) {
  if (legacy && !poseMatches(mainView(await readViews(page)), camera)) {
    await page.evaluate(() => document.querySelector('[aria-label="回默认视角"]')?.click())
  } else if (!legacy) {
    await page.getByRole('combobox', { name: '取景预设' }).selectOption({ label: camera.name })
  }
  // Both scenes' own resize observers must resize their active drawing buffer.
  await canvas.evaluate((c, size) => {
    if (c.width === size.width && c.height === size.height) return
    const host = c.parentElement
    host.style.setProperty('width', size.width + 'px', 'important')
    host.style.setProperty('height', size.height + 'px', 'important')
  }, viewport)
  return until(
    () => readViews(page),
    (vs) => {
      const v = mainView(vs)
      return v?.width === viewport.width && v.height === viewport.height && poseMatches(v, camera)
    },
    Date.now() + 8000,
  )
}
async function snapshotPage(page, site) {
  const snap = await page.evaluate(() => ({
    ms: performance.now(),
    views: window.__ac4.views(),
    rows: window.__ac4.coverage(),
    adapter: window.ac4ReadCoverCount?.() ?? null,
    issues: [...document.querySelectorAll('.formal-part details li')].map((el) => el.textContent),
    errors: [...document.querySelectorAll('.formal-part[data-state="error"] .formal-error')].map(
      (el) => el.textContent,
    ),
  }))
  const view = mainView(snap.views)
  if (view?.dataset.vegetation) {
    const receipt = JSON.parse(view.dataset.vegetation)
    snap.rows = formalCoverage(receipt)
    snap.adapter = receipt.covers.length
  }
  snap.state = forestState(
    snap.rows,
    site.expectedMeshes,
    snap.adapter ?? view?.coverObjects,
    site.expectedEmptyMeshes,
  )
  return snap
}
function assertScene(snap) {
  const messages = [...snap.issues, ...snap.errors]
  if (messages.length) throw Error(messages.join(' | '))
}
async function awaitStudy(page, site, row) {
  let stable = null
  await until(
    async () => {
      const snap = await snapshotPage(page, site)
      row.beforeOrbit = {
        ms: snap.ms,
        coverage: snap.rows,
        state: snap.state,
        issues: snap.issues,
        errors: snap.errors,
      }
      assertScene(snap)
      const v = mainView(snap.views)
      if (
        !v ||
        !poseMatches(v, camera) ||
        (site.expectedPlacements != null && v.placements !== site.expectedPlacements) ||
        (!site.legacy &&
          (v.state !== 'ready' || (site.expectedMounted != null && v.mounted !== site.expectedMounted)))
      ) {
        stable = null
        return false
      }
      if (!site.expectedMeshes.length) return true
      const signature = JSON.stringify(snap.rows.map((r) => [r.mesh, r.slots, r.near, r.far, r.quality]))
      const ready = studyReady(snap.rows, snap.state, cfg.requiredRing, site.expectedSlots)
      stable = stableWindow(stable, signature, snap.ms, ready)
      return stable && snap.ms - stable.ms >= 1000
    },
    (ready) => ready,
  )
}
async function inspectLoad(page, site, row, url) {
  await page.goto(url, { waitUntil: 'commit', timeout })
  if (site.legacy) {
    const welcome = page.getByRole('button', { name: '继续', exact: true })
    if (await welcome.isVisible()) await welcome.click({ timeout: 2000 })
  }
  const readSnapshot = () => snapshotPage(page, site)
  let stable = null
  const start = Date.now()
  let snapshot
  do {
    snapshot = await readSnapshot()
    const view = mainView(snapshot.views)
    row.lastViews = snapshot.views
    if (view && !row.firstView)
      row.firstView = {
        position: view.position,
        target: view.target,
        direction: view.direction,
        width: view.width,
        height: view.height,
        renderer: view.renderer,
        optics: view.optics,
        placements: view.placements,
      }
    row.issues = snapshot.issues
    row.errors = snapshot.errors
    assertScene(snapshot)
    row.coverage = snapshot.rows
    if (view) {
      row.subjectDrawnMs ??= snapshot.ms
      const f = snapshot.state
      const onPose = poseMatches(view, camera)
      if (onPose && f.near) row.nearMs ??= snapshot.ms
      if (
        onPose &&
        studyReady(snapshot.rows, f, cfg.requiredRing, site.expectedSlots) &&
        (site.expectedPlacements == null || view.placements === site.expectedPlacements) &&
        (site.legacy || view.state === 'ready')
      )
        row.studyReadyMs ??= snapshot.ms
      const signature = JSON.stringify(snapshot.rows)
      if (onPose && studyReady(snapshot.rows, f, 'far', site.expectedSlots)) {
        if (stable?.signature !== signature) stable = { signature, ms: snapshot.ms }
        if (snapshot.ms - stable.ms >= 1000) row.farStableMs ??= snapshot.ms
      } else stable = null
      if (!row.subjectInteractiveMs) {
        const c = page.locator('[data-ac4-canvas="' + view.canvas + '"]')
        const welcome = page.getByRole('button', { name: '继续', exact: true })
        if (site.legacy && (await welcome.isVisible())) await welcome.click({ timeout: 2000 }).catch(() => {})
        const p = await drag(c).catch(() => null)
        if (p) {
          await page.mouse.move(p.x, p.y)
          await page.mouse.down()
          try {
            await page.mouse.move(p.x + 12, p.y + 4)
          } finally {
            await page.mouse.up()
          }
          const after = await readSnapshot()
          if (isMoved(view.position, mainView(after.views)?.position)) {
            row.subjectInteractiveMs = after.ms
            if (site.expectedMeshes.length) await aim(page, c, site.legacy)
          }
        }
      }
      if (
        row.subjectInteractiveMs &&
        (!site.expectedMeshes.length ||
          (row.studyReadyMs != null && (cfg.requiredRing === 'near' || row.farStableMs != null)))
      )
        break
    }
    await sleep(200)
  } while (Date.now() - start < timeout)
  if (
    site.expectedMeshes.length &&
    (row.studyReadyMs == null ||
      (row.nearMs == null && cfg.requiredRing !== 'far') ||
      (row.farStableMs == null && cfg.requiredRing !== 'near'))
  )
    row.forestFailure = 'Near or stable far draw witness missing'
  if (!mainView(snapshot.views)) throw Error('Terrain and submitted model triangles were not witnessed')
  if (!row.subjectInteractiveMs) throw Error('No camera response to a trusted input')
}
function loadRow() {
  return {
    subjectDrawnMs: null,
    subjectInteractiveMs: null,
    nearMs: null,
    farStableMs: null,
    studyReadyMs: null,
  }
}
let browser
try {
  browser = await launch()
  report.browser = browser.version()
  for (const side of ['old', 'new']) report.pins[side] = { before: await verifyPins(browser, cfg[side]) }
  for (const [index, side] of order.entries()) {
    const site = cfg[side],
      label = index + 1 + '-' + side
    if (cfg.freshProcessPerGroup || !browser.isConnected()) {
      await browser.close()
      browser = await launch()
    }
    const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1 })
    const row = { label, side, cold: loadRow(), hot: loadRow(), dispatchMs: [], errors: [], httpErrors: [] }
    report.groups.push(row)
    row.machineBefore = await systemSample()
    // A synchronous WebGL job can block page.evaluate beyond a document deadline.
    const watchdog = setTimeout(
      () => {
        row.failure = 'Driver group deadline exceeded'
        void browser.close().catch(() => {})
      },
      3 * timeout + 45000,
    )
    try {
      await setup(ctx, site)
      if (cfg.overrideCamera || site.workloadFilter)
        await installCamera(ctx, site, cfg.overrideCamera ? camera : null)
      const page = await ctx.newPage()
      page.on('pageerror', (e) => row.errors.push(e.message.slice(0, 300)))
      page.on('response', (r) => {
        if (r.status() >= 400) row.httpErrors.push([r.status(), safePath(r.url())])
      })
      for (const cache of ['cold', 'hot']) {
        try {
          await inspectLoad(page, site, row[cache], site.overview)
        } catch (e) {
          row[cache].failure = e.message
        }
      }
      await save()
      if (!row.hot.failure) {
        // A fresh warm navigation restores the stock camera after the load-response gesture.
        await page.goto(site.overview, { waitUntil: 'commit', timeout })
        await until(
          () => readViews(page),
          (vs) => !!mainView(vs),
        )
        const v = mainView(await readViews(page))
        await aim(page, page.locator('[data-ac4-canvas="' + v.canvas + '"]'), site.legacy)
        await awaitStudy(page, site, row)
        await sampleOrbit(page, row, {
          camera,
          viewport,
          timeout,
          screenshot: join(dir, label + '-quality.png'),
        })
      } else row.failure = row.hot.failure
      row.release = await captureRelease(page, timeout)
      row.explicitRelease = explicitRelease(row.release)
    } catch (e) {
      row.failure ??= e.message
    } finally {
      clearTimeout(watchdog)
      await ctx.close().catch(() => {})
      row.machineAfter = await systemSample()
      await save()
    }
    console.log(label, row.input?.p95Ms ?? row.failure?.split('\n')[0] ?? 'missing')
  }
  for (const side of ['old', 'new']) {
    const site = cfg[side],
      result = { ready: false }
    report.triple[side] = result
    if (!browser.isConnected()) browser = await launch()
    const ctx = await browser.newContext({ viewport, deviceScaleFactor: 1 })
    const watchdog = setTimeout(() => {
      result.failure = 'Driver triple deadline exceeded'
      void browser.close().catch(() => {})
    }, timeout + 15000)
    try {
      await setup(ctx, site)
      const page = await ctx.newPage()
      await page.goto(site.triple, { waitUntil: 'commit', timeout })
      await until(
        async () => (result.views = await readViews(page)),
        (views) =>
          views.length === 3 &&
          views.every((v) => (site.legacy || v.state === 'ready') && v.mounted > 0 && v.triangles > 0),
      )
      await page.screenshot({ path: join(dir, side + '-triple.png') })
      result.ready = true
      result.release = await captureRelease(page, timeout)
    } catch (e) {
      result.failure ??= e.message
    } finally {
      clearTimeout(watchdog)
      await ctx.close().catch(() => {})
      await save()
    }
  }
  for (const side of ['old', 'new']) report.pins[side].after = await verifyPins(browser, cfg[side])
} catch (e) {
  report.failures.push(e.message)
} finally {
  await browser?.close()
  report.summary = {}
  for (const side of ['old', 'new']) {
    const groups = report.groups.filter((g) => g.side === side)
    const summary = { inputP95Ms: distribution(groups.map((g) => g.input?.p95Ms)) }
    for (const cache of ['cold', 'hot']) {
      summary[cache] = {}
      for (const k of Object.keys(loadRow())) summary[cache][k] = distribution(groups.map((g) => g[cache][k]))
    }
    report.summary[side] = summary
  }
  report.finished = new Date().toISOString()
  // Ratios are deliberately withheld until app-specific image/asset and disposal
  // evidence has also been reviewed (a closed browser frees leaking resources).
  report.comparison = inputComparison(report)
  report.qualityReview = 'Compare same-camera PNGs and runtime coverage before accepting visual parity.'
  await save()
  if (
    report.groups.length !== 6 ||
    report.groups.some(
      (g) =>
        g.failure ||
        g.cold.failure ||
        g.hot.failure ||
        g.cold.forestFailure ||
        g.hot.forestFailure ||
        g.errors.length ||
        g.httpErrors.length,
    ) ||
    (cfg.new.expectedMeshes.length > 0 && report.comparison.reasons.length > 0) ||
    !report.triple.old?.ready ||
    !report.triple.new?.ready ||
    report.failures.length
  )
    process.exitCode = 1
}
