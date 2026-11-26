import { chromium } from 'playwright'
import { installProbe } from './verify-seedthree-performance-probe.mjs'

export async function setup(ctx, site) {
  await ctx.addInitScript(installProbe)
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
    ({ legacy, camera }) => {
      const path = legacy ? '/twin/api/camera-position' : '/twin/api/formal-scene?layout=layout-overview'
      if (!['http:', 'https:'].includes(location.protocol)) return
      const address = new URL(path, location.origin).href
      const preset = { ...camera, rotationAngle: 0 }
      const prepend = (presets) => [preset, ...presets.filter((p) => p.name !== preset.name)]
      if (legacy) {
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
    { legacy: Boolean(site.legacy), camera },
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
