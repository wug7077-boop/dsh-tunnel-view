import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import { build } from 'esbuild'
import { chromium } from 'playwright'
import { assertLoopbackUrl, sha256 } from './verify-seedthree-packages-lib.mjs'
import { measureLeafTint, measurePublishedFarCard } from './verify-vegetation-leaf-tint-pixels.mjs'

const { values } = parseArgs({ options: Object.fromEntries(['base','host','renderer','evidence','source'].map(name => [name,{ type:'string' }])) })
if (!values.base || !values.host || !values.renderer || !values.evidence) {
  throw Error('Use an isolated DSH profile and VEGETATION_ADMIN_LOGIN_URL with --base URL --host HOST.tgz --renderer RENDERER.tgz --evidence DIR')
}
const origin = assertLoopbackUrl(values.base, 'base').origin
const login = process.env.VEGETATION_ADMIN_LOGIN_URL
assert.equal(assertLoopbackUrl(login, 'login').origin, origin)
await mkdir(values.evidence, { recursive:true })
const out = await mkdtemp(join(resolve(values.evidence), 'leaf-tint-'))
const dump = (file, data) => writeFile(join(out, file), JSON.stringify(data, null, 2) + '\n')
const root = '/twin/vegetation-config', api = '/twin/api/vegetation/admin'
const sourceRoot = resolve(values.source ?? fileURLToPath(new URL('../', import.meta.url)))
const exec = promisify(execFile)
const run = randomUUID(), own = []
const warm = { leafColorize:0xc98f3e, leafTintAmount:0.35 }
const green = { leafColorize:0xffffff, leafTintAmount:0 }
const cool = { leafColorize:0x3079c1, leafTintAmount:0.8 }
const report = { ok:false, origin, files:{}, saves:[], errors:[], optionalWhiteOakRequests:[] }
const browser = await chromium.launch({ headless:true, executablePath:process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
  args:['--use-gl=angle','--use-angle=swiftshader','--enable-unsafe-swiftshader','--disable-gpu-compositing'] })
const context = await browser.newContext({ viewport:{width:1360,height:900} })
context.on('request', request => {
  const path = new URL(request.url()).pathname
  if (/\/leaves\/white_oak_single_dry(?:est)?_albedo\.png$/.test(path)) report.optionalWhiteOakRequests.push(path)
})
const page = await context.newPage()
page.setDefaultTimeout(12000)
page.on('pageerror',e => report.errors.push(e.message))
const read = async (path = api) => {
  const r = await context.request.get(origin+path)
  assert.equal(r.status(),200,path)
  return r.json()
}
async function write(data) {
  const { revision } = await read()
  const r = await context.request.post(origin+api,{ headers:{Origin:origin}, data:{...data,expectRevision:revision} })
  const receipt = await r.json()
  assert.equal(r.status(),200,receipt.message)
  if (data.operation === 'create') own.push(receipt.presetId)
  return receipt
}
async function ready() { await page.getByLabel('预设名称',{exact:true}).waitFor() }
async function select(name) {
  await page.locator('#presets .preset').filter({has:page.getByText(name,{exact:true})}).click()
  await page.waitForFunction(value=>document.querySelector('#title').textContent===value,name)
}
async function action(name, label, row) {
  await select(name)
  if (row != null) await page.locator('.st3-mix-row-note').nth(row).click()
  await page.locator('[data-group="material"]').click()
  await page.evaluate(() => {
    const writes = []
    const original = Storage.prototype.setItem
    Storage.prototype.setItem = function (key, value) {
      if (this === localStorage && key.startsWith('vegetation-admin-draft-v2:')) {
        writes.push(JSON.parse(value).draft.config)
      }
      return original.call(this, key, value)
    }
    window.finishLeafTintGesture = () => {
      Storage.prototype.setItem = original
      delete window.finishLeafTintGesture
      return writes
    }
  })
  await page.getByRole('button',{name:label,exact:true}).click()
  const writes = await page.evaluate(() => window.finishLeafTintGesture())
  assert.equal(writes.length, 1, label + ' must publish a single draft')
  await page.reload()
  await ready()
  assert.match(await page.locator('#dirty').innerText(), /未保存/)
  await page.locator('#save').click()
  const [response] = await Promise.all([page.waitForResponse(r=>r.url()===origin+api && r.request().method()==='POST'),page.locator('#apply').click()])
  assert.equal(response.status(),200)
  report.saves.push({ draftWrites: writes.length, submitted: response.request().postDataJSON(), receipt: await response.json() })
  await page.waitForFunction(()=>document.querySelector('#dirty').textContent==='已保存')
  await page.reload(); await ready()
  assert.equal(await page.getByLabel('预设名称',{exact:true}).inputValue(),name)
  return { draft: writes[0], saved: (await read()).presets.find(p=>p.name===name).config }
}
console.log(out)
let initial
try {
  const auth = await context.request.get(login,{maxRedirects:0}).catch(()=>{throw Error('DSH login bootstrap failed')})
  assert.ok(auth.status()<400)
  initial = await read()
  const descriptor = initial.renderer
  assert.ok(descriptor)
  for (const [key,path,member] of [['host',root+'/vegetation-editor.js','package/dist/web/vegetation-editor.js'],
    ['renderer',descriptor.moduleUrl,'package/dist/public/renderer.js']]) {
    const archive = values[key]
    const served = await context.request.get(origin+path)
    assert.equal(served.status(),200)
    const bytes = (await exec('tar',['-xOzf',archive,member],{encoding:'buffer',maxBuffer:12*1024*1024})).stdout
    assert.equal(sha256(await served.body()),sha256(bytes),member)
    report.files[key] = { archive:resolve(archive), sha256:sha256(await readFile(archive)), member, memberSha256:sha256(bytes) }
  }
  const { defaultConfig } = await read('/twin/api/vegetation/vocabulary')
  const original = structuredClone(defaultConfig)
  original.enabled = true
  const shape = { height: 5, levels: 2, branchDensity: 3, leavesPerBranch: 8, leafSize: 1.1 }
  Object.assign(original.trees,{ enabled:true, species:'whiteOak', seed:17, showHorizontalCard:false, controls:{ ...shape, retained:false } })
  Object.assign(original.trees.placement,{ useMeshBounds:true,minDist:2.5,maxDist:3.5,radius:10 })
  const single = structuredClone(original), mix = structuredClone(original)
  Object.assign(single.trees.controls,cool)
  Object.assign(mix.trees,{ mixMode:'random', speciesMix:[
    { species:'whiteOak', weight:1,seed:17, controls:{...shape,...cool,rowOnly:7},lod:{} },
    { species:'redMaple', weight:1,seed:23, controls:{...shape,...cool,rowOnly:11},lod:{} },
  ] })
  const nameA = '秋色-'+run, nameB = '混交-'+run
  await write({operation:'create',name:nameA,config:single})
  await write({operation:'create',name:nameB,config:mix})
  await page.goto(origin+root);await ready()
  const presets = {original}, drafts = {}
  for (const [key,name,label,row,color,initialConfig] of [
    ['singleWarm',nameA,'一键秋色',null,warm,single], ['mixWarm',nameB,'一键秋色',1,warm,mix],
    ['singleGreen',nameA,'恢复绿色',null,green,single], ['mixGreen',nameB,'恢复绿色',1,green,mix],
  ]) {
    const { draft, saved } = await action(name,label,row)
    drafts[key] = draft
    presets[key] = saved
    const expected = structuredClone(initialConfig)
    Object.assign(row == null ? expected.trees.controls : expected.trees.speciesMix[row].controls,color)
    assert.deepEqual(presets[key],expected,key+' full real save and reload')
    assert.deepEqual(draft, expected, key + ' single persistent draft before saving')
    const latest = report.saves.at(-1).submitted
    assert.deepEqual(latest.config,expected,key+' complete atomic request')
  }
  await dump('saved.json',presets)
  await dump('drafts.json', drafts)
  function matches(gpu, color, amount) {
    if (amount===0) return assert.equal(gpu.amount,null,'original program has no colorize stage')
    assert.ok(Math.abs(gpu.amount-amount)<0.00001)
    const expected = [16,8,0].map(shift=>((color >> shift) & 255)/255).map(v=>v<=0.04045?v/12.92:((v+0.055)/1.055)**2.4)
    assert.ok(expected.every((x,i)=>Math.abs(x-gpu.color[i])<0.00002),'actual linear GL color')
  }
  const inputs = { ...presets, singleWarm: drafts.singleWarm, mixGreen: drafts.mixGreen }
  const { device, size, ...layers } = await page.evaluate(measureLeafTint,{descriptor,presets: inputs})
  report.pixels = { device, size, sources: { original: 'vocabulary', singleWarm: 'draft', mixWarm: 'saved', singleGreen: 'saved', mixGreen: 'draft' } }
  for (const [layer, { images, ...details }] of Object.entries(layers)) {
    report.pixels[layer] = details
    for (const [name,png] of Object.entries(images)) {
      await writeFile(join(out,layer+'-'+name+'.png'),Buffer.from(png,'base64'))
    }
    for (const [name,pair] of Object.entries(details.comparisons)) {
      assert.ok(pair.covered>100,name+' must draw actual foliage')
      assert.equal(pair.alphaDifferences,0,name+' leaf alpha')
      if (['twoPresets','warmVsOriginal','restoreMaple'].includes(name)) assert.ok(pair.different>100,name+' must recolor visible texels')
      else assert.equal(pair.different,0,name+' stable pixels')
    }
    for (const [key, colors] of Object.entries({
      oakWarmCool:[warm,cool],oakCoolWarm:[cool,warm],oakOriginalRestored:[green,green],mapleWarmRestored:[warm,green],oakWarmCoolAgain:[warm,cool],
    })) colors.forEach((c,i)=>matches(details.inputs[key][i],c.leafColorize,c.leafTintAmount))
  }
  const fixture = await build({
    entryPoints: [fileURLToPath(new URL('./verify-vegetation-leaf-tint-atlases.mjs', import.meta.url))],
    bundle: true, write: false, format: 'esm', minify: true, logLevel: 'error',
    plugins: [{ name: 'host-three', setup(builder) {
      builder.onResolve({ filter: /^three$/ }, () => ({ path: 'three', external: true }))
      builder.onResolve({ filter: /^\.\/three\.core\.js$/ }, () => ({ path: 'three/core', external: true }))
      const prefix = '../packages/dsh-seedthree-renderer/src/'
      builder.onResolve({ filter: /^\.\.\/packages\/dsh-seedthree-renderer\/src\// }, ({ path, kind }) =>
        builder.resolve('./' + path.slice(prefix.length), { kind, resolveDir: join(sourceRoot, 'packages/dsh-seedthree-renderer/src') }))
    } }],
  })
  const rendererBundle = await readFile(join(sourceRoot, 'packages/dsh-seedthree-renderer/dist/public/renderer.js'))
  assert.equal(sha256(rendererBundle), report.files.renderer.memberSha256, 'build from capture sources matches the deployed renderer')
  report.captureSources = { directory: sourceRoot, rendererSha256: sha256(rendererBundle), fixtureSha256: sha256(fixture.outputFiles[0].contents) }
  const moduleUrl = origin + root + '/leaf-atlas-fixture.mjs'
  await page.route(moduleUrl, route => route.fulfill({ contentType: 'text/javascript', body: fixture.outputFiles[0].text }))
  report.atlases = await page.evaluate(async input => {
    const { measureTintAtlases } = await import(input.moduleUrl)
    return measureTintAtlases(input)
  }, { moduleUrl, textureRoot: descriptor.textureRoot, presets })
  assert.ok(report.atlases.devices.length)
  for (const [quality, result] of Object.entries(report.atlases.results)) {
    const images = result.images
    delete result.images
    for (const [name, png] of Object.entries(images)) {
      await writeFile(join(out, 'far-' + quality + '-' + name + '.png'), Buffer.from(png, 'base64'))
    }
    assert.ok(result.sameCachedAsset && result.differentCachedAsset, quality + ' cache ownership')
    assert.equal(result.keys.cool, result.keys.coolAgain)
    assert.notEqual(result.keys.warm, result.keys.restored)
    assert.notEqual(result.keys.mapleWarm, result.keys.mapleRestored)
    for (const [label, comparison] of Object.entries(result.comparisons)) {
      assert.ok(comparison.covered > 100, quality + ' leaf coverage')
      assert.equal(comparison.alphaDifferences, 0, quality + ' ' + label + ' alpha')
      assert.equal(comparison.dataDifferences, 0, quality + ' ' + label + ' normal and transmission')
      if (['restoredOak', 'unchangedMixOak'].includes(label)) assert.equal(comparison.changed, 0, quality + ' ' + label)
      else assert.ok(comparison.changed > 50, quality + ' ' + label + ' baked albedo')
    }
  }
  report.publishedFar = {}
  for (const [quality, dimensions] of Object.entries({ legacy: [512,512], low: [256,256], balanced: [2048,1024] })) {
    const farPage = await context.newPage()
    try {
      await farPage.goto(origin + root)
      const result = await farPage.evaluate(measurePublishedFarCard, { descriptor, presets: inputs, quality })
      const { images, ...details } = result
      const textures = {}
      report.publishedFar[quality] = { ...details, textures }
      for (const [label, { png, ...texture }] of Object.entries(images)) {
        textures[label] = texture
        await writeFile(join(out, 'published-' + quality + '-' + label + '.png'), Buffer.from(png, 'base64'))
        assert.deepEqual([texture.width, texture.height], dimensions)
      }
      assert.ok(details.separateTexture && details.reusedTexture, quality + ' published texture ownership')
      assert.ok(details.changed.changed > 100, quality + ' published tree must recolor')
      assert.equal(details.changed.alphaDifferences, 0)
      assert.equal(details.restored.changed, 0)
      assert.equal(textures.original.sha256, textures.restored.sha256)
      if (quality === 'balanced') {
        assert.equal(details.dataSha256.length, 3)
        assert.equal(new Set(details.dataSha256).size, 1, 'unchanged published normal and transmission atlas')
      }
    } finally { await farPage.close() }
  }
  assert.deepEqual(report.errors,[])
  assert.deepEqual(report.optionalWhiteOakRequests, [])
  report.ok=true
} catch (e) {
  report.error=e.stack;console.error(e.message)
} finally {
  try {
    for (const presetId of own) await write({operation:'delete',presetId})
    if (initial) {
      const final=await read()
      assert.deepEqual(final.presets,initial.presets);assert.deepEqual(final.models,initial.models)
      const meshes = final.models.flatMap(model => model.meshes)
      report.cleanup = { presets: final.presets.length, models: final.models.length, faces: meshes.length,
        bindings: meshes.filter(mesh => mesh.presetId != null).length, revision: final.revision }
    }
  } catch(e) { report.cleanupError=e.message;report.ok=false }
  await browser.close()
  await dump('report.json',report)
}
console.log(report.ok?'PASS software WebGL leaf tint':'FAIL software WebGL leaf tint')
process.exitCode=report.ok?0:1
