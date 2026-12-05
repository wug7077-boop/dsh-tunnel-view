import type { Context } from '@deepseek-ai/cordis'
import { registerProtectedResource } from './web-resource.js'

// 可选的 SeedThree 渲染插件提供；未装配时为 undefined。
declare module '@deepseek-ai/cordis' {
  interface Context {
    seedThreeRenderer: { describe(): RendererDescription }
  }
}

interface RendererDescription {
  apiMajor: number
  version: string
  moduleUrl: string
  textureRoot: string
}

function localPath(value: unknown): value is string {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//')) return false
  return new URL(value, 'http://localhost').pathname === value
}

/** Resolve at request time so installing, replacing or unloading the optional plugin takes effect. */
export function vegetationRenderer(ctx: Context): RendererDescription | null {
  try {
    const service = ctx.get('seedThreeRenderer')
    const description = service?.describe()
    if (!description || description.apiMajor !== 1 || typeof description.version !== 'string' || !description.version.trim()
      || !localPath(description.moduleUrl) || !localPath(description.textureRoot)) return null
    const { apiMajor, version, moduleUrl, textureRoot } = description
    return { apiMajor, version, moduleUrl, textureRoot }
  } catch {
    return null
  }
}

export function registerLegacyVegetationRoutes(ctx: Context, prefix: string): void {
  const textures = prefix + 'seedthree-assets'
  const missing = () => new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } })
  const redirect = (location: string) => new Response(null, {
    status: 307, headers: { location, 'cache-control': 'no-store' },
  })
  ctx.effect(() => registerProtectedResource(ctx, prefix + 'seedthree-viewport.js', async () => {
    const description = vegetationRenderer(ctx)
    return description ? redirect(description.moduleUrl) : missing()
  }))
  ctx.effect(() => registerProtectedResource(ctx, textures, async request => {
    const suffix = new URL(request.url).pathname.slice(textures.length)
    if (!/^\/(bark|leaves|ground)\/[a-z0-9_]+\.(png|webp)$/.test(suffix)) return missing()
    // 地表贴图已统一迁移为 WebP，兼容旧版客户端对 ground/*.png 的请求时重定向至同名 WebP。
    const targetSuffix = suffix.startsWith('/ground/') && suffix.endsWith('.png')
      ? suffix.slice(0, -4) + '.webp'
      : suffix
    const description = vegetationRenderer(ctx)
    return description ? redirect(description.textureRoot.replace(/\/$/, '') + targetSuffix) : missing()
  }, 'prefix'))
}
