export function createSceneAmbience(host, source = '/twin/api/scene-verification/ambient-audio') {
  let current
  let pending

  function release(audio) {
    if (!audio) return
    audio.pause()
    URL.revokeObjectURL(audio.src)
    audio.removeAttribute('src')
    audio.load()
    audio.remove()
  }

  return {
    async configure(config, signal) {
      signal.throwIfAborted()
      if (!config) {
        release(current)
        current = undefined
        return
      }
      if (current?.dataset.biome === config.biome) {
        current.volume = config.volume
        return
      }
      const response = await fetch(source + '?' + new URLSearchParams({ biome: config.biome }), { signal })
      if (!response.ok) throw new Error('无法读取环境声素材。')
      const blob = await response.blob()
      signal.throwIfAborted()
      const audio = document.createElement('audio')
      audio.hidden = true
      audio.dataset.biome = config.biome
      audio.loop = true
      audio.volume = config.volume
      audio.src = URL.createObjectURL(blob)
      pending = audio
      const abort = () => release(audio)
      signal.addEventListener('abort', abort, { once: true })
      try {
        await audio.play()
        signal.throwIfAborted()
      } catch {
        release(audio)
        throw new Error('环境声未能播放。请检查素材，或点击应用预设后重试。')
      } finally {
        signal.removeEventListener('abort', abort)
        pending = undefined
      }
      release(current)
      current = audio
      host.append(audio)
    },
    dispose() {
      release(pending)
      release(current)
      current = undefined
    },
  }
}
