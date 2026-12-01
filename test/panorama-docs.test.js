import assert from 'node:assert/strict'
import { readdir, readFile, stat } from 'node:fs/promises'
import { test } from 'node:test'
import ts from 'typescript'

const root = new URL('..', import.meta.url)
const nonPluginHtml = new URL('../docs/explanation/design/non-plugin-modules-panorama.html', import.meta.url)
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

test('两份全景图已在文档治理、AGENTS.md 与 scripts/README.md 登记更新规范', async () => {
  const gov = await readFile(new URL('../docs/document-governance.md', import.meta.url), 'utf8')
  const agents = await readFile(new URL('../AGENTS.md', import.meta.url), 'utf8')
  const scriptsReadme = await readFile(new URL('../scripts/README.md', import.meta.url), 'utf8')
  for (const file of ['non-plugin-modules-panorama.html', 'scripts-and-testing-panorama.html']) {
    assert.ok(gov.includes(file), `docs/document-governance.md 应登记 ${file}`)
    assert.ok(agents.includes(file), `AGENTS.md 应登记 ${file}`)
  }
  assert.ok(scriptsReadme.includes('scripts-and-testing-panorama.html'),
    'scripts/README.md 应在移动或新增脚本约束中引用 scripts-and-testing-panorama.html')
})
