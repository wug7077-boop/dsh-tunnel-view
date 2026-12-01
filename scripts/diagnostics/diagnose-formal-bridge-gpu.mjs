#!/usr/bin/env node
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { launch, setup } from '../verify/verify-seedthree-performance-browser.mjs'
import { installBridgeDrawProbe } from './diagnose-formal-bridge-probe.mjs'

const [manifest, out, variant = 'clean', windowArg = '22'] = process.argv.slice(2)
if (!manifest || !out)
  throw Error(
    'Pass the original bridge smoke manifest, an output directory, a variant and an optional fixed window in seconds.',
  )
const config = JSON.parse(readFileSync(manifest))
const site = config.new,
  camera = config.camera,
  url = new URL(site.overview)
assert.equal(url.origin, 'http://127.0.0.1:40851')
assert.equal(url.pathname, '/twin/scene-overview')
assert.equal(site.workloadFilter, undefined)
assert.equal(config.overrideCamera, false)
const seconds = Number(windowArg)
assert.ok(Number.isFinite(seconds) && seconds > 0)
assert.ok(
  [
    'clean',
    'all',
    'forest-off',
    'terrain-off',
    'cloud-off',
    'shadow-off',
    'models-off',
    'dominant-off',
    'bridge-strip-off',
    'offscreen-forest-off',
    'color-forest-off',
    'fence',
    'fence-timing',
  ].includes(variant),
  'Unknown diagnostic variant',
)
mkdirSync(out, { recursive: true })
const dir = mkdtempSync(join(out, variant + '-'))
const log = join(dir, 'events.jsonl')
const start = Date.now()
let contextLost = false,
  browser,
  readyAt = 0,
  timer,
  monitor,
  finish,
  journal
const report = {
  variant,
  camera,
  viewport: [1424, 805],
  start: new Date().toISOString(),
  dir,
  draws: null,
  gpuPids: [],
  screenshot: false,
  readPixels: 0,
  contexts: [],
  complete: false,
  state: null,
}
const record = (type, data) =>
  appendFileSync(log, JSON.stringify({ elapsed: Date.now() - start, type, data }) + '\n')
const read = (p) => {
  try {
    return readFileSync(p, 'utf8').trim()
  } catch {
    return null
  }
}
const sha = (data) => createHash('sha256').update(data).digest('hex')
report.manifestSha256 = sha(readFileSync(manifest))
report.toolSha256 = Object.fromEntries(
  ['diagnose-formal-bridge-gpu.mjs', 'diagnose-formal-bridge-probe.mjs'].map((f) => [
    f,
    sha(readFileSync(new URL(f, import.meta.url))),
  ]),
)
console.log(dir)
try {
  const response = await fetch(new URL('/twin/api/formal-scene?layout=layout-overview', url))
  assert.equal(response.status, 200)
  const raw = Buffer.from(await response.arrayBuffer()),
    spec = JSON.parse(raw)
  const slot = spec.slots.find((row) => row.baseline.container.id === 'scene-s0')
  assert.equal(slot.geometries.length, 3675)
  const bindings = Object.values(spec.vegetationInputs).flatMap((input) =>
    input.meshes
      .filter((m) => input.presets.some((p) => p.id === m.presetId && p.config.enabled))
      .map((m) => ({
        meshNodeId: m.meshNodeId,
        version: input.versionId,
        node: m.gltfNodeIndex,
        mesh: m.gltfMeshIndex,
        primitive: m.primitiveIndex,
      })),
  )
  assert.equal(bindings.length, 6)
  report.input = {
    sha256: sha(raw),
    placements: slot.geometries.length,
    bindings,
    renderer: spec.vegetationRenderer,
  }
  browser = await launch()
  const cdp = await browser.newBrowserCDPSession()
  const gpu = await cdp.send('SystemInfo.getInfo')
  report.gpu = gpu.gpu.devices.map(({ deviceString, vendorString, driverVersion }) => ({
    deviceString,
    vendorString,
    driverVersion,
  }))
  report.browser = browser.version()
  const ctx = await browser.newContext({ viewport: { width: 1424, height: 805 }, deviceScaleFactor: 1 })
  await setup(ctx, site)
  await ctx.addInitScript(installBridgeDrawProbe, { variant, bindings })
  const page = await ctx.newPage()
  const ended = new Promise((resolve) => {
    finish = resolve
  })
  journal = spawn('journalctl', ['-k', '-f', '-n', '0', '-o', 'short-iso', '--no-pager'], {
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  journal.stdout.setEncoding('utf8')
  let journalText = ''
  journal.stdout.on('data', (chunk) => {
    journalText += chunk
    const lines = journalText.split('\n')
    journalText = lines.pop()
    for (const line of lines) {
      if (!/amdgpu.*(?:ring gfx timeout|Process chrome pid|reset succeeded|wedged)/i.test(line)) continue
      record('kernel', line)
      const pid = Number(line.match(/Process chrome pid (\d+)/)?.[1])
      if (report.gpuPids.includes(pid)) {
        report.kernelGpuPid = pid
        setTimeout(() => finish('kernel-gfx-timeout'), 1500)
      }
    }
  })
  page.on('console', (msg) => {
    const line = msg.text()
    if (line.startsWith('BRIDGE_TRACE ')) {
      const ev = JSON.parse(line.slice(13))
      if (ev.type === 'atlas') {
        writeFileSync(join(dir, 'atlas.json'), JSON.stringify(ev.data) + '\n')
        record('atlas', { levels: ev.data.levels.length })
      } else record(ev.type, ev.data)
      if (ev.type === 'lost') {
        report.contexts.push(ev.data)
        contextLost = true
        finish('context-lost')
      }
      if (ev.type === 'frame') report.draws = ev.data
    } else if (msg.type() === 'error') record('console-error', line.slice(0, 400))
  })
  page.on('crash', () => finish('crashed'))
  page.on('pageerror', (e) => record('pageerror', e.message))
  timer = setTimeout(() => finish('deadline'), 135000)
  let pending = false
  monitor = setInterval(async () => {
    if (pending) return
    pending = true
    try {
      const { processInfo } = await cdp.send('SystemInfo.getProcessInfo').catch(() => ({ processInfo: [] }))
      const pids = processInfo
        .filter((p) => ['GPU', 'renderer', 'browser'].includes(p.type))
        .map((p) => ({
          id: p.id,
          type: p.type,
          rss: read('/proc/' + p.id + '/status')?.match(/^VmRSS:\s*(.*)$/m)?.[1] ?? null,
        }))
      report.gpuPids = [
        ...new Set([...report.gpuPids, ...pids.filter((p) => p.type === 'GPU').map((p) => p.id)]),
      ]
      const device = '/sys/class/drm/card1/device/'
      record('host', {
        pids,
        busy: read(device + 'gpu_busy_percent'),
        vram: read(device + 'mem_info_vram_used'),
        gtt: read(device + 'mem_info_gtt_used'),
        mem: read('/proc/meminfo')
          ?.split('\n')
          .filter((s) => /^(MemAvailable|SwapFree):/.test(s)),
      })
    } finally {
      pending = false
    }
  }, 1500)
  await page.goto(url.href, { waitUntil: 'commit', timeout: 30000 })
  const observe = async () => {
    let aimed = false
    for (;;) {
      if (
        !aimed &&
        (await page
          .getByRole('combobox', { name: '取景预设' })
          .isEnabled({ timeout: 200 })
          .catch(() => false))
      ) {
        await page.getByRole('combobox', { name: '取景预设' }).selectOption({ label: camera.name })
        aimed = true
      }
      const snap = await page.evaluate(() => {
        const c = document.querySelector('.formal-viewport canvas,.formal-part canvas')
        const d = c?.dataset ?? {}
        return {
          now: performance.now(),
          size: c ? [c.width, c.height] : null,
          position: d.cameraPosition,
          target: d.cameraTarget,
          triangles: d.triangles,
          modelCount: d.mounted ?? d.placements,
          vegetation: d.vegetation,
          shadow: d.shadow,
          cloud: d.cloud,
          probe: window.bridgeStatus?.() ?? null,
          view: window.__ac4
            ?.views?.()
            .map((v) => ({
              mounted: v.mounted,
              placements: v.placements,
              state: v.state,
              position: v.position,
              target: v.target,
            })),
        }
      })
      if (snap.vegetation) {
        const forest = JSON.parse(snap.vegetation)
        snap.vegetation = forest
      }
      record('snapshot', snap)
      report.state = snap
      report.readPixels = snap.probe?.readPixels ?? 0
      const v = snap.view?.[0],
        fixed =
          v?.position?.every((x, i) => Math.abs(x - camera.position[i]) < 0.01) &&
          v.target?.every((x, i) => Math.abs(x - camera.target[i]) < 0.01)
      if (
        v?.mounted === 3675 &&
        v.placements === 3675 &&
        fixed &&
        v.state === 'ready' &&
        snap.vegetation?.covers?.length === 6 &&
        snap.vegetation.covers.every((c) => c.pending === 0)
      ) {
        if (!readyAt) readyAt = Date.now()
        if (Date.now() - readyAt >= seconds * 1000) return 'fixed-window'
      } else readyAt = 0
      await delay(500)
    }
  }
  report.endReason = await Promise.race([observe().catch((e) => 'page: ' + e.message), ended])
  report.complete = report.endReason === 'fixed-window' && !contextLost
  if (!report.complete) process.exitCode = 1
  report.fixedWindowMs = readyAt ? Date.now() - readyAt : 0
} catch (e) {
  report.failure = e.message
  process.exitCode = 1
} finally {
  clearTimeout(timer)
  clearInterval(monitor)
  journal?.kill()
  report.end = new Date().toISOString()
  writeFileSync(join(dir, 'report.json'), JSON.stringify(report, null, 2) + '\n')
  await browser?.close().catch(() => {})
}
console.log(
  JSON.stringify({ variant, end: report.endReason, complete: report.complete, pids: report.gpuPids, dir }),
)
