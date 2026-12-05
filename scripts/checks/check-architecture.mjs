import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, posix, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const main = 'src/index.ts'
const legacyBundle = 'src/legacy-bundle-plugin.ts'
const formal = 'src/formal-scene-plugin.ts'
const assets = 'src/management-plugin.ts'
const verification = 'src/scene-verification-plugin.ts'
const environment = 'src/scene-environment-plugin.ts'
const imageAdjustments = 'src/image-adjustments-plugin.ts'
const viewportInteraction = 'src/viewport-interaction-plugin.ts'
const terrain = 'src/terrain-plugin.ts'
const terrainPrivate = [terrain, 'src/terrain-store.ts', 'src/terrain-storage.ts', 'src/terrain-detail-diagrams.ts']
const vegetation = 'src/vegetation-plugin.ts'
const pluginManager = 'src/plugin-manager-plugin.ts'
const storageProfiles = 'src/storage-profiles-plugin.ts'
const storageProfilesPrivate = [storageProfiles, 'src/storage-profiles-store.ts', 'src/storage-profiles-engine.ts', 'src/storage-profiles-reloader.ts']
const dictionaries = 'src/dictionaries-plugin.ts'
const vegetationPrivate = [vegetation, 'src/vegetation-store.ts', 'src/vegetation-tables.ts', 'src/vegetation-management.ts', 'src/vegetation-admin-pages.ts']
const viewportInteractionPrivate = [viewportInteraction, 'src/viewport-interaction-store.ts', 'src/viewport-interaction-detail-diagrams.ts']
const lineRules = ['physical-points','device-binding-rules','device-state-rules', 'chainage', 'linear-span', 'linear-span-input', 'mileage', 'reference-point'].map(name => 'src/' + name + '.ts')

// 五层单向依赖白名单（L0 纯领域 -> L1 契约 -> L2 壳层/基础设施 -> L3 各独立插件 -> L4 组合入口）。
// 新增 src/ 模块必须在下表登记所属层级，未登记即报错（默认拒绝）。
const srcLayers = new Map([
  ...lineRules.map(m => [m, 'L0']),
  ...['business-detail-contract', 'device-runtime-contract', 'data-sources-contract','domain-error','scene-types', 'line-snapshots-contract', 'scene-assets-contract', 'engineering-objects-contract', 'dsh-dialogue-contract',
    'scene-environment-contract', 'formal-scene-contract', 'container-config-contract', 'slot-contributor-contract', 'image-adjustments-contract', 'vegetation-contract', 'workspace-shell-contract',
    'dialogue-workbench-contract', 'dialogue-workbench-rules', 'dictionaries-contract', 'plugin-detail-contract',
    'viewport-interaction-contract', 'viewport-interaction-rules', 'terrain-contract', 'terrain-rules', 'storage-profiles-contract', 'storage-profiles-rules', 'plugin-detail-diagram', 'plugin-detail-diagram-specs']
    .map(name => ['src/' + name + '.ts', 'L1']),
  ...['device-table-schema', 'revision-table', 'device-plugin-support', 'business-detail-registry', 'web-resource', 'workspace-shell', 'admin-pages', 'scene-config-write', 'scene-baseline', 'scene-environment-audio',
    'scene-environment-bindings', 'scene-stage-catalog', 'formal-scene-directory', 'vegetation-renderer',
    'dialogue-capability-registry', 'plugin-detail-registry', 'container-config-registry', 'slot-contributor-registry', 'plugin-storage', 'plugin-instance-store', 'plugin-instance-management', 'glb-inspect', 'glb-delivery', 'storage-settings']
    .map(name => ['src/' + name + '.ts', 'L2']),
  ...['line-snapshot', 'linear-span-query', 'mileage-config-store', 'mileage-config-http'].map(name => ['src/' + name + '.ts', 'L3:line']),
  ...['device-linkage-plugin','device-linkage/store','device-linkage/runtime','device-linkage/commands','device-linkage/scene/plan','device-linkage/stream'].map(name => ['src/' + name + '.ts', 'L3:deviceLinkage']),
  ...['device-simulator-plugin','device-simulator-engine','device-simulator-definitions'].map(name => ['src/' + name + '.ts', 'L3:deviceSimulator']),
  ...['data-sources-plugin','data-sources/store'].map(name => ['src/' + name + '.ts', 'L3:dataSources']),
  ['src/device-gateway-plugin.ts', 'L3:deviceGateway'],
  [assets, 'L3:assets'],
  ...[environment, 'src/environment-store.ts', 'src/environment-preset-admin.ts'].map(m => [m, 'L3:environment']),
  ...[formal, 'src/formal-scene.ts', 'src/formal-scene-store.ts', 'src/scene-space-bindings.ts', 'src/assembly-target.ts',
    'src/formal-scene-tools.ts', 'src/formal-viewport-clients.ts', 'src/formal-dialogue-capabilities.ts'].map(m => [m, 'L3:formal']),
  ...[verification, 'src/scene-verification.ts', 'src/scene-stage.ts', 'src/scene-presets.ts'].map(m => [m, 'L3:verification']),
  ...[vegetation, 'src/vegetation-store.ts', 'src/vegetation-tables.ts', 'src/vegetation-management.ts', 'src/vegetation-admin-pages.ts', 'src/vegetation-vocabulary.ts']
    .map(m => [m, 'L3:vegetation']),
  [imageAdjustments, 'L3:imageAdjustments'],
  ['src/image-adjustments-store.ts', 'L3:imageAdjustments'],
  ...viewportInteractionPrivate.map(m => [m, 'L3:viewportInteraction']),
  ...terrainPrivate.map(m => [m, 'L3:terrain']),
  ...['src/dialogue-workbench-plugin.ts', 'src/dialogue-workbench.ts', 'src/dialogue-workbench-store.ts']
    .map(m => [m, 'L3:workbench']),
  ...[pluginManager, 'src/plugin-manager-catalog.ts', 'src/plugin-manager-runtime.ts']
    .map(m => [m, 'L3:pluginManager']),
  ...storageProfilesPrivate.map(m => [m, 'L3:storageProfiles']),
  ...[dictionaries, 'src/dictionaries-store.ts'].map(m => [m, 'L3:dictionaries']),
  [main, 'L4'],
  [legacyBundle, 'L4'],
])

function layerOf(module) {
  if (module.startsWith('src/management/')) return 'L3:assets'
  return srcLayers.get(module) ?? null
}

function layerAllows(fromLayer, targetLayer) {
  if (fromLayer === 'L0') return targetLayer === 'L0'
  if (fromLayer === 'L1') return targetLayer === 'L0' || targetLayer === 'L1'
  if (fromLayer === 'L2') return targetLayer === 'L0' || targetLayer === 'L1' || targetLayer === 'L2'
  if (fromLayer.startsWith('L3:')) {
    return targetLayer === 'L0' || targetLayer === 'L1' || targetLayer === 'L2' || targetLayer === fromLayer
  }
  if (fromLayer === 'L4') return true
  return false
}

const layerRule = '五层单向依赖约束（默认拒绝）：仅允许上层依赖下层，同层 L3 插件禁止横向互引，下层禁止回引 L4 组合入口。'
const unclassifiedRule = '新增 src/ 模块必须在 scripts/checks/check-architecture.mjs 的五层架构表（L0～L4）登记所属层级。'
const renderer = 'packages/dsh-seedthree-renderer'
const rendererEntries = ['index', 'plugin', 'contract', 'browser'].map(name => renderer + '/src/' + name + '.ts')
const rendererPublic = ['dist/index.js', 'dist/contract.js', 'dist/public/renderer.js'].map(path => renderer + '/' + path)
const rendererRule = '主仓只经公开包导出或 dist/public/renderer.js 产物使用渲染包，不引用其私有源码。'
const domainPattern = /^frontend\/src\/admin\/domains\/([^/]+)\//
// 白盒取证脚本按名称放行对渲染包私有源码的引用；新增条目须写明不能迁入渲染包的原因。
const whiteBox = ['scripts/diagnostics/diagnose-vegetation-bridge.mjs']
const sourceDirs = ['src', 'web', 'frontend', 'test', 'scripts', renderer + '/src', 'e2e']
// e2e 是黑盒回归：只经 Node 内置模块、Playwright、e2e 内模块与两个包的公开导出协作，读取 tarball 与公开资源靠路径字符串，不靠导入。
const e2eRule = 'e2e 只导入 Node 内置模块、playwright、e2e 内模块与两个包的公开导出，不穿透到主包或渲染包的源码。'
const publicExports = ['playwright', 'playwright/test', 'dsh-tunnel-view', 'dsh-seedthree-renderer', 'dsh-seedthree-renderer/contract',
  ...['data-sources','data-sources-contract','device-linkage', 'device-gateway', 'device-simulator', 'business-detail-contract', 'device-runtime-contract', 'legacy-bundle', 'formal-scene', 'formal-scene-contract', 'container-config-contract', 'slot-contributor-contract', 'workspace-shell-contract', 'assets', 'scene-assets-contract',
    'engineering-objects-contract', 'scene-verification', 'environment', 'environment-contract', 'image-adjustments', 'image-adjustments-contract',
    'vegetation', 'vegetation-contract', 'dialogue-workbench', 'dialogue-workbench-contract', 'plugin-manager',
    'dictionaries', 'dictionaries-contract', 'plugin-detail-contract', 'viewport-interaction', 'viewport-interaction-contract', 'terrain', 'terrain-contract', 'storage-profiles', 'storage-profiles-contract']
    .map(name => 'dsh-tunnel-view/' + name)]
const extensions = ['.ts', '.tsx', '.js', '.jsx']
const aliases = { '@shared': 'frontend/src/shared', '@admin': 'frontend/src/admin', legacy: 'frontend/src/admin/domains/seedthree' }

const seedthreeImplementation = target => /(^|\/)(dsh-seedthree-renderer|seedthree)(\/|$)/.test(target)

function boundaries(modules) {
  return [
    { from: [main, legacyBundle], rule: '插件管理由 Profile 独立装配，组合入口不依赖管理实现。',
      rejects: target => layerOf(target) === 'L3:pluginManager' },
    { from: modules.filter(module => /^(src|web|frontend)\//.test(module) && !storageProfilesPrivate.includes(module)),
      rule: '数据源管理插件独立装配，其他模块只使用公开契约与 L2 统一存储设施。', direct: true,
      rejects: target => storageProfilesPrivate.includes(target) },
    { from: storageProfilesPrivate, rule: '数据源管理插件只经下层契约与设施工作，不依赖其他业务插件实现。',
      rejects: target => /^(web|frontend)\//.test(target) || layerOf(target) === 'L4' ||
        (layerOf(target)?.startsWith('L3:') && !storageProfilesPrivate.includes(target)) },
    { from: ['src/storage-profiles-rules.ts'], rule: '数据源纯规则只依赖领域错误与数据源契约。', direct: true,
      rejects: target => !['src/domain-error.ts', 'src/storage-profiles-contract.ts'].includes(target) },
    { from: [main, formal], rule: '大屏通过只读服务发现图像调整插件。',
      rejects: target => target === imageAdjustments },
    { from: [imageAdjustments], rule: '图像调整插件独立提供设置和管理页面。',
      rejects: target => [main, formal, assets, verification, environment, 'src/formal-scene.ts'].includes(target) },
    { from: modules.filter(module => /^(src|web|frontend)\//.test(module) && !terrainPrivate.includes(module)),
      rule: '地形插件独立装配，宿主和其他领域只使用地形公开契约。', direct: true,
      rejects: target => terrainPrivate.includes(target) },
    { from: terrainPrivate, rule: '地形插件只经下层契约和基础设施访问其他服务。',
      rejects: target => /^(web|frontend)\//.test(target) || layerOf(target) === 'L4' ||
        (layerOf(target)?.startsWith('L3:') && !terrainPrivate.includes(target)) },
    { from: modules.filter(module => /^(src|web|frontend)\//.test(module) && !module.startsWith('web/terrain/')),
      rule: '独立地形面板和视口扩展通过受保护模块 URL 加载。', direct: true,
      rejects: target => target.startsWith('web/terrain/') },
    { from: modules.filter(module => module.startsWith('web/terrain/')),
      rule: '地形浏览器模块只复用本域资源与纯规则。', direct: true,
      rejects: target => !target.startsWith('web/terrain/') && !['src/terrain-rules.ts', 'src/terrain-contract.ts', 'three'].includes(target) },
    { from: ['src/terrain-rules.ts'], rule: '地形纯规则只依赖领域错误和地形契约。', direct: true,
      rejects: target => !['src/domain-error.ts', 'src/terrain-contract.ts'].includes(target) },
    { from: modules.filter(module => /^(src|web|frontend)\//.test(module) && !viewportInteractionPrivate.includes(module)),
      rule: '视口交互插件由 Profile 或插件管理独立装配，其他模块只使用公开契约与纯规则。', direct: true,
      rejects: target => viewportInteractionPrivate.includes(target) },
    { from: viewportInteractionPrivate, rule: '视口交互插件通过下层契约读取正式容器和资产，不依赖其它插件或浏览器实现。',
      rejects: target => /^(web|frontend)\//.test(target) || layerOf(target) === 'L4' ||
        (layerOf(target)?.startsWith('L3:') && !viewportInteractionPrivate.includes(target)) },
    { from: ['src/viewport-interaction-rules.ts'], rule: '视口交互纯规则只依赖领域错误和视口交互契约。', direct: true,
      rejects: target => !['src/domain-error.ts', 'src/viewport-interaction-contract.ts'].includes(target) },
    { from: [main, formal, 'web/scene-viewport.js'], rule: '宿主通过服务发现渲染器，构建时独立于森林实现。',
      rejects: seedthreeImplementation },
    { from: ['web/viewport-core.js', 'web/verification-viewport.js'],
      rule: '视口内核与单模型验证入口只含通用视口能力，不得依赖正式场景实现、图像后处理、视口交互插件或森林实现。',
      rejects: target => /formal-|scene-image-adjustments\.|gltf-primitive-identity\.|viewport-interaction[.-]|viewport-extension\./.test(target) || seedthreeImplementation(target) },
    { from: [main], rule: '主插件通过环境服务契约取数，避免引用环境插件实现。',
      rejects: target => target === environment },
    { from: [environment], rule: '环境插件独立装配，避免依赖主插件与资产存储。',
      rejects: target => /^src\/(index\.ts|admin-pages\.ts|formal-scene\.ts|scene-(stage|verification)\.ts|linear-span-query\.ts|management\/)/.test(target) },
    { from: [verification], rule: '验证插件独立装配，通过共享资源和契约协作。',
      rejects: target => /^src\/(index\.ts|formal-scene\.ts|environment-preset-admin\.ts|scene-environment-plugin\.ts|management\/)/.test(target) },
    { from: ['src/formal-scene.ts', 'src/environment-preset-admin.ts'], rule: '正式场景和预设管理通过目录契约读取验证信息。',
      rejects: target => target === verification || target === 'src/scene-stage.ts' || target === 'src/scene-verification.ts' },
    { from: [formal], rule: '正式场景只读取资产与空间的公开契约。',
      rejects: target => [main, assets, verification, environment, 'src/scene-stage.ts', 'src/scene-verification.ts',
        'src/environment-preset-admin.ts'].includes(target) || target.startsWith('src/management/') },
    { from: [assets], rule: '资产与空间可独立装配，不依赖正式场景或验证实现。',
      rejects: target => [main, formal, verification, 'src/formal-scene.ts', 'src/scene-verification.ts', 'src/scene-stage.ts'].includes(target) },
    { from: [dictionaries, 'src/dictionaries-store.ts'], rule: '数据字典插件独立装配，不依赖资产、正式场景与其它插件实现。',
      rejects: target => [main, assets, formal, verification, environment, imageAdjustments, vegetation].includes(target) ||
        target.startsWith('src/management/') },
    { from: lineRules, rule: '线路领域规则接收显式输入，文件、存储与宿主调用由外层处理。',
      rejects: target => !lineRules.includes(target) },
    { from: [vegetation], rule: '植被插件独立装配，不反向依赖主插件、正式场景、资产与空间、验证、环境、预设管理与图像调整。',
      rejects: target => target !== 'src/formal-scene-contract.ts' && /^(src|web)\/(index|formal-scene|management|scene-verification|scene-stage)[^/]*\.[jt]sx?$/.test(target) ||
        target.startsWith('src/management/') ||
        [environment, 'src/environment-preset-admin.ts', imageAdjustments].includes(target) },
    { from: [main, formal, assets, verification, environment, imageAdjustments],
      rule: '植被实现只由植被入口装配，其它插件经植被契约与渲染描述协作。',
      rejects: target => vegetationPrivate.includes(target) },
    { from: modules.filter(module => /^frontend\/src\/admin\/domains\/(data-sources|device-simulator)\//.test(module)),
      rule: '物理设备工作台只经数据源和模拟器接口工作，不引用业务绑定、实例或动画实现。',
      rejects: target => /^src\/(device-linkage|device-runtime|engineering-objects|formal-scene)/.test(target) },
    { from: modules.filter(module => module.startsWith('frontend/src/admin/domains/assembly-management/')),
      rule: '装配详情只消费中性业务贡献契约，不得引用设备实现或设备契约。',
      rejects: target => /^src\/device-/.test(target) || target.startsWith('web/device-') },
    { from: modules.filter(module => domainPattern.test(module)), rule: '管理页各领域不引用其它领域的内部实现，共用能力放入 frontend/src/shared。',
      rejects: (target, from) => domainPattern.test(target) && domainPattern.exec(target)[1] !== domainPattern.exec(from)?.[1] },
    { from: modules.filter(module => module.startsWith('e2e/')), rule: e2eRule, direct: true,
      // 公开导出按原始说明符放行：解析后的目标就是 src/ 里的源码模块，按目标判断会与穿透导入混在一起。
      rejects: (target, from, specifier) => !specifier.startsWith('node:') && !publicExports.includes(specifier) && !target.startsWith('e2e/') },
    // 只报直接导入方：间接违规必然经由某个直接导入，逐条传递展开反而淹没要改的那一行。
    // e2e 已由上一条按更严的口径覆盖，这里不再重复报告。
    { from: modules.filter(module => !module.startsWith(renderer + '/') && !module.startsWith('e2e/') && !whiteBox.includes(module)),
      rule: rendererRule, direct: true,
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
  if (specifier === 'dsh-tunnel-view/legacy-bundle') return legacyBundle
  if (specifier === 'dsh-tunnel-view/formal-scene') return formal
  if (specifier === 'dsh-tunnel-view/formal-scene-contract') return 'src/formal-scene-contract.ts'
  if (specifier === 'dsh-tunnel-view/slot-contributor-contract') return 'src/slot-contributor-contract.ts'
  if (specifier === 'dsh-tunnel-view/container-config-contract') return 'src/container-config-contract.ts'
  if (specifier === 'dsh-tunnel-view/workspace-shell-contract') return 'src/workspace-shell-contract.ts'
  if (specifier === 'dsh-tunnel-view/assets') return assets
  if (specifier === 'dsh-tunnel-view/scene-assets-contract') return 'src/scene-assets-contract.ts'
  if (specifier === 'dsh-tunnel-view/data-sources') return 'src/data-sources-plugin.ts'
  if (specifier === 'dsh-tunnel-view/data-sources-contract') return 'src/data-sources-contract.ts'
  if (specifier === 'dsh-tunnel-view/device-linkage') return 'src/device-linkage-plugin.ts'
  if (specifier === 'dsh-tunnel-view/device-simulator') return 'src/device-simulator-plugin.ts'
  if (specifier === 'dsh-tunnel-view/device-gateway') return 'src/device-gateway-plugin.ts'
  if (specifier === 'dsh-tunnel-view/business-detail-contract') return 'src/business-detail-contract.ts'
  if (specifier === 'dsh-tunnel-view/device-runtime-contract') return 'src/device-runtime-contract.ts'
  if (specifier === 'dsh-tunnel-view/engineering-objects-contract') return 'src/engineering-objects-contract.ts'
  if (specifier === 'dsh-tunnel-view/scene-verification') return verification
  if (specifier === 'dsh-tunnel-view/environment') return environment
  if (specifier === 'dsh-tunnel-view/image-adjustments') return imageAdjustments
  if (specifier === 'dsh-tunnel-view/image-adjustments-contract') return 'src/image-adjustments-contract.ts'
  if (specifier === 'dsh-tunnel-view/terrain') return terrain
  if (specifier === 'dsh-tunnel-view/terrain-contract') return 'src/terrain-contract.ts'
  if (specifier === 'dsh-tunnel-view/storage-profiles') return storageProfiles
  if (specifier === 'dsh-tunnel-view/storage-profiles-contract') return 'src/storage-profiles-contract.ts'
  if (specifier === 'dsh-tunnel-view/viewport-interaction') return viewportInteraction
  if (specifier === 'dsh-tunnel-view/viewport-interaction-contract') return 'src/viewport-interaction-contract.ts'
  if (specifier === 'dsh-tunnel-view/environment-contract') return 'src/scene-environment-contract.ts'
  if (specifier === 'dsh-tunnel-view/vegetation') return vegetation
  if (specifier === 'dsh-tunnel-view/vegetation-contract') return 'src/vegetation-contract.ts'
  if (specifier === 'dsh-tunnel-view/dialogue-workbench') return 'src/dialogue-workbench-plugin.ts'
  if (specifier === 'dsh-tunnel-view/dialogue-workbench-contract') return 'src/dialogue-workbench-contract.ts'
  if (specifier === 'dsh-tunnel-view/plugin-manager') return pluginManager
  if (specifier === 'dsh-tunnel-view/plugin-detail-contract') return 'src/plugin-detail-contract.ts'
  if (specifier === 'dsh-tunnel-view/dictionaries') return dictionaries
  if (specifier === 'dsh-tunnel-view/dictionaries-contract') return 'src/dictionaries-contract.ts'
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

// 插件目录是插件管理页的单一事实源：包导出、入口源码和架构登记任何一处改了而目录没跟上，都在这里报出。
const catalogFile = 'src/plugin-manager-catalog.ts'
export const catalogRule = '插件目录单一事实源（默认拒绝）：目录条目与两个包导出的插件入口、入口的 name 与 inject、架构登记逐项一致。'
const unknown = Symbol('无法静态读取')

/** 只读语法树取值，不执行被检查的源码：字符串、布尔、数组与对象字面量，以及它们引用的字符串常量。 */
function sourceReader(root) {
  const parsed = new Map()
  const unwrap = node => node && (ts.isAsExpression(node) || ts.isParenthesizedExpression(node) || ts.isSatisfiesExpression(node))
    ? unwrap(node.expression) : node
  /** 一个模块顶层的变量、导入与重导出关系。 */
  const bindings = file => {
    if (!parsed.has(file)) {
      const info = { locals: new Map(), exported: new Set(), imports: new Map(), reexports: new Map(), stars: [] }
      for (const node of ts.createSourceFile(file, readFileSync(join(root, file), 'utf8'), ts.ScriptTarget.Latest, true).statements) {
        if (ts.isImportDeclaration(node) && node.importClause) {
          const { name, namedBindings } = node.importClause
          const from = { file: moduleId(root, file, node.moduleSpecifier.text) }
          if (name) info.imports.set(name.text, { ...from, exported: 'default' })
          for (const item of namedBindings && ts.isNamedImports(namedBindings) ? namedBindings.elements : []) {
            info.imports.set(item.name.text, { ...from, exported: (item.propertyName ?? item.name).text })
          }
        } else if (ts.isVariableStatement(node)) {
          const exported = node.modifiers?.some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword)
          for (const { name, initializer } of node.declarationList.declarations) if (ts.isIdentifier(name)) {
            info.locals.set(name.text, initializer)
            if (exported) info.exported.add(name.text)
          }
        } else if (ts.isExportDeclaration(node) && node.exportClause && ts.isNamedExports(node.exportClause)) {
          const from = node.moduleSpecifier ? moduleId(root, file, node.moduleSpecifier.text) : file
          for (const item of node.exportClause.elements) {
            info.reexports.set(item.name.text, { file: from, exported: (item.propertyName ?? item.name).text })
          }
        } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
          info.stars.push(moduleId(root, file, node.moduleSpecifier.text))
        }
      }
      parsed.set(file, info)
    }
    return parsed.get(file)
  }
  /** 名字对应的初始化表达式所在的模块，沿导入与重导出查找；exportedOnly 只认模块对外导出的常量。 */
  const binding = (file, name, { seen = new Set(), exportedOnly = false } = {}) => {
    const key = file + '#' + name
    if (seen.has(key) || !existsSync(join(root, file))) return {}
    seen.add(key)
    try {
      const info = bindings(file)
      if (info.locals.has(name) && (!exportedOnly || info.exported.has(name))) return { file, node: info.locals.get(name) }
      const origin = info.imports.get(name) ?? info.reexports.get(name)
      const found = origin ? binding(origin.file, origin.exported, { seen }) : {}
      return found.node ? found : info.stars.map(star => binding(star, name, { seen })).find(candidate => candidate.node) ?? {}
    } finally {
      seen.delete(key)
    }
  }
  /** 常量标识符解析到它引用的字符串，如 sceneAssetsService → 'tunnelSceneAssets'；其它表达式返回 unknown。 */
  const literal = (file, expression, seen = new Set()) => {
    const node = unwrap(expression)
    if (!node) return unknown
    if (ts.isStringLiteral(node)) return node.text
    if (ts.isArrayLiteralExpression(node)) {
      const values = node.elements.map(element => literal(file, element, seen))
      return values.includes(unknown) ? unknown : values
    }
    if (ts.isObjectLiteralExpression(node)) {
      const entries = node.properties.map(property => [property.name?.text,
        ts.isPropertyAssignment(property) ? literal(file, property.initializer, seen) : unknown])
      return entries.some(([key, value]) => key === undefined || value === unknown) ? unknown : Object.fromEntries(entries)
    }
    if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword) return node.kind === ts.SyntaxKind.TrueKeyword
    if (ts.isIdentifier(node)) {
      const { file: origin, node: initializer } = binding(file, node.text, { seen })
      return initializer ? literal(origin, initializer, seen) : unknown
    }
    return unknown
  }
  return { binding, literal }
}

function catalogViolations(root) {
  if (!existsSync(join(root, catalogFile))) return []
  const report = (line, detail, ...path) => ({ chain: [catalogFile, ...path], line, rule: `${catalogRule}（${detail}）` })
  const readJson = file => existsSync(join(root, file)) ? JSON.parse(readFileSync(join(root, file), 'utf8')) : undefined
  const packages = ['', renderer].map(dir => [dir, readJson(dir + '/package.json')]).filter(([, manifest]) => manifest)
  // 契约（主包 ./x-contract、渲染包 ./contract）与静态文件不是插件入口；入口产物按 dist ↔ src 对应源码。
  const exported = packages.flatMap(([dir, manifest]) => Object.entries(manifest.exports ?? {}).flatMap(([key, value]) => {
    const target = typeof value === 'string' ? value : value?.default
    if (typeof target !== 'string' || /^\.\/(?:[a-z0-9-]+-)?contract$/.test(key) || !/^\.\/dist\/.+\.js$/.test(target)) return []
    return [{ entry: manifest.name + key.slice(1), source: join(dir, target.replace(/^\.\/dist\//, 'src/').replace(/\.js$/, '.ts')), own: manifest }]
  }))
  const ast = ts.createSourceFile(catalogFile, readFileSync(join(root, catalogFile), 'utf8'), ts.ScriptTarget.Latest, true)
  const lineOf = node => ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1
  const declaration = ast.statements.filter(ts.isVariableStatement).flatMap(statement => statement.declarationList.declarations)
    .find(({ name }) => ts.isIdentifier(name) && name.text === 'pluginDirectory')
  const elements = declaration && ts.isArrayLiteralExpression(declaration.initializer) ? declaration.initializer.elements : []
  if (!elements.length) return [report(declaration ? lineOf(declaration) : 1, '找不到 pluginDirectory 数组字面量', 'pluginDirectory')]
  const { binding, literal } = sourceReader(root)
  const catalog = elements.map(element => {
    const value = literal(catalogFile, element)
    return value === unknown ? { line: lineOf(element), invalid: true } : { line: lineOf(element), ...value }
  })
  const violations = catalog.filter(plugin => plugin.invalid).map(plugin => report(plugin.line, '条目不是可静态读取的对象字面量'))
  const plugins = catalog.filter(plugin => !plugin.invalid)
  // 入口完整性：两个包导出的插件入口都要登记，登记的也必须真实导出。
  for (const { entry } of exported) if (!plugins.some(plugin => plugin.entry === entry)) {
    violations.push(report(lineOf(declaration), `未登记入口 ${entry}`, entry))
  }
  const rootPackage = packages[0]?.[1]
  for (const plugin of plugins) {
    const { line, entry } = plugin
    const origin = exported.find(item => item.entry === entry)
    if (!origin) {
      violations.push(report(line, `登记了未导出的插件入口 ${entry}`, entry))
      continue
    }
    const { source } = origin
    if (!existsSync(join(root, source))) {
      violations.push(report(line, `入口 ${entry} 对应的源码 ${source} 不存在`, entry))
      continue
    }
    const read = name => {
      const { file, node } = binding(source, name, { exportedOnly: true })
      return node ? literal(file, node) : undefined
    }
    const name = read('name'), inject = read('inject') ?? []
    if (typeof name !== 'string') violations.push(report(line, `入口 ${source} 未导出字符串常量 name`, entry))
    else if (name !== plugin.runtimeName) {
      violations.push(report(line, `${entry} 的 runtimeName「${plugin.runtimeName}」与入口 ${source} 的 name「${name}」不一致`, entry))
    }
    if (!Array.isArray(inject)) violations.push(report(line, `入口 ${source} 的 inject 不是可静态读取的字符串数组`, entry))
    else if (JSON.stringify(inject) !== JSON.stringify(plugin.required)) {
      violations.push(report(line, `${entry} 的 required ${JSON.stringify(plugin.required)} 与入口 ${source} 的 inject ${JSON.stringify(inject)} 不一致`, entry))
    }
    // 架构登记：主包入口须进五层架构表、公开导出与 moduleId 映射，渲染包入口须进入口清单。
    if (origin.own !== rootPackage) {
      if (!rendererEntries.includes(source)) violations.push(report(line, `渲染包入口源码 ${source} 未在 rendererEntries 登记`, entry))
      continue
    }
    const mapped = moduleId(root, 'package.json', entry)
    if (!layerOf(source)) violations.push(report(line, `入口源码 ${source} 未在五层架构表（L0～L4）登记所属层级`, entry))
    if (!publicExports.includes(entry)) violations.push(report(line, `插件入口 ${entry} 未在 publicExports 登记`, entry))
    if (mapped !== source) {
      violations.push(report(line, `moduleId 把 ${entry} 解析到 ${mapped}，与包导出对应的入口源码 ${source} 不一致`, entry))
    }
  }
  // 元数据自洽：标识唯一，互斥关系指向目录中的另一个插件且双向对称。
  for (const [field, label] of [['id', 'id'], ['entry', 'entry'], ['runtimeName', 'runtimeName']]) {
    const seen = new Set()
    for (const plugin of plugins) {
      if (seen.has(plugin[field])) violations.push(report(plugin.line, `${label}「${plugin[field]}」重复`, plugin[field]))
      seen.add(plugin[field])
    }
  }
  for (const plugin of plugins.filter(item => item.exclusiveWith)) {
    const counterpart = plugins.find(other => other !== plugin && other.id === plugin.exclusiveWith)
    if (!counterpart) violations.push(report(plugin.line, `exclusiveWith「${plugin.exclusiveWith}」不是目录中的其它插件`, plugin.id))
    else if (counterpart.exclusiveWith !== plugin.id) {
      violations.push(report(plugin.line, `exclusiveWith 未双向对称：${plugin.id} 指向 ${counterpart.id}，对方为「${counterpart.exclusiveWith}」`, plugin.id))
    }
  }
  return violations
}

export function checkArchitecture(root, { strictLayers = false } = {}) {
  const files = sourceDirs.map(dir => join(root, dir)).filter(existsSync)
    .flatMap(dir => readdirSync(dir, { recursive: true, withFileTypes: true }))
    .filter(entry => entry.isFile() && !/\.d\.ts$/.test(entry.name) && /\.(?:[cm]?[jt]sx?)$/.test(entry.name))
    .map(entry => relative(root, join(entry.parentPath, entry.name)).split('\\').join('/'))
    .filter(module => !/[\\/](?:node_modules|dist)\//.test(module) && !module.startsWith('e2e/artifacts/'))
  const filesSet = new Set(files)
  const sources = new Map(files.map(module => [module, readFileSync(join(root, module), 'utf8')]))
  const dependencies = new Map([...sources].map(([module, code]) => [module,
    ts.preProcessFile(code, true, true).importedFiles.map(item => {
      const target = moduleId(root, module, item.fileName)
      // 包自引用既能解析到 src/ 源码，也能解析到 dist/ 产物；架构检查只看源码依赖。
      const source = target.startsWith('dsh-tunnel-view/') ? 'src/' + target.slice('dsh-tunnel-view/'.length) + '.ts' : target
      return { target: filesSet.has(source) ? source : target, line: code.slice(0, item.pos).split('\n').length,
        specifier: item.fileName }
    })]))
  const modules = [...dependencies.keys()]
  const violations = []
  // 五层默认拒绝白名单：逐边校验已登记的 src/ 模块，strictLayers 下未登记的 src/ 文件也直接报错。
  for (const module of modules) {
    if (!module.startsWith('src/')) continue
    const fromLayer = layerOf(module)
    if (!fromLayer) {
      if (strictLayers) violations.push({ chain: [module, '未登记层级'], line: 1, rule: unclassifiedRule })
      continue
    }
    for (const edge of dependencies.get(module) ?? []) {
      if (fromLayer === 'L1' && edge.target.startsWith('node:')) {
        violations.push({ chain: [module, edge.target], line: edge.line, rule: layerRule })
        continue
      }
      if (!edge.target.startsWith('src/')) continue
      const targetLayer = layerOf(edge.target)
      if (!targetLayer) {
        if (strictLayers) violations.push({ chain: [module, edge.target], line: edge.line, rule: unclassifiedRule })
        continue
      }
      if (!layerAllows(fromLayer, targetLayer)) {
        violations.push({ chain: [module, edge.target], line: edge.line, rule: `${layerRule}（${fromLayer} → ${targetLayer}）` })
      }
    }
  }
  for (const { from, rule, rejects, direct } of boundaries(modules)) {
    for (const start of from) {
      const visited = new Set([start])
      const queue = [{ chain: [start], line: 0 }]
      for (const { chain, line } of queue) {
        for (const edge of dependencies.get(chain.at(-1)) ?? []) {
          if (visited.has(edge.target)) continue
          visited.add(edge.target)
          const next = { chain: [...chain, edge.target], line: line || edge.line }
          if (rejects(edge.target, chain.at(-1), edge.specifier)) violations.push({ ...next, rule })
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
      // e2e 内的引用归入 e2e 规则，与导入图里的同一条合并。
      const rule = module.startsWith('e2e/') ? e2eRule : rendererRule
      if (reported.has(module + line + rule)) continue
      reported.add(module + line + rule)
      const end = code.indexOf('\n', match.index)
      const text = code.slice(code.lastIndexOf('\n', match.index) + 1, end < 0 ? undefined : end).trim()
      violations.push({ chain: [module, text], line, rule })
    }
  }
  violations.push(...catalogViolations(root))
  return { modules: modules.length, violations }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL('../..', import.meta.url))
  const { modules, violations } = checkArchitecture(root, { strictLayers: true })
  for (const { chain: [from, ...path], line, rule } of violations) {
    console.error(`${from}:${line} → ${path.join(' → ')}\n  ${rule}`)
  }
  if (violations.length) process.exitCode = 1
  else console.log(`架构检查通过，已检查 ${modules} 个源码模块。`)
}
