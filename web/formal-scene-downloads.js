const idleTimeout = 60000
const retryDelays = [500, 1500]
const persistentCacheName = 'dsh-tunnel-view-glb-v2'
const derivationPolicyVersion = '3'
const maxCacheEntryBytes = 256 * 1024 * 1024
const maxCacheTotalBytes = 512 * 1024 * 1024
const maxCacheEntries = 64
const sha256Pattern = /^[0-9a-f]{64}$/i
const managedGlbAssetPath = /^\/twin\/api\/(?:terrain|model-versions)\/assets\/\d+(?:$|\?)/

// 串行化同一 CacheStorage 实例的预算淘汰、写入与命中时间刷新，消除并发超额窗口。
const cacheQueues = new WeakMap()
const cacheAccessTimes = new WeakMap()

function serializeCacheOp(cache, fn) {
  const prev = cacheQueues.get(cache) ?? Promise.resolve()
  const next = prev.then(fn, fn)
  const tail = next.then(() => undefined, () => undefined)
  cacheQueues.set(cache, tail)
  return next
}

function accessMapFor(cache) {
  let map = cacheAccessTimes.get(cache)
  if (!map) {
    map = new Map()
    cacheAccessTimes.set(cache, map)
  }
  return map
}

function normalizeEtag(etag) {
  if (typeof etag !== 'string') return ''
  let raw = etag.trim()
  if (raw.startsWith('W/')) raw = raw.slice(2).trim()
  if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) raw = raw.slice(1, -1)
  return raw
}

async function sha256Hex(buffer) {
  const subtle = globalThis.crypto?.subtle
  if (!subtle) return null
  const digest = await subtle.digest('SHA-256', buffer)
  const bytes = new Uint8Array(digest)
  let out = ''
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0')
  return out
}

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

function cacheRequestUrl(key, representation = 'original', policyVersion = derivationPolicyVersion) {
  const origin = globalThis.location?.origin
  const base = origin && origin !== 'null' ? origin : 'https://dsh-asset-cache.local'
  const rep = representation === 'optimized' ? 'optimized' : 'original'
  return `${base}/__dsh-asset-cache__/v${policyVersion}/${rep}/${key.toLowerCase()}`
}

function resolvePersistentCache(option) {
  if (option === false || option === null) return null
  if (option && typeof option.match === 'function' && typeof option.put === 'function') {
    return Promise.resolve(option)
  }
  if (typeof globalThis.caches?.open !== 'function') return null
  return globalThis.caches.open(persistentCacheName).catch(() => null)
}

async function readCachedBuffer(cachePromise, key, representation, expectedBytes, signal) {
  if (!cachePromise || !sha256Pattern.test(key)) return null
  const expectedSha = key.toLowerCase()
  const rep = representation === 'optimized' ? 'optimized' : 'original'
  try {
    const cache = await cachePromise
    if (!cache || signal.aborted) return null
    const requestUrl = cacheRequestUrl(expectedSha, rep)
    const hit = await cache.match(requestUrl)
    if (!hit || signal.aborted) return null
    const variant = hit.headers?.get('x-glb-variant') ?? rep
    const storedSourceSha = (hit.headers?.get('x-glb-source-sha256') ?? '').toLowerCase()
    const storedVariantSha = (hit.headers?.get('x-glb-variant-sha256') ?? '').toLowerCase()
    const storedPolicy = hit.headers?.get('x-glb-policy-version') ?? ''
    const storedBytes = Number(hit.headers?.get('x-byte-length') ?? 0)
    const buffer = await hit.arrayBuffer()
    if (signal.aborted) return null

    const headerOk = variant === rep
      && storedSourceSha === expectedSha
      && storedPolicy === derivationPolicyVersion
      && storedBytes > 0
      && buffer.byteLength === storedBytes
      && (rep === 'optimized' ? sha256Pattern.test(storedVariantSha) : (expectedBytes <= 0 || buffer.byteLength === expectedBytes))

    let digestOk = headerOk
    if (digestOk) {
      const actualSha = await sha256Hex(buffer)
      if (signal.aborted) return null
      if (actualSha) {
        digestOk = rep === 'optimized' ? actualSha === storedVariantSha : actualSha === expectedSha
      }
    }
    if (!digestOk) {
      await serializeCacheOp(cache, () => cache.delete?.(requestUrl).catch(() => {}))
      return null
    }
    // 命中刷新访问时间，确保 LRU 淘汰按最近使用而非仅按写入时间决策。
    accessMapFor(cache).set(requestUrl, Date.now())
    return { buffer, variant: rep, sourceSha256: expectedSha, variantSha256: rep === 'optimized' ? storedVariantSha : expectedSha }
  } catch {
    return null
  }
}

async function evictCacheIfNeeded(cache, incomingBytes, limits, incomingUrl) {
  if (typeof cache.keys !== 'function' || typeof cache.delete !== 'function') return
  const keys = await cache.keys()
  if (!keys.length) return
  const accessMap = accessMapFor(cache)
  const entries = []
  let totalBytes = 0
  for (const request of keys) {
    const reqUrl = typeof request === 'string' ? request : request.url
    if (reqUrl === incomingUrl) continue
    const res = await cache.match(request).catch(() => null)
    const size = Number(res?.headers?.get('x-byte-length') ?? 0)
    const headerTs = Number(res?.headers?.get('x-accessed-at') ?? res?.headers?.get('x-cached-at') ?? 0)
    const touchedAt = Math.max(Number.isFinite(headerTs) ? headerTs : 0, accessMap.get(reqUrl) ?? 0)
    entries.push({ request, reqUrl, size: Number.isFinite(size) && size > 0 ? size : 0, touchedAt })
    totalBytes += Number.isFinite(size) && size > 0 ? size : 0
  }
  if (entries.length < limits.maxEntries && totalBytes + incomingBytes <= limits.maxTotalBytes) return
  entries.sort((a, b) => a.touchedAt - b.touchedAt)
  let remainingCount = entries.length
  for (const entry of entries) {
    if (remainingCount < limits.maxEntries && totalBytes + incomingBytes <= limits.maxTotalBytes) break
    await cache.delete(entry.request).catch(() => {})
    accessMap.delete(entry.reqUrl)
    remainingCount--
    totalBytes = Math.max(0, totalBytes - entry.size)
  }
}

async function writeCachedBuffer(cachePromise, key, buffer, meta, limits) {
  if (!cachePromise || !sha256Pattern.test(key)) return
  const variant = meta.variant
  // pending 与 LOD0 preview 不写入全清持久缓存，避免低清版覆盖或阻塞后续全清加载。
  if (variant !== 'optimized' && variant !== 'original') return
  if (variant === 'optimized' && !sha256Pattern.test(meta.variantSha256 ?? '')) return
  if (!buffer?.byteLength || buffer.byteLength > limits.maxEntryBytes) return
  const expectedSha = key.toLowerCase()
  const requestUrl = cacheRequestUrl(expectedSha, variant)
  try {
    const cache = await cachePromise
    if (!cache) return
    await serializeCacheOp(cache, async () => {
      await evictCacheIfNeeded(cache, buffer.byteLength, limits, requestUrl)
      const now = Date.now()
      const headers = {
        'content-type': 'model/gltf-binary',
        'x-glb-variant': variant,
        'x-glb-source-sha256': expectedSha,
        'x-glb-policy-version': derivationPolicyVersion,
        'x-byte-length': String(buffer.byteLength),
        'x-cached-at': String(now),
        'x-accessed-at': String(now),
      }
      if (variant === 'optimized') headers['x-glb-variant-sha256'] = meta.variantSha256.toLowerCase()
      await cache.put(requestUrl, new Response(buffer, { status: 200, headers }))
      accessMapFor(cache).set(requestUrl, now)
    })
  } catch {
    // 持久缓存配额不足或隐私模式受限时静默回落，不影响正常加载。
  }
}

async function deleteCachedEntry(cachePromise, key, representation) {
  if (!cachePromise || !sha256Pattern.test(key)) return
  try {
    const cache = await cachePromise
    if (!cache || typeof cache.delete !== 'function') return
    const reps = representation ? [representation] : ['optimized', 'original']
    await serializeCacheOp(cache, async () => {
      for (const rep of reps) {
        const requestUrl = cacheRequestUrl(key.toLowerCase(), rep)
        await cache.delete(requestUrl).catch(() => {})
        accessMapFor(cache).delete(requestUrl)
      }
    })
  } catch {
    // 清理异常不阻断主流程。
  }
}

async function verifyDownloadedIdentity(key, expectedBytes, result) {
  if (!sha256Pattern.test(key)) return result
  const expectedSha = key.toLowerCase()
  const sourceHeader = (result.sourceSha256 ?? '').toLowerCase()
  if (sourceHeader && sourceHeader !== expectedSha) {
    throw new Error('模型来源摘要与当前场景清单不符，请刷新页面重试。')
  }
  if (result.variant === 'optimized' || result.variant === 'preview') {
    if (sourceHeader && sourceHeader !== expectedSha) {
      throw new Error('派生模型来源摘要与场景清单不符。')
    }
    const declaredVariantSha = (result.variantSha256 || result.etag || '').toLowerCase()
    const actualSha = await sha256Hex(result.buffer)
    if (declaredVariantSha && sha256Pattern.test(declaredVariantSha) && actualSha && actualSha !== declaredVariantSha) {
      throw new Error('派生模型内容摘要校验失败。')
    }
    return {
      ...result,
      sourceSha256: sourceHeader || expectedSha,
      variantSha256: (declaredVariantSha && sha256Pattern.test(declaredVariantSha)) ? declaredVariantSha : (actualSha ?? ''),
    }
  }
  // original / pending：校验原件长度与真实内容 SHA-256，避免切库或 URL 重绑把异源内容写入旧 SHA 缓存。
  if (expectedBytes > 0 && result.buffer.byteLength !== expectedBytes) {
    throw new Error('模型原件长度与场景清单不符。')
  }
  const actualSha = await sha256Hex(result.buffer)
  if (actualSha && actualSha !== expectedSha) {
    throw new Error('模型原件摘要校验不通过，请刷新页面重试。')
  }
  return {
    ...result,
    sourceSha256: expectedSha,
    variantSha256: expectedSha,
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
      const fullStatus = response.headers?.get('x-glb-full-status') ?? (fullReady ? 'optimized' : 'pending')
      const sourceSha256 = response.headers?.get('x-glb-source-sha256') ?? ''
      const variantSha256 = response.headers?.get('x-glb-variant-sha256') ?? ''
      const etag = normalizeEtag(response.headers?.get('etag') ?? '')
      progress()
      const body = response.body
      if (!body) throw new Error('资源响应为空')
      const stream = body.pipeThrough(new TransformStream({
        transform(chunk, controller) {
          if (chunk.byteLength) progress()
          controller.enqueue(chunk)
        },
      }), { signal: current })
      return {
        buffer: await new Response(stream).arrayBuffer(),
        variant,
        fullReady,
        fullStatus,
        sourceSha256,
        variantSha256,
        etag,
      }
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
  let generation = 0

  function clear() {
    generation++
    prefetchController.abort()
    buffers.clear()
  }
  if (sceneSignal?.addEventListener) {
    sceneSignal.addEventListener('abort', clear, { once: true })
  }

  async function resolveAssetBuffer(key, asset, variant, downloadSignal) {
    const targetVariant = preferOptimized ? variant : 'original'
    const expectedBytes = Number(asset.bytes ?? 0)
    if (cachePromise && sha256Pattern.test(key)) {
      if (targetVariant === 'original') {
        // 显式要求 original 或关闭优化时，只查 original 缓存项，绝不误命中 optimized。
        const cached = await readCachedBuffer(cachePromise, key, 'original', expectedBytes, downloadSignal)
        if (cached) return { buffer: cached.buffer, variant: 'original', fullReady: true, fullStatus: 'optimized', fromCache: true }
      } else {
        // optimized 与 preview 均优先复用已缓存的全清 optimized 变体；无命中时走服务端协商。
        const cached = await readCachedBuffer(cachePromise, key, 'optimized', expectedBytes, downloadSignal)
        if (cached) return { buffer: cached.buffer, variant: 'optimized', fullReady: true, fullStatus: 'optimized', fromCache: true }
      }
      downloadSignal.throwIfAborted()
    }
    const raw = await download(resolveDownloadUrl(asset.url, targetVariant), downloadSignal)
    const verified = await verifyDownloadedIdentity(key, expectedBytes, raw)
    downloadSignal.throwIfAborted()
    if (cachePromise && sha256Pattern.test(key) && (verified.variant === 'optimized' || verified.variant === 'original')) {
      // 仅当响应的来源摘要与当前清单匹配（或非托管 URL）才持久化。
      await writeCachedBuffer(cachePromise, key, verified.buffer, verified, cacheLimits)
    }
    return { ...verified, fromCache: false }
  }

  async function probeVariantStatus(key, signal, { variant = 'optimized' } = {}) {
    sceneSignal.throwIfAborted()
    signal.throwIfAborted()
    const asset = assets[key]
    if (!asset?.url) throw new Error('缺少模型资源地址。')
    const targetVariant = preferOptimized ? variant : 'original'
    if (targetVariant === 'original') return { status: 'passthrough', fromCache: false }
    if (cachePromise && sha256Pattern.test(key)) {
      const cached = await readCachedBuffer(cachePromise, key, 'optimized', Number(asset.bytes ?? 0), signal)
      if (cached) return { status: 'optimized', fromCache: true }
      signal.throwIfAborted()
    }
    const url = resolveDownloadUrl(asset.url, targetVariant)
    const current = AbortSignal.any([sceneSignal, signal])
    try {
      const response = await fetch(url, { method: 'HEAD', signal: current })
      if (response.status === 405 || response.status === 501) return { status: 'unknown', fromCache: false }
      if (!response.ok) return { status: 'unknown', fromCache: false }
      const sourceSha = (response.headers?.get('x-glb-source-sha256') ?? '').toLowerCase()
      if (sha256Pattern.test(key) && sourceSha && sourceSha !== key.toLowerCase()) {
        return { status: 'mismatch', fromCache: false }
      }
      const returned = response.headers?.get('x-glb-variant') ?? 'original'
      if (returned === 'optimized') return { status: 'optimized', fromCache: false }
      if (returned === 'pending') return { status: 'pending', fromCache: false }
      if (returned === 'original') return { status: 'passthrough', fromCache: false }
      return { status: 'unknown', fromCache: false }
    } catch (error) {
      if (current.aborted) throw error
      return { status: 'unknown', fromCache: false }
    }
  }

  function loadBufferWithMeta(key, signal, { variant = 'optimized', retain = true } = {}) {
    sceneSignal.throwIfAborted()
    signal.throwIfAborted()
    const effectiveVariant = preferOptimized
      ? (variant === 'preview' ? 'preview' : variant === 'original' ? 'original' : 'optimized')
      : 'original'
    const fullKey = key + ':optimized'
    const mapKey = effectiveVariant === 'preview' && buffers.has(fullKey)
      ? fullKey
      : key + ':' + effectiveVariant

    if (!retain) {
      // 后置升级下载不长期滞留 buffers 内存映射，避免在 mount 结束后的 clear() 之后泄漏大 ArrayBuffer。
      const existing = buffers.get(mapKey)
      if (existing) return existing.promise
      const asset = assets[key]
      if (!asset?.url) throw new Error('缺少模型资源地址。')
      const downloadSignal = AbortSignal.any([sceneSignal, signal])
      return resolveAssetBuffer(key, asset, effectiveVariant, downloadSignal)
    }

    if (!buffers.has(mapKey)) {
      const asset = assets[key]
      if (!asset?.url) throw new Error('缺少模型资源地址。')
      const controller = new AbortController()
      const entryGen = generation
      const entry = { controller, consumers: 0, settled: false, generation: entryGen }
      const downloadSignal = AbortSignal.any([sceneSignal, controller.signal])
      entry.promise = resolveAssetBuffer(key, asset, effectiveVariant, downloadSignal).then(res => {
        if (entryGen !== generation || sceneSignal.aborted) return res
        // pending 是临时回退原件，绝不钉死在内存槽位或复用到 fullKey，确保下一次请求能重新拿到全清优化版。
        if (res.variant === 'pending') {
          if (buffers.get(mapKey) === entry) buffers.delete(mapKey)
          return res
        }
        // 请求 preview 但服务端直接返回了终态全清 optimized/original（或命中持久缓存）时，同步复用到 fullKey。
        if (effectiveVariant === 'preview' && res.variant !== 'preview' && !buffers.has(fullKey)) {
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

  async function invalidate(key, representation) {
    const reps = representation ? [representation] : ['optimized', 'preview', 'original']
    for (const rep of reps) buffers.delete(key + ':' + rep)
    await deleteCachedEntry(cachePromise, key, representation === 'preview' ? 'optimized' : representation)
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
    probeVariantStatus,
    invalidate,
    prefetch,
    clear,
  }
}
