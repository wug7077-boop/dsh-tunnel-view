import { copyFile, mkdir, rm } from 'node:fs/promises'
import { build } from 'esbuild'

// The native ESM entry imports ./three.core.min.js. Both URLs must survive packaging.
await mkdir('dist/web', { recursive: true })
for (const name of ['config-panel.js', 'config-panel.css', 'viewport-extension.js']) {
  await rm('dist/web/' + name, { force: true })
}
const moduleUrl = import.meta.resolve('three')
for (const name of ['three.module.min.js', 'three.core.min.js']) {
  await copyFile(new URL(name, moduleUrl), 'dist/web/' + name)
}
const threeLibs = new URL('../examples/jsm/libs/', moduleUrl)
for (const [group, files] of [
  ['basis', ['basis_transcoder.js', 'basis_transcoder.wasm']],
  ['draco', ['draco_wasm_wrapper.js', 'draco_decoder.wasm']],
]) {
  await mkdir('dist/web/decoders/' + group, { recursive: true })
  const sourceSubdir = group === 'draco' ? 'draco/gltf/' : 'basis/'
  for (const file of files) {
    await copyFile(new URL(sourceSubdir + file, threeLibs), 'dist/web/decoders/' + group + '/' + file)
  }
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

// 独立插件模块随包发布，浏览器按需加载并复用服务端的契约和纯规则。
await build({
  entryPoints: { 'device-gateway/config-panel': 'web/device-gateway/config-panel.js',
    'device-simulator/config-panel': 'web/device-simulator/config-panel.js',
    'viewport-interaction/viewport-extension': 'web/viewport-extension.js',
    'viewport-interaction/config-panel': 'web/viewport-interaction/config-panel.js',
    'viewport-interaction/container-panel': 'web/viewport-interaction/container-panel.js',
    'image-adjustments/config-panel': 'web/image-adjustments/config-panel.js',
    'image-adjustments/container-panel': 'web/image-adjustments/container-panel.js' },
  outdir: 'dist/web', bundle: true, minify: true, format: 'esm', target: 'es2022',
})

await build({
  entryPoints: ['web/vegetation/config-panel.js', 'web/vegetation/container-panel.js'],
  outdir: 'dist/web/vegetation', bundle: true, minify: true, format: 'esm', target: 'es2022',
  loader: { '.html': 'text', '.css': 'text' }, external: ['/twin/vegetation-config/*'],
})

await build({
  entryPoints: ['web/terrain/viewport-extension.js', 'web/terrain/config-panel.js', 'web/terrain/container-panel.js'],
  outdir: 'dist/web/terrain', bundle: true, minify: true, format: 'esm', target: 'es2022',
})

await build({
  entryPoints: ['web/storage-profiles/config-panel.js'],
  outdir: 'dist/web/storage-profiles', bundle: true, minify: true, format: 'esm', target: 'es2022',
})

await build({
  entryPoints: ['web/environment/config-panel.js', 'web/environment/container-panel.js'],
  outdir: 'dist/web/environment', bundle: true, minify: true, format: 'esm', target: 'es2022',
  loader: { '.html': 'text', '.css': 'text' }, external: ['/twin/environment/assets/environment-editor.js'],
})

await build({
  entryPoints: ['web/device-linkage/viewport-extension.js'], outfile: 'dist/web/device-linkage/viewport-extension.js',
  bundle: true, minify: true, format: 'esm', target: 'es2022',
  plugins: [{ name: 'formal-three', setup(build) {
    build.onResolve({ filter: /^three$/ }, () => ({ path: '/twin/formal-scene/assets/three.module.min.js', external: true }))
  } }],
})
