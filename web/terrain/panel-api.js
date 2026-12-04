export const terrainApi = '/twin/api/terrain'

export async function requestTerrain(path, signal, options = {}) {
  const response = await fetch(path, {
    cache: 'no-store',
    ...options, signal,
    headers: options.body ? { 'Content-Type': 'application/json' } : undefined,
  })
  const body = await response.json()
  if (!response.ok || body.code !== 0) throw new Error(body.message || `请求失败 (${response.status})`)
  return body.data
}

export function broadcastTerrain() {
  if (typeof BroadcastChannel === 'undefined') return
  const channel = new BroadcastChannel('tunnel-terrain')
  channel.postMessage({ type: 'changed' })
  channel.close()
}
