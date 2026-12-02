export function notifyEnvironment(change) {
  if (typeof BroadcastChannel !== 'function') return
  const channel = new BroadcastChannel('tunnel-environment')
  channel.postMessage(change)
  channel.close()
}
