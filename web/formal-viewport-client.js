const endpoint = '/twin/api/formal-scene/client'

// Each document holds its own connection. Navigation, reconnects and BFCache restores retire the old page identity.
export function connectViewportClient(layout, operate, locate) {
  let stream
  const requests = new Map()

  function abortRequests() {
    for (const request of requests.values()) request.abort()
    requests.clear()
  }

  function connect() {
    const source = new EventSource(endpoint + '?layout=' + encodeURIComponent(layout))
    stream = source
    source.addEventListener('error', abortRequests)
    source.addEventListener('cancel', event => requests.get(JSON.parse(event.data).data.id)?.abort())
    source.addEventListener('request', async event => {
      if (source !== stream) return
      const { id, pageId, timeoutMs, kind, command, object } = JSON.parse(event.data).data
      const request = new AbortController()
      requests.set(id, request)
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(timeoutMs)])
      try {
        const result = kind === 'operate' ? await operate(command, signal) : await locate(object, signal)
        signal.throwIfAborted()
        await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ id, pageId, result }), signal })
      } catch {
        // An interrupted transport leaves the host without a receipt. It cannot report successful execution.
      } finally {
        requests.delete(id)
      }
    })
  }

  addEventListener('pagehide', () => {
    stream?.close()
    stream = undefined
    abortRequests()
  })
  addEventListener('pageshow', event => { if (event.persisted && !stream) connect() })
  connect()
}
