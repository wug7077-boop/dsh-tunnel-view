import type { Context } from '@deepseek-ai/cordis'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { registerProtectedResource } from './web-resource.js'

export interface SurfacePreset {
  id: string
  name: string
  type: string
  config: Record<string, unknown>
}

const file = new URL('../fixtures/vegetation/editor-v1.json', import.meta.url)
let vocabulary: { body: string; etag: string; surfaces: Map<string, SurfacePreset> } | undefined

function getVocabulary() {
  if (!vocabulary) {
    const body = readFileSync(file, 'utf8')
    const { shaders } = JSON.parse(body) as { shaders: SurfacePreset[] }
    const etag = '"' + createHash('sha256').update(body).digest('hex') + '"'
    vocabulary = { body, etag, surfaces: new Map(shaders.map(preset => [preset.id, preset])) }
  }
  return vocabulary
}

/** Resolve only the requested surface. Formal scenes do not need to download the editor vocabulary. */
export function vegetationSurfacePreset(id: string | null | undefined): SurfacePreset | null {
  if (!id) return null
  const surface = getVocabulary().surfaces.get(id)
  return surface ? structuredClone(surface) : null
}

export function registerVegetationVocabulary(ctx: Context) {
  ctx.effect(() => registerProtectedResource(ctx, '/twin/api/vegetation/vocabulary', async request => {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } })
    }
    const { body, etag } = getVocabulary()
    const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'private, no-cache', etag }
    const matches = request.headers.get('if-none-match')?.split(',').map(tag => tag.trim().replace(/^W\//, ''))
    if (matches?.includes(etag) || matches?.includes('*')) return new Response(null, { status: 304, headers })
    return new Response(request.method === 'HEAD' ? null : body, { headers })
  }))
}
