const off = { smaa: false, bloom: false }

export function imageSettingsFor(snapshot, containerId) {
  return snapshot?.containers.find(row => row.id === containerId) ?? off
}

// Each layout owns its subscriptions. Updating a viewport preserves its model buffers and camera.
export function watchImageSettings(initial, slots, signal, subscribe = true) {
  let snapshot
  let pending
  function apply(next) {
    for (const [instance, { containerId }] of slots) {
      const before = imageSettingsFor(snapshot, containerId)
      const after = imageSettingsFor(next, containerId)
      if (after.smaa !== before.smaa || after.bloom !== before.bloom) instance.setImageAdjustments(after)
    }
    snapshot = next
  }
  apply(initial)
  async function refresh() {
    if (signal.aborted) return
    pending?.abort()
    const request = new AbortController()
    pending = request
    try {
      const response = await fetch('/twin/api/image-adjustments', {
        cache: 'no-store', signal: AbortSignal.any([signal, request.signal]),
      })
      if (!response.ok && response.status !== 404) return
      const next = response.ok ? await response.json() : null
      if (signal.aborted || request.signal.aborted || (next && !Array.isArray(next.containers))) return
      apply(next)
    } catch {
      // A temporary outage leaves the current image on screen until the next refresh.
    } finally {
      if (pending === request) pending = undefined
    }
  }
  const channel = subscribe && typeof BroadcastChannel === 'function' ? new BroadcastChannel('tunnel-image-adjustments') : null
  channel?.addEventListener('message', refresh, { signal: signal })
  const refreshVisible = () => { if (!document.hidden) void refresh() }
  document.addEventListener('visibilitychange', refreshVisible, { signal })
  const timer = setInterval(refreshVisible, 15000)
  signal.addEventListener('abort', () => {
    channel?.close()
    clearInterval(timer)
  }, { once: true })
  void refresh()
  return {
    refresh,
    update(next) {
      pending?.abort()
      apply(next)
    },
  }
}
