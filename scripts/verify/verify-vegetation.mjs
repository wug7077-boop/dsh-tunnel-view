import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright'

const output = process.env.VEGETATION_EVIDENCE
if (output) await mkdir(output, { recursive: true })
const [snapshot, glb] = process.argv.slice(2)
if (Boolean(snapshot) !== Boolean(glb)) throw new Error('Pass both the AC1 terrain.json and its released GLB.')
const root = new URL('../../', import.meta.url)
const files = new Map()
if (snapshot) {
  const data = await readFile(snapshot)
  const model = await readFile(glb)
  const hash = createHash('sha256').update(model).digest('hex')
  assert.equal(hash, JSON.parse(data).sha256)
  files.set('/input.json', ['application/json', data])
  files.set('/terrain.glb', ['model/gltf-binary', model])
}
const code = await build({ entryPoints: [fileURLToPath(new URL('../fixtures/vegetation-harness.js', import.meta.url))],
  bundle: true, write: false, minify: true, format: 'esm', external: ['/seedthree-viewport.js'],
  plugins: [{ name: 'harness-three', setup(build) {
    build.onResolve({ filter: /^three$/ }, () => ({ path: 'three', external: true }))
  } }] })
files.set('/harness.js', ['application/javascript', code.outputFiles[0].contents])
files.set('/seedthree-viewport.js', ['application/javascript', await readFile(new URL('packages/dsh-seedthree-renderer/dist/public/renderer.js', root))])
for (const name of ['three.module.min.js', 'three.core.min.js']) {
  files.set('/' + name, ['application/javascript', await readFile(new URL(name, import.meta.resolve('three')))])
}
files.set('/', ['text/html', '<!doctype html><link rel="icon" href="data:,"><script type="importmap">{"imports":{"three":"/three.module.min.js","three/core":"/three.core.min.js"}}</script><script type="module" src="/harness.js"></script>'])
const server = createServer(async (req, res) => {
  let file = files.get(req.url)
  if (!file && /^\/seedthree-assets\/(bark|leaves|ground)\/[a-z0-9_]+\.png$/.test(req.url)) {
    const data = await readFile(new URL('packages/dsh-seedthree-renderer/assets/textures' + req.url.replace('/seedthree-assets', ''), root)).catch(() => null)
    if (data) file = ['image/png', data]
  }
  res.writeHead(file ? 200 : 404, { 'content-type': file?.[0] ?? 'text/plain' })
  res.end(file?.[1])
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
let browser
try {
  browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
    args: [...(process.env.VEGETATION_VULKAN === '1' ? ['--use-angle=vulkan', '--enable-features=Vulkan', '--use-vulkan=native'] : []),
      '--enable-unsafe-swiftshader', '--disable-renderer-backgrounding', '--disable-background-timer-throttling'] })
  const page = await browser.newPage()
  const errors = []
  await page.exposeFunction('capture', async (name, url) => {
    if (output && /^[a-z-]+$/.test(name)) await writeFile(join(output, name + '.png'), Buffer.from(url.split(',')[1], 'base64'))
  })
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', message => {
    if (message.type() === 'error') {
      errors.push(message.text())
      console.error(message.text().slice(0, 1200))
    } else if (message.text().startsWith('[vegetation]')) console.error(message.text())
  })
  await page.goto('http://127.0.0.1:' + server.address().port)
  await page.waitForFunction(() => typeof window.verify === 'function')
  const result = await page.evaluate(async real => {
    let timer
    try {
      return await Promise.race([window.verify(real), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Vegetation proof timed out')), 240000)
      })])
    } finally { clearTimeout(timer) }
  }, Boolean(snapshot))
  assert.deepEqual(errors, [])
  assert.ok(result.initial.every(s => s.slots > 0 && s.farCards[0]?.effective === 'low'))
  assert.ok(result.far.every(s => s.tiers[0]?.far > 0))
  assert.ok(result.changed > 100 && result.maxMeshTriangles > 100)
  assert.ok(result.materials.some(path => path.includes('red_maple')))
  assert.ok(result.materials.some(path => path.includes('grass_tuft')))
  assert.ok(result.budget > 0 && result.budget === result.afterOneRelease)
  assert.equal(result.afterLastRelease, 0)
  assert.ok(result.restoredTriangles > 0 && result.restoredPixels > 0)
  assert.ok(result.otherViewport.farBytes > 0 && result.otherViewport.firstDrawMs.far !== null)
  assert.equal(result.otherAfterRelease, 0)
  assert.ok(result.initial.some(s => s.firstDrawMs.near !== null))
  assert.ok(result.initial.some(s => s.firstDrawMs.element !== null))
  const report = JSON.stringify(result, null, 2)
  if (output) await writeFile(join(output, 'report.json'), report + '\n')
  console.log(report)
} finally {
  await browser?.close()
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
}
