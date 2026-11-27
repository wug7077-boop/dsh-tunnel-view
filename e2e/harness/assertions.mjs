// 公共断言：带监视的测试夹具、证据附件与截图逐像素比较。
import assert from 'node:assert/strict'
import { test as base, expect } from 'playwright/test'

// 浏览器对未声明图标的页面会自行请求 /favicon.ico，随后的控制台报错同理，只记不判。
const isIcon = text => /favicon\.ico/.test(text)
const describe = row => `${row.method} ${row.path} → ${row.status}`

/** 把错误响应分成预期拒绝、已知噪声与意外三类。 */
function classify(responses, allowances) {
  const sorted = { expected: [], unexpected: [], known: [] }
  for (const row of responses) {
    if (row.status < 400) continue
    const index = allowances.findIndex(item => item.method === row.method && item.path === row.path && item.status === row.status)
    if (index >= 0) { allowances.splice(index, 1); sorted.expected.push(row) }
    else if (isIcon(row.path)) sorted.known.push(row)
    else sorted.unexpected.push(row)
  }
  return sorted
}

export const test = base.extend({
  // 自动夹具：打开本夹具的每个用例都受到监视，收尾时统一判定。
  monitor: [async ({ context, baseURL }, use, testInfo) => {
    const origin = new URL(baseURL).origin
    const sameOrigin = url => new URL(url).origin === origin
    const state = { pageErrors: [], consoleErrors: [], failedRequests: [], aborted: [], external: [], responses: [] }
    const allowances = []
    let closed = false
    // 业务请求只许去本轮宿主：其它来源直接拦下并记录。
    await context.route('**/*', route => {
      if (sameOrigin(route.request().url())) return route.continue()
      state.external.push(route.request().url())
      return route.abort('blockedbyclient')
    })
    const watch = opened => {
      opened.on('pageerror', error => { if (!closed) state.pageErrors.push(error.stack || error.message) })
      opened.on('console', message => {
        if (!closed && message.type() === 'error') state.consoleErrors.push(`${message.text()} @ ${message.location().url}`)
      })
    }
    context.on('page', watch)
    for (const opened of context.pages()) watch(opened)
    context.on('requestfailed', request => {
      if (!closed && sameOrigin(request.url())) {
        // ERR_ABORTED 是页面自己取消的请求：重读场景时中止上一轮、关闭页面时中止未完成的加载，不是服务或网络故障。
        const cancelled = request.failure()?.errorText === 'net::ERR_ABORTED'
        ;(cancelled ? state.aborted : state.failedRequests).push(`${request.method()} ${new URL(request.url()).pathname} ${request.failure()?.errorText ?? ''}`)
      }
    })
    context.on('response', response => {
      if (closed || !sameOrigin(response.url())) return
      const url = new URL(response.url())
      state.responses.push({ method: response.request().method(), path: url.pathname + url.search, status: response.status() })
    })
    const monitor = {
      state,
      /** 声明一条预期被拒绝的请求；收尾时每条声明都要恰好命中一次。 */
      expectStatus(method, path, status) { allowances.push({ method, path, status }) },
    }
    await use(monitor)
    // 用例主体已经失败时不再叠加结论，保留第一现场。
    closed = true
    const { expected, unexpected, known } = classify(state.responses, allowances)
    // 浏览器会为被拒绝的响应另打一条控制台报错；命中所声明的拒绝时与它同属预期。
    const isRejected = line => line.startsWith('Failed to load resource:') &&
      expected.some(row => line.includes(`with a status of ${row.status} (`) && line.includes(`@ ${origin}${row.path}`))
    const consoleErrors = state.consoleErrors.filter(line => !isIcon(line) && !isRejected(line))
    const evidence = {
      expectedRejections: expected, unexpectedResponses: unexpected,
      knownNoise: known.length + state.aborted.length + state.consoleErrors.filter(isIcon).length,
      pageErrors: state.pageErrors, consoleErrors, failedRequests: state.failedRequests, aborted: state.aborted, external: [...new Set(state.external)],
    }
    if (expected.length || unexpected.length || evidence.knownNoise || evidence.pageErrors.length || consoleErrors.length ||
      evidence.failedRequests.length || evidence.external.length) await record(testInfo, 'network', evidence)
    if (testInfo.status !== testInfo.expectedStatus) return
    const problems = [
      state.pageErrors.length && `脚本异常：\n${state.pageErrors.join('\n')}`,
      consoleErrors.length && `控制台错误：\n${consoleErrors.join('\n')}`,
      evidence.failedRequests.length && `失败请求：${evidence.failedRequests.join('；')}`,
      evidence.external.length && `本轮宿主之外的请求：${evidence.external.join('；')}`,
      unexpected.length && `意外错误响应：${unexpected.map(describe).join('；')}`,
      allowances.length && `声明过的拒绝没有发生：${allowances.map(describe).join('；')}`,
    ].filter(Boolean)
    assert.equal(problems.join('\n'), '', `${testInfo.title}：\n${problems.join('\n')}`)
  }, { auto: true }],
})

export { expect }

/** 留一份 JSON 证据：运行器把它复制到本轮证据目录，并在报告里列出位置。 */
export const record = (testInfo, name, data) =>
  testInfo.attach(name, { body: JSON.stringify(data, null, 2) + '\n', contentType: 'application/json' })

export const recordShot = (testInfo, name, png) =>
  testInfo.attach(name, { body: png, contentType: 'image/png' })

/** 等页面加载完并排好字体，截图才有可比性。 */
export async function settle(page) {
  await page.waitForLoadState('load')
  await page.evaluate(() => document.fonts.ready)
}

/** 两张 PNG 截图的逐像素差异；解码交给浏览器，不引入图像库。 */
export async function pixelDiff(browser, pngA, pngB) {
  const page = await browser.newPage()
  try {
    return await page.evaluate(async ([a, b]) => {
      const decode = async base64 => {
        const blob = new Blob([Uint8Array.from(atob(base64), char => char.charCodeAt(0))], { type: 'image/png' })
        const bitmap = await createImageBitmap(blob)
        const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d')
        context.drawImage(bitmap, 0, 0)
        return context.getImageData(0, 0, bitmap.width, bitmap.height)
      }
      const [x, y] = [await decode(a), await decode(b)]
      if (x.width !== y.width || x.height !== y.height) {
        return { width: x.width, height: x.height, other: [y.width, y.height], count: -1, rows: [] }
      }
      let count = 0
      const rows = new Set()
      for (let i = 0; i < x.data.length; i += 4) {
        if (x.data[i] !== y.data[i] || x.data[i + 1] !== y.data[i + 1] || x.data[i + 2] !== y.data[i + 2]) {
          count++
          rows.add((i >> 2) / x.width | 0)
        }
      }
      return { width: x.width, height: x.height, other: [y.width, y.height], count, rows: [...rows] }
    }, [pngA.toString('base64'), pngB.toString('base64')])
  } finally { await page.close() }
}
