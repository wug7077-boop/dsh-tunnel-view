// 正式大屏页面的可观测状态：分格状态、画布身份、WebGL2 上下文与视口内核写在画布上的统计。
import { runContext } from './run-context.mjs'

// 空目录是视口入口主动抛出的业务错误，由页面在各分格内展示。
export const EMPTY_MESSAGE = '当前容器未绑定工程主体且地形未启用。'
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

// 用已知 GLB 的中心和浏览器记下的相机位姿确定每次摆放所在的像素区域。
export const screenPositions = (canvas, positions) => canvas.evaluate(async (element, { threeUrl, positions }) => {
  const { PerspectiveCamera, Vector3 } = await import(threeUrl)
  const { cameraPosition, cameraTarget, verticalFov, aspect } = element.dataset
  const camera = new PerspectiveCamera(Number(verticalFov), Number(aspect))
  camera.position.fromArray(JSON.parse(cameraPosition))
  camera.lookAt(new Vector3().fromArray(JSON.parse(cameraTarget)))
  camera.updateMatrixWorld()
  return positions.map(([x, y, z]) => {
    const point = new Vector3(x, y + 30, z).project(camera)
    return { x: (1 + point.x) / 2, y: (1 - point.y) / 2 }
  })
}, { positions, threeUrl: '/twin/formal-scene/assets/three.module.min.js' })

// 统计实际画布新增的青色像素，只接受颜色接近旧描边且确与无选中画面不同的像素。
export const outlinePixels = (page, before, after, cuts) => page.evaluate(async ({ a, b, cuts }) => {
  const read = async encoded => {
    const png = new Blob([Uint8Array.from(atob(encoded), char => char.charCodeAt(0))], { type: 'image/png' })
    const bitmap = await createImageBitmap(png)
    const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d')
    context.drawImage(bitmap, 0, 0)
    bitmap.close()
    return context.getImageData(0, 0, context.canvas.width, context.canvas.height)
  }
  const [initial, next] = await Promise.all([read(a), read(b)])
  if (initial.width !== next.width || initial.height !== next.height) throw new Error('画布尺寸不同。')
  const counts = Array(cuts.length + 1).fill(0)
  for (let i = 0; i < next.data.length; i += 4) {
    const red = next.data[i], green = next.data[i + 1], blue = next.data[i + 2]
    if (red > 120 || green < 167 || blue < 219 || blue - green < 25) continue
    if (initial.data[i] === red && initial.data[i + 1] === green && initial.data[i + 2] === blue) continue
    const x = (i / 4 % next.width) / next.width
    counts[cuts.filter(cut => x >= cut).length]++
  }
  return counts
}, { a: before.toString('base64'), b: after.toString('base64'), cuts })
