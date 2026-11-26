import { setTimeout as sleep } from 'node:timers/promises'
import { poseMatches, inputFrames, percentile } from './verify-seedthree-performance-summary.mjs'
export const readViews = (page) => page.evaluate(() => window.__ac4.views())
export const mainView = (views) => views.find((v) => v.terrain > 0 && v.mounted > 0 && v.triangles > 0)
export const isMoved = (a, b) => !!a && !!b && a.some((v, i) => Math.abs(v - b[i]) > 0.01)
export async function drag(canvas) {
  const point = await canvas.evaluate((c) => {
    const r = c.getBoundingClientRect(),
      x = (Math.max(0, r.left) + Math.min(innerWidth, r.right)) / 2,
      y = (Math.max(0, r.top) + Math.min(innerHeight, r.bottom)) / 2
    return { x, y, hit: document.elementFromPoint(x, y) === c }
  })
  if (!point.hit) throw Error('Scene canvas is occluded at input point')
  return point
}
export async function sampleOrbit(page, row, { camera, viewport, timeout, screenshot }) {
  const view = mainView(await readViews(page))
  const canvas = page.locator('[data-ac4-canvas="' + view.canvas + '"]')
  await page.evaluate(() => window.__ac4.start())
  await sleep(5000)
  const fixed = await page.evaluate(() => window.__ac4.stop())
  const intervals = fixed.frameTimes.slice(1).map((t, i) => t - fixed.frameTimes[i])
  row.stationary = {
    frameTimes: fixed.frameTimes,
    count: intervals.length,
    p95Ms: percentile(intervals, 0.95),
  }

  row.before = mainView(await readViews(page))
  if (!row.stationary.count) throw Error('No stationary frame intervals before orbit')
  row.legacyCoverageBefore = await page.evaluate(() => window.__ac4.coverage())
  if (
    !poseMatches(row.before, camera) ||
    row.before.width !== viewport.width ||
    row.before.height !== viewport.height
  )
    throw Error('Camera or drawing buffer drifted during warmup')
  await page.screenshot({ path: screenshot, timeout: timeout })
  const point = await drag(canvas)
  const cdp = await page.context().newCDPSession(page)
  const send = (type, params) => cdp.send('Input.dispatchMouseEvent', { type, ...params })
  const { x, y } = point
  await page.evaluate(() => window.__ac4.start())
  const start = performance.now()
  let pressed = false
  try {
    await sleep(500)
    await send('mouseMoved', { x, y })
    await send('mousePressed', { x, y, button: 'left', buttons: 1, clickCount: 1 })
    pressed = true
    const origin = performance.now(),
      pending = []
    for (let i = 1; i <= 64; i++) {
      await sleep(Math.max(0, origin + i * 180 - performance.now()))
      const theta = (2 * Math.PI * i) / 32
      row.dispatchMs.push(performance.now() - start)
      const sent = send('mouseMoved', {
        x: x + 35 * Math.sin(theta),
        y: y + 10 * (1 - Math.cos(theta)),
        button: 'left',
        buttons: 1,
      })
      sent.catch(() => {})
      pending.push(sent)
      if (i === 16) {
        row.midpoint = readViews(page).then(mainView)
        row.midpoint.catch(() => {})
      }
    }
    await Promise.all(pending)
    row.midpoint = await row.midpoint
  } finally {
    if (pressed) await send('mouseReleased', { x, y, button: 'left', buttons: 0, clickCount: 1 })
    await cdp.detach()
  }
  await sleep(Math.max(0, start + 15000 - performance.now()))
  row.raw = await page.evaluate(() => window.__ac4.stop())
  row.after = mainView(await readViews(page))
  row.legacyCoverageAfter = await page.evaluate(() => window.__ac4.coverage())
  row.input = inputFrames(
    row.raw,
    isMoved(row.before.position, row.midpoint?.position) || isMoved(row.before.position, row.after?.position),
  )
  if (row.raw.inputTimes.at(-1) - row.raw.inputTimes[0] < 10000)
    throw Error('Trusted input span below 10 seconds')
  if (!row.input.count || row.input.p95Ms == null)
    throw Error('No observed camera movement and complete frame intervals during trusted input')
  if (!row.input.p95Ms) throw Error('No input-period frames with camera movement')
}
