const idleTimeout = 60000
const retryDelays = [500, 1500]
const persistentCacheName = 'dsh-tunnel-view-glb-v1'
const maxCacheEntryBytes = 256 * 1024 * 1024
const maxCacheTotalBytes = 512 * 1024 * 1024
const maxCacheEntries = 64
const sha256Pattern = /^[0-9a-f]{64}$/i
const managedGlbAssetPath = /^\/twin\/api\/(?:terrain|model-versions)\/assets\/\d+(?:$|\?)/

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

export function resolveDownloadUrl(url, variant = true) {
  const mode = variant === true ? 'optimized' : variant === false || variant === 'original' ? 'original' : String(variant)
  if (mode === 'original' || typeof url !== 'string' || !managedGlbAssetPath.test(url)) return url
  if (/[?&]variant=/.test(url)) return url
  const requested = mode === 'preview' ? 'preview' : 'optimized'
  return url + (url.includes('?') ? '&' : '?') + 'variant=' + requested
}

function cacheRequestUrl(key) {
  const origin = globalThis.location?.origin
  const base = origin && origin !== 'null' ? origin : 'https://dsh-asset-cache.local'
  return base + '/__dsh-asset-cache__/' + key.toLowerCase()
}

function resolvePersistentCache(option) {
  if (option === false || option === null) return null
  if (option && typeof option.match === 'function' && typeof option.put === 'function') {
    return Promise.resolve(option)
  }
  if (typeof globalThis.caches?.open !== 'function') return null
  return globalThis.caches.open(persistentCacheName).catch(() => null)
}

async function readCachedBuffer(cachePromise, key, expectedBytes, signal) {
  if (!cachePromise || !sha256Pattern.test(key)) return null
  try {
    const cache = await cachePromise
    if (!cache || signal.aborted) return null
    const requestUrl = cacheRequestUrl(key)
    const hit = await cache.match(requestUrl)
    if (!hit || signal.aborted) return null
    const variant = hit.headers?.get('x-glb-variant') ?? 'original'
    const storedBytes = Number(hit.headers?.get('x-byte-length') ?? 0)
    const buffer = await hit.arrayBuffer()
    if (signal.aborted) return null
    const validOptimized = variant === 'optimized' && storedBytes > 0 && buffer.byteLength === storedBytes
    const validOriginal = variant !== 'optimized'
      && (storedBytes <= 0 || buffer.byteLength === storedBytes)
      && (expectedBytes <= 0 || buffer.byteLength === expectedBytes)
    if (!validOptimized && !validOriginal) {
      await cache.delete?.(requestUrl).catch(() => {})
      return null
    }
    return { buffer, variant }
  } catch {
    return null
  }
}

async function evictCacheIfNeeded(cache, incomingBytes, limits) {
  if (typeof cache.keys !== 'function' || typeof cache.delete !== 'function') return
  const keys = await cache.keys()
  if (!keys.length) return
  const entries = []
  let totalBytes = 0
  for (const request of keys) {
    const res = await cache.match(request).catch(() => null)
    const size = Number(res?.headers?.get('x-byte-length') ?? 0)
    const cachedAt = Number(res?.headers?.get('x-cached-at') ?? 0)
    entries.push({ request, size: Number.isFinite(size) && size > 0 ? size : 0, cachedAt })
    totalBytes += Number.isFinite(size) && size > 0 ? size : 0
  }
  if (entries.length < limits.maxEntries && totalBytes + incomingBytes <= limits.maxTotalBytes) return
  entries.sort((a, b) => a.cachedAt - b.cachedAt)
  let remainingCount = entries.length
  for (const entry of entries) {
    if (remainingCount < limits.maxEntries && totalBytes + incomingBytes <= limits.maxTotalBytes) break
    await cache.delete(entry.request).catch(() => {})
    remainingCount--
    totalBytes = Math.max(0, totalBytes - entry.size)
  }
}

async function writeCachedBuffer(cachePromise, key, buffer, variant, limits) {
  if (!cachePromise || !sha256Pattern.test(key)) return
  // pending 与 LOD0 preview 不写入全清持久缓存，避免低清版覆盖或阻塞后续全清加载。
  if (variant === 'pending' || variant === 'preview') return
  if (!buffer?.byteLength || buffer.byteLength > limits.maxEntryBytes) return
  try {
    const cache = await cachePromise
    if (!cache) return
    await evictCacheIfNeeded(cache, buffer.byteLength, limits)
    const response = new Response(buffer, {
      status: 200,
      headers: {
        'content-type': 'model/gltf-binary',
        'x-glb-variant': variant === 'optimized' ? 'optimized' : 'original',
        'x-byte-length': String(buffer.byteLength),
        'x-cached-at': String(Date.now()),
      },
    })
    await cache.put(cacheRequestUrl(key), response)
  } catch {
    // 持久缓存配额不足或隐私模式受限时静默回落，不影响正常加载。
  }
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
      const variant = response.headers?.get('x-glb-variant') ?? 'original'
      const fullReady = response.headers?.get('x-glb-full-ready') !== '0'
      progress()
      const body = response.body
      if (!body) throw new Error('资源响应为空')
      const stream = body.pipeThrough(new TransformStream({
        transform(chunk, controller) {
          if (chunk.byteLength) progress()
          controller.enqueue(chunk)
        },
      }), { signal: current })
      return { buffer: await new Response(stream).arrayBuffer(), variant, fullReady }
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

export function createBufferLoader(assets, sceneSignal, options = {}) {
  const buffers = new Map()
  const preferOptimized = options.preferOptimized !== false
  const cachePromise = resolvePersistentCache(options.cache)
  const cacheLimits = {
    maxEntryBytes: options.maxCacheEntryBytes ?? maxCacheEntryBytes,
    maxTotalBytes: options.maxCacheTotalBytes ?? maxCacheTotalBytes,
    maxEntries: options.maxCacheEntries ?? maxCacheEntries,
  }
  const prefetchController = new AbortController()
  const prefetchSignal = AbortSignal.any([sceneSignal, prefetchController.signal])

  async function resolveAssetBuffer(key, asset, variant, downloadSignal) {
    if (cachePromise && sha256Pattern.test(key)) {
      const cached = await readCachedBuffer(cachePromise, key, Number(asset.bytes ?? 0), downloadSignal)
      if (cached) return { buffer: cached.buffer, variant: cached.variant, fullReady: true, fromCache: true }
      downloadSignal.throwIfAborted()
    }
    const targetVariant = preferOptimized ? variant : 'original'
    const result = await download(resolveDownloadUrl(asset.url, targetVariant), downloadSignal)
    if (cachePromise && sha256Pattern.test(key)) {
      void writeCachedBuffer(cachePromise, key, result.buffer, result.variant, cacheLimits)
    }
    return { ...result, fromCache: false }
  }

  function loadBufferWithMeta(key, signal, { variant = 'optimized' } = {}) {
    sceneSignal.throwIfAborted()
    signal.throwIfAborted()
    const normalized = variant === 'preview' ? 'preview' : variant === 'original' ? 'original' : 'optimized'
    const fullKey = key + ':optimized'
    // 若全清版已在内存中存在，预览请求直接复用，避免二次拉取。
    const mapKey = normalized === 'preview' && buffers.has(fullKey) ? fullKey : key + ':' + normalized
    if (!buffers.has(mapKey)) {
      const asset = assets[key]
      if (!asset?.url) throw new Error('缺少模型资源地址。')
      const controller = new AbortController()
      const entry = { controller, consumers: 0, settled: false }
      const downloadSignal = AbortSignal.any([sceneSignal, controller.signal])
      entry.promise = resolveAssetBuffer(key, asset, normalized, downloadSignal).then(res => {
        // 请求 preview 但服务端直接返回了全清 optimized/original（或命中持久缓存）时，同步复用到 fullKey。
        if (normalized === 'preview' && res.variant !== 'preview' && !buffers.has(fullKey)) {
          buffers.set(fullKey, entry)
        }
        return res
      }).catch(error => {
        if (buffers.get(mapKey) === entry) buffers.delete(mapKey)
        throw error
      }).finally(() => { entry.settled = true })
      buffers.set(mapKey, entry)
    }
    const entry = buffers.get(mapKey)
    entry.consumers++
    return new Promise((resolve, reject) => {
      const abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      entry.promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
    }).finally(() => {
      if (--entry.consumers === 0 && !entry.settled) {
        if (buffers.get(mapKey) === entry) buffers.delete(mapKey)
        entry.controller.abort()
      }
    })
  }

  function loadBuffer(key, signal, opts) {
    return loadBufferWithMeta(key, signal, opts).then(res => res.buffer)
  }

  function prefetch(keys, { concurrency = 2 } = {}) {
    if (prefetchSignal.aborted || !Array.isArray(keys) || !keys.length) return Promise.resolve()
    const pending = []
    const seen = new Set()
    for (const key of keys) {
      if (seen.has(key) || buffers.has(key + ':optimized') || !assets[key]?.url) continue
      seen.add(key)
      pending.push(key)
    }
    if (!pending.length) return Promise.resolve()
    let cursor = 0
    async function worker() {
      while (!prefetchSignal.aborted && cursor < pending.length) {
        const key = pending[cursor++]
        if (buffers.has(key + ':optimized')) continue
        try { await loadBuffer(key, prefetchSignal) } catch { /* 预取失败交由主加载路径按需重试并报告。 */ }
      }
    }
    const width = Math.max(1, Math.min(concurrency, pending.length))
    return Promise.all(Array.from({ length: width }, worker)).then(() => {})
  }

  return {
    loadBuffer,
    loadBufferWithMeta,
    prefetch,
    clear() {
      prefetchController.abort()
      buffers.clear()
    },
  }
}
