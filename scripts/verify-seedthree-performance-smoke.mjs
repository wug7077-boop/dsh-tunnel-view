// A fresh browser for each route. Persist evidence in the driver as events arrive;
// a killed renderer cannot subsequently answer an evaluate or save its screenshot.
import { readFile, mkdir, writeFile, appendFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { launch, setup } from './verify-seedthree-performance-browser.mjs'
import { formalCoverage, forestState, poseMatches } from './verify-seedthree-performance-summary.mjs'

const [manifest, output, ...cases] = process.argv.slice(2)
if (!manifest || !output)
  throw Error('Pass manifest, output directory and optional new-overview/new-triple/old-overview cases')
const cfg = JSON.parse(await readFile(manifest, 'utf8'))
const dir = join(output, 'smoke-' + randomUUID())
await mkdir(dir, { recursive: true, mode: 0o700 })
console.log(dir)
for (const label of cases.length ? cases : ['new-overview', 'new-triple', 'old-overview']) {
  const [side, route, variant] = label.split('-'),
    site = cfg[side],
    url = new URL(site[route])
  const disabled = variant === 'disabled'
  if (variant && !(side === 'new' && route === 'overview' && disabled))
    throw Error('Unsupported diagnostic variant')
  if (
    !['old', 'new'].includes(side) ||
    !['overview', 'triple'].includes(route) ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  )
    throw Error('Invalid local formal route')
  const report = {
    label,
    started: new Date().toISOString(),
    commit: site.commit,
    url: url.href,
    crashes: [],
    errors: [],
    httpErrors: [],
    cameraWitness: false,
    last: null,
    success: false,
  }
  const browser = await launch()
  const save = () => writeFile(join(dir, label + '.json'), JSON.stringify(report, null, 2))
  const stream = join(dir, label + '.jsonl')
  const start = Date.now()
  const hardLimit = (cfg.smokeTimeoutMs ?? 60000) + 15000
  const guard = setTimeout(() => {
    report.watchdogMs = Date.now() - start
    record('watchdog', { hardLimit })
    void browser.close().catch(() => {})
  }, hardLimit)
  const writes = []
  // The host sampler keeps working when a synchronous renderer job blocks Runtime.evaluate.
  const monitor = setInterval(async () => {
    try {
      const meminfo = (await readFile('/proc/meminfo', 'utf8'))
        .split('\n')
        .filter((s) => /^(MemAvailable|SwapFree):/.test(s))
      const busy = cfg.gpuBusyFile ? Number((await readFile(cfg.gpuBusyFile, 'utf8')).trim()) : null
      record('host', { meminfo, gpuBusyPercent: busy })
    } catch {}
  }, 2000)
  function record(type, data) {
    writes.push(appendFile(stream, JSON.stringify({ type, elapsedMs: Date.now() - start, data }) + '\n'))
  }
  try {
    const browserCDP = await browser.newBrowserCDPSession()
    browserCDP.on('Target.targetCrashed', (event) => {
      report.crashes.push(event)
      record('Target.targetCrashed', event)
    })
    await browserCDP.send('Target.setDiscoverTargets', { discover: true })
    const ctx = await browser.newContext({ viewport: { width: 1424, height: 805 }, deviceScaleFactor: 1 })
    await setup(ctx, site)
    if (disabled) {
      const path = new URL('/twin/api/formal-scene?layout=layout-overview', url).href
      await ctx.route(path, async (route) => {
        try {
          const response = await route.fetch()
          const spec = await response.json()
          const input = spec.vegetationInputs['1/9779']
          const provenance = input.provenance
          const normalized = () => {
            const { provenance: ignored, ...rest } = input
            return createHash('sha256')
              .update(JSON.stringify(rest, null, 2) + '\n')
              .digest('hex')
          }
          const before = normalized()
          if (
            before !== provenance.effectiveSha256 ||
            !Array.isArray(provenance.enabledPresetIds) ||
            provenance.enabledPresetIds.length !== 2
          )
            throw Error('Unverified enabled input')
          const changed = []
          for (const preset of input.presets)
            if (provenance.enabledPresetIds.includes(preset.id) && preset.config.enabled === true) {
              preset.config.enabled = false
              changed.push(preset.id)
            }
          const after = normalized()
          if (changed.length !== 2 || after !== provenance.sourceSha256)
            throw Error('Disabled response differs from the source snapshot')
          input.provenance = { ...provenance, effectiveSha256: after, enabledPresetIds: [] }
          report.inputOverride = {
            before,
            after,
            changed,
            expectedGeometries: spec.slots[0].geometries.length,
          }
          await route.fulfill({ response, json: spec })
        } catch (e) {
          report.errors.push(e.message)
          await route.abort()
        }
      })
    }
    const page = await ctx.newPage()
    page.on('crash', () => record('page.crash', {}))
    page.on('pageerror', (e) => {
      report.errors.push(e.message.slice(0, 200))
      record('pageerror', e.message.slice(0, 200))
    })
    const cdp = await ctx.newCDPSession(page)
    const paths = new Map()
    let downloaded = 0,
      finished = 0,
      requests = 0
    cdp.on('Network.requestWillBeSent', ({ requestId, request }) => {
      requests++
      paths.set(requestId, new URL(request.url).pathname.slice(0, 220))
    })
    cdp.on('Network.responseReceived', ({ requestId, response }) => {
      if (response.status >= 400) report.httpErrors.push([response.status, paths.get(requestId)])
    })
    cdp.on('Network.loadingFinished', ({ requestId, encodedDataLength }) => {
      downloaded += encodedDataLength
      finished++
      const path = paths.get(requestId)
      if (/\.glb|\/assets\/\d+|\/model-versions/.test(path))
        record('download', { path, bytes: encodedDataLength })
      paths.delete(requestId)
    })
    cdp.on('Network.loadingFailed', ({ requestId, errorText }) => {
      record('network-failed', { path: paths.get(requestId), errorText })
      paths.delete(requestId)
    })
    await cdp.send('Network.enable')
    const deadline = Date.now() + (cfg.smokeTimeoutMs ?? 60000)
    await page.goto(url.href, { waitUntil: 'commit', timeout: 30000 })
    let aimed = false
    while (Date.now() < deadline && !report.crashes.length) {
      const snap = await page.evaluate(() => {
        const views = window.__ac4.views().map(({ dataset, ...v }) => ({
          ...v,
          veg: dataset.vegetation ? JSON.parse(dataset.vegetation) : null,
        }))
        return {
          now: performance.now(),
          slots: [...document.querySelectorAll('.formal-part')].map((el) => ({ ...el.dataset })),
          views,
          legacy: window.__ac4.coverage(),
        }
      })
      const view = snap.views.find((v) => v.terrain > 0)
      if (
        route === 'overview' &&
        !site.legacy &&
        !aimed &&
        (await page
          .getByRole('combobox', { name: '取景预设' })
          .isEnabled({ timeout: 100 })
          .catch(() => false))
      ) {
        await page.getByRole('combobox', { name: '取景预设' }).selectOption({ label: '恩上大桥' })
        aimed = true
      }
      const coverage = view?.veg ? formalCoverage(view.veg) : snap.legacy
      const state = forestState(
        coverage,
        site.expectedMeshes,
        view?.veg?.covers?.length ?? view?.coverObjects,
        site.expectedEmptyMeshes,
      )
      report.cameraWitness = poseMatches(view, { position: [-240, 283, 620], target: [94, 82, 300] })
      const meminfo = (await readFile('/proc/meminfo', 'utf8').catch(() => ''))
        .split('\n')
        .filter((s) => /^(MemAvailable|SwapFree):/.test(s))
      report.last = {
        ...snap,
        coverage,
        state,
        meminfo,
        requests,
        finished,
        downloaded,
        pending: [...paths.values()].slice(-20),
      }
      record('snapshot', report.last)
      if (
        disabled &&
        report.inputOverride &&
        report.cameraWitness &&
        view?.state === 'ready' &&
        view.mounted === report.inputOverride.expectedGeometries &&
        coverage.length === 0
      ) {
        const c = page.locator('[data-ac4-canvas="' + view.canvas + '"]')
        const hit = await c.evaluate((c) => {
          const r = c.getBoundingClientRect()
          const x = Math.max(2, Math.min(innerWidth - 20, r.left + r.width / 2)),
            y = Math.max(2, Math.min(innerHeight - 20, r.top + r.height / 2))
          return { x, y, hit: document.elementFromPoint(x, y) === c }
        })
        if (hit.hit) {
          await page.mouse.move(hit.x, hit.y)
          await page.mouse.down()
          try {
            await page.mouse.move(hit.x + 12, hit.y + 4)
          } finally {
            await page.mouse.up()
          }
          const after = await page.evaluate(() => window.__ac4.views()[0]?.position)
          report.inputWitness = { before: view.position, after }
          if (after?.some((v, i) => Math.abs(v - view.position[i]) > 0.01)) {
            report.success = true
            break
          }
        }
      }
      if (
        route === 'triple'
          ? snap.views.length === 3 &&
            snap.views.every((v) => v.state === 'ready' && v.mounted > 0 && v.triangles > 0)
          : report.cameraWitness && view?.triangles > 0 && state.covered && state.near && state.far
      ) {
        report.success = true
        break
      }
      await sleep(450)
    }
    if (!report.crashes.length && report.last?.views?.length)
      await page
        .screenshot({ path: join(dir, label + '.png'), timeout: 5000 })
        .catch((e) => report.errors.push(e.message.split('\n')[0]))
  } catch (e) {
    report.failure = e.message.split('\n')[0]
  } finally {
    clearTimeout(guard)
    clearInterval(monitor)
    await sleep(500)
    await browser.close().catch(() => {})
    await Promise.all(writes)
    report.success &&=
      !report.crashes.length && !report.errors.length && !report.httpErrors.length && !report.watchdogMs
    report.ended = new Date().toISOString()
    await save()
  }
  console.log(
    label,
    JSON.stringify({ success: report.success, crashes: report.crashes, elapsedMs: Date.now() - start }),
  )
  if (
    !report.success ||
    report.crashes.length ||
    report.errors.length ||
    report.httpErrors.length ||
    report.watchdogMs
  )
    process.exitCode = 1
}
