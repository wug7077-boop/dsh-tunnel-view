import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate as flush } from 'node:timers/promises'
import { BoxGeometry, Group, Mesh } from 'three'
import { loadFormalModels } from '../web/formal-scene-models.js'
import { createBufferLoader } from '../web/formal-scene-downloads.js'

function fixture(t, fetch) {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const request = t.mock.method(globalThis, 'fetch', fetch)
  const scene = new AbortController()
  const { loadBuffer } = createBufferLoader({ model: { url: '/asset' } }, scene.signal)
  return { scene, request, load: (signal = scene.signal) => loadBuffer('model', signal) }
}

test('两个消费者共享瞬断后的退避及重试，取消一方仍能完成', async t => {
  let calls = 0
  const { request, load } = fixture(t, async () => {
    if (++calls === 1) throw new TypeError('Failed to fetch')
    return new Response('OK')
  })
  const first = new AbortController()
  const cancelled = assert.rejects(load(first.signal), { name: 'AbortError' })
  const other = load()
  const concurrent = load()
  other.catch(() => {})
  concurrent.catch(() => {})
  first.abort()
  await cancelled
  await flush()
  t.mock.timers.tick(500)
  assert.equal(new TextDecoder().decode(await other), 'OK')
  assert.equal(await concurrent, await other)
  assert.equal(await load(), await other)
  assert.equal(request.mock.callCount(), 2)
})

test('404 不重试且释放失败缓存，后来消费者可重新下载', async t => {
  let calls = 0
  const { request, load } = fixture(t, async () => ++calls === 1 ? new Response(null, { status: 404 }) : new Response('OK'))
  await assert.rejects(load(), /HTTP 404/)
  assert.equal(request.mock.callCount(), 1)
  assert.equal(new TextDecoder().decode(await load()), 'OK')
  assert.equal(request.mock.callCount(), 2)
})

test('有字节进度的流跨越 90 秒仍可读完', async t => {
  let stream
  const { load } = fixture(t, async (url, { signal }) => new Response(new ReadableStream({
    start(controller) {
      stream = controller
      signal.addEventListener('abort', () => controller.error(signal.reason), { once: true })
    },
  })))
  // 同时推进原生绝对截止时间与无进度看门狗。
  t.mock.method(AbortSignal, 'timeout', ms => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(new DOMException('test deadline', 'TimeoutError')), ms)
    return controller.signal
  })
  const pending = load()
  pending.catch(() => {})
  await flush()
  for (let i = 0; i < 4; i++) {
    t.mock.timers.tick(45000)
    stream.enqueue(Uint8Array.of(i))
    await flush()
  }
  stream.close()
  assert.deepEqual([...new Uint8Array(await pending)], [0, 1, 2, 3])
})

test('无进度超时最多三次，退避等待可被最后一个消费者取消', async t => {
  const { request, load } = fixture(t, (url, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  }))
  const failure = assert.rejects(load(), /无进度.*3 次/)
  for (const delay of [500, 1500, 0]) {
    t.mock.timers.tick(60000)
    await flush()
    t.mock.timers.tick(delay)
    await flush()
  }
  await failure
  assert.equal(request.mock.callCount(), 3)
  const last = new AbortController()
  const cancelled = assert.rejects(load(last.signal), { name: 'AbortError' })
  t.mock.timers.tick(60000)
  await flush()
  last.abort()
  await cancelled
  t.mock.timers.tick(2000)
  await flush()
  assert.equal(request.mock.callCount(), 4)
})

test('主体先绘制，后台 503 退避时其他资产继续，404 单列模型诊断', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const attempts = new Map()
  t.mock.method(globalThis, 'fetch', async url => {
    const n = (attempts.get(url) ?? 0) + 1
    attempts.set(url, n)
    const status = url === 'missing' ? 404 : url === 'temporary' && n === 1 ? 503 : 200
    return new Response(status === 200 ? 'ok' : null, { status })
  })
  const keys = ['subject', 'temporary', 'missing', 'other']
  const scene = new AbortController()
  const buffers = createBufferLoader(Object.fromEntries(keys.map(url => [url, { url }])), scene.signal)
  const entries = keys.map((assetKey, i) => ({ assetKey, modelId: i, name: assetKey, position: [i, 0, 0],
    rotation: [0, 0, 0], transform: { upAxis: 'y', forwardAxis: 'z' } }))
  const drawn = []
  const mounted = loadFormalModels(new Group(), entries, async (key, signal) => {
    await buffers.loadBuffer(key, signal)
    return new Mesh(new BoxGeometry())
  }, scene.signal, assert.fail, asset => {
    drawn.push(asset.children[0].children[0].userData.placements[0].name)
    return true
  })
  await flush()
  await flush()
  assert.deepEqual(drawn, ['subject', 'other'])
  t.mock.timers.tick(500)
  const report = await mounted
  assert.equal(report.count, 3)
  assert.deepEqual(drawn, ['subject', 'other', 'temporary'])
  assert.deepEqual(report.failures.map(f => [f.name, f.modelId]), [['missing', 2]])
  assert.match(report.failures[0].message, /HTTP 404/)
  assert.equal(attempts.get('missing'), 1)
})

test('场景卸载终止在途共享流与全部消费者', async t => {
  let transport
  const { load, scene, request } = fixture(t, async (url, { signal }) => {
    transport = signal
    return new Response(new ReadableStream({}))
  })
  const failed = [1, 2].map(() => assert.rejects(load(new AbortController().signal), { name: 'AbortError' }))
  await flush()
  scene.abort()
  await Promise.all(failed)
  assert.equal(transport.aborted, true)
  t.mock.timers.tick(60000)
  assert.equal(request.mock.callCount(), 1)
})

test('已收部分响应再停滞时丢弃残片并从头读取共享重试', async t => {
  let attempts = 0
  const { load } = fixture(t, async () => {
    if (++attempts > 1) return new Response(Uint8Array.of(2, 3))
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(Uint8Array.of(1)) },
    }))
  })
  const pending = load()
  await flush()
  t.mock.timers.tick(60000)
  await flush()
  const late = load()
  t.mock.timers.tick(500)
  assert.equal(await late, await pending)
  assert.deepEqual([...new Uint8Array(await pending)], [2, 3])
  assert.equal(attempts, 2)
})
