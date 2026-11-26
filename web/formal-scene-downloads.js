const idleTimeout = 60000
const retryDelays = [500, 1500]

function waitForRetry(delay, signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted()
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort)
      resolve()
    }, delay)
    function abort() {
      clearTimeout(timer)
      reject(signal.reason)
    }
    signal.addEventListener('abort', abort, { once: true })
  })
}

async function download(url, signal) {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted()
    const transfer = new AbortController()
    const current = AbortSignal.any([signal, transfer.signal])
    let timer
    function progress() {
      clearTimeout(timer)
      timer = setTimeout(() => transfer.abort(new DOMException('资源下载无进度', 'TimeoutError')), idleTimeout)
    }
    let status
    try {
      progress()
      const response = await fetch(url, { signal: current })
      status = response.status
      if (!response.ok) throw new Error('HTTP ' + status)
      progress()
      const body = response.body
      if (!body) throw new Error('资源响应为空')
      const stream = body.pipeThrough(new TransformStream({
        transform(chunk, controller) {
          if (chunk.byteLength) progress()
          controller.enqueue(chunk)
        },
      }), { signal: current })
      return await new Response(stream).arrayBuffer()
    } catch (error) {
      signal.throwIfAborted()
      const stalled = transfer.signal.reason?.name === 'TimeoutError'
      const transient = stalled || status === 408 || status === 429 || status >= 500 ||
        (error instanceof TypeError || error.name === 'AbortError')
      const reason = stalled ? transfer.signal.reason.message : status >= 400 ? 'HTTP ' + status : '网络或响应异常'
      const failure = new Error('资源下载失败（' + reason + '，已尝试 ' + (attempt + 1) + ' 次）。')
      if (!transient || attempt >= retryDelays.length) throw failure
    } finally {
      clearTimeout(timer)
      transfer.abort()
    }
    await waitForRetry(retryDelays[attempt], signal)
  }
}

export function createBufferLoader(assets, sceneSignal) {
  const buffers = new Map()
  function loadBuffer(key, signal) {
    sceneSignal.throwIfAborted()
    signal.throwIfAborted()
    if (!buffers.has(key)) {
      const url = assets[key]?.url
      if (!url) throw new Error('缺少模型资源地址。')
      const controller = new AbortController()
      const entry = { controller, consumers: 0, settled: false }
      const downloadSignal = AbortSignal.any([sceneSignal, controller.signal])
      entry.promise = download(url, downloadSignal).catch(error => {
        if (buffers.get(key) === entry) buffers.delete(key)
        throw error
      }).finally(() => { entry.settled = true })
      buffers.set(key, entry)
    }
    const entry = buffers.get(key)
    entry.consumers++
    return new Promise((resolve, reject) => {
      const abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      entry.promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
    }).finally(() => {
      if (--entry.consumers === 0 && !entry.settled) {
        if (buffers.get(key) === entry) buffers.delete(key)
        entry.controller.abort()
      }
    })
  }
  return { loadBuffer, clear: () => buffers.clear() }
}
