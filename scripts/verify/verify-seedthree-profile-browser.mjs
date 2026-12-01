#!/usr/bin/env node
// One profile per invocation. Raw evidence is intentionally append-only under /tmp.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { chromium } from 'playwright'
import { validateManifest } from './verify-seedthree-packages-lib.mjs'
import { installProbe } from './verify-seedthree-performance-probe.mjs'
import { captureRelease } from './verify-seedthree-performance-browser.mjs'
import { explicitRelease } from './verify-seedthree-performance-summary.mjs'

const [manifestPath, profileId, evidenceRoot = '/tmp/issue8-seedthree-browser'] = process.argv.slice(2)
const selectedProfiles = ['host-only', 'no-renderer', 'api-major-mismatch', 'package-a', 'package-b', 'disabled']
const manifestNotes = []
if (!manifestPath || !profileId || profileId === '--help') {
  console.log('Usage: node scripts/verify/verify-seedthree-profile-browser.mjs <manifest.json> <profile-id> [evidence-root]')
  console.log(`Runs exactly one browser case. Supported profile ids: ${selectedProfiles.join(', ')}`)
  process.exit(profileId === '--help' ? 0 : 2)
}
if (!selectedProfiles.includes(profileId)) throw Error('This browser task does not include profile: ' + profileId)

const manifestBytes = await readFile(manifestPath)
const manifest = JSON.parse(manifestBytes.toString('utf8'))
const validationManifest = structuredClone(manifest)
const declaredHostOnly = validationManifest.profiles?.find(profile => profile.id === 'host-only')
if (declaredHostOnly?.kind === 'static-host') {
  declaredHostOnly.kind = 'scene'
  manifestNotes.push('host-only declares static-host; AC1 browser scope uses scene based on observed formal overview/triple HTTP entries')
}
const profiles = validateManifest(validationManifest)
const profile = profiles.get(profileId)
const base = new URL(profile.baseUrl)

const cameras = {
  near: { name: 'AC2 acceptance near', position: [-1.209, 128.5, 29.712], target: [-1.209, 112.5, -8.288] },
  mid: { name: 'AC2 acceptance mid', position: [-1.209, 183.5, 116.712], target: [-1.209, 117.5, -8.288] },
  far: { name: 'AC2 acceptance far', position: [-1.209, 217.5, 236.712], target: [-1.209, 117.5, -8.288] },
}
const timeoutMs = Number(process.env.SEEDTHREE_BROWSER_TIMEOUT_MS || 120000)
const runDir = join(evidenceRoot, new Date().toISOString().replaceAll(':', '').replaceAll('.', '-') + `-${profileId}-${process.pid}`)
await mkdir(runDir, { recursive: true, mode: 0o700 })
const report = {
  protocol: 'issue-8-seedthree-profile-browser-v1', startedAt: new Date().toISOString(), profile: profileId,
  baseUrl: base.origin, expected: profile.expected, manifestSha256: createHash('sha256').update(manifestBytes).digest('hex'),
  scope: 'one authenticated browser profile; formal-scene only; no profile deployment changes', manifestNotes,
  cameraOverrides: cameras, browser: null, cases: [], requests: [], responses: [], consoleErrors: [], pageErrors: [], failures: [], success: false,
}
const reportPath = join(runDir, 'report.json')
const save = () => writeFile(reportPath, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 })
const recordFailure = error => report.failures.push({ at: new Date().toISOString(), message: error instanceof Error ? error.stack || error.message : String(error) })
const persistError = async error => { recordFailure(error); await save() }
console.log(runDir)

let browser
let context
let releasePendingModule
try {
  let loginValue = process.env[profile.loginUrlEnv]
  if (!loginValue && process.env.SEEDTHREE_AUTH_FILE) {
    let auth
    try { auth = JSON.parse(await readFile(process.env.SEEDTHREE_AUTH_FILE, 'utf8')) }
    catch { throw Error('private login file could not be read (values redacted)') }
    loginValue = auth?.[profile.loginUrlEnv]
  }
  if (!loginValue) throw Error(`${profile.loginUrlEnv} is not set`)
  let login
  try { login = new URL(loginValue) }
  catch { throw Error(`${profile.loginUrlEnv} is not a valid local login URL (value redacted)`) }
  if (login.origin !== base.origin) throw Error(`${profile.id} login URL must use its profile origin`)
  browser = await chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    args: ['--enable-gpu', '--use-angle=vulkan', '--enable-features=Vulkan', '--use-vulkan=native',
      '--ignore-gpu-blocklist', '--disable-back-forward-cache', '--disable-renderer-backgrounding'],
  })
  report.browser = await browser.version()
  context = await browser.newContext({ viewport: { width: 1424, height: 805 }, deviceScaleFactor: 1 })
  await context.addInitScript(installProbe)
  await context.addInitScript(({ cameras }) => {
    const presets = Object.entries(cameras).map(([, camera]) => ({ ...camera, rotationAngle: 0 }))
    const originalJson = Response.prototype.json
    Response.prototype.json = async function () {
      const data = await originalJson.call(this)
      if (this.ok && new URL(this.url).pathname === '/twin/api/formal-scene') {
        const untouched = slot => JSON.stringify({
          ...slot,
          cameras: undefined,
          baseline: { ...slot.baseline, camera: undefined },
        })
        const before = data.slots.map(untouched)
        for (const slot of data.slots) {
          slot.cameras = [...presets, ...(slot.cameras || []).filter(row => !presets.some(preset => preset.name === row.name))]
          slot.baseline.camera = presets[0]
        }
        if (JSON.stringify(before) !== JSON.stringify(data.slots.map(untouched)))
          throw Error('Camera fixture changed layout discovery, geometry, or bindings')
        window.__ac2LayoutCameraReceipt = { slots: data.slots.length, presetNames: presets.map(row => row.name) }
      }
      return data
    }
    const counts = new WeakMap()
    for (const proto of new Set([globalThis.WebGLRenderingContext?.prototype, globalThis.WebGL2RenderingContext?.prototype].filter(Boolean))) {
      if (!proto) continue
      for (const name of ['drawElementsInstanced', 'drawArraysInstanced', 'drawElementsInstancedANGLE', 'drawArraysInstancedANGLE']) {
        const original = proto[name]
        if (!original) continue
        proto[name] = function (...args) {
          const row = counts.get(this) || { colorDraws: 0, lastInstanceCount: 0, lastTarget: null }
          const instanceCount = name.includes('Elements') ? args[4] : args[3]
          const defaultFramebuffer = this.getParameter(this.FRAMEBUFFER_BINDING) === null
          if (this.canvas?.isConnected && defaultFramebuffer && Number.isInteger(instanceCount) && instanceCount > 0) {
            row.colorDraws++
            row.lastInstanceCount = instanceCount
            row.lastTarget = { tag: this.canvas.tagName, connected: this.canvas.isConnected, width: this.canvas.width, height: this.canvas.height }
          }
          counts.set(this, row)
          return original.apply(this, args)
        }
      }
    }
    window.__ac2InstancedDraws = canvas => {
      const gl = canvas && (canvas.getContext('webgl2') || canvas.getContext('webgl'))
      const row = gl && counts.get(gl)
      return { target: Boolean(gl && gl.canvas === canvas), colorDraws: row?.colorDraws || 0,
        lastInstanceCount: row?.lastInstanceCount || 0, lastTarget: row?.lastTarget ?? null }
    }
  }, { cameras })
  const page = await context.newPage()
  page.on('request', request => {
    const url = new URL(request.url())
    if (url.origin === base.origin) report.requests.push({ method: request.method(), path: url.pathname, type: request.resourceType() })
  })
  page.on('response', async response => {
    const url = new URL(response.url())
    if (url.origin === base.origin && url.pathname.startsWith('/seedthree/'))
      report.responses.push({ path: url.pathname, status: response.status(), contentType: response.headers()['content-type'] ?? '' })
  })
  page.on('console', message => { if (message.type() === 'error') report.consoleErrors.push(message.text()) })
  page.on('pageerror', error => report.pageErrors.push(error.message))

  let loginResponse
  try { loginResponse = await context.request.get(login.href, { timeout: timeoutMs }) }
  catch { throw Error('local login bootstrap request failed (URL redacted)') }
  assert.ok(loginResponse.status() < 400, `local login bootstrap failed (HTTP ${loginResponse.status()})`)
  const overview = new URL('/twin/scene-overview', base).href
  const api = new URL('/twin/api/formal-scene?layout=layout-overview', base).href
  const caseReport = { id: profileId, loginStatus: loginResponse.status(), layout: null, cameras: [], picking: null, compatibility: null, contextLoss: null, tripleRelease: null }
  report.cases.push(caseReport)
  await page.goto(overview, { waitUntil: 'domcontentloaded', timeout: timeoutMs })

  const layoutResponse = await page.request.get(api, { timeout: timeoutMs })
  assert.equal(layoutResponse.status(), 200, 'formal-scene API must respond successfully')
  const payload = await layoutResponse.json()
  assert.equal(payload.id, 'layout-overview')
  const descriptor = payload.vegetationRenderer ?? null
  if (profile.expected.renderer) {
    assert.equal(descriptor?.apiMajor, profile.expected.apiMajor)
    assert.equal(descriptor?.version, profile.expected.version)
    assert.ok(descriptor.moduleUrl && descriptor.textureRoot)
  } else assert.equal(descriptor, null)
  caseReport.layout = {
    status: layoutResponse.status(), slots: payload.slots.length,
    geometries: payload.slots.map(slot => slot.geometries.map(row => ({ modelId: row.modelId, versionId: row.versionId, placementId: row.placementId, vegetationBound: row.vegetationBound ?? false, vegetationEnabled: row.vegetationEnabled ?? false }))),
    renderer: descriptor,
  }
  await save()

  const isFixture = Boolean(profile.fixture)
  const shouldLoadPackage = ['package-a', 'package-b'].includes(profileId)
  const part = page.locator('.formal-part[data-slot="screen-a"]')
  const canvas = part.locator('canvas')
  const awaitReady = async () => page.waitForFunction(() => {
    const p = document.querySelector('.formal-part[data-slot="screen-a"]')
    const c = p?.querySelector('canvas')
    return p?.dataset.state === 'ready' && c && Number(c.dataset.triangles) > 0
  }, null, { timeout: timeoutMs })
  const readTerrain = () => canvas.evaluate(c => ({ dataset: { ...c.dataset }, part: { state: c.closest('.formal-part')?.dataset.state, container: c.closest('.formal-part')?.dataset.container } }))

  if (shouldLoadPackage || isFixture) {
    const cameraNames = shouldLoadPackage ? Object.keys(cameras) : ['near']
    for (const cameraName of cameraNames) {
      const camera = cameras[cameraName]
      if (cameraName !== 'near')
        await page.getByRole('combobox', { name: '取景预设' }).selectOption({ label: camera.name })
      await page.waitForFunction(expected => {
        const canvas = document.querySelector('.formal-part[data-slot="screen-a"] canvas')
        if (!canvas) return false
        const actual = [JSON.parse(canvas.dataset.cameraPosition || 'null'), JSON.parse(canvas.dataset.cameraTarget || 'null')]
        return actual.every((row, i) => row?.length === 3 && expected[i].every((value, j) => Math.abs(value - row[j]) < 0.05))
      }, [camera.position, camera.target], { timeout: 10000 })
      await awaitReady()
      const evidence = await readTerrain()
      assert.equal(evidence.part.state, 'ready')
      assert.ok(Number(evidence.dataset.terrainMeshes) > 0, 'the real 1/v9779 terrain must mount')
      const views = await page.evaluate(() => window.__ac4.views())
      assert.ok(views.some(view => view.width > 0 && view.state === 'ready'))
      const pose = await canvas.evaluate(c => ({ position: JSON.parse(c.dataset.cameraPosition), target: JSON.parse(c.dataset.cameraTarget) }))
      for (const key of ['position', 'target'])
        assert.ok(pose[key].every((value, index) => Math.abs(value - camera[key][index]) < 0.05), `camera ${cameraName} ${key} drifted`)
      const vegetation = await canvas.evaluate(c => {
        try { return JSON.parse(c.dataset.vegetation || 'null') } catch { return null }
      })
      const cover = vegetation?.covers?.find(row => String(row.meshNodeId) === '1718569') ?? null
      const terrainBinding = payload.slots.flatMap(slot => slot.geometries).find(row => row.modelId === 1 && row.versionId === 9779)
      assert.ok(terrainBinding, 'the formal layout must discover terrain model 1/v9779')
      assert.ok(evidence.dataset.terrainMeshes && Number(evidence.dataset.terrainMeshes) > 0, 'the formal view must mount real terrain meshes')
      if (shouldLoadPackage) {
        assert.ok(terrainBinding.vegetationBound && terrainBinding.vegetationEnabled, '1/v9779 must carry the enabled real vegetation binding')
        await page.waitForFunction(() => {
          try { return JSON.parse(document.querySelector('.formal-part[data-slot="screen-a"] canvas')?.dataset.vegetation || 'null')?.covers?.some(row => String(row.meshNodeId) === '1718569') }
          catch { return false }
        }, null, { timeout: timeoutMs })
        await page.waitForFunction(layer => {
          try {
            const row = JSON.parse(document.querySelector('.formal-part[data-slot="screen-a"] canvas')?.dataset.vegetation || 'null')?.covers?.find(item => String(item.meshNodeId) === '1718569')
            const instances = row?.tiers?.reduce((sum, tier) => sum + (tier[layer] || 0), 0) ?? 0
            return Number.isFinite(row?.firstDrawMs?.[layer]) && row.firstDrawMs[layer] >= 0 && instances > 0
          } catch { return false }
        }, cameraName, { timeout: timeoutMs })
      }
      const latestCover = await canvas.evaluate(c => {
        try { return JSON.parse(c.dataset.vegetation || 'null')?.covers?.find(row => String(row.meshNodeId) === '1718569') ?? null }
        catch { return null }
      })
      if (shouldLoadPackage) assert.ok(latestCover, 'mesh 1718569 must bind the official terrain vegetation input')
      const currentTierInstances = latestCover?.tiers?.reduce((sum, tier) => ({
          near: sum.near + (tier.near || 0), mid: sum.mid + (tier.mid || 0), far: sum.far + (tier.far || 0),
        }), { near: 0, mid: 0, far: 0 }) ?? null
      if (shouldLoadPackage) {
        assert.ok(Number.isFinite(latestCover.firstDrawMs?.[cameraName]) && latestCover.firstDrawMs[cameraName] >= 0,
          `${cameraName} firstDrawMs must be an actual draw witness`)
        assert.ok(currentTierInstances?.[cameraName] > 0, `${cameraName} current tier instance count must be positive`)
      }
      caseReport.cameras.push({ name: cameraName, pose, terrain: evidence, vegetation: latestCover ? {
        meshNodeId: latestCover.meshNodeId, slots: latestCover.slots, pending: latestCover.pending, errors: latestCover.errors,
        firstDrawMs: latestCover.firstDrawMs, tiers: latestCover.tiers, currentTierInstances,
      } : null })
      if (cameraName === 'near' && isFixture) {
        const hit = payload.slots.flatMap(slot => slot.geometries).find(row => row.modelId === 99001 && row.versionId === 99002 && row.placementId === 99003)
        assert.ok(hit, 'acceptance picking placement 99001/99002/99003 must be present in ordinary geometries')
        const box = await canvas.boundingBox()
        assert.ok(box)
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
        await page.waitForFunction(() => {
          const p = document.querySelector('.formal-part[data-slot="screen-a"]')
          return p?.dataset.pickedModel === '99001' && p.dataset.pickedVersion === '99002' && p.dataset.pickedPlacement === '99003'
        }, null, { timeout: 5000 })
        caseReport.picking = { modelId: 99001, versionId: 99002, placementId: 99003, passed: true, camera: cameraName }
      }
      await page.screenshot({ path: join(runDir, `${cameraName}.png`) })
      await save()
    }
  } else if (profileId !== 'host-only') {
    await awaitReady()
    caseReport.cameras.push({ name: 'profile-default', terrain: await readTerrain() })
  } else {
    assert.ok(payload.slots.length > 0 && payload.slots.every(slot => slot.geometries.length === 0),
      'host-only overview must expose empty asset slots')
    await page.waitForFunction(expected => document.querySelectorAll('.formal-part').length === expected, payload.slots.length, { timeout: timeoutMs })
    const slots = await page.locator('.formal-part').evaluateAll(parts => parts.map(part => ({ slot: part.dataset.slot, container: part.dataset.container })))
    assert.deepEqual(slots, payload.slots.map(slot => ({ slot: slot.baseline.slot.id, container: slot.baseline.container.id })))
    caseReport.hostOnlyOverview = { path: '/twin/scene-overview', slots, geometries: 0, waitedForReady: false }
    await page.screenshot({ path: join(runDir, 'host-only-overview.png'), fullPage: true })
  }

  const packageRequests = () => report.requests.filter(row => row.path.startsWith('/seedthree/'))
  const modulePath = descriptor?.moduleUrl ? new URL(descriptor.moduleUrl, base).pathname : null
  const texturePath = descriptor?.textureRoot ? new URL(descriptor.textureRoot, base).pathname.replace(/\/$/, '') + '/bark/red_maple_albedo.png' : null
  if (shouldLoadPackage) {
    await page.waitForFunction(paths => paths.every(path => performance.getEntriesByType('resource').some(entry => new URL(entry.name).pathname === path)), [modulePath, texturePath], { timeout: timeoutMs })
    assert.ok(packageRequests().some(row => row.path === modulePath), 'the advertised official module must be requested')
    assert.ok(packageRequests().some(row => row.path === texturePath), 'the official bark texture must be requested')
    assert.ok(report.responses.some(row => row.path === modulePath && row.status === 200 && /javascript|ecmascript/i.test(row.contentType)), 'official module response must be JavaScript')
    assert.ok(report.responses.some(row => row.path === texturePath && row.status === 200), 'official texture response must succeed')
  } else assert.equal(packageRequests().length, 0, 'profile without active AC2 package must make no package asset requests')
  if (profileId === 'disabled') assert.equal(packageRequests().length, 0, 'disabled acceptance preset must make no package requests')
  caseReport.packageRequests = packageRequests()
  await save()

  if (isFixture) {
    if (!caseReport.picking) throw Error('Acceptance pick target was not exercised on its deterministic near view')
  } else caseReport.picking = { skipped: 'host-only profile does not declare the acceptance asset fixture' }

  if (shouldLoadPackage) {
    // Hold the real ES-module response while ordinary terrain/model rendering remains usable.
    caseReport.compatibility = { modulePath, pendingImport: false, terrainDrawnBeforeModule: false, pickedBeforeModule: false, twoAssetsComplete: false, generationReplaced: false, activeViewMountedAfterModule: false }
    await page.route(url => {
      return url.origin === base.origin && url.pathname === modulePath
    }, async route => {
      caseReport.compatibility.moduleRequestPausedAt = new Date().toISOString()
      await save()
      await new Promise(resolve => { releasePendingModule = resolve })
      await route.continue()
    })
    const pendingModule = page.waitForRequest(request => new URL(request.url()).pathname === modulePath, { timeout: timeoutMs })
    await page.goto(overview, { waitUntil: 'domcontentloaded', timeout: timeoutMs })
    await pendingModule
    caseReport.compatibility.pendingImport = true
    await page.waitForFunction(() => {
      const p = document.querySelector('.formal-part[data-slot="screen-a"]')
      const c = p?.querySelector('canvas')
      return c && Number(c.dataset.triangles) > 0 && Number(c.dataset.mountedCount) === 2 && p.dataset.phase === 'settled' && p.dataset.state === 'ready'
    }, null, { timeout: timeoutMs })
    caseReport.compatibility.terrainDrawnBeforeModule = true
    const pickBox = await canvas.boundingBox()
    if (pickBox) {
      await page.mouse.click(pickBox.x + pickBox.width / 2, pickBox.y + pickBox.height / 2)
      await page.waitForFunction(() => document.querySelector('.formal-part[data-slot="screen-a"]')?.dataset.pickedPlacement === '99003', null, { timeout: 5000 })
      caseReport.compatibility.pickedBeforeModule = true
    }
    assert.ok(caseReport.compatibility.pickedBeforeModule, 'ordinary model must remain pickable while the package import is pending')
    await page.waitForFunction(() => {
      const wanted = new Set(['/seedthree-acceptance/models/9779', '/seedthree-acceptance/models/99002'])
      const seen = performance.getEntriesByType('resource').map(row => new URL(row.name).pathname)
      return [...wanted].every(path => seen.includes(path))
    }, null, { timeout: timeoutMs })
    caseReport.compatibility.twoAssetsComplete = true
    const oldCanvas = await canvas.elementHandle()
    await page.evaluate(() => {
      const container = document.querySelector('.formal-part[data-slot="screen-a"]')?.dataset.container
      const channel = new BroadcastChannel('tunnel-formal-space-bindings')
      channel.postMessage(container)
      channel.close()
    })
    if (oldCanvas) await page.waitForFunction(canvas => !canvas.isConnected, oldCanvas, { timeout: timeoutMs })
    caseReport.compatibility.generationReplaced = oldCanvas ? !(await oldCanvas.evaluate(node => node.isConnected).catch(() => false)) : false
    assert.ok(caseReport.compatibility.generationReplaced, 'binding generation must release the old view before package completion')
    releasePendingModule?.()
    releasePendingModule = undefined
    await awaitReady()
    caseReport.compatibility.activeViewMountedAfterModule = true
    assert.equal(await page.locator('.formal-part[data-state="ready"] canvas').count(), 1, 'late module result may mount only in the live view')
    await page.waitForFunction(() => {
      try { return JSON.parse(document.querySelector('.formal-part[data-state="ready"] canvas')?.dataset.vegetation || 'null')?.covers?.some(row => String(row.meshNodeId) === '1718569') }
      catch { return false }
    }, null, { timeout: timeoutMs })
    caseReport.compatibility.liveCoverAfterModule = await page.locator('.formal-part[data-state="ready"] canvas').evaluate(c => {
      try { return JSON.parse(c.dataset.vegetation || 'null').covers.map(row => row.meshNodeId) } catch { return [] }
    })
    await page.unrouteAll({ behavior: 'wait' })
  }

  // Exercise context restoration on an active instanced vegetation view.
  if (shouldLoadPackage) {
    await page.goto(overview, { waitUntil: 'domcontentloaded', timeout: timeoutMs })
    await awaitReady()
    const restored = await canvas.evaluate(async c => {
      const gl = c.getContext('webgl2') || c.getContext('webgl')
      const ext = gl?.getExtension('WEBGL_lose_context')
      if (!gl || !ext) return { supported: false }
      const before = window.__ac2InstancedDraws(c)
      const loss = new Promise(resolve => c.addEventListener('webglcontextlost', event => { event.preventDefault(); resolve(true) }, { once: true }))
      ext.loseContext()
      if (!await Promise.race([loss, new Promise(resolve => setTimeout(() => resolve(false), 5000))])) throw Error('WebGL context loss event missing')
      const restoration = new Promise(resolve => c.addEventListener('webglcontextrestored', () => resolve(true), { once: true }))
      // The shipped renderer harness allows the driver to settle after loss before requesting restoration.
      await new Promise(resolve => setTimeout(resolve, 150))
      ext.restoreContext()
      if (!await Promise.race([restoration, new Promise(resolve => setTimeout(() => resolve(false), 10000))])) throw Error('WebGL context restoration event missing')
      return { supported: true, before, after: await new Promise(resolve => {
        const start = performance.now()
        const poll = () => {
          const draws = window.__ac2InstancedDraws(c)
          if (draws.colorDraws > before.colorDraws || performance.now() - start > 10000) resolve(draws)
          else requestAnimationFrame(poll)
        }
        requestAnimationFrame(poll)
      }) }
    })
    assert.ok(restored.supported, 'WEBGL_lose_context must be available')
    assert.ok(restored.after.target && restored.after.lastTarget?.connected && restored.after.lastTarget.width > 0 && restored.after.lastTarget.height > 0,
      'post-restore instanced draw must target the live canvas')
    assert.ok(restored.after.colorDraws > restored.before.colorDraws && restored.after.lastInstanceCount > 0,
      'instanced color draw must resume after context restoration')
    caseReport.contextLoss = { ...restored, resumedInstancedDraw: true }
  } else caseReport.contextLoss = { skipped: 'profile does not load the renderer package' }
  await save()

  if (isFixture) {
    // Three independently mounted WebGL views and, on A/B, three live vegetation covers.
    await page.goto(new URL('/twin/scene-triple', base).href, { waitUntil: 'domcontentloaded', timeout: timeoutMs })
    await page.waitForFunction(() => document.querySelectorAll('.formal-part[data-state="ready"] canvas').length === 3, null, { timeout: timeoutMs })
    if (shouldLoadPackage)
      await page.waitForFunction(() => {
        const canvases = [...document.querySelectorAll('.formal-part[data-state="ready"] canvas')]
        return canvases.length === 3 && canvases.every(canvas => {
          try {
            const covers = JSON.parse(canvas.dataset.vegetation || 'null')?.covers
            return covers?.length > 0 && covers.every(cover => cover.pending === 0 && !cover.errors?.length)
          } catch { return false }
        })
      }, null, { timeout: timeoutMs })
    await page.screenshot({ path: join(runDir, 'triple.png'), fullPage: true })
    if (shouldLoadPackage)
      await page.waitForFunction(() => window.__ac4.resourcesNow().some(row => !row.attached && row.lost), null, { timeout: 15000 })
    const triple = await page.evaluate(() => ({
      views: window.__ac4.views(), resources: window.__ac4.resourcesNow(),
      covers: [...document.querySelectorAll('.formal-part[data-state="ready"] canvas')].map(canvas => {
        try { return JSON.parse(canvas.dataset.vegetation || 'null')?.covers?.map(row => row.meshNodeId) ?? [] } catch { return [] }
      }),
    }))
    assert.equal(triple.views.length, 3, 'triple layout must mount three active WebGL views')
    assert.equal(triple.resources.filter(row => row.attached && !row.lost).length, 3, 'triple layout must keep three active viewport contexts before pagehide')
    if (shouldLoadPackage) {
      const detachedBakers = triple.resources.filter(row => !row.attached)
      assert.ok(detachedBakers.length > 0 && detachedBakers.every(row => row.lost), 'detached baker contexts must auto-release after the idle window')
    }
    if (shouldLoadPackage) assert.ok(triple.covers.every(rows => rows.length > 0), 'each triple view must own an active AC2 cover')
    const release = await captureRelease(page, timeoutMs)
    const released = explicitRelease(release)
    caseReport.tripleRelease = { triple, release, explicitRelease: released,
      activeViewportContextsReleased: release.before?.filter(row => row.attached && !row.lost).length === 3 &&
        release.before.map((before, index) => ({ before, after: release.after?.[index] }))
          .filter(({ before }) => before.attached && !before.lost)
          .every(({ before, after }) => before.created > 0 && ((!before.lost && after.lost) || (after.created === after.deleted && after.deleted > before.deleted))),
      detachedContextsBeforePagehide: triple.resources.filter(row => !row.attached),
    }
    assert.equal(released, true, 'triple-view pagehide must show explicit GPU resource release')
  } else {
    // Host-only proves both empty formal layouts and their slot identities without waiting for WebGL ready.
    const workUrl = new URL('/twin/api/formal-scene?layout=layout-work', base).href
    const workResponse = await page.request.get(workUrl, { timeout: timeoutMs })
    assert.equal(workResponse.status(), 200, 'host-only triple formal-scene API must respond')
    const work = await workResponse.json()
    assert.equal(work.id, 'layout-work')
    assert.equal(work.slots.length, 3)
    assert.ok(work.slots.every(slot => slot.geometries.length === 0), 'host-only triple layout must show the empty asset catalog')
    await page.goto(new URL('/twin/scene-triple', base).href, { waitUntil: 'domcontentloaded', timeout: timeoutMs })
    await page.waitForFunction(expected => document.querySelectorAll('.formal-part').length === expected, work.slots.length, { timeout: timeoutMs })
    const slots = await page.locator('.formal-part').evaluateAll(parts => parts.map(part => ({ slot: part.dataset.slot, container: part.dataset.container, state: part.dataset.state })))
    assert.deepEqual(slots.map(({ slot, container }) => ({ slot, container })),
      work.slots.map(slot => ({ slot: slot.baseline.slot.id, container: slot.baseline.container.id })))
    caseReport.hostOnlyTriple = { path: '/twin/scene-triple', slots, geometries: 0, waitedForReady: false }
    await page.screenshot({ path: join(runDir, 'host-only-triple.png'), fullPage: true })
    caseReport.tripleRelease = { skipped: 'host-only empty asset layout creates no required WebGL views' }
  }
  assert.deepEqual(report.pageErrors, [], 'browser page errors')
  assert.deepEqual(report.consoleErrors, [], 'browser console errors')
  caseReport.success = true
} catch (error) {
  await persistError(error)
  throw error
} finally {
  releasePendingModule?.()
  if (context) await context.close().catch(error => recordFailure(error))
  if (browser) await browser.close().catch(error => recordFailure(error))
  report.finishedAt = new Date().toISOString()
  report.success = report.failures.length === 0 && report.cases.some(row => row.success)
  await save()
}

console.log(JSON.stringify({ report: reportPath, success: report.success, profile: profileId, failures: report.failures.length }, null, 2))
