import { sampleOrbit } from './verify-seedthree-performance-orbit.mjs'
// A fresh browser for each route. Persist evidence in the driver as events arrive;
// a killed renderer cannot subsequently answer an evaluate or save its screenshot.
import { readFile, mkdir, writeFile, appendFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { loadavg, cpus, release } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'
import { launch, setup, installCamera, captureRelease } from './verify-seedthree-performance-browser.mjs'
import {
  formalCoverage,
  forestState,
  poseMatches,
  studyReady,
  stableWindow,
  order,
  distribution,
  explicitRelease,
} from './verify-seedthree-performance-summary.mjs'

const [manifest, output, ...cases] = process.argv.slice(2)
if (!manifest || !output)
  throw Error('Pass manifest, output directory and optional new-overview/new-triple/old-overview cases')
const cfg = JSON.parse(await readFile(manifest, 'utf8'))
if (
  !cfg.old?.profile ||
  !cfg.new?.profile ||
  cfg.old.profile === cfg.new.profile ||
  new URL(cfg.old.overview).origin === new URL(cfg.new.overview).origin
)
  throw Error('Use two independent local deployments')
for (const site of [cfg.old, cfg.new])
  for (const endpoint of [site.overview, site.triple]) {
    const url = new URL(endpoint)
    if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.searchParams.has('token'))
      throw Error('Use local routes and authEnv for credentials')
  }
const dir = join(output, 'smoke-' + randomUUID())
await mkdir(dir, { recursive: true, mode: 0o700 })
console.log(dir)
const alternating = cases[0] === 'abbaab'
const firstGroup = Number(cases[1] ?? 1),
  lastGroup = Number(cases[2] ?? 6)
if (
  alternating &&
  (cases.length > 3 ||
    !Number.isInteger(firstGroup) ||
    !Number.isInteger(lastGroup) ||
    firstGroup < 1 ||
    lastGroup > 6 ||
    firstGroup > lastGroup)
)
  throw Error('ABBAAB group range must be within 1..6')

if (alternating && (!cfg.sampleOrbit || !['near', 'far'].includes(cfg.requiredRing)))
  throw Error('ABBAAB needs a fixed-camera orbit study')
const entries = alternating
  ? order
      .map((side, i) => ({ label: i + 1 + '-' + side + '-overview', name: side + '-overview' }))
      .slice(firstGroup - 1, lastGroup)
  : (cases.length ? cases : ['new-overview', 'new-triple', 'old-overview']).map((name) => ({
      label: name,
      name,
    }))
const run = {
  id: dir.split('/').at(-1),
  protocol: alternating ? 'ABBAAB fixed 5s + orbit 15s' : 'formal smoke',
  started: new Date().toISOString(),
  camera: cfg.camera,
  requiredRing: cfg.requiredRing,
  config: cfg,
  groups: [],
  cpu: cpus()[0]?.model,
  kernel: release(),
  toolSha256: {},
  manifestSha256: createHash('sha256')
    .update(await readFile(manifest))
    .digest('hex'),
}
for (const name of ['smoke', 'browser', 'probe', 'orbit', 'summary']) {
  const filename = 'verify-seedthree-performance-' + name + '.mjs'
  run.toolSha256[filename] = createHash('sha256')
    .update(await readFile(new URL(filename, import.meta.url)))
    .digest('hex')
}
for (const { label, name } of entries) {
  const [side, route, variant] = name.split('-'),
    site = cfg[side],
    url = new URL(site[route])
  const disabled = variant === 'disabled'
  const reloadPair = variant === 'reload' && route === 'overview'
  if (variant && !reloadPair && !(side === 'new' && route === 'overview' && disabled))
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
    contextEvents: [],
    last: null,
    success: false,
  }
  report.loadBefore = {
    load: loadavg(),
    gpu: cfg.gpuBusyFile
      ? await readFile(cfg.gpuBusyFile, 'utf8')
          .then((v) => Number(v.trim()))
          .catch(() => null)
      : null,
    mem: (await readFile('/proc/meminfo', 'utf8').catch(() => ''))
      .split('\n')
      .filter((s) => /^(MemAvailable|SwapFree):/.test(s)),
  }
  const browser = await launch()
  report.browser = browser.version()
  report.metrics = {
    coldSubjectDrawnMs: null,
    coldNearMs: null,
    coldStableStudyMs: null,
    hotSubjectDrawnMs: null,
    hotNearMs: null,
    hotSixSettledMs: null,
    hotStableStudyMs: null,
    coldProgramFirstFrameMs: null,
    hotProgramFirstFrameMs: null,
    coldSixSettledMs: null,
  }
  const save = () => writeFile(join(dir, label + '.json'), JSON.stringify(report, null, 2))
  const stream = join(dir, label + '.jsonl')
  const start = Date.now()
  let phase = 'load'
  const hardLimit = (cfg.smokeTimeoutMs ?? 60000) * (reloadPair ? 2 : 1) + (cfg.sampleOrbit ? 45000 : 15000)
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
      const load = loadavg()
      record('host', { meminfo, load, gpuBusyPercent: busy })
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
    const camera = cfg.camera ?? { name: '恩上大桥', position: [-240, 283, 620], target: [94, 82, 300] }
    if ((cfg.overrideCamera || site.workloadFilter) && route === 'overview')
      await installCamera(ctx, site, cfg.overrideCamera ? camera : null)
    if (disabled) {
      const path = new URL('/twin/api/formal-scene?layout=layout-overview', url).href
      await ctx.route(path, async (route) => {
        try {
          const response = await route.fetch()
          const spec = await response.json()
          const models = {}
          for (const [key, input] of Object.entries(spec.vegetationInputs)) {
            const { provenance, ...payload } = input
            const normalized = () =>
              createHash('sha256')
                .update(JSON.stringify(payload, null, 2) + '\n')
                .digest('hex')
            const before = normalized()
            if (before !== provenance.effectiveSha256 || provenance.enabledPresetIds?.length !== 2)
              throw Error('Unverified enabled input ' + key)
            const changed = []
            for (const preset of payload.presets) {
              if (provenance.enabledPresetIds.includes(preset.id) && preset.config.enabled) {
                preset.config.enabled = false
                changed.push(preset.id)
              }
            }
            const after = normalized()
            if (changed.length !== 2 || after !== provenance.sourceSha256)
              throw Error('Disabled response differs from the source snapshot ' + key)
            input.provenance = { ...provenance, effectiveSha256: after, enabledPresetIds: [] }
            if (provenance.catalogSourceSha256)
              input.provenance.catalogEffectiveSha256 = provenance.catalogSourceSha256
            models[key] = { before, after, changed }
          }
          const terrainInput = models['assets:1/9779'] ?? models['1/9779']
          if (!terrainInput) throw Error('Missing terrain input')
          report.inputOverride = {
            ...terrainInput,
            models,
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
    await page.exposeBinding('ac4ContextEvent', (_source, receipt) => {
      const event = { ...receipt, phase }
      report.contextEvents.push(event)
      record('webgl-context', event)
      if (event.name === 'webglcontextlost' && phase !== 'release')
        report.errors.push('WebGL context lost during ' + phase)
    })
    await page.exposeBinding('ac4FormalIssue', (_source, event) => {
      record('formal-issue', event)
      report.errors.push([event.slot, event.message, ...event.issues].filter(Boolean).join(' · '))
    })
    await page.addInitScript(() => {
      if (location.pathname.startsWith('/twin/scene-')) {
        const last = new WeakMap()
        const observer = new MutationObserver((records) => {
          for (const change of records) {
            const part = change.target.closest?.('.formal-part')
            if (!part) continue
            if (change.type === 'childList' && !change.target.closest('.formal-error,details')) continue
            const message = part.querySelector('.formal-error')?.textContent ?? ''
            const issues = Array.from(part.querySelectorAll('details li'), (li) => li.textContent)
            if (part.dataset.state !== 'error' && !issues.length) continue
            const signature = JSON.stringify([message, issues])
            if (last.get(part) === signature) continue
            last.set(part, signature)
            void window.ac4FormalIssue({ ms: performance.now(), ...part.dataset, message, issues })
          }
        })
        observer.observe(document, {
          subtree: true,
          childList: true,
          attributes: true,
          attributeFilter: ['data-state'],
        })
      }
      for (const name of ['webglcontextlost', 'webglcontextrestored'])
        addEventListener(
          name,
          (event) => {
            void window.ac4ContextEvent({
              name,
              ms: performance.now(),
              message: event.statusMessage ?? null,
              slot: event.target.closest?.('.formal-part')?.dataset.slot,
            })
          },
          true,
        )
    })
    page.on('console', (message) => {
      if (['warning', 'error'].includes(message.type()))
        record('console', { kind: message.type(), text: message.text().slice(0, 600) })
    })
    page.on('crash', () => record('page.crash', {}))
    page.on('pageerror', (e) => {
      report.errors.push(e.message.slice(0, 200))
      record('pageerror', e.message.slice(0, 200))
    })
    const cdp = await ctx.newCDPSession(page)
    const paths = new Map()
    let visit = 'cold'
    const cacheRows = new Map()
    if (reloadPair) {
      report.navigations = {}
      report.cacheReceipts = []
      cdp.on('Network.requestServedFromCache', ({ requestId }) => {
        const hit = cacheRows.get(requestId)
        if (hit) hit.servedFromCache = true
      })
      cdp.on('Network.responseReceivedExtraInfo', ({ requestId, statusCode }) => {
        const hit = cacheRows.get(requestId)
        if (hit) hit.networkStatus = statusCode
      })
    }
    let downloaded = 0,
      finished = 0,
      requests = 0
    cdp.on('Network.requestWillBeSent', ({ requestId, request }) => {
      requests++
      const path = new URL(request.url).pathname.slice(0, 220)
      paths.set(requestId, path)
      if (site.workloadFilter?.exclusivePaths.includes(path))
        report.errors.push('Requested excluded-only asset ' + path)
      if (reloadPair && path !== '/__ac4_release__') {
        const receipt = { visit, path }
        cacheRows.set(requestId, receipt)
        report.cacheReceipts.push(receipt)
      }
    })
    cdp.on('Network.responseReceived', ({ requestId, response }) => {
      const hit = cacheRows.get(requestId)
      if (hit)
        Object.assign(hit, {
          status: response.status,
          disk: response.fromDiskCache === true,
          serviceWorker: response.fromServiceWorker === true,
          cacheControl:
            Object.entries(response.headers).find(([k]) => k.toLowerCase() === 'cache-control')?.[1] ?? null,
        })
      if (response.status >= 400) report.httpErrors.push([response.status, paths.get(requestId)])
    })
    cdp.on('Network.loadingFinished', ({ requestId, encodedDataLength }) => {
      const hit = cacheRows.get(requestId)
      if (hit) hit.bytes = encodedDataLength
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
    let deadline = Date.now() + (cfg.smokeTimeoutMs ?? 60000)
    await page.goto(url.href, { waitUntil: 'commit', timeout: 30000 })
    let aimed = false
    let stable = null
    while (Date.now() < deadline && !report.crashes.length) {
      const snap = await page.evaluate(() => {
        const views = window.__ac4.views().map(({ dataset, ...v }) => ({
          ...v,
          veg: dataset.vegetation ? JSON.parse(dataset.vegetation) : null,
        }))
        return {
          now: performance.now(),
          timeOrigin: performance.timeOrigin,
          workloadFilter: window.__ac4PlacementFilter ?? null,
          navigationType: performance.getEntriesByType('navigation')[0]?.type ?? null,
          slots: [...document.querySelectorAll('.formal-part')].map((el) => ({
            ...el.dataset,
            message: el.querySelector('.formal-error')?.textContent ?? null,
            issues: [...el.querySelectorAll('details li')].map((li) => li.textContent),
          })),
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
        await page.getByRole('combobox', { name: '取景预设' }).selectOption({ label: camera.name })
        aimed = true
      }
      const coverage = view?.veg ? formalCoverage(view.veg) : snap.legacy
      const state = forestState(
        coverage,
        site.expectedMeshes,
        view?.veg?.covers?.length ?? view?.coverObjects,
        site.expectedEmptyMeshes,
      )
      report.cameraWitness = poseMatches(view, camera)
      const meminfo = (await readFile('/proc/meminfo', 'utf8').catch(() => ''))
        .split('\n')
        .filter((s) => /^(MemAvailable|SwapFree):/.test(s))
      report.last = {
        ...snap,
        visit,
        coverage,
        state,
        meminfo,
        requests,
        finished,
        downloaded,
        pending: [...paths.values()].slice(-20),
      }
      record('snapshot', report.last)
      if (view?.triangles > 0 && report.cameraWitness) {
        report.metrics[visit + 'SubjectDrawnMs'] ??= snap.now
        report.metrics[visit + 'ProgramFirstFrameMs'] ??= view.programFirstFrameMs
        if (state.near) report.metrics[visit + 'NearMs'] ??= snap.now
      }
      const errors = snap.slots.filter((s) => s.state === 'error' || s.issues.length)
      if (errors.length) {
        report.failure = errors.map((s) => s.slot + ' ' + s.message + ' ' + s.issues.join(' ')).join(' | ')
        await save()
        console.log(label, report.failure)
        break
      }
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
      const signature = JSON.stringify([
        view?.placements,
        coverage.map((r) => [r.mesh, r.slots, r.near, r.far, r.quality]),
      ])
      const targetDrawn =
        site.nearTarget == null ||
        coverage.some((r) => r.mesh === site.nearTarget && r.near === site.nearCount && r.nearDrawn > 0)
      const ready =
        (!site.workloadFilter || snap.workloadFilter?.after === site.workloadFilter.after) &&
        report.cameraWitness &&
        (site.expectedPlacements == null || view?.placements === site.expectedPlacements) &&
        (cfg.requiredRing !== 'near' || targetDrawn) &&
        studyReady(coverage, state, cfg.requiredRing, site.expectedSlots)
      const fullScene =
        site.legacy ||
        (view?.state === 'ready' && (site.expectedMounted == null || view.mounted === site.expectedMounted))
      if (ready && fullScene) report.metrics[visit + 'SixSettledMs'] ??= snap.now
      stable = stableWindow(stable, signature, snap.now, ready && fullScene)
      if (
        route === 'triple'
          ? snap.views.length === 3 &&
            snap.views.every((v) => (site.legacy || v.state === 'ready') && v.mounted > 0 && v.triangles > 0)
          : stable &&
            snap.now - stable.ms >= 1000 &&
            view?.triangles > 0 &&
            (site.legacy ||
              (view.state === 'ready' &&
                (site.expectedMounted == null || view.mounted === site.expectedMounted)))
      ) {
        if (route === 'overview') report.metrics[visit + 'StableStudyMs'] = snap.now
        if (
          cfg.capturePlacementMembers &&
          (site.legacy || site.captureFormalMembers) &&
          route === 'overview'
        ) {
          const members = await page.evaluate(
            ({ legacy, matrices }) =>
              legacy ? window.__ac4.placementMembers(matrices) : window.ac4FormalMembers(),
            { legacy: site.legacy, matrices: !!site.captureTransforms },
          )
          const filename = label + '-' + visit + '-members.json'
          const content = JSON.stringify(members)
          await writeFile(join(dir, filename), content)
          report.placementMembers ??= {}
          report.placementMembers[visit] = {
            filename,
            count: members.length,
            sha256: createHash('sha256').update(content).digest('hex'),
          }
          if (site.expectedPlacements != null && members.length !== site.expectedPlacements)
            throw Error('Business member identities missing')
        }
        if (reloadPair) {
          const screen = join(dir, label + '-' + visit + '.png')
          await page.screenshot({ path: screen, timeout: 10000 })
          report.navigations[visit] = {
            timeOrigin: snap.timeOrigin,
            navigationType: snap.navigationType,
            coverage,
            view,
            metrics: { ...report.metrics },
            cameraWitness: report.cameraWitness,
          }
          if (visit === 'cold') {
            await page.evaluate(() => {
              sessionStorage.removeItem('ac4-release')
              window.__ac4.watchRelease()
            })
            await save()
            phase = 'release'
            visit = 'hot'
            await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 45000 })
            const receipt = await page.evaluate(() => JSON.parse(sessionStorage.getItem('ac4-release')))
            report.navigations.cold.release = receipt
            report.navigations.cold.explicitRelease = explicitRelease(receipt)
            const origin = await page.evaluate(() => performance.timeOrigin)
            if (origin === snap.timeOrigin) throw Error('Warm navigation did not create a new document')
            phase = 'load'
            aimed = false
            stable = null
            deadline = Date.now() + (cfg.smokeTimeoutMs ?? 60000)
            continue
          }
        }
        if (!reloadPair && cfg.sampleOrbit && route === 'overview') {
          phase = 'orbit'
          report.orbit = { dispatchMs: [] }
          await sampleOrbit(page, report.orbit, {
            camera,
            viewport: { width: 1424, height: 805 },
            timeout: 12000,
            screenshot: join(dir, label + '-fixed.png'),
          })
          if (
            site.expectedPlacements != null &&
            [report.orbit.before, report.orbit.midpoint, report.orbit.after].some(
              (v) => v?.placements !== site.expectedPlacements,
            )
          )
            throw Error('Mounted placement count changed during orbit')
          const atStart = report.orbit.before.dataset.vegetation
            ? formalCoverage(JSON.parse(report.orbit.before.dataset.vegetation))
            : report.orbit.legacyCoverageBefore
          if (
            cfg.requiredRing === 'near' &&
            site.nearTarget != null &&
            !atStart.some((r) => r.mesh === site.nearTarget && r.near === site.nearCount && r.nearDrawn > 0)
          )
            throw Error('Expected near colour draw missing at orbit start')
        }
        report.success = true
        break
      }
      await sleep(450)
    }
    if (!report.crashes.length && report.last?.views?.length)
      await page
        .screenshot({ path: join(dir, label + '.png'), timeout: 5000 })
        .catch((e) => report.errors.push(e.message.split('\n')[0]))
    if (report.success) {
      phase = 'release'
      report.release = await captureRelease(page, 8000)
      report.explicitRelease = explicitRelease(report.release)
      if (reloadPair && report.navigations.hot)
        Object.assign(report.navigations.hot, {
          release: report.release,
          explicitRelease: report.explicitRelease,
        })
    }
    if (!report.success && !report.failure)
      report.failure = 'Required camera, scene, settled coverage or colour draw missing at deadline'
  } catch (e) {
    report.success = false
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
    run.groups.push({
      label,
      side,
      success: report.success,
      failure: report.failure ?? null,
      errors: report.errors,
      httpErrors: report.httpErrors,
      stationaryP95Ms: report.success ? (report.orbit?.stationary?.p95Ms ?? null) : null,
      inputP95Ms: report.success ? (report.orbit?.input?.p95Ms ?? null) : null,
      explicitRelease: report.explicitRelease ?? null,
    })
    run.summary = Object.fromEntries(
      ['old', 'new'].map((side) => [
        side,
        Object.fromEntries(
          ['stationaryP95Ms', 'inputP95Ms'].map((key) => [
            key,
            distribution(run.groups.filter((g) => g.side === side).map((g) => g[key])),
          ]),
        ),
      ]),
    )
    await writeFile(join(dir, 'run.json'), JSON.stringify(run, null, 2))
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
