import assert from 'node:assert/strict'
import { readdir, readFile, stat } from 'node:fs/promises'
import { test } from 'node:test'
import ts from 'typescript'

const root = new URL('..', import.meta.url)
const nonPluginHtml = new URL('../docs/explanation/design/non-plugin-modules-panorama.html', import.meta.url)
const pluginsHtml = new URL('../docs/explanation/design/plugins-and-domains-panorama.html', import.meta.url)
const scriptsHtml = new URL('../docs/explanation/design/scripts-and-testing-panorama.html', import.meta.url)

function readManifest(html, label) {
  const match = /<script\s+type="application\/json"\s+id="panorama-manifest">([\s\S]*?)<\/script>/.exec(html)
  assert.ok(match, `${label} 缺少 id="panorama-manifest" 的 JSON 清单`)
  return JSON.parse(match[1])
}

async function readArchitectureNonPluginLayers() {
  const code = await readFile(new URL('../scripts/checks/check-architecture.mjs', import.meta.url), 'utf8')
  const sf = ts.createSourceFile('check-architecture.mjs', code, ts.ScriptTarget.Latest, true)
  const lists = {}
  const stringsOf = node => {
    if (!ts.isArrayLiteralExpression(node)) return []
    return node.elements.filter(ts.isStringLiteralLike).map(el => el.text)
  }
  const visit = node => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      if (node.name.text === 'lineRules' && node.initializer && ts.isCallExpression(node.initializer)) {
        const target = node.initializer.expression
        if (ts.isPropertyAccessExpression(target)) {
          lists.L0 = stringsOf(target.expression).map(name => `src/${name}.ts`)
        }
      }
      if (node.name.text === 'srcLayers' && node.initializer && ts.isNewExpression(node.initializer)) {
        const arg = node.initializer.arguments?.[0]
        if (arg && ts.isArrayLiteralExpression(arg)) {
          for (const el of arg.elements) {
            if (!ts.isSpreadElement(el) || !ts.isCallExpression(el.expression)) continue
            const call = el.expression
            if (!ts.isPropertyAccessExpression(call.expression)) continue
            const cb = call.arguments[0]
            if (!cb || !ts.isArrowFunction(cb) || !ts.isArrayLiteralExpression(cb.body)) continue
            const layerNode = cb.body.elements[1]
            if (!layerNode || !ts.isStringLiteralLike(layerNode)) continue
            if (layerNode.text === 'L1' || layerNode.text === 'L2') {
              lists[layerNode.text] = stringsOf(call.expression.expression).map(name => `src/${name}.ts`)
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return lists
}

async function readSharedSyncFiles() {
  const code = await readFile(new URL('../scripts/checks/check-shared-sync.mjs', import.meta.url), 'utf8')
  const sf = ts.createSourceFile('check-shared-sync.mjs', code, ts.ScriptTarget.Latest, true)
  let files = null
  const visit = node => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'sharedFiles' &&
      node.initializer && ts.isArrayLiteralExpression(node.initializer)) {
      files = node.initializer.elements.filter(ts.isStringLiteralLike).map(el => el.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return files
}

test('非插件模块全景图与服务端 L0~L2、视口核心、前端隔离域和双包同步清单保持同步', async () => {
  const html = await readFile(nonPluginHtml, 'utf8')
  const manifest = readManifest(html, 'non-plugin-modules-panorama.html')
  const actualLayers = await readArchitectureNonPluginLayers()

  for (const layer of ['L0', 'L1', 'L2']) {
    const documented = manifest.serverBase[layer].map(item => item.path).sort()
    const expected = [...actualLayers[layer]].sort()
    assert.deepEqual(documented, expected,
      `non-plugin-modules-panorama.html 的服务端 ${layer} 清单与 scripts/checks/check-architecture.mjs 不一致，请同步更新全景图`)
  }

  for (const file of [
    manifest.viewport.core,
    ...manifest.viewport.entries,
    ...manifest.viewport.baseEnvStack,
    ...manifest.viewport.formalExtensions,
    ...manifest.viewport.pluginExtensions,
  ]) {
    assert.ok((await stat(new URL(file, root))).isFile(), `视口文件不存在：${file}`)
  }

  const domainEntries = (await readdir(new URL('../frontend/src/admin/domains/', import.meta.url), { withFileTypes: true }))
    .filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
  assert.deepEqual(manifest.frontendDomains.map(d => d.id).sort(), domainEntries,
    'non-plugin-modules-panorama.html 的前端隔离域清单与 frontend/src/admin/domains/ 不一致，请同步更新全景图')

  const sharedFiles = (await readSharedSyncFiles()).sort()
  assert.deepEqual([...manifest.sharedSyncFiles].sort(), sharedFiles,
    'non-plugin-modules-panorama.html 的双包共享同步清单与 scripts/checks/check-shared-sync.mjs 不一致，请同步更新全景图')
})

test('脚本与测试体系全景图与 scripts/、test/、e2e/specs/ 及渲染包脚本保持同步', async () => {
  const html = await readFile(scriptsHtml, 'utf8')
  const manifest = readManifest(html, 'scripts-and-testing-panorama.html')

  const actualSubdirs = (await readdir(new URL('../scripts/', import.meta.url), { withFileTypes: true }))
    .filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
  assert.deepEqual(Object.keys(manifest.scriptGroups).sort(), actualSubdirs,
    'scripts-and-testing-panorama.html 的 scripts/ 子目录清单与实际目录不一致，请同步更新全景图')

  for (const dir of actualSubdirs) {
    const actualFiles = (await readdir(new URL(`../scripts/${dir}/`, import.meta.url))).sort()
    const documentedFiles = [...manifest.scriptGroups[dir].files].sort()
    assert.deepEqual(documentedFiles, actualFiles,
      `scripts-and-testing-panorama.html 的 scripts/${dir}/ 清单与实际文件不一致，请同步更新全景图`)
  }

  const actualTests = (await readdir(new URL('../test/', import.meta.url)))
    .filter(name => name.endsWith('.test.js')).sort()
  assert.deepEqual([...manifest.unitTests].sort(), actualTests,
    'scripts-and-testing-panorama.html 的 test/ 单测清单与实际文件不一致，请同步更新全景图')

  const actualSpecs = (await readdir(new URL('../e2e/specs/', import.meta.url)))
    .filter(name => name.endsWith('.spec.mjs')).sort()
  assert.deepEqual(manifest.e2eSpecs.map(s => s.file).sort(), actualSpecs,
    'scripts-and-testing-panorama.html 的 e2e/specs/ 清单与实际文件不一致，请同步更新全景图')

  const actualRendererScripts = (await readdir(new URL('../packages/dsh-seedthree-renderer/scripts/', import.meta.url))).sort()
  assert.deepEqual([...manifest.rendererScripts].sort(), actualRendererScripts,
    'scripts-and-testing-panorama.html 的渲染包脚本清单与实际文件不一致，请同步更新全景图')
})

async function readArchitecturePluginLayers() {
  const code = await readFile(new URL('../scripts/checks/check-architecture.mjs', import.meta.url), 'utf8')
  const sf = ts.createSourceFile('check-architecture.mjs', code, ts.ScriptTarget.Latest, true)
  const consts = new Map()
  const evalExpr = node => {
    if (!node) return undefined
    if (ts.isStringLiteralLike(node)) return node.text
    if (ts.isIdentifier(node)) return consts.get(node.text)
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      return String(evalExpr(node.left)) + String(evalExpr(node.right))
    }
    if (ts.isArrayLiteralExpression(node)) {
      return node.elements.flatMap(el => {
        if (ts.isSpreadElement(el)) {
          const v = evalExpr(el.expression)
          return Array.isArray(v) ? v : []
        }
        const v = evalExpr(el)
        return v === undefined ? [] : [v]
      })
    }
    return undefined
  }
  const layers = {}
  const addLayer = (layer, file) => {
    if (!layer || (!layer.startsWith('L3:') && layer !== 'L4')) return
    layers[layer] ??= []
    layers[layer].push(file)
  }
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue
    for (const decl of stmt.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || !decl.initializer) continue
      if (decl.name.text === 'srcLayers' && ts.isNewExpression(decl.initializer)) {
        const arg = decl.initializer.arguments?.[0]
        if (arg && ts.isArrayLiteralExpression(arg)) {
          for (const el of arg.elements) {
            if (ts.isArrayLiteralExpression(el) && el.elements.length === 2) {
              addLayer(evalExpr(el.elements[1]), evalExpr(el.elements[0]))
            } else if (ts.isSpreadElement(el) && ts.isCallExpression(el.expression) &&
              ts.isPropertyAccessExpression(el.expression.expression) &&
              el.expression.expression.name.text === 'map') {
              const items = evalExpr(el.expression.expression.expression)
              const cb = el.expression.arguments[0]
              if (!Array.isArray(items) || !cb || !ts.isArrowFunction(cb) || !ts.isArrayLiteralExpression(cb.body)) continue
              const layer = evalExpr(cb.body.elements[1])
              const first = cb.body.elements[0]
              for (const item of items) {
                const file = ts.isIdentifier(first) ? item : `src/${item}.ts`
                addLayer(layer, file)
              }
            }
          }
        }
      } else {
        const val = evalExpr(decl.initializer)
        if (val !== undefined) consts.set(decl.name.text, val)
      }
    }
  }
  const mgmtFiles = (await readdir(new URL('../src/management/', import.meta.url)))
    .filter(name => name.endsWith('.ts')).map(name => `src/management/${name}`)
  layers['L3:assets'] = [...(layers['L3:assets'] ?? []), ...mgmtFiles]
  return layers
}

async function readPluginDirectory() {
  const code = await readFile(new URL('../src/plugin-manager-catalog.ts', import.meta.url), 'utf8')
  const detailCode = await readFile(new URL('../src/plugin-detail-contract.ts', import.meta.url), 'utf8')
  const detailMatch = /export const pluginDetailRegistryService\s*=\s*'([^']+)'/.exec(detailCode)
  const knownIds = new Map([['pluginDetailRegistryService', detailMatch?.[1]]])
  const sf = ts.createSourceFile('plugin-manager-catalog.ts', code, ts.ScriptTarget.Latest, true)
  const evalLit = node => {
    if (!node) return undefined
    if (ts.isStringLiteralLike(node)) return node.text
    if (node.kind === ts.SyntaxKind.TrueKeyword) return true
    if (node.kind === ts.SyntaxKind.FalseKeyword) return false
    if (ts.isIdentifier(node)) return knownIds.get(node.text)
    if (ts.isArrayLiteralExpression(node)) return node.elements.map(evalLit)
    if (ts.isObjectLiteralExpression(node)) {
      const obj = {}
      for (const prop of node.properties) {
        if (ts.isPropertyAssignment(prop) && (ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name))) {
          obj[prop.name.text] = evalLit(prop.initializer)
        }
      }
      return obj
    }
    return undefined
  }
  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue
    for (const decl of stmt.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && decl.name.text === 'pluginDirectory' && decl.initializer) {
        return evalLit(decl.initializer)
      }
    }
  }
  return []
}

async function readPublicContracts() {
  const rootPkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  const rendererPkg = JSON.parse(await readFile(new URL('../packages/dsh-seedthree-renderer/package.json', import.meta.url), 'utf8'))
  const collect = (pkg, prefix) => Object.entries(pkg.exports ?? {}).flatMap(([key, value]) => {
    if (!/^\.\/(?:[a-z0-9-]+-)?contract$/.test(key)) return []
    const target = typeof value === 'string' ? value : value?.default
    const source = prefix + target.replace(/^\.\/dist\//, 'src/').replace(/\.js$/, '.ts')
    return [{ export: pkg.name + key.slice(1), source }]
  })
  return [...collect(rootPkg, ''), ...collect(rendererPkg, 'packages/dsh-seedthree-renderer/')]
}

test('插件、服务与业务域依赖全景图与 pluginDirectory、L3~L4 分层、双包公开契约及依赖矩阵保持同步', async () => {
  const html = await readFile(pluginsHtml, 'utf8')
  const manifest = readManifest(html, 'plugins-and-domains-panorama.html')

  const actualPlugins = await readPluginDirectory()
  const norm = list => [...list].sort((a, b) => a.id.localeCompare(b.id)).map(p => ({
    id: p.id, entry: p.entry, runtimeName: p.runtimeName, layer: p.layer,
    multiInstance: Boolean(p.multiInstance), exclusiveWith: p.exclusiveWith ?? null,
    required: [...(p.required ?? [])].sort(), optional: [...(p.optional ?? [])].sort(),
    services: [...(p.services ?? [])].sort(),
  }))
  assert.deepEqual(norm(manifest.plugins), norm(actualPlugins),
    'plugins-and-domains-panorama.html 的插件清单与 src/plugin-manager-catalog.ts 不一致，请同步更新全景图')

  assert.deepEqual(
    manifest.containerPlugins.map(c => c.id).sort(),
    actualPlugins.filter(p => p.multiInstance).map(p => p.id).sort(),
    'plugins-and-domains-panorama.html 的容器级多实例插槽对照表与 multiInstance 声明不一致'
  )

  const actualLayers = await readArchitecturePluginLayers()
  assert.deepEqual(Object.keys(manifest.serverPluginLayers).sort(), Object.keys(actualLayers).sort(),
    'plugins-and-domains-panorama.html 的 L3/L4 域清单与 scripts/checks/check-architecture.mjs 不一致')
  for (const [layer, expectedFiles] of Object.entries(actualLayers)) {
    const documented = [...manifest.serverPluginLayers[layer]].sort()
    assert.deepEqual(documented, [...expectedFiles].sort(),
      `plugins-and-domains-panorama.html 的 ${layer} 模块清单与真实源码不一致，请同步更新全景图`)
    for (const file of documented) {
      assert.ok((await stat(new URL(file, root))).isFile(), `插件分层文件不存在：${file}`)
    }
  }

  const actualContracts = await readPublicContracts()
  assert.deepEqual(
    manifest.publicContracts.map(({ export: exp, source }) => ({ export: exp, source })).sort((a, b) => a.export.localeCompare(b.export)),
    actualContracts.sort((a, b) => a.export.localeCompare(b.export)),
    'plugins-and-domains-panorama.html 的对外公开契约清单与两份 package.json 不一致'
  )
  for (const c of manifest.publicContracts) {
    assert.ok((await stat(new URL(c.source, root))).isFile(), `公开契约文件不存在：${c.source}`)
  }

  // 校验依赖矩阵边的合法性与对 pluginDirectory required/optional 的覆盖度
  const pluginIds = new Set(manifest.plugins.map(p => p.id))
  const validTargets = new Set([...pluginIds, ...manifest.externalTargets.map(t => t.id)])
  const validKinds = new Set(['required', 'optional', 'registry', 'guard', 'mount', 'exclusive'])
  const serviceOwner = new Map([
    ['webServer', 'host:webServer'], ['tools', 'host:dialogue'], ['agents', 'host:dialogue'],
  ])
  for (const p of actualPlugins) {
    for (const svc of p.services) serviceOwner.set(svc, p.id)
  }
  for (const edge of manifest.dependencyEdges) {
    assert.ok(pluginIds.has(edge.from), `依赖矩阵包含未知消费方：${edge.from}`)
    assert.ok(validTargets.has(edge.to), `依赖矩阵包含未知目标：${edge.to}`)
    assert.ok(validKinds.has(edge.kind), `依赖矩阵包含未知关系类型：${edge.kind}`)
  }
  for (const p of actualPlugins) {
    for (const svc of [...p.required, ...p.optional]) {
      const target = serviceOwner.get(svc)
      assert.ok(target, `未识别服务归属：${svc}`)
      assert.ok(
        manifest.dependencyEdges.some(e => e.from === p.id && e.to === target),
        `依赖矩阵缺少 ${p.id} → ${target}（服务 ${svc}）的依赖边`
      )
    }
  }
})

test('三份全景图已在文档治理、AGENTS.md 与 scripts/README.md 登记更新规范', async () => {
  const gov = await readFile(new URL('../docs/document-governance.md', import.meta.url), 'utf8')
  const agents = await readFile(new URL('../AGENTS.md', import.meta.url), 'utf8')
  const scriptsReadme = await readFile(new URL('../scripts/README.md', import.meta.url), 'utf8')
  for (const file of ['non-plugin-modules-panorama.html', 'plugins-and-domains-panorama.html', 'scripts-and-testing-panorama.html']) {
    assert.ok(gov.includes(file), `docs/document-governance.md 应登记 ${file}`)
    assert.ok(agents.includes(file), `AGENTS.md 应登记 ${file}`)
  }
  assert.ok(scriptsReadme.includes('scripts-and-testing-panorama.html'),
    'scripts/README.md 应在移动或新增脚本约束中引用 scripts-and-testing-panorama.html')
})
