import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { chromium } from 'playwright'

const [address, outputDir] = process.argv.slice(2)
if (!address) throw new Error('请提供专用 DSH 验证实例地址，可在第二个参数指定截图目录。')
const base = new URL(address)
if (!['localhost', '127.0.0.1', '[::1]'].includes(base.hostname) || !/^https?:$/.test(base.protocol)) {
  throw new Error('请使用独立验证实例的本机 HTTP 或 HTTPS 地址。')
}
const output = outputDir ? resolve(outputDir) : await mkdtemp(join(tmpdir(), 'dsh-scene-evidence-'))
const baseline = JSON.parse(await readFile(new URL('../fixtures/scene-verification/baseline-v2.json', import.meta.url)))
const catalog = JSON.parse(await readFile(new URL('../fixtures/scene-verification/presets.json', import.meta.url)))
const original = JSON.parse(await readFile(new URL('../fixtures/scene-verification/environment-presets.json', import.meta.url)))
const { file: assetFilename, ...publicModel } = baseline.model
await mkdir(output, { recursive: true })
const browser = await chromium.launch({
  headless: false,
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
  args: ['--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--enable-unsafe-swiftshader'],
})

try {
  const page = await browser.newPage({
    viewport: { width: 1440, height: 1040 },
    storageState: process.env.SCENE_STORAGE_STATE || undefined,
  })
  const pageErrors = []
  const externalRequests = new Set()
  page.on('pageerror', error => pageErrors.push(error.message))
  page.on('request', request => {
    if (/^https?:/.test(request.url()) && new URL(request.url()).origin !== base.origin) externalRequests.add(new URL(request.url()).origin)
  })
  page.setDefaultTimeout(20000)
  const api = '/twin/api/scene-verification'
  const canvas = page.locator('#scene-viewport canvas')
  const host = page.locator('#scene-viewport')
  const focus = page.locator('#scene-focus')
  const history = page.locator('#scene-history')
  const snapshot = () => canvas.evaluate(el => ({
    position: JSON.parse(el.dataset.cameraPosition), target: JSON.parse(el.dataset.cameraTarget),
    triangles: Number(el.dataset.triangles), modelId: el.dataset.modelId,
    lighting: JSON.parse(el.dataset.lighting),
    lightCount: Number(el.dataset.lightCount),
    shadow: JSON.parse(el.dataset.shadow),
    fog: JSON.parse(el.dataset.fog),
    sky: el.dataset.sky === 'true',
    cloud: JSON.parse(el.dataset.cloud),
  }))
  const closeTo = (a, b) => a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) < 0.0001)
  function checkLighting(frame) {
    const { hemisphere, directional } = frame.lighting
    assert.equal(frame.lighting.ambient, null)
    assert.deepEqual(hemisphere, { skyColor: 'c5e2ef', groundColor: '829e64', intensity: 3 })
    assert.equal(directional.color, 'ffffff')
    assert.equal(directional.intensity, 4)
    assert.ok(closeTo(directional.direction, baseline.lighting.directional.direction))
    assert.ok(closeTo(directional.target, frame.target))
  }
  const visibleStep = step => page.locator(`#scene-events li[data-step="${step}"]`).waitFor()
  const readHistory = async () => {
    const response = await page.request.get(new URL(`${api}/runs`, base).href)
    assert.equal(response.status(), 200, '验证实例未能读取运行记录，请检查 profile 和登录状态')
    return response.json()
  }
  async function start(mode, presetId = catalog.defaultId) {
    const { lighting, background, ...identity } = catalog.presets.find(preset => preset.id === presetId)
    await page.selectOption('#scene-preset', presetId)
    await page.selectOption('#scene-mode', mode)
    const modelReply = page.waitForResponse(r => new URL(r.url()).pathname === `${api}/model`)
    await page.click('#scene-run')
    const response = await modelReply
    const id = new URL(response.url()).searchParams.get('runId')
    assert.ok(id)
    await visibleStep(mode === 'normal' ? 'model-mounted' : 'failed')
    const run = (await readHistory()).find(item => item.id === id)
    assert.equal(run?.mode, mode)
    assert.ok(closeTo(run.baseline.lighting.directional.direction, lighting.directional.direction))
    const { fog, sky, ...renderedBaseline } = run.baseline
    assert.deepEqual(sky, presetId === catalog.defaultId ? { zenith: '#3f6ea8', horizon: '#c6dcec' } : undefined)
    assert.equal(fog.mode, 'mountain')
    assert.equal(fog.start, original.presets.find(preset => preset.id === presetId).config.atmosphere.fog.mountain.start)
    assert.deepEqual(renderedBaseline, {
      ...baseline, model: publicModel,
      lighting: { ...lighting, directional: { ...lighting.directional, direction: run.baseline.lighting.directional.direction } },
      background, environmentPreset: identity,
      shadow: original.presets.find(preset => preset.id === presetId).config.lighting.zones.overview.shadow,
    }, `运行基线应匹配仓内锁定的 ${assetFilename} 和所选预设`)
    if (mode === 'normal') {
      assert.equal(response.status(), 200)
      assert.equal(createHash('sha256').update(await response.body()).digest('hex'), run.baseline.model.sha256)
      const rendered = await snapshot()
      assert.equal(rendered.modelId, run.baseline.model.id)
      assert.equal(rendered.triangles, baseline.source.triangles)
      const slot = await page.locator('#scene-viewport').evaluate(el => [el.dataset.containerId, el.dataset.slotId, el.dataset.runId])
      assert.deepEqual(slot, [baseline.container.id, baseline.slot.id, id])
      const bounds = await canvas.evaluate(el => [JSON.parse(el.dataset.boundsMin), JSON.parse(el.dataset.boundsMax)])
      for (const [index, corner] of baseline.source.localBoundsMeters.entries()) {
        assert.ok(closeTo(bounds[index], corner.map((v, axis) => v + baseline.model.position[axis])), '拱圈的世界坐标须与旧摆放一致')
      }
      assert.ok(closeTo(rendered.position, run.baseline.camera.position))
      assert.ok(closeTo(rendered.target, run.baseline.camera.target))
      checkLighting(rendered)
      const image = await host.evaluate(el => getComputedStyle(el).backgroundImage)
      if (background.mode === 'gradient') {
        assert.match(image, /radial-gradient\((?:ellipse )?at 50% 45%, rgb\(255, 255, 255\) 0%, rgb\(207, 228, 227\) 80%, rgb\(217, 242, 225\) 100%\)/)
      } else {
        assert.equal(image, 'none')
      }
    } else {
      assert.equal(response.status(), 404)
      assert.equal(run.status, 'failed')
      assert.ok(await focus.isDisabled())
    }
    return run
  }
  async function orbit() {
    await canvas.scrollIntoViewIfNeeded()
    const box = await canvas.boundingBox()
    const x = box.x + box.width / 2, y = box.y + box.height / 2
    const before = await snapshot()
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + box.width / 5, y + 15, { steps: 10 })
    await page.mouse.up()
    assert.ok(!closeTo((await snapshot()).position, before.position), '拖动视口后应观测到镜头移动')
    await page.mouse.move(x, y)
    await page.mouse.down({ button: 'right' })
    await page.mouse.move(x + 45, y + 20, { steps: 8 })
    await page.mouse.up({ button: 'right' })
    const panned = await snapshot()
    assert.ok(!closeTo(panned.target, before.target), '平移视口应改变镜头注视点')
    checkLighting(panned)
  }
  async function land(run) {
    await focus.click()
    await visibleStep('focus-landed')
    const stored = (await readHistory()).find(item => item.id === run.id)
    assert.equal(stored.status, 'passed')
    const steps = stored.events.map(e => e.step)
    assert.deepEqual(steps.slice(-4), ['layout-ready', 'model-mounted', 'focus-requested', 'focus-landed'])
    assert.ok(stored.events.at(-1).requestId)
    assert.equal(stored.events.at(-1).requestId, stored.events.at(-2).requestId)
    const current = await snapshot()
    checkLighting(current)
    const center = await canvas.evaluate(el => JSON.parse(el.dataset.boundsCenter))
    assert.ok(closeTo(current.target, center), '落位后的相机实际观察目标应为该模型的包围盒中心')
    const image = await host.screenshot({ path: join(output, `${run.id}-落位.png`) })
    const gradient = run.baseline.background.mode === 'gradient'
    const backdrop = gradient && !current.sky ? await host.screenshot({ style: '#scene-viewport canvas { visibility: hidden }' }) : null
    const visibleFraction = await page.evaluate(async ({ image, backdrop, sky }) => {
      async function pixels(base64) {
        const img = new Image()
        img.src = 'data:image/png;base64,' + base64
        await img.decode()
        const sample = document.createElement('canvas')
        sample.width = 128
        sample.height = 64
        const ctx = sample.getContext('2d')
        ctx.drawImage(img, 0, 0, sample.width, sample.height)
        return ctx.getImageData(0, 0, sample.width, sample.height).data
      }
      const data = await pixels(image)
      const background = backdrop ? await pixels(backdrop) : null
      const corner = 4 * 130
      if (!background && !sky && [233, 241, 243].some((v, channel) => Math.abs(v - data[corner + channel]) > 2)) {
        throw new Error('纯色画面与旧预设的浅色模式不一致')
      }
      let visible = 0
      for (let i = 0; i < data.length; i += 4) {
        if ([0, 1, 2].some(ch => Math.abs(data[i + ch] - (background?.[i + ch] ?? data[corner + ch])) > 20)) visible++
      }
      return visible / (128 * 64)
    }, { image: image.toString('base64'), backdrop: backdrop?.toString('base64'), sky: current.sky })
    assert.ok(visibleFraction > 0.01, '实际截图中应能辨认出已聚焦的拱圈')
  }

  await page.goto(new URL('/twin/admin', base).href)
  await page.getByRole('link', { name: '场景验证', exact: true }).click()
  assert.equal(await page.evaluate(() => document.visibilityState), 'visible')
  await page.locator('#scene-preset:not([disabled])').waitFor()
  assert.equal(await page.locator('#scene-preset').inputValue(), catalog.defaultId)
  assert.equal(await page.locator('#scene-preset option').count(), catalog.presets.length + 11)
  const first = await start('normal')
  await land(first)
  const sameCanvas = await canvas.elementHandle()
  const initial = await snapshot()
  assert.equal(initial.sky, true)
  assert.deepEqual(initial.shadow, { enabled: true, receiverDrawn: true, modelStrength: 1 })
  const onImage = await host.screenshot({ path: join(output, '阴影开启.png') })
  const alternative = catalog.presets.find(preset => preset.background.mode === 'color')
  const defaultPreset = catalog.presets.find(preset => preset.id === catalog.defaultId)
  const shadowOff = { id: 'verify-shadow-off', background: defaultPreset.background }
  let offImage, restoredImage
  for (const [index, preset] of [shadowOff, null, defaultPreset].entries()) {
    if (preset) await page.selectOption('#scene-preset', preset.id)
    await page.locator(preset ? '#scene-apply-environment' : '#scene-detach-environment').click()
    await page.locator('#scene-events li[data-step="environment"]').nth(index).waitFor()
    const frame = await snapshot()
    assert.ok(await canvas.evaluate((node, original) => node === original, sameCanvas))
    assert.deepEqual(frame.position, initial.position)
    assert.deepEqual(frame.target, initial.target)
    assert.equal(frame.modelId, initial.modelId)
    assert.equal(frame.triangles, initial.triangles)
    assert.equal(frame.lightCount, 2)
    const shadowEnabled = preset === defaultPreset
    assert.deepEqual(frame.shadow, { enabled: shadowEnabled, receiverDrawn: shadowEnabled, modelStrength: shadowEnabled ? 1 : 0 })
    const gradient = await host.evaluate(el => getComputedStyle(el).backgroundImage)
    assert.equal(gradient.startsWith('radial-gradient('), preset?.background.mode === 'gradient')
    assert.equal(frame.lighting.directional.intensity, preset ? 4 : 2.7)
    if (preset === shadowOff) offImage = await host.screenshot({ path: join(output, '阴影关闭.png') })
    if (!preset) await host.screenshot({ path: join(output, '环境解绑.png') })
    if (shadowEnabled) restoredImage = await host.screenshot({ path: join(output, '重新挂载阴影.png') })
  }
  const pixelCounts = await page.evaluate(async images => {
    async function decode(src) {
      const image = new Image()
      image.src = 'data:image/png;base64,' + src
      await image.decode()
      const canvas = document.createElement('canvas')
      canvas.width = image.width
      canvas.height = image.height
      const ctx = canvas.getContext('2d')
      ctx.drawImage(image, 0, 0)
      return ctx.getImageData(0, 0, canvas.width, canvas.height).data
    }
    const [on, off, restored] = await Promise.all(images.map(decode))
    let darkened = 0, recovered = 0
    for (let i = 0; i < on.length; i += 4) {
      const channels = [0, 1, 2]
      if (channels.every(ch => off[i + ch] - on[i + ch] >= 16)) {
        darkened++
        if (channels.every(ch => Math.abs(restored[i + ch] - on[i + ch]) <= 2)) recovered++
      }
    }
    return { darkened, recovered }
  }, [onImage, offImage, restoredImage].map(image => image.toString('base64')))
  assert.ok(pixelCounts.darkened > 100, JSON.stringify(pixelCounts))
  assert.ok(pixelCounts.recovered >= pixelCounts.darkened * 0.98, JSON.stringify(pixelCounts))
  const fogModes = [
    ['verify-near-fog', { mode: 'mountain', start: 0 }],
    ['verify-near-linear-fog', { mode: 'linear', near: 20, far: 40 }],
    [null, { mode: 'off' }],
    [catalog.defaultId, { mode: 'mountain', start: 500 }],
  ]
  const fogImages = []
  for (const [index, [id, expected]] of fogModes.entries()) {
    if (id) await page.selectOption('#scene-preset', id)
    await page.locator(id ? '#scene-apply-environment' : '#scene-detach-environment').click()
    await page.locator('#scene-events li[data-step="environment"]').nth(index + 3).waitFor()
    const frame = await snapshot()
    assert.deepEqual(frame.fog, expected)
    assert.deepEqual(frame.position, initial.position)
    assert.deepEqual(frame.target, initial.target)
    assert.ok(await canvas.evaluate((node, original) => node === original, sameCanvas))
    const image = await host.screenshot({ path: join(output, `雾效-${index + 1}.png`) })
    fogImages.push(image)
  }
  const fogPixels = await page.evaluate(async screens => {
    async function decode(src) {
      const img = new Image()
      img.src = 'data:image/png;base64,' + src
      await img.decode()
      const canvas = document.createElement('canvas')
      canvas.width = img.width
      canvas.height = img.height
      const ctx = canvas.getContext('2d')
      ctx.drawImage(img, 0, 0)
      return ctx.getImageData(0, 0, img.width, img.height).data
    }
    const [clear, mountain, linear, restored] = await Promise.all(screens.map(decode))
    const counts = { mountain: 0, linear: 0, restored: 0 }
    for (let i = 0; i < clear.length; i += 4) {
      for (const [name, pixels] of Object.entries({ mountain, linear, restored })) {
        if ([0, 1, 2].some(channel => Math.abs(clear[i + channel] - pixels[i + channel]) >= 3)) counts[name]++
      }
    }
    return counts
  }, [onImage, fogImages[0], fogImages[1], fogImages[3]].map(image => image.toString('base64')))
  assert.ok(fogPixels.mountain > 500 && fogPixels.linear > 500, JSON.stringify(fogPixels))
  assert.ok(fogPixels.restored <= 5, JSON.stringify(fogPixels))
  const skyModes = ['verify-sky-off', catalog.defaultId]
  const skyImages = []
  for (const [index, id] of skyModes.entries()) {
    await page.selectOption('#scene-preset', id)
    await page.locator('#scene-apply-environment').click()
    await page.locator('#scene-events li[data-step="environment"]').nth(index + 7).waitFor()
    const frame = await snapshot()
    assert.equal(frame.sky, index === 1)
    assert.equal(frame.triangles, initial.triangles)
    assert.deepEqual(frame.position, initial.position)
    assert.deepEqual(frame.target, initial.target)
    assert.ok(await canvas.evaluate((node, original) => node === original, sameCanvas))
    skyImages.push(await host.screenshot({ path: join(output, `天空-${index ? '恢复' : '关闭'}.png`) }))
  }
  const skyPixels = await page.evaluate(async images => {
    async function sample(src) {
      const img = new Image()
      img.src = 'data:image/png;base64,' + src
      await img.decode()
      const canvas = document.createElement('canvas')
      canvas.width = 128
      canvas.height = 32
      const ctx = canvas.getContext('2d')
      ctx.drawImage(img, 0, 16, img.width, Math.floor(img.height / 6), 0, 0, 128, 32)
      return ctx.getImageData(0, 0, 128, 32).data
    }
    const [on, off, restored] = await Promise.all(images.map(sample))
    const different = (a, b) => a.filter((v, i) => Math.abs(v - b[i]) > 5).length
    return { off: different(on, off), restored: different(on, restored) }
  }, [onImage, ...skyImages].map(image => image.toString('base64')))
  assert.ok(skyPixels.off > 3000 && skyPixels.restored === 0, JSON.stringify(skyPixels))
  const receipts = (await readHistory()).find(run => run.id === first.id).environmentReceipts
  assert.deepEqual(receipts.map(item => item.preset?.id ?? null), [shadowOff.id, null, catalog.defaultId, ...fogModes.map(([id]) => id), ...skyModes])
  assert.equal(receipts.at(-2).sky, undefined)
  assert.deepEqual(receipts.at(-1).sky, first.baseline.sky)
  assert.equal(receipts[0].shadow.canvasEnabled, false)
  assert.equal(receipts[2].shadow.canvasEnabled, true)
  await sameCanvas.dispose()
  await orbit()
  const second = await start('normal')
  assert.notEqual(first.id, second.id)
  assert.deepEqual(first.baseline, second.baseline)
  await land(second)
  const missing = await start('missing-model')
  await page.screenshot({ path: join(output, `${missing.id}-缺少模型.png`), fullPage: true })
  const restored = await start('normal')
  await land(restored)
  const alternate = await start('normal', alternative.id)
  await land(alternate)
  await page.reload()
  await history.selectOption(missing.id)
  await visibleStep('failed')
  await history.selectOption(first.id)
  await visibleStep('focus-landed')
  assert.equal(await page.locator('#scene-events li[data-step="environment"]').count(), 9)
  assert.match(await page.locator('#scene-identities').innerText(), /当前有效环境 · 修订 138/)
  assert.deepEqual([...externalRequests], [], '验证过程产生了目标实例之外的 HTTP 请求')
  await page.goto(new URL('/twin/scene-verification?theme=dark&zone=detail', base).href)
  await page.locator('#scene-preset:not([disabled])').waitFor()
  await page.selectOption('#scene-preset', alternative.id)
  const detailReply = page.waitForResponse(response => new URL(response.url()).pathname === `${api}/runs` &&
    response.request().method() === 'POST')
  await page.locator('#scene-run').click()
  const { id: detailId } = await (await detailReply).json()
  await page.locator(`#scene-viewport[data-run-id="${detailId}"] canvas[data-model-id]`).waitFor()
  await visibleStep('model-mounted')
  const detail = (await readHistory()).find(run => run.id === detailId)
  assert.deepEqual(detail.baseline.environmentView, { zone: 'detail', theme: 'dark' })
  assert.equal(detail.baseline.background.color, '#16222c')
  assert.equal((await snapshot()).lighting.directional.intensity, 4)
  await page.selectOption('#scene-preset', 'verify-vignette')
  await page.locator('#scene-apply-environment').click()
  await host.locator('[data-sky-vignette]').waitFor()
  await page.locator('#scene-events li[data-step="environment"]').first().waitFor()
  assert.equal((await snapshot()).lighting.directional.intensity, 2)
  assert.match(await host.locator('[data-sky-vignette]').evaluate(el => getComputedStyle(el).backgroundImage), /linear-gradient\(130deg/)
  await host.screenshot({ path: join(output, '详情暗角.png') })
  await page.locator('#scene-detach-environment').click()
  await page.locator('#scene-events li[data-step="environment"]').nth(1).waitFor()
  assert.equal(await host.locator('[data-sky-vignette]').count(), 0)
  const audio = host.locator('audio[data-biome]')
  let previousAudio
  for (const biome of ['temperate', 'desert']) {
    await page.selectOption('#scene-preset', 'verify-ambience-' + biome)
    await page.locator('#scene-apply-environment').click()
    await page.waitForFunction(value => {
      const element = document.querySelector('#scene-viewport audio[data-biome="' + value + '"]')
      return element && !element.paused && element.currentTime > 0.05
    }, biome)
    assert.equal(await audio.count(), 1)
    const media = await audio.evaluate(element => ({ volume: element.volume, loop: element.loop, error: element.error }))
    assert.deepEqual(media, { volume: biome === 'desert' ? 0.3 : 0.6, loop: true, error: null })
    if (previousAudio) {
      assert.ok(await previousAudio.evaluate(el => el.paused && !el.hasAttribute('src') && !el.isConnected))
      await previousAudio.dispose()
    }
    previousAudio = await audio.elementHandle()
  }
  await page.locator('#scene-detach-environment:not([disabled])').click()
  await audio.waitFor({ state: 'detached' })
  assert.ok(await previousAudio.evaluate(el => el.paused && !el.hasAttribute('src') && !el.isConnected))
  await previousAudio.dispose()
  await page.locator('#scene-events li[data-step="environment"]').nth(4).waitFor()
  const audioReceipts = (await readHistory()).find(run => run.id === detailId).environmentReceipts
  assert.deepEqual(audioReceipts.slice(-3).map(event => event.ambience), [
    { biome: 'temperate', volume: 0.6 }, { biome: 'desert', volume: 0.3 }, undefined,
  ])
  const cloudImages = []
  for (const [index, id] of [catalog.defaultId, 'verify-clouds', catalog.defaultId].entries()) {
    await page.selectOption('#scene-preset', id)
    await page.locator('#scene-apply-environment').click()
    await page.locator('#scene-events li[data-step="environment"]').nth(index + 5).waitFor()
    const frame = await snapshot()
    assert.equal(frame.cloud.count, index === 1 ? 8 : 0)
    assert.equal(frame.cloud.drawn > 0, index === 1)
    assert.equal(frame.triangles, baseline.source.triangles)
    cloudImages.push(await host.screenshot({ path: join(output, `体积云-${index}.png`) }))
  }
  const cloudPixels = await page.evaluate(async images => {
    const values = await Promise.all(images.map(async src => {
      const image = new Image()
      image.src = 'data:image/png;base64,' + src
      await image.decode()
      const canvas = document.createElement('canvas')
      canvas.width = 200
      canvas.height = 100
      const ctx = canvas.getContext('2d')
      ctx.drawImage(image, 0, 0, 200, 100)
      return ctx.getImageData(0, 0, 200, 100).data
    }))
    return {
      on: values[0].filter((channel, i) => Math.abs(channel - values[1][i]) >= 12).length,
      recovered: values[0].filter((channel, i) => Math.abs(channel - values[2][i]) >= 3).length,
    }
  }, cloudImages.map(image => image.toString('base64')))
  assert.ok(cloudPixels.on > 500 && cloudPixels.recovered === 0, JSON.stringify(cloudPixels))
  console.log('体积云画面色通道差', cloudPixels)
  const tintImages = []
  const tintStates = ['off', 'on', 'sun-off', null, 'on']
  const viewBeforeTint = await snapshot()
  const tintCanvas = await canvas.elementHandle()
  for (const [index, state] of tintStates.entries()) {
    if (state) await page.selectOption('#scene-preset', 'verify-sun-tint-' + state)
    await page.locator(state ? '#scene-apply-environment' : '#scene-detach-environment').click()
    await page.locator('#scene-events li[data-step="environment"]').nth(index + 8).waitFor()
    const frame = await snapshot()
    assert.deepEqual(frame.position, viewBeforeTint.position)
    assert.deepEqual(frame.target, viewBeforeTint.target)
    assert.equal(frame.triangles, viewBeforeTint.triangles)
    assert.equal(frame.sky, state !== null)
    assert.equal(frame.fog.mode, state ? 'mountain' : 'off')
    if (state === 'sun-off') assert.equal(frame.lighting.directional, null)
    assert.ok(await canvas.evaluate((node, original) => node === original, tintCanvas))
    tintImages.push(await host.screenshot({ path: join(output, `太阳染色-${index + 1}.png`) }))
  }
  await tintCanvas.dispose()
  const tintPixels = await page.evaluate(async sources => {
    const width = 250, height = 100
    const [off, on, sunOff, detached, restored] = await Promise.all(sources.map(async src => {
      const img = new Image()
      img.src = 'data:image/png;base64,' + src
      await img.decode()
      const target = document.createElement('canvas')
      target.width = width
      target.height = height
      const ctx = target.getContext('2d')
      ctx.drawImage(img, 0, 0, width, height)
      return ctx.getImageData(0, 0, width, height).data
    }))
    const counts = { sky: 0, model: 0, sunOffSky: 0, detachSky: 0, restored: 0 }
    const difference = (first, second, index, threshold) =>
      [0, 1, 2].some(channel => Math.abs(first[index + channel] - second[index + channel]) >= threshold)
    for (let y = 2; y < height - 2; y++) {
      const skySample = 4 * (y * width + 4)
      for (let x = 6; x < width - 6; x++) {
        const i = 4 * (y * width + x)
        if (y < 14) {
          if (difference(off, on, i, 8)) counts.sky++
          if (difference(off, sunOff, i, 3)) counts.sunOffSky++
          if (difference(on, detached, i, 8)) counts.detachSky++
        }
        if (y > 55 && x > 48 && x < width - 48 &&
            [0, 1, 2].some(ch => Math.abs(off[i + ch] - off[skySample + ch]) >= 18) &&
            difference(off, on, i, 5)) counts.model++
        if (difference(on, restored, i, 3)) counts.restored++
      }
    }
    return counts
  }, tintImages.map(image => image.toString('base64')))
  assert.ok(tintPixels.sky > 500 && tintPixels.model > 100, JSON.stringify(tintPixels))
  assert.equal(tintPixels.sunOffSky, 0)
  assert.ok(tintPixels.detachSky > 500 && tintPixels.restored === 0, JSON.stringify(tintPixels))
  const tintReceipts = (await readHistory()).find(run => run.id === detailId).environmentReceipts.slice(-5)
  assert.deepEqual(tintReceipts.map(receipt => receipt.fog?.sunTint.enabled), [false, true, true, undefined, true])
  assert.equal(tintReceipts[2].lighting.directional.enabled, false)
  console.log('太阳染色像素差', tintPixels)
  await page.getByRole('link', { name: '环境预设', exact: true }).click()
  await page.locator('#env-detail:not([hidden])').waitFor()
  const navigation = page.getByRole('link', { name: '环境预设', exact: true })
  assert.equal(await navigation.getAttribute('aria-current'), 'page')
  assert.equal(await page.locator('#env-list button').count(), catalog.presets.length)
  assert.match(await page.locator('#env-meta').innerText(), /场景默认 · 修订 138/)
  await page.locator('#env-search').fill('不存在的名称')
  assert.equal(await page.locator('#env-list button').count(), 0)
  await page.getByText('没有匹配的预设。').waitFor()
  await page.locator('#env-search').fill('单体')
  const row = page.locator('#env-list button')
  assert.equal(await row.count(), 1)
  await row.click()
  await page.getByRole('heading', { name: '分屏·单体·设计稿', exact: true }).waitFor()
  await page.locator('#env-zone').selectOption('detail')
  await page.locator('#env-theme').selectOption('dark')
  await page.getByText('纯色 · #16222c', { exact: true }).waitFor()
  await page.getByText('原始配置', { exact: true }).click()
  await page.locator('#env-original').waitFor()
  assert.match(await page.locator('#env-original').innerText(), /"schemaVersion": 2/)
  await page.reload()
  await page.getByText('纯色 · #16222c', { exact: true }).waitFor()
  await page.screenshot({ path: join(output, '环境预设管理.png'), fullPage: true })
  await page.getByRole('link', { name: '在场景中预览' }).click()
  await page.locator('#scene-preset:not([disabled])').waitFor()
  assert.equal(await page.locator('#scene-preset').inputValue(), alternative.id)
  assert.equal(new URL(page.url()).searchParams.get('theme'), 'dark')
  assert.equal(new URL(page.url()).searchParams.get('zone'), 'detail')
  const previewRun = page.waitForResponse(response => new URL(response.url()).pathname === `${api}/runs` &&
    response.request().method() === 'POST')
  await page.locator('#scene-run').click()
  const previewData = await (await previewRun).json()
  await page.locator(`#scene-viewport[data-run-id="${previewData.id}"] canvas[data-model-id]`).waitFor()
  assert.equal(previewData.baseline.environmentPreset.id, alternative.id)
  assert.equal(previewData.baseline.background.color, '#16222c')
  assert.deepEqual(previewData.baseline.environmentView, { zone: 'detail', theme: 'dark' })
  console.log('管理页列表、搜索、深色详情、刷新恢复和场景联跳通过')
  assert.deepEqual(pageErrors, [])
  console.log(`正常、重跑、缺模型和恢复均已核对，刷新后可回看轨迹。截图目录 ${output}`)
  console.log('接收面阴影像素', pixelCounts)
  console.log('雾效像素差', fogPixels)
  console.log('天空画面色通道差', skyPixels)
} finally {
  await browser.close()
}
