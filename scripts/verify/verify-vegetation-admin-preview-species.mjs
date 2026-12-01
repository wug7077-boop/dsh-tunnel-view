#!/usr/bin/env node
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseArgs, promisify } from 'node:util'
import { chromium } from 'playwright'
import { assertLoopbackUrl } from './verify-seedthree-packages-lib.mjs'
import { previewCases, referenceEnvironment, referenceOffsets, referenceSize, referenceTarget } from './verify-vegetation-admin-preview-cases.mjs'
import { capturePreviewBuffer, diagnosePreviewGeometry, inspectPreviewGroups } from './verify-vegetation-admin-preview-color-probe.mjs'
import { installPreviewLightProbe, measurePreviewSun, verifyPreviewLightIsolation } from './verify-vegetation-admin-preview-light-probe.mjs'

const { values } = parseArgs({ options: {
  base: { type: 'string' }, host: { type: 'string' }, renderer: { type: 'string' }, 'texture-proof': { type: 'string' },
  'reference-inputs': { type: 'string' }, 'focus-reference': { type: 'string' },
  phase: { type: 'string', default: 'assets' }, only: { type: 'string' }, evidence: { type: 'string', default: '/tmp/vegetation-admin-matrix' },
  timeout: { type: 'string', default: '180000' }, diagnose: { type: 'boolean' }, 'sun-probe': { type: 'boolean' },
  'verify-sun': { type: 'boolean' }, help: { type: 'boolean' },
} })
if (values.help || !values.base || !values.host || !values.renderer || !values['texture-proof']) {
  console.log('VEGETATION_ADMIN_LOGIN_URL=<private login> node scripts/verify/verify-vegetation-admin-preview-species.mjs --base http://127.0.0.1:PORT --host host.tgz --renderer renderer.tgz --texture-proof textures.json --phase assets|species|effects|failure [--only id,id,...] [--reference-inputs manifest.json] [--focus-reference diagnostic-report.json] [--diagnose] [--sun-probe|--verify-sun] [--evidence DIRECTORY]')
  console.log('assets uses a GPU-disabled browser to read the installed editor vocabulary and verify HTTP bytes. Other phases run one cold draft preview at a time, without changing the saved catalog.')
  process.exit(values.help ? 0 : 2)
}
assert.ok(['assets', 'species', 'effects', 'failure'].includes(values.phase))
const base = assertLoopbackUrl(values.base, 'base').origin
const login = process.env.VEGETATION_ADMIN_LOGIN_URL
if (!login || new URL(login).origin !== base) throw Error('Set VEGETATION_ADMIN_LOGIN_URL for this isolated host.')
const timeout = Number(values.timeout)
const exec = promisify(execFile)
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
async function fileHash(path) {
  const hash = createHash('sha256')
  for await (const bytes of createReadStream(path)) hash.update(bytes)
  return hash.digest('hex')
}
await mkdir(values.evidence, { recursive: true })
const dir = await mkdtemp(join(values.evidence, values.phase + '-'))
const report = { base, phase: values.phase, start: new Date().toISOString(), cases: [], success: false }
const save = () => writeFile(join(dir, 'report.json'), JSON.stringify(report, null, 2) + '\n')
console.log(dir)
const pagePath = '/twin/vegetation-config'
const previewPath = pagePath + '/preview.js'
const adminPath = '/twin/api/vegetation/admin'
let browser, unpacked
try {
  const proof = JSON.parse(await readFile(values['texture-proof'], 'utf8'))
  assert.equal(proof.legacy, 'febf821b4fd16f0f3168cd770b911662d2f5b6cc')
  assert.equal(proof.pngCount, Object.keys(proof.files).length)
  assert.deepEqual(proof.differ, [])
  report.legacy = proof.legacy
  report.hostSha256 = await fileHash(values.host)
  report.rendererSha256 = await fileHash(values.renderer)
  report.textureProofSha256 = await fileHash(values['texture-proof'])
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined, headless: true,
    args: values.phase === 'assets' ? ['--disable-gpu', '--disable-software-rasterizer']
      : ['--enable-gpu', '--use-angle=vulkan', '--enable-features=Vulkan', '--use-vulkan=native',
        '--ignore-gpu-blocklist', '--disable-back-forward-cache', '--disable-renderer-backgrounding'] })
  report.browser = browser.version()
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 })
  context.setDefaultTimeout(timeout)
  const auth = await context.request.get(login, { maxRedirects: 0 }).catch(() => { throw Error('Login bootstrap failed.') })
  assert.ok(auth.status() < 400)
  async function json(path) {
    const r = await context.request.get(base + path)
    assert.equal(r.status(), 200, path)
    return r.json()
  }
  const catalog = await json(adminPath), vocabulary = await json('/twin/api/vegetation/vocabulary')
  const model = catalog.models.find(row => row.modelId === 1 && row.versionId === 9779)
  const binding = model?.meshes.find(row => row.meshNodeId === 1718569)
  const preset = catalog.presets.find(row => row.id === binding?.presetId)
  assert.ok(preset && model.glbUrl && catalog.renderer?.apiMajor === 1)
  assert.equal(model.sha256, '9aea5b9c9662000f4dbf7a546dcd0f85f6f88978a7c04c71a26e180f5c90ef67')
  assert.deepEqual([binding.gltfNodeIndex, binding.gltfMeshIndex, binding.primitiveIndex], [71, 61, 1])
  assert.equal(vocabulary.species.length, 20)
  report.fixture = { modelId: model.modelId, versionId: model.versionId, sha256: model.sha256, binding, preset: preset.id,
    revision: catalog.revision, descriptor: catalog.renderer, environment: referenceEnvironment, seed: preset.config.trees.seed }
  const all = previewCases(preset, vocabulary)
  const reference = { modelId: model.modelId, versionId: model.versionId, sha256: model.sha256, binding,
    presetId: preset.id, environment: referenceEnvironment, size: referenceSize, target: referenceTarget, offsets: referenceOffsets, cases: all }
  if (values['reference-inputs']) {
    const bytes = await readFile(values['reference-inputs'])
    assert.deepEqual(reference, JSON.parse(bytes), 'The published inputs differ from the reference case matrix.')
    report.referenceInputsSha256 = sha(bytes)
  }
  const focusPoses = new Map()
  if (values['focus-reference']) {
    const bytes = await readFile(values['focus-reference'])
    const prior = JSON.parse(bytes)
    assert.equal(prior.fixture.sha256, model.sha256)
    for (const row of prior.cases) {
      const pose = row.geometry?.focus
      if (!pose) continue
      assert.ok([pose.eye, pose.center].every(v => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite)))
      assert.equal(pose.fov, 55)
      focusPoses.set(row.id, { eye: pose.eye, center: pose.center, fov: pose.fov })
    }
    assert.ok(focusPoses.size, 'No recorded local camera in the diagnostic report.')
    report.focusReferenceSha256 = sha(bytes)
  }
  const selected = values.only ? values.only.split(',') : null
  if (selected) for (const id of selected) assert.ok(all.some(item => item.id === id), id)
  const cases = all.filter(row => (!selected || selected.includes(row.id)) && (
    values.phase === 'assets' ? ['species', 'element'].includes(row.kind) :
    values.phase === 'species' ? row.kind === 'species' : values.phase === 'failure' ? row.kind === 'failure' :
    !['species', 'failure'].includes(row.kind)))
  assert.ok(cases.length > 0)
  const archiveMember = async (archive, member) => (await exec('tar', ['-xOzf', archive, member], {
    encoding: 'buffer', maxBuffer: 32 * 1024 * 1024,
  })).stdout
  for (const [url, archive, member] of [
    [previewPath, values.host, 'package/dist/web/vegetation-preview.js'],
    [catalog.renderer.moduleUrl, values.renderer, 'package/dist/public/renderer.js'],
  ]) {
    const served = await context.request.get(base + url)
    assert.equal(sha(await served.body()), sha(await archiveMember(archive, member)), member)
    await served.dispose()
  }

  const inspector = await context.newPage()
  await inspector.goto(base + pagePath, { waitUntil: 'domcontentloaded' })
  await inspector.locator('#presets button').first().waitFor()
  const resources = await inspector.evaluate(async cases => {
    const { vegEditor } = await import('/twin/vegetation-config/vegetation-editor.js')
    return Object.fromEntries(cases.map(row => [row.id,
      vegEditor.resources(row.config).filter(item => row.kind !== 'element' || item.owner === row.id)]))
  }, cases)
  await inspector.close()
  await writeFile(join(dir, 'inputs.json'), JSON.stringify({ cases, resources, environment: referenceEnvironment, size: referenceSize }, null, 2))
  const textureRoot = catalog.renderer.textureRoot.replace(/\/+$/, '') + '/'
  if (values.phase === 'assets') {
    unpacked = await mkdtemp(join(dir, 'unpacked-'))
    await exec('tar', ['-xzf', values.renderer, '-C', unpacked, 'package/dist/public/seedthree-assets'])
    const cache = new Map()
    for (const item of cases) {
      const result = { id: item.id, paths: [] }
      report.cases.push(result)
      for (const resource of resources[item.id]) {
        const { path, required } = resource
        assert.match(path, /^(bark|leaves|ground)\/[a-z0-9_]+\.png$/)
        if (!cache.has(path)) {
          const expected = proof.files[path]
          const response = await context.request.get(base + textureRoot + path)
          try {
            if (expected) {
              assert.equal(expected.sourceMatch, true, path)
              const bytes = await response.body()
              assert.equal(response.status(), 200, path)
              assert.equal(bytes.byteLength, expected.bytes, path)
              assert.equal(sha(bytes), expected.sha256, path)
              assert.equal(await fileHash(join(unpacked, 'package/dist/public/seedthree-assets', path)), expected.sha256, path)
              cache.set(path, { path, status: 200, bytes: bytes.byteLength, sha256: expected.sha256 })
            } else {
              assert.equal(required, false, path)
              assert.ok(proof.species[item.id]?.variantAbsent.includes(path), path)
              assert.equal(response.status(), 404, path)
              cache.set(path, { path, status: 404, absentInLegacy: true })
            }
          } finally { await response.dispose() }
        }
        result.paths.push({ ...cache.get(path), required })
      }
      if (item.kind === 'species') assert.equal(result.paths.filter(row => row.required).length, proof.species[item.id].required)
      result.passed = true
      await save()
    }
    report.uniquePaths = cache.size
  } else {
    // A fresh document resets module-level template caches between species. The same
    // protected page, GLB, camera, asset root and production controller perform every draw.
    for (const item of cases) {
      const page = await context.newPage()
      const result = { id: item.id, kind: item.kind, camera: item.camera, layer: item.layer,
        seed: item.config.trees.seed, requests: [], errors: [] }
      report.cases.push(result)
      const started = performance.now()
      const pageErrors = []
      const wireDigests = []
      page.on('pageerror', err => pageErrors.push(err.message))
      page.on('console', message => {
        if (['error', 'warning'].includes(message.type())) result.errors.push({ type: message.type(), text: message.text() })
      })
      page.on('response', response => {
        const url = new URL(response.url())
        if (url.origin !== base || !url.pathname.startsWith(textureRoot)) return
        const row = { path: url.pathname.slice(textureRoot.length), status: response.status() }
        result.requests.push(row)
        if (row.status === 200) wireDigests.push(response.body().then(bytes => {
          row.bytes = bytes.byteLength
          row.sha256 = sha(bytes)
        }, error => { row.bodyError = error.message }))
      })
      const failurePath = item.kind === 'failure'
        ? textureRoot + 'bark/white_oak_' + (item.id.endsWith('normal') ? 'normal' : 'albedo') + '.png' : null
      if (failurePath) await page.route(base + failurePath, route => route.fulfill({ status: 404, body: 'fixture texture unavailable' }))
      try {
        await page.goto(base + pagePath, { waitUntil: 'domcontentloaded' })
        await page.locator('#presets button').first().waitFor()
        await page.locator('[data-tab="preview"]').click()
        if ((values['sun-probe'] || values['verify-sun']) && item.kind === 'outer') await page.evaluate(installPreviewLightProbe, 'draft')
        const input = { renderer: catalog.renderer, model: { modelId: model.modelId, versionId: model.versionId,
          glbUrl: model.glbUrl, sha256: model.sha256 }, binding, source: 'draft', camera: item.camera, presetId: preset.id,
          surfacePreset: item.surfacePreset ?? null, environment: referenceEnvironment, config: item.config }
        const initial = await page.evaluate(async ({ input, previewPath, size }) => {
          const { createVegetationPreview } = await import(previewPath)
          const container = document.getElementById('draftCanvas')
          Object.assign(container.style, { width: size.width + 'px', height: size.height + 'px', minHeight: '0' })
          window.matrixPreview = createVegetationPreview({ container, dependencies: window.matrixLights?.draft?.dependencies })
          return window.matrixPreview.update(input)
        }, { input, previewPath, size: referenceSize })
        assert.equal(initial.phase, 'running', initial.error)
        result.mounted = { slots: initial.slots, pending: initial.pending, firstDrawMs: initial.firstDrawMs }
        if (item.id.endsWith('-albedo')) {
          await page.waitForFunction(() => window.matrixPreview.stats().errors.length > 0, null, { timeout })
          result.degraded = await page.evaluate(() => window.matrixPreview.stats())
          assert.equal(result.degraded.phase, 'running')
          assert.equal(result.degraded.resources.primitiveMounted, true)
          assert.ok(result.requests.some(row => row.path === failurePath.slice(textureRoot.length) && row.status === 404))
          await page.unroute(base + failurePath)
        }
        await page.waitForFunction(({ kind, layer }) => {
          const s = window.matrixPreview.stats()
          if (s.phase === 'error' || s.phase === 'lost') throw Error(s.error)
          if (s.phase !== 'running' || s.pending !== 0) return false
          if (kind === 'surface') return ['preset', 'coordination', 'ground'].includes(s.surface?.mode)
          if (kind === 'element') return s.firstDrawMs?.element != null
          if (kind === 'outer') return s.outer.some(count => count > 0)
          return s.tiers.length > 0 && s.tiers.every(tier => tier[layer] > 0) && s.firstDrawMs?.[layer] != null
        }, { kind: item.kind, layer: item.layer }, { timeout, polling: 250 })
        // The streamer can retire zero-scale handoff rows over several frames after assignment.
        await page.evaluate(() => new Promise(resolve => {
          let n = 0
          function next() { if (++n === 12) resolve(); else requestAnimationFrame(next) }
          requestAnimationFrame(next)
        }))
        result.snapshot = await page.evaluate(() => window.matrixPreview.stats())
        assert.equal(result.snapshot.model.sha256, model.sha256)
        assert.equal(result.snapshot.model.bytes, 52896840)
        assert.deepEqual(result.snapshot.binding, { meshNodeId: 1718569, gltfNodeIndex: 71, gltfMeshIndex: 61, primitiveIndex: 1 })
        assert.equal(result.snapshot.pose.fov, 55)
        referenceTarget.forEach((v, i) => {
          assert.ok(Math.abs(result.snapshot.pose.target[i] - v) < 0.001)
          assert.ok(Math.abs(result.snapshot.pose.eye[i] - v - referenceOffsets[item.camera][i]) < 0.001)
        })
        const measure = () => page.evaluate(layer => window.matrixPreview.measureColor(layer), item.layer)
        const expectedGroups = item.kind === 'mixed' ? item.config.trees.speciesMix.map(row => row.species) :
          item.kind === 'outer' ? ['outer-reference-atlas'] : item.id === 'saguaro' ? ['stem'] : []
        const groups = () => page.evaluate(inspectPreviewGroups, {
          kind: item.id === 'saguaro' ? item.id : item.kind, resources: resources[item.id],
        })
        result.receipt = await measure()
        if (expectedGroups.length) result.groups = await groups()
        if (values['sun-probe'] && item.kind === 'outer') {
          const { images, ...light } = await page.evaluate(measurePreviewSun, { environment: referenceEnvironment, registryControl: true })
          result.sun = light
          for (const [label, data] of Object.entries(images))
            await writeFile(join(dir, item.id + '-sun-' + label + '.png'), Buffer.from(data.split(',')[1], 'base64'))
        }
        if (item.layer === 'near' && (values.diagnose || focusPoses.has(item.id))) {
          const owner = item.kind === 'mixed' ? expectedGroups.find(key => !result.groups[key]?.changedPixels) : undefined
          const { images, ...geometry } = await page.evaluate(diagnosePreviewGeometry, {
            owner, resources: resources[item.id], referencePose: focusPoses.get(item.id),
          })
          result.geometry = geometry
          for (const [key, image] of Object.entries(images))
            await writeFile(join(dir, item.id + '-' + key + '.png'), Buffer.from(image.split(',')[1], 'base64'))
        }
        const settled = () => result.receipt.changedPixels > 0 && expectedGroups.every(key => result.groups[key]?.changedPixels > 0)
        if (!settled()) {
          result.samples = []
          const start = performance.now()
          do {
            result.samples.push({ ms: Math.round(performance.now() - start), receipt: result.receipt, groups: result.groups })
            await new Promise(resolve => setTimeout(resolve, 650))
            result.receipt = await measure()
            if (expectedGroups.length) result.groups = await groups()
          } while (!settled() && performance.now() - start < 16000)
          result.samples.push({ ms: Math.round(performance.now() - start), receipt: result.receipt, groups: result.groups })
          result.snapshot = await page.evaluate(() => window.matrixPreview.stats())
        }
        const canvas = page.locator('#draftCanvas canvas')
        assert.deepEqual(await canvas.evaluate(c => [c.width, c.height]), [referenceSize.width, referenceSize.height])
        await canvas.screenshot({ path: join(dir, item.id + '.png'), timeout })
        const { data, ...frame } = await page.evaluate(capturePreviewBuffer)
        result.framebuffer = { ...frame, file: item.id + '-buffer.png' }
        await writeFile(join(dir, result.framebuffer.file), Buffer.from(data.split(',')[1], 'base64'))
        if (values['verify-sun'] && item.kind === 'outer') {
          result.lightingIsolation = {}
          await verifyPreviewLightIsolation({ page, input, previewPath, size: referenceSize, dir, timeout, evidence: result.lightingIsolation })
        }
        if (item.kind === 'species') {
          assert.equal(result.snapshot.slots, 71)
          assert.equal(result.snapshot.tiers.length, 1)
          assert.equal(result.snapshot.tiers[0].near, 48)
          const names = new Set(resources[item.id].map(row => row.path))
          assert.ok(result.requests.some(row => row.status === 200 && names.has(row.path)), item.id + ' did not request a declared texture')
          const requested = new Set(result.requests.filter(row => row.status === 200 || row.status === 304).map(row => row.path))
          result.resourceCoverage = {
            requiredLoaded: resources[item.id].filter(row => row.required && requested.has(row.path)).map(row => row.path),
            requiredNotRequested: resources[item.id].filter(row => row.required && !requested.has(row.path)).map(row => row.path),
            optionalLoaded: resources[item.id].filter(row => !row.required && requested.has(row.path)).map(row => row.path),
            additionalLoaded: [...requested].filter(path => !names.has(path)),
          }
          // The supplied historical sagebrush factory borrows blackbrush bark.
          // Record both the editor's declared path and the actual matching PBR maps.
          for (const path of result.resourceCoverage.requiredNotRequested) {
            assert.ok(item.id === 'sagebrush' && /^bark\/sagebrush_branch_(albedo|normal|roughness)\.png$/.test(path), path)
            assert.ok(requested.has(path.replace('sagebrush_branch_', 'blackbrush_branch_')), path)
          }
          if (['joshuaTree', 'saguaro'].includes(item.id)) for (const variant of resources[item.id].filter(row => !row.required)) {
            assert.ok(result.requests.some(row => row.status === 200 && row.path === variant.path), variant.path + ' was not loaded')
          }
        }
        if (item.kind === 'mixed') assert.equal(result.snapshot.tiers.length, 2)
        if (item.kind === 'outer') {
          assert.equal(result.snapshot.outer.reduce((a, b) => a + b, 0), result.snapshot.slots)
          assert.ok(result.snapshot.resources.outerBytes > 0)
        }
        if (item.kind === 'failure') assert.ok(result.requests.some(row => row.path === failurePath.slice(textureRoot.length) && row.status === 404))
        await Promise.all(wireDigests)
        for (const row of result.requests) {
          if (row.status === 404 && row.path === failurePath?.slice(textureRoot.length)) continue
          assert.ok((row.status === 200 || row.status === 304) && proof.files[row.path]?.sourceMatch,
            item.id + ' unverified texture ' + row.status + ' ' + row.path)
          if (row.status === 200) assert.equal(row.sha256, proof.files[row.path].sha256, row.bodyError || row.path)
        }
        assert.deepEqual(pageErrors, [])
        assert.ok(result.receipt.changedPixels > 0 && result.receipt.colorDrawCalls > 0, item.id + ' made no color-buffer contribution')
        if (item.kind !== 'surface') assert.ok(result.receipt.populatedRows.some(n => n > 0))
        for (const owner of expectedGroups) assert.ok(result.groups[owner]?.changedPixels > 0, owner + ' has no isolated color contribution')
        result.passed = true
      } catch (error) { result.error = error.message; result.passed = false }
      finally {
        try {
          result.release = await page.evaluate(() => {
            const preview = window.matrixPreview
            if (!preview) return null
            const canvas = document.querySelector('#draftCanvas canvas'), gl = canvas?.getContext('webgl2')
            preview.dispose()
            return { phase: preview.stats().phase, canvasDetached: !canvas?.isConnected, contextLost: gl?.isContextLost() }
          })
          if (result.passed) assert.ok(result.release?.canvasDetached && result.release?.contextLost)
        } finally { await page.close(); result.ms = Math.round(performance.now() - started); await save() }
      }
      console.log(item.id, result.passed ? 'passed' : 'failed', result.ms)
    }
  }
  assert.equal((await json(adminPath)).revision, catalog.revision, 'Saved catalog was changed.')
  report.success = report.cases.every(row => row.passed)
  if (!report.success) process.exitCode = 1
} catch (error) { report.error = error.stack || String(error); process.exitCode = 1 }
finally {
  report.finished = new Date().toISOString()
  await save()
  await browser?.close()
  if (unpacked) await rm(unpacked, { recursive: true, force: true })
}
console.log(JSON.stringify({ success: report.success, report: join(dir, 'report.json') }))
