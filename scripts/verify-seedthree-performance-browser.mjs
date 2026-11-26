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
