import { copyFile, mkdir } from 'node:fs/promises'
import { build } from 'esbuild'

// The native ESM entry imports ./three.core.min.js. Both URLs must survive packaging.
await mkdir('dist/web', { recursive: true })
const moduleUrl = import.meta.resolve('three')
for (const name of ['three.module.min.js', 'three.core.min.js']) {
  await copyFile(new URL(name, moduleUrl), 'dist/web/' + name)
}
await build({
  entryPoints: ['web/scene-viewport.js'], outfile: 'dist/web/scene-viewport.js',
  bundle: true, minify: true, format: 'esm', target: 'es2022',
  plugins: [{ name: 'viewport-three', setup(build) {
    build.onResolve({ filter: /^three$/ }, () => ({ path: './three.module.min.js', external: true }))
  } }],
})
