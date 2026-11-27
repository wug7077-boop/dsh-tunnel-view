import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, posix, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const main = 'src/index.ts'
const formal = 'src/formal-scene-plugin.ts'
const assets = 'src/management-plugin.ts'
const verification = 'src/scene-verification-plugin.ts'
const environment = 'src/scene-environment-plugin.ts'
const imageAdjustments = 'src/image-adjustments-plugin.ts'
const vegetation = 'src/vegetation-plugin.ts'
const vegetationPrivate = [vegetation, 'src/vegetation-store.ts', 'src/vegetation-management.ts', 'src/vegetation-admin-pages.ts']
const lineRules = ['chainage', 'linear-span', 'linear-span-input', 'mileage', 'reference-point'].map(name => 'src/' + name + '.ts')
const renderer = 'packages/dsh-seedthree-renderer'
const rendererEntries = ['index', 'plugin', 'contract', 'browser'].map(name => renderer + '/src/' + name + '.ts')
const rendererPublic = ['dist/index.js', 'dist/contract.js', 'dist/public/renderer.js'].map(path => renderer + '/' + path)
const rendererRule = '主仓只经公开包导出或 dist/public/renderer.js 产物使用渲染包，不引用其私有源码。'
const domainPattern = /^frontend\/src\/admin\/domains\/([^/]+)\//
// 存量例外只放行列出的那一条导入；tags/spaceApi 实为共用客户端，迁入 shared 后删除。
const crossDomainLegacy = ['meta-model/MetaModelDetail.tsx → tags/spaceApi.ts', 'models/MeshCatalog.tsx → tags/spaceApi.ts']
  .map(edge => edge.split(' → ').map(path => 'frontend/src/admin/domains/' + path).join(' → '))
// 白盒取证脚本按名称放行对渲染包私有源码的引用；新增条目须写明不能迁入渲染包的原因。
const whiteBox = ['scripts/diagnose-vegetation-bridge.mjs']
const sourceDirs = ['src', 'web', 'frontend', 'test', 'scripts', renderer + '/src']
const extensions = ['.ts', '.tsx', '.js', '.jsx']
const aliases = { '@shared': 'frontend/src/shared', '@admin': 'frontend/src/admin', legacy: 'frontend/src/admin/domains/seedthree' }

function boundaries(modules) {
  return [
    { from: [main, formal], rule: '大屏通过只读服务发现图像调整插件。',
      rejects: target => target === imageAdjustments },
    { from: [imageAdjustments], rule: '图像调整插件独立提供设置和管理页面。',
      rejects: target => [main, formal, assets, verification, environment, 'src/formal-scene.ts'].includes(target) },
    { from: [main, formal, 'web/scene-viewport.js'], rule: '宿主通过服务发现渲染器，构建时独立于森林实现。',
      rejects: target => /(^|\/)(dsh-seedthree-renderer|seedthree)(\/|$)/.test(target) },
    { from: [main], rule: '主插件通过环境服务契约取数，避免引用环境插件实现。',
      rejects: target => target === environment },
    { from: [environment], rule: '环境插件独立装配，避免依赖主插件、HTTP 路由与资产存储。',
      rejects: target => /^src\/(index\.ts|admin-pages\.ts|environment-preset-admin\.ts|formal-scene\.ts|scene-(stage|verification)\.ts|linear-span-query\.ts|web-resource\.ts|management\/)/.test(target) },
    { from: [verification], rule: '验证插件独立装配，通过共享资源和契约协作。',
      rejects: target => /^src\/(index\.ts|formal-scene\.ts|environment-preset-admin\.ts|scene-environment-plugin\.ts|management\/)/.test(target) },
    { from: ['src/formal-scene.ts', 'src/environment-preset-admin.ts'], rule: '正式场景和预设管理通过目录契约读取验证信息。',
      rejects: target => target === verification || target === 'src/scene-stage.ts' || target === 'src/scene-verification.ts' },
    { from: [formal], rule: '正式场景只读取资产与空间的公开契约。',
      rejects: target => [main, assets, verification, environment, 'src/scene-stage.ts', 'src/scene-verification.ts',
        'src/environment-preset-admin.ts'].includes(target) || target.startsWith('src/management/') },
    { from: [assets], rule: '资产与空间可独立装配，不依赖正式场景或验证实现。',
      rejects: target => [main, formal, verification, 'src/formal-scene.ts', 'src/scene-verification.ts', 'src/scene-stage.ts'].includes(target) },
    { from: lineRules, rule: '线路领域规则接收显式输入，文件、存储与宿主调用由外层处理。',
      rejects: target => !lineRules.includes(target) },
    { from: [vegetation], rule: '植被插件独立装配，不反向依赖主插件、正式场景、资产与空间、验证、环境、预设管理与图像调整。',
      rejects: target => /^(src|web)\/(index|formal-scene|management|scene-verification|scene-stage)[^/]*\.[jt]sx?$/.test(target) ||
        target.startsWith('src/management/') ||
        [environment, 'src/environment-preset-admin.ts', imageAdjustments].includes(target) },
    { from: [main, formal, assets, verification, environment, imageAdjustments],
      rule: '植被实现只由植被入口装配，其它插件经植被契约与渲染描述协作。',
      rejects: target => vegetationPrivate.includes(target) },
    { from: modules.filter(module => domainPattern.test(module)), rule: '管理页各领域不引用其它领域的内部实现，共用能力放入 frontend/src/shared。',
      rejects: (target, from) => domainPattern.test(target) && domainPattern.exec(target)[1] !== domainPattern.exec(from)?.[1] &&
        !crossDomainLegacy.includes(from + ' → ' + target) },
    // 只报直接导入方：间接违规必然经由某个直接导入，逐条传递展开反而淹没要改的那一行。
    { from: modules.filter(module => !module.startsWith(renderer + '/') && !whiteBox.includes(module)), rule: rendererRule, direct: true,
      rejects: target => target.startsWith(renderer + '/') && !rendererPublic.includes(target) },
    { from: rendererEntries, rule: '渲染包独立成包，入口的导入链不回依赖主仓源码。',
      rejects: target => /^(src|web|frontend|test|scripts)\//.test(target) },
  ]
}

// 等价于 TypeScript 的相对解析：补全扩展名、把 .js 说明符对应到同名 .ts，并回退到目录 index。
function resolveFile(base) {
  const stem = base.replace(/\.[cm]?jsx?$/, '')
  const files = extensions.map(extension => stem + extension)
  return [base, ...files, ...extensions.map(extension => join(stem, 'index' + extension))]
    .find(path => statSync(path, { throwIfNoEntry: false })?.isFile())
}

function moduleId(root, from, specifier) {
  if (specifier === 'dsh-tunnel-view/formal-scene') return formal
  if (specifier === 'dsh-tunnel-view/assets') return assets
  if (specifier === 'dsh-tunnel-view/scene-assets-contract') return 'src/scene-assets-contract.ts'
  if (specifier === 'dsh-tunnel-view/scene-verification') return verification
  if (specifier === 'dsh-tunnel-view/environment') return environment
  if (specifier === 'dsh-tunnel-view/image-adjustments') return imageAdjustments
  if (specifier === 'dsh-tunnel-view/environment-contract') return 'src/scene-environment-contract.ts'
  if (specifier === 'dsh-tunnel-view/vegetation') return vegetation
  if (specifier === 'dsh-tunnel-view/vegetation-contract') return 'src/vegetation-contract.ts'
  if (specifier === 'dsh-tunnel-view') return main
  const alias = from.startsWith('frontend/src/') &&
    Object.keys(aliases).find(prefix => specifier === prefix || specifier.startsWith(prefix + '/'))
  if (!alias && !specifier.startsWith('.')) return specifier
  const base = alias ? join(root, aliases[alias], specifier.slice(alias.length + 1)) : resolve(root, posix.dirname(from), specifier)
  const target = resolveFile(base)
  if (target) return relative(root, target).split('\\').join('/')
  const missing = posix.join(posix.dirname(from), specifier)
  return missing.startsWith('src/') ? missing.replace(/\.js$/, '.ts') : missing
}

export function checkArchitecture(root) {
  const files = sourceDirs.map(dir => join(root, dir)).filter(existsSync)
    .flatMap(dir => readdirSync(dir, { recursive: true, withFileTypes: true }))
    .filter(entry => entry.isFile() && !/\.d\.ts$/.test(entry.name) && /\.(?:[cm]?[jt]sx?)$/.test(entry.name))
    .map(entry => relative(root, join(entry.parentPath, entry.name)).split('\\').join('/'))
    .filter(module => !/[\\/](?:node_modules|dist)\//.test(module))
  const sources = new Map(files.map(module => [module, readFileSync(join(root, module), 'utf8')]))
  const dependencies = new Map([...sources].map(([module, code]) => [module,
    ts.preProcessFile(code, true, true).importedFiles.map(item => ({
      target: moduleId(root, module, item.fileName), line: code.slice(0, item.pos).split('\n').length,
    }))]))
  const modules = [...dependencies.keys()]
  const violations = []
  for (const { from, rule, rejects, direct } of boundaries(modules)) {
    for (const start of from) {
      const visited = new Set([start])
      const queue = [{ chain: [start], line: 0 }]
      for (const { chain, line } of queue) {
        for (const edge of dependencies.get(chain.at(-1)) ?? []) {
          if (visited.has(edge.target)) continue
          visited.add(edge.target)
          const next = { chain: [...chain, edge.target], line: line || edge.line }
          if (rejects(edge.target, chain.at(-1))) violations.push({ ...next, rule })
          else if (!direct) queue.push(next)
        }
      }
    }
  }
  // 私有源码路径还会出现在构建入参和 URL 拼接里，导入图看不到，按源码文本再查一遍。
  const privateSource = new RegExp(renderer.slice('packages/'.length) + '/src(?![\\w-])', 'g')
  const reported = new Set(violations.map(({ chain, line, rule }) => chain[0] + line + rule))
  for (const [module, code] of sources) {
    if (module.startsWith(renderer + '/') || whiteBox.includes(module)) continue
    for (const match of code.matchAll(privateSource)) {
      const line = code.slice(0, match.index).split('\n').length
      if (reported.has(module + line + rendererRule)) continue
      reported.add(module + line + rendererRule)
      const end = code.indexOf('\n', match.index)
      const text = code.slice(code.lastIndexOf('\n', match.index) + 1, end < 0 ? undefined : end).trim()
      violations.push({ chain: [module, text], line, rule: rendererRule })
    }
  }
  return { modules: modules.length, violations }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const { modules, violations } = checkArchitecture(root)
  for (const { chain: [from, ...path], line, rule } of violations) {
    console.error(`${from}:${line} → ${path.join(' → ')}\n  ${rule}`)
  }
  if (violations.length) process.exitCode = 1
  else console.log(`架构检查通过，已检查 ${modules} 个源码模块。`)
}
