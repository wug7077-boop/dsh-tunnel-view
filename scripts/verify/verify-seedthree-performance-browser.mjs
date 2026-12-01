import { chromium } from 'playwright'
import { installProbe } from './verify-seedthree-performance-probe.mjs'

export async function setup(ctx, site) {
  await ctx.addInitScript(installProbe)
  if (site.captureFormalMembers)
    await ctx.addInitScript(() => {
      const tools = (window.__THREE_DEVTOOLS__ ??= new EventTarget())
      const scenes = []
      tools.addEventListener('observe', (event) => {
        if (event.detail?.isScene) scenes.push(new WeakRef(event.detail))
      })
      window.ac4FormalMembers = () => {
        let largest = []
        for (const ref of scenes) {
          const members = new Set()
          ref.deref()?.traverse((object) => {
            if (object.isMesh) for (const row of object.userData.placements ?? []) members.add(row)
          })
          if (members.size > largest.length) largest = [...members]
        }
        return largest
          .map((r) => [r.modelId + ':' + (r.tagId ?? r.modelId), r.position, r.rotation, r.transform])
          .sort((a, b) => a[0].localeCompare(b[0], 'en'))
      }
    })
  if (site.adapterFile) await ctx.addInitScript({ path: site.adapterFile })
  if (site.authEnv) {
    const url = new URL(process.env[site.authEnv])
    if (url.origin !== new URL(site.overview).origin) throw Error('Authentication origin mismatch')
    const response = await ctx.request.get(url.href, { maxRedirects: 0 })
    if (response.status() >= 400) throw Error('Isolation profile authentication failed')
  }
}

export const launch = () =>
  chromium.launch({
    headless: true,
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
    args: [
      '--enable-gpu',
      '--use-angle=vulkan',
      '--enable-features=Vulkan',
      '--use-vulkan=native',
      '--ignore-gpu-blocklist',
      '--disable-back-forward-cache',
    ],
  })

// Apply the camera only to the parsed config in this document. Let the browser
// fetch assets and cache HTTP responses normally, including on the warm reload.
export async function installCamera(ctx, site, camera) {
  await ctx.addInitScript(
    ({ legacy, camera, filter }) => {
      const path = legacy ? '/twin/api/camera-position' : '/twin/api/formal-scene?layout=layout-overview'
      if (!['http:', 'https:'].includes(location.protocol)) return
      const address = new URL(path, location.origin).href
      const preset = camera && {
        name: camera.name,
        position: camera.position,
        target: camera.target,
        rotationAngle: 0,
      }
      const prepend = (presets) => [preset, ...presets.filter((p) => p.name !== preset.name)]
      if (legacy) {
        if (!preset) return
        // Legacy axios reads responseText from its XMLHttpRequest.
        const descriptor = Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, 'responseText')
        const open = XMLHttpRequest.prototype.open
        XMLHttpRequest.prototype.open = function (method, url, ...rest) {
          const selected = method.toUpperCase() === 'GET' && new URL(url, location.href).href === address
          if (selected) {
            Object.defineProperty(this, 'responseText', {
              configurable: true,
              get() {
                const original = descriptor.get.call(this)
                if (this.readyState !== 4 || this.status !== 200) return original
                const data = JSON.parse(original)
                const rule = data.data.rules.find((r) => r.enabled && r.owner.templateId === 'scene-s0')
                rule.params.presets = prepend(rule.params.presets)
                return JSON.stringify(data)
              },
            })
          } else if (Object.hasOwn(this, 'responseText')) delete this.responseText
          return open.call(this, method, url, ...rest)
        }
      } else {
        const json = Response.prototype.json
        Response.prototype.json = async function () {
          const data = await json.call(this)
          if (this.ok && this.url === address) {
            if (filter) {
              if (data.slots.length !== 1) throw Error('The matched workload requires one overview slot')
              const slot = data.slots[0]
              const digest = async (rows) =>
                Array.from(
                  new Uint8Array(
                    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(rows))),
                  ),
                  (n) => n.toString(16).padStart(2, '0'),
                ).join('')
              const before = await digest(slot.geometries)
              const excluded = new Set(filter.placementIds)
              const removed = slot.geometries.filter((r) => excluded.has(r.placementId))
              const remaining = slot.geometries.filter((r) => !excluded.has(r.placementId))
              for (const replacement of filter.bridgeReplay ?? []) {
                const row = remaining.find(
                  (r) => r.modelId === replacement.modelId && r.versionId === replacement.versionId,
                )
                if (!row || row.tagId !== 14259 || JSON.stringify(row.position) !== '[0,105,120]')
                  throw Error('Unexpected bridge before replay')
                remaining[remaining.indexOf(row)] = {
                  ...row,
                  tagId: replacement.tagId,
                  position: replacement.position,
                }
              }
              const after = await digest(remaining)
              if (
                excluded.size !== filter.placementIds.length ||
                new Set(removed.map((r) => r.placementId)).size !== excluded.size ||
                removed.length !== excluded.size ||
                before !== filter.before ||
                after !== filter.after ||
                remaining.length !== filter.expectedRemaining
              )
                throw Error('Matched placement manifest differs from the deployed spec')
              const used = new Set(remaining.map((r) => r.assetKey))
              const removedKeys = [...new Set(removed.map((r) => r.assetKey))]
              const exclusivePaths = removedKeys.filter((k) => !used.has(k)).map((k) => data.assets[k].url)
              if (
                JSON.stringify(exclusivePaths.toSorted()) !== JSON.stringify(filter.exclusivePaths.toSorted())
              )
                throw Error('Exclusive asset routes differ')
              window.__ac4PlacementFilter = {
                before,
                after,
                original: slot.geometries.length,
                remaining: remaining.length,
                removed: removed.map(({ placementId, modelId, versionId, assetKey }) => ({
                  placementId,
                  modelId,
                  versionId,
                  assetKey,
                })),
                exclusivePaths,
                bridgeReplay: filter.bridgeReplay ?? [],
                sharedPaths: removedKeys.filter((k) => used.has(k)).map((k) => data.assets[k].url),
              }
              slot.geometries = remaining
              for (const k of removedKeys) if (!used.has(k)) delete data.assets[k]
            }
            if (camera)
              for (const slot of data.slots) {
                if (slot.baseline.container.id !== 'scene-s0') continue
                slot.cameras = prepend(slot.cameras)
                slot.baseline.camera = preset
              }
          }
          return data
        }
      }
    },
    { legacy: Boolean(site.legacy), camera, filter: site.workloadFilter },
  )
}

export async function captureRelease(page, timeout) {
  await page.evaluate(() => {
    sessionStorage.removeItem('ac4-release')
    window.__ac4.watchRelease()
  })
  const sink = new URL('/__ac4_release__', page.url()).href
  await page.route(sink, (route) => route.fulfill({ contentType: 'text/html', body: 'done' }))
  await page.goto(sink, { waitUntil: 'domcontentloaded', timeout })
  return page.evaluate(() => JSON.parse(sessionStorage.getItem('ac4-release')))
}
