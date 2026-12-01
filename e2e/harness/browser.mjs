// 浏览器解析与 WebGL2 预检：缺浏览器或建不出 WebGL2 上下文时，由运行器报缺项。
import { accessSync, constants, existsSync } from 'node:fs'
import { delimiter, join } from 'node:path'

// Playwright 改用动态导入，失败时留空：项目依赖没装时由预检报缺项，而不是在入口加载时抛 ERR_MODULE_NOT_FOUND。
const { chromium } = await import('playwright').catch(() => ({ chromium: null }))

// 本机若配了代理，回环业务请求也不该绕道；静音避免外放声音。
export const launchArgs = ['--mute-audio', '--no-proxy-server']
const pathBrowsers = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'chrome']

const executable = file => {
  try { accessSync(file, constants.X_OK); return file } catch { return null }
}

/** 依次取 PLAYWRIGHT_CHROMIUM_EXECUTABLE 指定的可执行文件（与 scripts/verify/verify-*.mjs 同名）、Playwright 自带的 Chromium、PATH 上的 Chrome 或 Chromium。 */
export function findBrowser() {
  const bundled = chromium?.executablePath()
  const candidates = [
    ['PLAYWRIGHT_CHROMIUM_EXECUTABLE', process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE], ['Playwright 自带的 Chromium', bundled],
    ...pathBrowsers.map(name => ['PATH 上的 ' + name,
      (process.env.PATH ?? '').split(delimiter).map(dir => join(dir, name)).find(executable)]),
  ]
  const found = candidates.find(([, path]) => path && executable(path))
  return found && { source: found[0], executablePath: found[1] }
}

/** 启动一次无头浏览器并确认能创建 WebGL2 上下文；返回浏览器版本与渲染器。 */
export async function probeWebGL2(executablePath) {
  const browser = await chromium.launch({ executablePath, args: launchArgs })
  try {
    const renderer = await (await browser.newPage()).evaluate(() => {
      const gl = document.createElement('canvas').getContext('webgl2')
      if (!gl) return null
      const debug = gl.getExtension('WEBGL_debug_renderer_info')
      return debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER)
    })
    return { version: browser.version(), webgl2: Boolean(renderer), renderer }
  } finally { await browser.close() }
}
