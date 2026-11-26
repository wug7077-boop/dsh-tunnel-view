import { cp, mkdir, rm } from 'node:fs/promises'
import { build } from 'esbuild'

await rm('dist/public', { recursive: true, force: true })
await mkdir('dist/public', { recursive: true })
await build({
  entryPoints: ['src/browser.ts'],
  outfile: 'dist/public/renderer.js', bundle: true, minify: true,
  format: 'esm', platform: 'browser', target: 'es2022',
})
await cp('assets/textures', 'dist/public/seedthree-assets', { recursive: true })
