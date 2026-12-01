#!/usr/bin/env node
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseArgs, promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium } from 'playwright'
import { assertLoopbackUrl } from './verify-seedthree-packages-lib.mjs'
import { installProbe } from './verify-seedthree-performance-probe.mjs'
import { percentile } from './verify-seedthree-performance-summary.mjs'
import { capturePreviewBuffer } from './verify-vegetation-admin-preview-color-probe.mjs'

const { values } = parseArgs({ options: {
  base: { type: 'string' }, host: { type: 'string' }, renderer: { type: 'string' },
  evidence: { type: 'string', default: '/tmp/vegetation-admin-preview' },
  timeout: { type: 'string', default: '180000' }, 'temporary-binding': { type: 'boolean' }, help: { type: 'boolean' },
} })
if (values.help || !values.base || !values.host) {
  console.log('VEGETATION_ADMIN_LOGIN_URL=<private bootstrap URL> node scripts/verify/verify-vegetation-admin-preview.mjs --base http://127.0.0.1:PORT --host host.tgz [--renderer renderer.tgz --temporary-binding] [--evidence DIRECTORY]')
  console.log('Use one isolated profile. For a disabled saved preset, --temporary-binding forks the exported config onto 1718569 and restores the original binding and preset list. Omit --renderer to exercise the genuinely absent/incompatible renderer.')
  process.exit(values.help ? 0 : 2)
}
const base = assertLoopbackUrl(values.base, 'base').origin
const login = process.env.VEGETATION_ADMIN_LOGIN_URL
if (!login || new URL(login).origin !== base) throw Error('Set VEGETATION_ADMIN_LOGIN_URL for this local profile.')
const timeout = Number(values.timeout)
assert.ok(Number.isFinite(timeout) && timeout > 0)
const pagePath = '/twin/vegetation-config'
const previewPath = pagePath + '/preview.js'
const catalogPath = '/twin/api/vegetation/admin'
const exec = promisify(execFile)
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
await mkdir(values.evidence, { recursive: true })
const directory = await mkdtemp(join(values.evidence, values.renderer ? 'renderer-' : 'unavailable-'))
async function writeFramebuffer(page, pane, label) {
  const { data, ...frame } = await page.evaluate(capturePreviewBuffer, pane)
  const bytes = Buffer.from(data.split(',')[1], 'base64')
  const file = label + '-' + pane + '-buffer.png'
  await writeFile(join(directory, file), bytes)
  return { ...frame, file, sha256: sha(bytes) }
}
const report = { base, pagePath, started: new Date().toISOString(), cases: [], archives: {}, assets: {},
  requests: [], pageErrors: [], gpu: null, success: false }
const save = () => writeFile(join(directory, 'report.json'), JSON.stringify(report, null, 2) + '\n')
console.log(directory)

let browser, restore
try {
  for (const [name, path] of Object.entries({ host: values.host, renderer: values.renderer })) {
    if (path) report.archives[name] = { sha256: sha(await readFile(path)) }
  }
  browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined, headless: true,
    args: values.renderer
      ? ['--enable-gpu', '--use-angle=vulkan', '--enable-features=Vulkan', '--use-vulkan=native',
        '--ignore-gpu-blocklist', '--disable-back-forward-cache', '--disable-renderer-backgrounding']
      : ['--disable-gpu', '--disable-software-rasterizer'],
  })
  report.chromium = browser.version()
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
  const auth = await context.request.get(login, { maxRedirects: 0 }).catch(() => { throw Error('Login bootstrap failed.') })
  assert.ok(auth.status() < 400, 'Login bootstrap returned HTTP ' + auth.status())
  await context.addInitScript(installProbe)
  await context.addInitScript(() => {
    window.previewReceipts = { mounts: [], latest: {} }
    document.addEventListener('vegetation-preview-status', ({ detail, target }) => {
      const key = target.id
      const history = window.previewReceipts
      const last = history.latest[key]
      if (detail.phase !== last?.phase || detail.source !== last?.source) {
        history.mounts.push({ at: performance.now(), container: key, phase: detail.phase, source: detail.source,
          error: detail.error, resources: detail.resources })
      }
      history.latest[key] = detail
    }, true)
  })
  const page = await context.newPage()
  page.setDefaultTimeout(timeout)
  page.on('pageerror', error => report.pageErrors.push(error.message))
  page.on('request', request => {
    const url = new URL(request.url())
    if (url.origin === base) report.requests.push({ path: url.pathname, method: request.method() })
  })
  async function read(path) {
    const response = await context.request.get(base + path)
    assert.equal(response.status(), 200, path)
    return response.json()
  }
  async function write(body) {
    const response = await context.request.post(base + catalogPath, { headers: { Origin: base }, data: body })
    const result = await response.json()
    assert.ok(response.ok(), body.operation + ' HTTP ' + response.status() + ': ' + (result.message || ''))
    return result
  }
  const original = await read(catalogPath)
  let catalog = original
  const model = catalog.models.find(model => model.modelId === 1 && model.versionId === 9779)
  const findBinding = data => data.models.find(row => row.modelId === 1 && row.versionId === 9779)?.meshes.find(row => row.meshNodeId === 1718569)
  let binding = findBinding(catalog)
  assert.deepEqual(binding && [binding.gltfNodeIndex, binding.gltfMeshIndex, binding.primitiveIndex], [71, 61, 1])
  let preset = catalog.presets.find(preset => preset.id === binding.presetId)
  assert.ok(preset)
  if (values.renderer && !preset.config.enabled) {
    assert.ok(values['temporary-binding'], 'Use --temporary-binding on a dedicated writable profile to exercise the stopped original red maple.')
    const exported = await read(catalogPath + '/export')
    const source = exported.vegetationPresets.find(row => row.id === preset.id)
    assert.deepEqual(source.config, preset.config)
    const originalId = preset.id
    const { modelId, versionId, sha256 } = model
    const { gltfNodeIndex, gltfMeshIndex, primitiveIndex } = binding
    const target = { modelId, versionId, sha256, gltfNodeIndex, gltfMeshIndex, primitiveIndex }
    const receipt = await write({ operation: 'fork-and-bind', expectRevision: original.revision, target, presetId: originalId,
      name: source.name + ' · AC4 ' + process.pid, config: { ...source.config, enabled: true } })
    report.temporaryBinding = { target, originalId, copyId: receipt.presetId, originalRevision: original.revision }
    restore = async () => {
      const current = await read(catalogPath)
      assert.equal(findBinding(current)?.presetId, receipt.presetId, 'Temporary binding changed concurrently.')
      const restored = await write({ operation: 'bind', expectRevision: current.revision, target, presetId: originalId })
      await write({ operation: 'delete', expectRevision: restored.revision, presetId: receipt.presetId })
      const after = await read(catalogPath)
      assert.deepEqual(after.presets, original.presets)
      assert.deepEqual(after.models, original.models)
      report.temporaryBinding.restoredRevision = after.revision
    }
    catalog = await read(catalogPath)
    binding = findBinding(catalog)
    assert.equal(binding.presetId, receipt.presetId)
    preset = catalog.presets.find(row => row.id === binding.presetId)
    assert.deepEqual(preset.config, { ...source.config, enabled: true })
  }
  await page.goto(base + pagePath, { waitUntil: 'domcontentloaded' })
  const descriptor = catalog.renderer
  const assetPaths = page.locator('script[type=importmap]')
  const imports = JSON.parse(await assetPaths.textContent()).imports
  report.fixture = { preset: preset.id, enabled: preset.config.enabled, modelId: model.modelId,
    versionId: model.versionId, sha256: model.sha256, glbUrl: model.glbUrl, binding, descriptor, imports }
  const glbPath = model.glbUrl && new URL(model.glbUrl, base).pathname

  async function checkMember(path, archive, member) {
    const response = await context.request.get(new URL(path, base).href)
    assert.equal(response.status(), 200, path)
    const expected = await exec('tar', ['-xOzf', archive, member], { encoding: 'buffer', maxBuffer: 32 * 1024 * 1024 })
    const bytes = await response.body()
    assert.equal(sha(bytes), sha(expected.stdout), path + ' differs from ' + member)
    report.assets[path] = { member, bytes: bytes.byteLength, sha256: sha(bytes) }
  }
  async function step(title, run) {
    const row = { title, status: 'started' }
    report.cases.push(row)
    await save()
    const start = performance.now()
    row.evidence = await run()
    row.ms = Math.round(performance.now() - start)
    row.status = 'passed'
    await save()
  }
  const tab = name => page.locator('[data-tab="' + name + '"]').click()
  const checkbox = page.getByRole('checkbox', { name: '启用植被预设', exact: true })
  const slots = ['savedCanvas', 'draftCanvas']
  const status = () => page.evaluate(() => window.previewReceipts.latest)
  const waitRunning = async (camera, disabledDraft = false) => {
    await page.waitForFunction(({ slots, camera, disabledDraft }) => slots.every(id => {
      const row = window.previewReceipts.latest[id]
      if (row?.phase === 'error' || row?.phase === 'unavailable') throw Error(row.error)
      if (row?.phase !== 'running' || row.camera !== camera || row.pending !== 0) return false
      if (disabledDraft && id === 'draftCanvas') return row.slots === 0 && !row.tiers.length
      const count = row.tiers.reduce((sum, tier) => sum + tier[camera], 0)
      return row.slots === 71 && count === (camera === 'near' ? 48 : 71) && row.firstDrawMs?.[camera] != null
    }), { slots, camera, disabledDraft }, { timeout, polling: 200 })
    return status()
  }
  async function openTarget() {
    await tab('preview')
    const options = page.locator('#targets option')
    const option = options.filter({ hasText: '71/61/1' })
    assert.equal(await option.count(), 1)
    await page.locator('#targets').selectOption(await option.getAttribute('value'))
    await page.locator('#openPreview').click()
  }
  const capture = async (tier, source) => page.evaluate(async ({ tier, source, previewPath }) => {
    const { vegetationPreviewFor } = await import(previewPath)
    return vegetationPreviewFor(document.getElementById(source + 'Canvas')).measureColor(tier)
  }, { tier, source, previewPath })
  await step('ordinary edit stays off the renderer download path', async () => {
    await page.locator('#search').fill(preset.name)
    await page.locator('#presets button').filter({ has: page.getByText(preset.name, { exact: true }) }).click()
    await checkbox.setChecked(!preset.config.enabled)
    await checkbox.setChecked(preset.config.enabled)
    const heavy = report.requests.filter(({ path }) => path === previewPath || path === glbPath ||
      path === imports.three || path === imports['three/core'] || path.startsWith('/seedthree/'))
    assert.deepEqual(heavy, [])
    return { serverRevision: catalog.revision, requests: report.requests.length }
  })
  await step('protected host resources match installed package', async () => {
    const anonymous = await browser.newContext()
    try {
      for (const path of [pagePath, previewPath, imports.three, imports['three/core']]) {
        const response = await anonymous.request.get(base + path, { maxRedirects: 0 })
        assert.ok([401, 403].includes(response.status()), path + ' must require authentication')
      }
    } finally { await anonymous.close() }
    await checkMember(previewPath, values.host, 'package/dist/web/vegetation-preview.js')
    for (const [specifier, member] of [['three', 'three.module.min.js'], ['three/core', 'three.core.min.js']])
      await checkMember(imports[specifier], values.host, 'package/dist/web/' + member)
  })
  if (!values.renderer) {
    assert.equal(descriptor, null)
    await step('unavailable renderer keeps draft editing usable', async () => {
      await openTarget()
      await page.waitForFunction(() => /渲染器/.test(document.querySelector('#savedStatus').textContent))
      await tab('config')
      await checkbox.setChecked(!preset.config.enabled)
      await checkbox.setChecked(preset.config.enabled)
      assert.deepEqual(report.requests.filter(({ path }) => path.startsWith('/seedthree/') || path === glbPath), [])
      return page.locator('#dirty').textContent()
    })
  } else {
    assert.equal(descriptor?.apiMajor, 1)
    assert.ok(model.glbUrl && preset.config.enabled, 'The isolated profile needs the published GLB and an enabled saved red-maple fixture.')
    await checkMember(descriptor.moduleUrl, values.renderer, 'package/dist/public/renderer.js')
    const openedAt = await page.evaluate(() => performance.now())
    await openTarget()
    for (const tier of ['near', 'mid', 'far']) {
      await step('saved and draft fixed ' + tier + ' color pass', async () => {
        await page.locator('#camera').selectOption(tier)
        const current = await waitRunning(tier)
        if (tier === 'near') report.firstSettledNearMs = await page.evaluate(start => performance.now() - start, openedAt)
        const results = {}
        for (const source of ['saved', 'draft']) {
          const snapshot = current[source + 'Canvas']
          assert.equal(snapshot.source, source)
          assert.equal(snapshot.model.sha256, model.sha256)
          assert.deepEqual(snapshot.binding, { meshNodeId: binding.meshNodeId, gltfNodeIndex: 71, gltfMeshIndex: 61, primitiveIndex: 1 })
          const receipt = await capture(tier, source)
          assert.ok(receipt.changedPixels > 0 && receipt.colorDrawCalls > 0, 'Layer did not contribute to the target color buffer.')
          if (tier === 'near') assert.ok(receipt.populatedRows.includes(48), 'Missing color draw for 48 populated near tree rows.')
          results[source] = { snapshot, receipt, framebuffer: await writeFramebuffer(page, source, tier) }
        }
        if (!report.gpu) report.gpu = await page.locator('#savedCanvas canvas').evaluate(canvas => {
          const gl = canvas.getContext('webgl2'), debug = gl.getExtension('WEBGL_debug_renderer_info')
          return { renderer: debug && gl.getParameter(debug.UNMASKED_RENDERER_WEBGL),
            vendor: debug && gl.getParameter(debug.UNMASKED_VENDOR_WEBGL), version: gl.getParameter(gl.VERSION),
            width: canvas.width, height: canvas.height, dpr: devicePixelRatio }
        })
        assert.deepEqual(results.saved.snapshot.pose, results.draft.snapshot.pose)
        const target = [-1.2091465465983333, 117.5, -8.287670532585025]
        const offset = { near: [0, 15, 30], mid: [0, 66, 125], far: [0, 100, 245] }[tier]
        assert.equal(results.saved.snapshot.pose.fov, 55)
        target.forEach((value, i) => {
          assert.ok(Math.abs(value - results.saved.snapshot.pose.target[i]) < 0.001)
          assert.ok(Math.abs(value + offset[i] - results.saved.snapshot.pose.eye[i]) < 0.001)
        })
        await page.locator('#preview').screenshot({ path: join(directory, tier + '.png'), timeout })
        return results
      })
    }
    await step('idle and fixed-camera interaction frame intervals', async () => {
      await page.locator('#camera').selectOption('near')
      await waitRunning('near')
      async function sample(run) {
        await page.evaluate(() => window.__ac4.start())
        await run()
        const { frameTimes } = await page.evaluate(() => window.__ac4.stop())
        const intervals = frameTimes.slice(1).map((time, i) => time - frameTimes[i])
        assert.ok(intervals.length >= 2)
        return { frames: intervals.length, spanMs: frameTimes.at(-1) - frameTimes[0],
          p50Ms: percentile(intervals, 0.5), p95Ms: percentile(intervals, 0.95), maxMs: Math.max(...intervals) }
      }
      const idle = await sample(() => delay(5000))
      const sequence = ['mid', 'far', 'near', 'far', 'mid', 'near']
      const interaction = await sample(async () => {
        for (const tier of sequence) {
          await page.locator('#camera').selectOption(tier)
          await waitRunning(tier)
        }
      })
      return { idle, interaction, sequence, scope: 'two admin canvases, fixed camera selection, real pending and tier settlement' }
    })
    await step('device loss and restoration preserve the other pane', async () => {
      await page.locator('#camera').selectOption('near')
      await waitRunning('near')
      await page.evaluate(() => {
        const gl = document.querySelector('#draftCanvas canvas').getContext('webgl2')
        const ext = gl.getExtension('WEBGL_lose_context')
        if (!ext) throw Error('WEBGL_lose_context unavailable')
        window.restorePreview = () => ext.restoreContext()
        ext.loseContext()
      })
      await page.waitForFunction(() => window.previewReceipts.latest.draftCanvas.phase === 'lost')
      assert.equal((await status()).savedCanvas.phase, 'running')
      await page.evaluate(() => window.restorePreview())
      const current = await waitRunning('near')
      const receipt = await capture('near', 'draft')
      assert.ok(receipt.changedPixels > 0 && receipt.populatedRows.includes(48))
      return { restored: current.draftCanvas, receipt, framebuffer: await writeFramebuffer(page, 'draft', 'restored') }
    })
    await step('separate disabled draft and enabled saved cover', async () => {
      await tab('config')
      await checkbox.uncheck()
      await openTarget()
      const current = await waitRunning('near', true)
      assert.equal(current.savedCanvas.slots, 71)
      assert.equal(current.draftCanvas.slots, 0)
      const saved = await capture('near', 'saved')
      assert.ok(saved.populatedRows.includes(48))
      return { draft: current.draftCanvas, saved, disabled: await writeFramebuffer(page, 'draft', 'disabled'),
        enabled: await writeFramebuffer(page, 'saved', 'enabled') }
    })
    await step('leave during a verified-model request', async () => {
      await tab('config')
      assert.equal(await page.locator('#preview canvas').count(), 0)
      await checkbox.check()
      let resume, started
      const parked = new Promise(resolve => { started = resolve })
      const gate = new Promise(resolve => { resume = resolve })
      const intercept = async route => {
        started()
        await gate
        await route.continue().catch(() => {})
      }
      await page.route(base + model.glbUrl, intercept)
      try {
        await openTarget()
        await Promise.race([parked, new Promise((_, reject) => {
          const timer = setTimeout(() => reject(Error('No model request reached the cancellation gate.')), timeout)
          timer.unref()
        })])
        await tab('config')
      } finally { resume(); await page.unroute(base + model.glbUrl, intercept) }
      assert.equal(await page.locator('#preview canvas').count(), 0)
      const last = await status()
      assert.ok(slots.every(id => last[id].phase === 'disposed'))
      return last
    })
    await step('wrong GLB bytes report a digest failure and keep the draft', async () => {
      const url = new URL(model.glbUrl, base).href
      await page.route(url, route => route.fulfill({ body: Buffer.from('different GLB'), contentType: 'model/gltf-binary' }))
      try {
        await openTarget()
        await page.waitForFunction(() => ['draftCanvas', 'savedCanvas'].every(id =>
          window.previewReceipts.latest[id]?.phase === 'error' && /SHA-256/.test(window.previewReceipts.latest[id].error)))
        const last = await status()
        await tab('config')
        assert.equal(await checkbox.isChecked(), true)
        return last
      } finally { await page.unroute(url) }
    })
    await step('release and immutable saved catalog', async () => {
      const counts = await page.evaluate(() => window.__ac4.resourcesNow())
      assert.ok(counts.some(row => row.deleted > 0))
      assert.ok(counts.every(row => !row.attached && (row.lost || row.created === row.deleted)),
        'Each detached preview context must have lost its device or balanced every tracked GL allocation.')
      const after = await (await context.request.get(base + catalogPath)).json()
      assert.equal(after.revision, catalog.revision)
      assert.deepEqual(after.presets, catalog.presets)
      assert.deepEqual(report.requests.filter(row => row.path === catalogPath && row.method !== 'GET'), [])
      for (const specifier of ['three', 'three/core']) {
        assert.equal(report.requests.filter(row => row.path === imports[specifier]).length, 1, 'Shared import was not loaded exactly once: ' + specifier)
      }
      report.mounts = await page.evaluate(() => window.previewReceipts.mounts)
      return { contexts: counts, revision: after.revision }
    })
  }
  assert.deepEqual(report.pageErrors, [])
  report.success = true
} catch (error) {
  report.error = error.stack || String(error)
  process.exitCode = 1
} finally {
  if (restore) {
    try { await restore() }
    catch (error) { report.restoreError = error.message; report.success = false; process.exitCode = 1 }
  }
  report.finished = new Date().toISOString()
  await save()
  await browser?.close()
}
console.log(JSON.stringify({ success: report.success, report: join(directory, 'report.json'), error: report.error?.split('\n')[0] }))
