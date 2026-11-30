// 正式大屏页面的可观测状态：分格状态、画布身份、WebGL2 上下文与视口内核写在画布上的统计。
import { runContext } from './run-context.mjs'

// 空目录是视口入口主动抛出的业务错误，由页面在各分格内展示。
export const EMPTY_MESSAGE = '没有可绘制的模型。请检查场景资产。'
const settled = () => [...document.querySelectorAll('.formal-part')]
  .every(part => !['loading', 'recovering'].includes(part.dataset.state))

/** 打开一块大屏，等全部分格离开加载态。 */
export async function openBoard(page, path, origin = runContext().hosts.a.origin) {
  const response = await page.goto(origin + path)
  await page.locator('.formal-part').first().waitFor({ timeout: 60_000 })
  await page.waitForFunction(settled, null, { timeout: 90_000 })
  return response
}

/** 给现有画布打标记：之后的操作若换了画布，标记就不在了。 */
export const markCanvases = page => page.evaluate(() => {
  for (const canvas of document.querySelectorAll('.formal-part canvas')) canvas.dataset.e2eKept = 'yes'
})

/** 文档身份：重新加载页面会换 timeOrigin，并多出一条导航记录。 */
export const documentIdentity = page => page.evaluate(() => ({
  origin: performance.timeOrigin, navigations: performance.getEntriesByType('navigation').length }))

/** 各分格的状态；画布统计只取数值项（三角形数、挂载数等），渲染器取自画布上真实的 WebGL2 上下文。 */
export const readParts = page => page.evaluate(() => [...document.querySelectorAll('.formal-part')].map(part => {
  const canvas = part.querySelector('canvas'), gl = canvas?.getContext('webgl2')
  const debug = gl?.getExtension('WEBGL_debug_renderer_info')
  return {
    container: part.dataset.container, state: part.dataset.state, phase: part.dataset.phase,
    error: part.querySelector('.formal-error')?.textContent || '',
    issues: [...part.querySelectorAll('details li')].map(item => item.textContent),
    metrics: Object.fromEntries(Object.entries(canvas?.dataset ?? {}).filter(([, value]) => /^\d+(\.\d+)?$/.test(value))),
    imageAdjustments: canvas?.dataset.imageAdjustments ?? null,
    context: canvas ? (gl ? 'webgl2' : 'other') : null,
    contextLost: gl?.isContextLost() ?? null,
    kept: canvas?.dataset.e2eKept === 'yes',
    renderer: debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : null,
  }
}))
