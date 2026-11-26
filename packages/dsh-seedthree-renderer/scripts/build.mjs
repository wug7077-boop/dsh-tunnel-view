import { cp, mkdir, rm } from 'node:fs/promises'
import { build } from 'esbuild'

await rm('dist/public', { recursive: true, force: true })
await mkdir('dist/public', { recursive: true })
await build({
  entryPoints: ['src/browser.ts'],
  outfile: 'dist/public/renderer.js', bundle: true, minify: true,
  format: 'esm', platform: 'browser', target: 'es2022',
  plugins: [{ name: 'host-three', setup(build) {
    build.onResolve({ filter: /^three$/ }, () => ({ path: 'three', external: true }))
    // Three's WebGPU/TSL distribution uses a relative import of the very same core.
    build.onResolve({ filter: /^\.\/three\.core\.js$/ }, () => ({ path: 'three/core', external: true }))
  } }],
})
await cp('assets/textures', 'dist/public/seedthree-assets', { recursive: true })
