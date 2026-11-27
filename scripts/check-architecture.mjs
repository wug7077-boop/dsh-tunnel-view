import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, posix, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const main = 'src/index.ts'
const formal = 'src/formal-scene-plugin.ts'
const assets = 'src/management-plugin.ts'
const verification = 'src/scene-verification-plugin.ts'
const environment = 'src/scene-environment-plugin.ts'
const imageAdjustments = 'src/image-adjustments-plugin.ts'
const lineRules = ['chainage', 'linear-span', 'linear-span-input', 'mileage', 'reference-point'].map(name => 'src/' + name + '.ts')
const boundaries = [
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
]

function moduleId(from, specifier) {
  if (specifier === 'dsh-tunnel-view/formal-scene') return formal
  if (specifier === 'dsh-tunnel-view/assets') return assets
  if (specifier === 'dsh-tunnel-view/scene-assets-contract') return 'src/scene-assets-contract.ts'
  if (specifier === 'dsh-tunnel-view/scene-verification') return verification
  if (specifier === 'dsh-tunnel-view/environment') return environment
  if (specifier === 'dsh-tunnel-view/image-adjustments') return imageAdjustments
  if (specifier === 'dsh-tunnel-view/environment-contract') return 'src/scene-environment-contract.ts'
  if (specifier === 'dsh-tunnel-view') return main
  if (!specifier.startsWith('.')) return specifier
  const target = posix.join(posix.dirname(from), specifier)
  return target.startsWith('src/') ? target.replace(/\.js$/, '.ts') : target
}

export function checkArchitecture(root) {
  const files = ['src', 'web', 'frontend/src'].map(dir => join(root, dir)).filter(existsSync)
    .flatMap(dir => readdirSync(dir, { recursive: true, withFileTypes: true }))
    .filter(entry => entry.isFile() && /\.[jt]sx?$/.test(entry.name))
  const dependencies = new Map(files.map(entry => {
    const path = join(entry.parentPath, entry.name)
    const module = relative(root, path).split('\\').join('/')
    const code = readFileSync(path, 'utf8')
    const edges = ts.preProcessFile(code, true, true).importedFiles.map(item => ({
      target: moduleId(module, item.fileName), line: code.slice(0, item.pos).split('\n').length,
    }))
    return [module, edges]
  }))
  const violations = []
  for (const { from, rule, rejects } of boundaries) {
    for (const root of from) {
      const visited = new Set([root])
      const queue = [{ chain: [root], line: 0 }]
      for (const { chain, line } of queue) {
        for (const edge of dependencies.get(chain.at(-1)) ?? []) {
          if (visited.has(edge.target)) continue
          visited.add(edge.target)
          const next = { chain: [...chain, edge.target], line: line || edge.line }
          if (rejects(edge.target)) violations.push({ ...next, rule })
          else queue.push(next)
        }
      }
    }
  }
  return { modules: dependencies.size, violations }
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
