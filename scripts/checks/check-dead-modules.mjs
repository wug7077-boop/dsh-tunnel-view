import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import ts from 'typescript'

const { sys } = ts
const renderer = 'packages/dsh-seedthree-renderer'
// 扫描范围与各自类型检查配置（解析别名以该配置为准）。
const projects = [
  { scan: 'frontend', tsconfig: 'tsconfig.frontend.json' },
  { scan: renderer + '/src/frontend', tsconfig: renderer + '/tsconfig.frontend.json' },
]
// 入口与别名同 scripts/build/build-management.mjs、scripts/build/build-vegetation-admin.mjs、packages/dsh-seedthree-renderer/scripts/build.mjs。
const management = { '@shared': './frontend/src/shared', '@admin': './frontend/src/admin' }
const builds = [
  { entry: 'frontend/src/admin/domains/data-sources/entry.tsx', alias: management },
  { entry: 'frontend/src/admin/domains/device-simulator/entry.tsx', alias: management },
  { entry: 'frontend/src/admin/domains/device-linkage/entry.tsx', alias: management },
  { entry: 'frontend/src/admin/management.tsx', alias: management },
  { entry: 'frontend/src/admin/domains/environment-presets/editor.tsx', alias: management },
  { entry: 'frontend/src/admin/vegetation-editor.tsx',
    alias: { legacy: './frontend/src/admin/domains/seedthree', '@shared': './frontend/src/shared' } },
  { entry: renderer + '/src/browser.ts' },
]
// 不经构建入口、但直接导入源码的目录。e2e 通过公开入口验收实包，不参与产品源码的可达性判定。
const importers = ['test', 'scripts']
// 依赖图追不到而确需保留的文件及理由。动态拼接的导入路径无法静态追踪，这类在用文件也登记在此。
const allow = { 'frontend/src/typecheck.d.ts': '类型检查用的环境声明，由 tsconfig.frontend.json 的 include 加载' }
const source = /\.[cm]?[jt]sx?$/

function sourceFiles(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && source.test(entry.name))
    .map(entry => join(entry.parentPath, entry.name))
}

/** esbuild 的 metafile 只含运行时依赖：`import type` 与仅作类型使用的导入会被擦除，
 * 所以再沿 TypeScript 的导入图（按各项目 tsconfig 解析）继续追踪，结论才与 `check:types` 一致。 */
export async function checkDeadModules(root) {
  const path = file => relative(root, file).split('\\').join('/')
  const scanned = new Map(), options = []
  for (const { scan, tsconfig } of projects) {
    const config = join(root, tsconfig)
    const compiler = ts.parseJsonConfigFileContent(ts.readConfigFile(config, sys.readFile).config, sys, dirname(config)).options
    options.push(compiler)
    for (const file of sourceFiles(join(root, scan))) scanned.set(path(file), compiler)
  }
  const imports = (file, compiler) => ts.preProcessFile(readFileSync(file, 'utf8'), true, true).importedFiles
    .flatMap(({ fileName }) => {
      const target = ts.resolveModuleName(fileName, file, compiler, sys).resolvedModule
      const module = target && path(target.resolvedFileName)
      return module && scanned.has(module) ? [module] : []
    })
  const reached = new Set()
  for (const { entry, alias } of builds) {
    // outdir 仅为样式导入确定输出路径；write: false 不落盘。
    const { metafile } = await build({ absWorkingDir: root, entryPoints: [entry], alias, outdir: 'dist/web',
      bundle: true, write: false, metafile: true, logLevel: 'silent' })
    for (const input of Object.keys(metafile.inputs)) if (scanned.has(input)) reached.add(input)
  }
  // 引用方的别名按根项目配置解析。
  for (const dir of importers) for (const file of sourceFiles(join(root, dir))) {
    for (const module of imports(file, options[0])) reached.add(module)
  }
  // 边遍历边入集合，即自构建可达文件出发的广度优先遍历。
  for (const file of reached) {
    for (const module of imports(join(root, file), scanned.get(file))) reached.add(module)
  }
  const dead = [...scanned.keys()].filter(file => !reached.has(file) && !(file in allow))
  return { scanned: scanned.size, dead }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { scanned, dead } = await checkDeadModules(fileURLToPath(new URL('../..', import.meta.url)))
  for (const file of dead) {
    console.error(`${file}\n  未被任何构建入口、test/ 或 scripts/ 引用：删除，或接入入口；确需保留的在 scripts/checks/check-dead-modules.mjs 的 allow 登记理由。`)
  }
  if (dead.length) process.exitCode = 1
  else console.log(`孤儿模块检查通过，已扫描 ${scanned} 个源码文件。`)
}
