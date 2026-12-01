import { copyFile, mkdir } from 'node:fs/promises'
import { build } from 'esbuild'

// The native ESM entry imports ./three.core.min.js. Both URLs must survive packaging.
await mkdir('dist/web', { recursive: true })
const moduleUrl = import.meta.resolve('three')
for (const name of ['three.module.min.js', 'three.core.min.js']) {
  await copyFile(new URL(name, moduleUrl), 'dist/web/' + name)
}
const sharedThree = { name: 'viewport-three', setup(build) {
  build.onResolve({ filter: /^three$/ }, () => ({ path: './three.module.min.js', external: true }))
} }
// 正式场景入口与单模型验证入口共用视口内核，three 都指向同一份外部模块。
for (const entry of ['scene-viewport', 'verification-viewport']) {
  await build({
    entryPoints: ['web/' + entry + '.js'], outfile: 'dist/web/' + entry + '.js',
    bundle: true, minify: true, format: 'esm', target: 'es2022',
    plugins: [sharedThree],
  })
}
