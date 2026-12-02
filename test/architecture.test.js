import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { catalogRule, checkArchitecture } from '../scripts/checks/check-architecture.mjs'

test('架构检查发现绕过环境契约和纯规则中的间接依赖', t => {
  const root = mkdtempSync(join(tmpdir(), 'tunnel-architecture-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [file, source] of Object.entries({
    '../web/scene-viewport.js': 'import "./adapter.js"',
    '../web/adapter.js': 'import "dsh-seedthree-renderer"',
    'index.ts': '\nimport "./scene-reader.js"',
    'scene-reader.ts': 'export { environmentService } from "dsh-tunnel-view/environment"',
    'scene-environment-plugin.ts': 'export { registrar } from "./env-helpers.js"',
    'env-helpers.ts': 'export { registrar } from "./management/index.js"; import "./index.js"; import "./formal-scene.js"',
    'scene-verification-plugin.ts': 'import "./formal-scene.js"',
    'formal-scene.ts': 'import "dsh-tunnel-view/scene-verification"',
    'formal-scene-plugin.ts': 'import "dsh-tunnel-view/assets"',
    'chainage.ts': 'import "./mileage.js"',
    'mileage.ts': 'import { readFile } from "node:fs/promises"',
  })) {
    const target = join(root, 'src', file)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, source)
  }
  const { violations } = checkArchitecture(root)
  assert.ok(violations.some(({ chain }) => chain.join(' ') === 'web/scene-viewport.js web/adapter.js dsh-seedthree-renderer'))
  assert.ok(violations.some(({ chain, line }) => line === 2 &&
    chain.join(' ') === 'src/index.ts src/scene-reader.ts src/scene-environment-plugin.ts'))
  assert.ok(violations.some(({ chain }) =>
    chain.join(' ') === 'src/scene-environment-plugin.ts src/env-helpers.ts src/management/index.ts'))
  for (const target of ['src/index.ts', 'src/formal-scene.ts']) {
    assert.ok(violations.some(({ chain }) => chain.join(' ') === 'src/scene-environment-plugin.ts src/env-helpers.ts ' + target))
  }
  assert.ok(violations.some(({ chain }) => chain.join(' ') === 'src/scene-verification-plugin.ts src/formal-scene.ts'))
  assert.ok(violations.some(({ chain }) => chain.join(' ') === 'src/formal-scene.ts src/scene-verification-plugin.ts'))
  assert.ok(violations.some(({ chain }) => chain.join(' ') === 'src/formal-scene-plugin.ts src/management-plugin.ts'))
  assert.ok(violations.some(({ chain }) => chain.join(' ') === 'src/chainage.ts src/mileage.ts node:fs/promises'))
})

test('视口内核与单模型验证入口不依赖正式场景实现与森林实现', t => {
  const kernel = 'web/viewport-core.js '
  const verification = 'web/verification-viewport.js '
  const { violations } = checkArchitecture(fixture(t, {
    'web/viewport-core.js': ['import "./formal-scene-models.js"', 'import "./gltf-primitive-identity.js"',
      'import "./scene-image-adjustments.js"', 'import "./adapter.js"', 'import "./scene-fog.js"'].join('\n'),
    'web/adapter.js': 'import "dsh-seedthree-renderer"',
    'web/scene-fog.js': 'import { Scene } from "three"',
    'web/verification-viewport.js': ['import "./formal-vegetation.js"', 'import "./viewport-core.js"',
      'import "./scene-fog.js"'].join('\n'),
  }))
  // 直接导入与经适配层、经内核的间接导入都报；基础环境栈与 three 不在禁止之列。
  assert.deepEqual(violations.map(({ chain }) => chain.join(' ')).sort(), [
    verification + 'web/formal-vegetation.js',
    verification + 'web/viewport-core.js web/adapter.js dsh-seedthree-renderer',
    verification + 'web/viewport-core.js web/formal-scene-models.js',
    verification + 'web/viewport-core.js web/gltf-primitive-identity.js',
    verification + 'web/viewport-core.js web/scene-image-adjustments.js',
    kernel + 'web/adapter.js dsh-seedthree-renderer',
    kernel + 'web/formal-scene-models.js',
    kernel + 'web/gltf-primitive-identity.js',
    kernel + 'web/scene-image-adjustments.js',
  ])
})

const renderer = 'packages/dsh-seedthree-renderer/'

function fixture(t, files) {
  const root = mkdtempSync(join(tmpdir(), 'tunnel-architecture-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [file, source] of Object.entries(files)) {
    const target = join(root, file)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, source)
  }
  return root
}

test('植被插件不反向依赖其它插件，其它插件也不引用植被实现', t => {
  const { violations } = checkArchitecture(fixture(t, {
    'src/vegetation-plugin.ts': ['import "./formal-scene.js"', 'import { register } from "./scene-stage.js"',
      'import { assets } from "./management-plugin.js"', 'import { open } from "./management/store.js"',
      'export { grow } from "./green/tree.js"', 'export { sceneAssetsService } from "./scene-assets-contract.js"'].join('\n'),
    'src/green/tree.ts': 'import { adjust } from "../image-adjustments-plugin.js"',
    'src/index.ts': '\nimport { store } from "./vegetation-store.js"',
    'src/scene-environment-plugin.ts': 'import { pages } from "./green/admin.js"',
    'src/green/admin.ts': 'import { manage } from "../vegetation-management.js"',
    'src/formal-scene-plugin.ts': 'import type { Contract } from "./vegetation-contract.js"',
  }))
  const reported = violations.map(({ chain }) => chain.join(' '))
  for (const chain of [
    'src/vegetation-plugin.ts src/formal-scene.ts',
    'src/vegetation-plugin.ts src/scene-stage.ts',
    'src/vegetation-plugin.ts src/management-plugin.ts',
    'src/vegetation-plugin.ts src/management/store.ts',
    'src/vegetation-plugin.ts src/green/tree.ts src/image-adjustments-plugin.ts',
    'src/index.ts src/vegetation-store.ts',
    'src/scene-environment-plugin.ts src/green/admin.ts src/vegetation-management.ts',
  ]) assert.ok(reported.includes(chain), chain)
  // 植被契约与资产契约是协作面，不在禁止之列
  assert.ok(!reported.some(chain => /src\/(vegetation|scene-assets)-contract\.ts$/.test(chain)))
})

test('前端无后缀导入、目录入口与别名解析后仍受领域边界约束', t => {
  const domain = 'frontend/src/admin/domains/'
  const view = domain + 'scene-container/View.tsx'
  const { violations } = checkArchitecture(fixture(t, {
    [domain + 'meta-model/MetaModelDetail.tsx']: 'import { api } from "../tags/spaceApi"\nimport { util } from "../tags/util"',
    [domain + 'models/MeshCatalog.tsx']: 'import { api } from "../tags/spaceApi.js"',
    [domain + 'other/Panel.tsx']: 'import { api } from "../tags/spaceApi"',
    [view]: 'import { Tree } from "./tree"\nimport { Panel } from "./panel"',
    [domain + 'scene-container/tree.tsx']: 'import { api } from "@shared/api"',
    [domain + 'scene-container/panel/index.ts']: 'import { legacy } from "legacy/bridge"\nimport { state } from "@admin/domains/other/state"',
    'frontend/src/shared/api.ts': 'import { internal } from "../admin/domains/tags/internal"',
    [domain + 'seedthree/bridge.ts']: 'import { helper } from "../tags/helper"',
    [domain + 'tags/spaceApi.ts']: 'export const api = 1',
    [domain + 'tags/util.tsx']: 'export const util = 1',
    [domain + 'tags/helper.ts']: 'export const helper = 1',
    [domain + 'tags/internal.ts']: 'export const internal = 1',
    [domain + 'other/state.ts']: 'export const state = 1',
  }))
  const reported = violations.map(({ chain, line }) => chain.join(' ') + ' :' + line)
  for (const [chain, line] of [
    // @shared 别名
    [view + ' ' + domain + 'scene-container/tree.tsx frontend/src/shared/api.ts ' + domain + 'tags/internal.ts', 1],
    // legacy 别名与目录入口
    [view + ' ' + domain + 'scene-container/panel/index.ts ' + domain + 'seedthree/bridge.ts', 2],
    // @admin 别名
    [view + ' ' + domain + 'scene-container/panel/index.ts ' + domain + 'other/state.ts', 2],
    // 无后缀导入补全为 .tsx
    [domain + 'meta-model/MetaModelDetail.tsx ' + domain + 'tags/util.tsx', 2],
    // 领域之间没有存量例外；.js 说明符对应到同名 .ts
    [domain + 'meta-model/MetaModelDetail.tsx ' + domain + 'tags/spaceApi.ts', 1],
    [domain + 'models/MeshCatalog.tsx ' + domain + 'tags/spaceApi.ts', 1],
    [domain + 'other/Panel.tsx ' + domain + 'tags/spaceApi.ts', 1],
  ]) assert.ok(reported.includes(chain + ' :' + line), chain + ' :' + line)
})

test('主仓不得引用渲染包私有源码，公开产物与包内白盒脚本除外', t => {
  const privateSource = renderer + 'src/index.js'
  const urlSource = `export const source = new URL("../${privateSource}", import.meta.url)`
  const buildSource = `export default { entryPoints: ["${privateSource}"] }`
  const { violations } = checkArchitecture(fixture(t, {
    'src/tools.ts': `import { create } from "../${privateSource}"`,
    'src/caller.ts': 'import "./tools.js"',
    'src/url.ts': urlSource,
    'scripts/build-thing.mjs': buildSource,
    'test/white-box.test.js': `import "../${privateSource}"`,
    'scripts/diagnostics/diagnose-vegetation-bridge.mjs': urlSource,
    'src/public.ts': `import "../${renderer}dist/index.js"\nimport "../${renderer}dist/public/renderer.js"`,
    [renderer + 'src/index.ts']: 'export const create = 1',
    [renderer + 'scripts/verify-thing.mjs']: 'import "../src/index.js"',
  }))
  // caller.ts 只是间接导入方，不重复报告；同一次导入的图违规与文本违规合并为一条
  assert.equal(violations.length, 4)
  for (const [module, target] of [
    ['src/tools.ts', renderer + 'src/index.ts'],                         // 直接导入
    ['src/url.ts', urlSource],                                           // URL 拼接
    ['scripts/build-thing.mjs', buildSource],                            // 构建入参
    ['test/white-box.test.js', renderer + 'src/index.ts'],               // 测试同样受检
  ]) {
    const hit = violations.find(({ chain }) => chain[0] === module)
    assert.deepEqual([hit?.line, hit?.chain.at(-1)], [1, target], module)
  }
})

test('渲染包入口的导入链不回依赖主仓源码', t => {
  const source = renderer + 'src/'
  const { violations } = checkArchitecture(fixture(t, {
    [source + 'plugin.ts']: 'import { record } from "../../../src/scene-baseline.js"',
    [source + 'browser.ts']: 'import { helper } from "./helper.js"',
    [source + 'helper.ts']: 'import { viewport } from "../../../web/scene-viewport.js"',
    [source + 'internal/loose.ts']: 'import { main } from "../../../src/index.js"',
  }))
  assert.deepEqual(violations.map(({ chain }) => chain.join(' ')).sort(), [
    source + 'browser.ts ' + source + 'helper.ts web/scene-viewport.js',
    source + 'plugin.ts src/scene-baseline.ts',
  ])
})

test('五层默认拒绝白名单拦截越层依赖、横向插件互引和未登记的 src 模块', t => {
  const { violations } = checkArchitecture(fixture(t, {
    'src/domain-error.ts': 'import { readFile } from "node:fs/promises"\nimport "./workspace-shell.js"',
    'src/workspace-shell.ts': 'import "./formal-scene.js"',
    'src/formal-scene.ts': 'import "./line-snapshot.js"\nimport "dsh-tunnel-view/legacy-bundle"',
    'src/unregistered-feature.ts': 'export const x = 1',
  }), { strictLayers: true })
  const reported = violations.map(({ chain }) => chain.join(' '))
  for (const chain of [
    'src/domain-error.ts node:fs/promises',
    'src/domain-error.ts src/workspace-shell.ts',
    'src/workspace-shell.ts src/formal-scene.ts',
    'src/formal-scene.ts src/line-snapshot.ts',
    'src/formal-scene.ts src/legacy-bundle-plugin.ts',
    'src/unregistered-feature.ts 未登记层级',
  ]) assert.ok(reported.includes(chain), chain)
})

test('容器插槽契约、登记表与存储基座按层依赖时不报：契约只依赖契约，L2 互相协作，插件使用二者', t => {
  const { violations } = checkArchitecture(fixture(t, {
    'src/formal-scene-contract.ts': 'export interface FormalContainer { id: string }',
    'src/container-config-contract.ts': 'import type { Context } from "@deepseek-ai/cordis"\nimport type { FormalContainer } from "./formal-scene-contract.js"',
    'src/container-config-registry.ts': 'import { containerConfigRegistryService } from "./container-config-contract.js"',
    'src/plugin-storage.ts': ['import { DatabaseSync } from "node:sqlite"', 'import pg from "pg"',
      'import { serializeFileWrite } from "./scene-config-write.js"', 'import { readStorageSettings } from "./storage-settings.js"'].join('\n'),
    'src/scene-config-write.ts': 'export const serializeFileWrite = 1',
    'src/storage-settings.ts': 'export const readStorageSettings = 1',
    'src/formal-scene-plugin.ts': 'import { connect } from "./plugin-storage.js"\nimport { ensure } from "./container-config-registry.js"',
    'src/terrain-plugin.ts': 'import { registry } from "dsh-tunnel-view/container-config-contract"\nimport { connect } from "./plugin-storage.js"',
  }), { strictLayers: true })
  assert.deepEqual(violations, [])
})

test('容器插槽契约是 L1，不反向依赖 L2、L3 或内置模块；登记表与存储基座是 L2，不依赖插件，插件之间不横向互引', t => {
  const { violations } = checkArchitecture(fixture(t, {
    'src/container-config-contract.ts': ['import { registry } from "./container-config-registry.js"',
      'import { terrain } from "dsh-tunnel-view/terrain"', 'import { readFileSync } from "node:fs"'].join('\n'),
    'src/formal-scene-contract.ts': 'import { connect } from "./plugin-storage.js"',
    'src/container-config-registry.ts': 'import { apply } from "./terrain-plugin.js"',
    'src/plugin-storage.ts': 'import "./image-adjustments-plugin.js"',
    'src/terrain-plugin.ts': 'import { adjust } from "dsh-tunnel-view/image-adjustments"',
  }), { strictLayers: true })
  assert.deepEqual(violations.filter(({ rule }) => rule.startsWith('五层单向依赖约束'))
    .map(({ chain, rule }) => [chain.join(' '), rule.match(/（([^（）]+)）$/)?.[1] ?? '']).sort(), [
    ['src/container-config-contract.ts src/container-config-registry.ts', 'L1 → L2'],
    ['src/container-config-contract.ts src/terrain-plugin.ts', 'L1 → L3:terrain'],
    ['src/container-config-contract.ts node:fs', ''],
    ['src/formal-scene-contract.ts src/plugin-storage.ts', 'L1 → L2'],
    ['src/container-config-registry.ts src/terrain-plugin.ts', 'L2 → L3:terrain'],
    ['src/plugin-storage.ts src/image-adjustments-plugin.ts', 'L2 → L3:imageAdjustments'],
    ['src/terrain-plugin.ts src/image-adjustments-plugin.ts', 'L3:terrain → L3:imageAdjustments'],
  ].sort())
})

test('包自引用 dsh-tunnel-view/container-config-contract 落到 L1 契约源码，e2e 规格可直接导入', t => {
  // 夹具里不建契约源码：只有经 moduleId 解析成 src/ 路径，纯规则模块对它的依赖才会按 L0 → L1 报出来。
  const { violations } = checkArchitecture(fixture(t, {
    'src/chainage.ts': 'import { service } from "dsh-tunnel-view/container-config-contract"',
    'e2e/specs/container-slot.spec.mjs': 'import { service } from "dsh-tunnel-view/container-config-contract"',
  }), { strictLayers: true })
  const layered = violations.filter(({ rule }) => rule.startsWith('五层单向依赖约束'))
  assert.equal(layered.length, 1)
  assert.deepEqual([layered[0].chain.join(' '), layered[0].rule.match(/（([^（）]+)）$/)[1]],
    ['src/chainage.ts src/container-config-contract.ts', 'L0 → L1'])
  assert.ok(!violations.some(({ chain }) => chain[0].startsWith('e2e/')))
})

test('地形仓储、浏览器扩展和公共 GLB 解析遵守双向隔离', t => {
  const { violations } = checkArchitecture(fixture(t, {
    'src/index.ts': 'import "dsh-tunnel-view/terrain"',
    'src/glb-inspect.ts': 'import "./management/model-bounds.js"',
    'src/terrain-store.ts': 'import "./management/storage.js"',
    'src/formal-scene.ts': 'import "dsh-tunnel-view/terrain-contract"',
    'src/terrain-rules.ts': 'import "three"',
    'web/formal-scene.js': 'import "./terrain/viewport-extension.js"',
    'web/terrain/viewport-extension.js': 'import "../viewport-core.js"',
  }), { strictLayers: true })
  const pairs = violations.map(({ chain }) => chain.join(' '))
  for (const pair of [
    'src/index.ts src/terrain-plugin.ts', 'src/glb-inspect.ts src/management/model-bounds.ts',
    'src/terrain-store.ts src/management/storage.ts', 'src/terrain-rules.ts three',
    'web/formal-scene.js web/terrain/viewport-extension.js', 'web/terrain/viewport-extension.js web/viewport-core.js',
  ]) assert.ok(pairs.includes(pair), pair)
  assert.ok(!pairs.includes('src/formal-scene.ts src/terrain-contract.ts'))
})

test('视口交互插件双向隔离，正式场景可读契约，验证视口和内核保持通用', t => {
  const { violations } = checkArchitecture(fixture(t, {
    'src/index.ts': 'import "dsh-tunnel-view/viewport-interaction"',
    'src/formal-scene.ts': 'import "dsh-tunnel-view/viewport-interaction-contract"',
    'src/viewport-interaction-plugin.ts': 'import "./management-plugin.js"',
    'src/viewport-interaction-store.ts': 'import "../web/formal-interaction.js"',
    'src/viewport-interaction-rules.ts': 'import "three"',
    'web/viewport-core.js': 'import "dsh-tunnel-view/viewport-interaction-contract"',
    'web/verification-viewport.js': 'import "./viewport-core.js"',
  }), { strictLayers: true })
  const reported = violations.map(({ chain }) => chain.join(' '))
  for (const chain of [
    'src/index.ts src/viewport-interaction-plugin.ts',
    'src/viewport-interaction-plugin.ts src/management-plugin.ts',
    'src/viewport-interaction-store.ts web/formal-interaction.js',
    'src/viewport-interaction-rules.ts three',
    'web/viewport-core.js src/viewport-interaction-contract.ts',
    'web/verification-viewport.js web/viewport-core.js src/viewport-interaction-contract.ts',
  ]) assert.ok(reported.includes(chain), chain)
  assert.ok(!reported.some(chain => chain.startsWith('src/formal-scene.ts ')))
})

test('e2e 只导入内置模块、playwright、e2e 内模块与包公开导出，不穿透两包源码', t => {
  const spec = 'e2e/specs/'
  const privateSource = renderer + 'src/index.js'
  const urlSource = `export const source = new URL("../../${privateSource}", import.meta.url)`
  const { violations } = checkArchitecture(fixture(t, {
    [spec + 'leak.spec.mjs']: ['import { plugin } from "../../src/index.js"', `import { create } from "../../${privateSource}"`,
      'import ts from "typescript"', 'import { Context } from "@deepseek-ai/cordis"', urlSource].join('\n'),
    'e2e/harness/tarball.mjs': 'export const read = (tarball, entry) => [tarball, entry]',
    // 读 tarball 内容与公开资源用于比对靠路径字符串，不是导入，属正常路径。
    [spec + 'open.spec.mjs']: ['import { readFile } from "node:fs/promises"', 'import { chromium } from "playwright"',
      'import { expect, test } from "playwright/test"', 'import { read } from "../harness/tarball.mjs"',
      'import { contract } from "dsh-tunnel-view/formal-scene-contract"', 'import { renderer } from "dsh-seedthree-renderer/contract"',
      'read("dsh-tunnel-view-1.0.0.tgz", "package/dist/web/scene-viewport.js")'].join('\n'),
    // 本轮证据不是源码，不参与检查。
    'e2e/artifacts/run/evidence.js': 'import "../../src/index.js"',
  }))
  // 渲染包私有源码的一次导入只报一条。
  assert.deepEqual(violations.map(({ chain, line }) => [line, chain.join(' ')]), [
    [1, spec + 'leak.spec.mjs src/index.ts'],
    [2, spec + 'leak.spec.mjs ' + privateSource],
    [3, spec + 'leak.spec.mjs typescript'],
    [4, spec + 'leak.spec.mjs @deepseek-ai/cordis'],
    [5, spec + 'leak.spec.mjs ' + urlSource],
  ])
})

/** 插件目录联动用的一份自洽仓库：主包两个插件入口、渲染包入口，另有契约与静态导出。change 就地制造漂移。 */
function catalogFiles(change = () => {}) {
  const source = {
    manifest: { name: 'dsh-tunnel-view', exports: {
      '.': { types: './dist/index.d.ts', default: './dist/index.js' },
      './legacy-bundle': './dist/legacy-bundle-plugin.js',
      './formal-scene': './dist/formal-scene-plugin.js',
      './formal-scene-contract': './dist/formal-scene-contract.js',
      './cordis.patch.yml': './cordis.patch.yml',
    } },
    renderer: { name: 'dsh-seedthree-renderer', exports: { '.': './dist/index.js', './contract': './dist/contract.js' } },
    entries: {
      'src/index.ts': "export const name = 'dsh-tunnel-view'\nexport const inject = ['webServer']",
      // 入口不声明 inject 即不依赖任何服务。
      'src/legacy-bundle-plugin.ts': "export const name = 'dsh-tunnel-view-legacy-bundle'",
      'src/formal-scene-plugin.ts': ["import { sceneAssetsService } from './scene-assets-contract.js'",
        "export const name = 'dsh-tunnel-formal-scene'", "export const inject = ['webServer', sceneAssetsService]"].join('\n'),
      'src/scene-assets-contract.ts': "export const sceneAssetsService = 'tunnelSceneAssets'",
      [renderer + 'src/index.ts']: "export { name, inject, apply } from './plugin.js'",
      [renderer + 'src/plugin.ts']: "export const name = 'dsh-seedthree-renderer'\nexport const inject = ['webServer']",
    },
    catalog: [
      { id: 'core', entry: 'dsh-tunnel-view', runtimeName: 'dsh-tunnel-view', required: ['webServer'], exclusiveWith: 'legacy-bundle' },
      { id: 'legacy-bundle', entry: 'dsh-tunnel-view/legacy-bundle', runtimeName: 'dsh-tunnel-view-legacy-bundle',
        required: [], exclusiveWith: 'core' },
      { id: 'formal-scene', entry: 'dsh-tunnel-view/formal-scene', runtimeName: 'dsh-tunnel-formal-scene',
        required: ['webServer', 'tunnelSceneAssets'] },
      { id: 'seedthree-renderer', entry: 'dsh-seedthree-renderer', runtimeName: 'dsh-seedthree-renderer', required: ['webServer'] },
    ],
  }
  change(source)
  return {
    'package.json': JSON.stringify(source.manifest),
    [renderer + 'package.json']: JSON.stringify(source.renderer),
    ...source.entries,
    'src/plugin-manager-catalog.ts': `export const pluginDirectory = ${JSON.stringify(source.catalog, null, 2)}\n`,
  }
}

/** 架构检查里属于插件目录联动的违规说明。 */
function catalogDetails(t, change) {
  return checkArchitecture(fixture(t, catalogFiles(change))).violations.map(({ rule }) => rule)
    .filter(rule => rule.startsWith(catalogRule + '（')).map(rule => rule.slice(catalogRule.length + 1, -1))
}

test('插件目录与入口自洽时不报：常量标识符、未声明 inject 与重导出都对得上', t => {
  assert.deepEqual(catalogDetails(t), [])
})

test('契约导出不是插件入口：不必登记目录，目录也不得把它登记为入口', t => {
  const contract = source => {
    source.manifest.exports['./container-config-contract'] = './dist/container-config-contract.js'
    source.entries['src/container-config-contract.ts'] = "export const containerConfigRegistryService = 'tunnelContainerConfig'"
  }
  assert.deepEqual(catalogDetails(t, contract), [])
  assert.deepEqual(catalogDetails(t, source => {
    contract(source)
    source.catalog.push({ id: 'container-config', entry: 'dsh-tunnel-view/container-config-contract', runtimeName: 'unused', required: [] })
  }), ['登记了未导出的插件入口 dsh-tunnel-view/container-config-contract'])
})

test('两个包导出的插件入口都要登记，目录不得登记未导出、契约或静态导出', t => {
  const details = catalogDetails(t, source => {
    source.manifest.exports['./environment'] = './dist/scene-environment-plugin.js'
    source.renderer.exports['./extra'] = './dist/extra.js'
    source.catalog.push({ id: 'environment', entry: 'dsh-tunnel-view/environment', runtimeName: 'dsh-tunnel-view-environment', required: [] },
      { id: 'ghost', entry: 'dsh-tunnel-view/ghost', runtimeName: 'ghost', required: [] })
    source.catalog[2].entry = 'dsh-tunnel-view/formal-scene-contract'
    source.catalog[3].entry = 'dsh-tunnel-view/cordis.patch.yml'
  })
  assert.deepEqual(details.sort(), [
    '未登记入口 dsh-tunnel-view/formal-scene',
    '未登记入口 dsh-seedthree-renderer',
    '未登记入口 dsh-seedthree-renderer/extra',
    // 目录登记了包导出，但入口源码不存在。
    '入口 dsh-tunnel-view/environment 对应的源码 src/scene-environment-plugin.ts 不存在',
    '登记了未导出的插件入口 dsh-tunnel-view/ghost',
    '登记了未导出的插件入口 dsh-tunnel-view/formal-scene-contract',
    '登记了未导出的插件入口 dsh-tunnel-view/cordis.patch.yml',
  ].sort())
})

test('runtimeName 与入口的 name 一致，required 与入口的 inject 逐项同序一致', t => {
  const formal = 'src/formal-scene-plugin.ts'
  const details = change => catalogDetails(t, change)
  const edit = (from, to) => source => { source.entries[formal] = source.entries[formal].replace(from, to) }
  // 两个方向都报：入口改了名称而目录没跟上，或目录写错。
  assert.deepEqual(details(edit("'dsh-tunnel-formal-scene'", "'renamed'")),
    ['dsh-tunnel-view/formal-scene 的 runtimeName「dsh-tunnel-formal-scene」与入口 src/formal-scene-plugin.ts 的 name「renamed」不一致'])
  assert.deepEqual(details(source => { source.catalog[2].runtimeName = 'drifted' }),
    ['dsh-tunnel-view/formal-scene 的 runtimeName「drifted」与入口 src/formal-scene-plugin.ts 的 name「dsh-tunnel-formal-scene」不一致'])
  const inject = '与入口 src/formal-scene-plugin.ts 的 inject ["webServer","tunnelSceneAssets"] 不一致'
  assert.deepEqual(details(source => { source.catalog[2].required = ['webServer'] }),
    ['dsh-tunnel-view/formal-scene 的 required ["webServer"] ' + inject])
  assert.deepEqual(details(source => { source.catalog[2].required = ['tunnelSceneAssets', 'webServer'] }),
    ['dsh-tunnel-view/formal-scene 的 required ["tunnelSceneAssets","webServer"] ' + inject])
  assert.deepEqual(details(edit('sceneAssetsService]', "sceneAssetsService, 'tools']")),
    ['dsh-tunnel-view/formal-scene 的 required ["webServer","tunnelSceneAssets"] 与入口 src/formal-scene-plugin.ts 的 inject ["webServer","tunnelSceneAssets","tools"] 不一致'])
  assert.deepEqual(details(edit('sceneAssetsService]', '...extra]')),
    ['入口 src/formal-scene-plugin.ts 的 inject 不是可静态读取的字符串数组'])
  // 渲染包入口经 index.ts 重导出 name 与 inject，漂移同样追得到。
  assert.deepEqual(details(source => { source.catalog[3].runtimeName = 'drifted' }),
    ['dsh-seedthree-renderer 的 runtimeName「drifted」与入口 ' + renderer + 'src/index.ts 的 name「dsh-seedthree-renderer」不一致'])
})

test('新增插件入口须同时登记五层架构表、publicExports、moduleId 与渲染包入口清单', t => {
  assert.deepEqual(catalogDetails(t, source => {
    source.manifest.exports['./telemetry'] = './dist/telemetry-plugin.js'
    source.entries['src/telemetry-plugin.ts'] = "export const name = 'dsh-tunnel-telemetry'"
    source.catalog.push({ id: 'telemetry', entry: 'dsh-tunnel-view/telemetry', runtimeName: 'dsh-tunnel-telemetry', required: [] })
  }).sort(), [
    'moduleId 把 dsh-tunnel-view/telemetry 解析到 dsh-tunnel-view/telemetry，与包导出对应的入口源码 src/telemetry-plugin.ts 不一致',
    '插件入口 dsh-tunnel-view/telemetry 未在 publicExports 登记',
    '入口源码 src/telemetry-plugin.ts 未在五层架构表（L0～L4）登记所属层级',
  ].sort())
  assert.deepEqual(catalogDetails(t, source => {
    source.renderer.exports['./extra'] = './dist/extra.js'
    source.entries[renderer + 'src/extra.ts'] = "export const name = 'dsh-seedthree-extra'"
    source.catalog.push({ id: 'extra', entry: 'dsh-seedthree-renderer/extra', runtimeName: 'dsh-seedthree-extra', required: [] })
  }), ['渲染包入口源码 ' + renderer + 'src/extra.ts 未在 rendererEntries 登记'])
})

test('目录元数据自洽：id、entry、runtimeName 唯一，exclusiveWith 指向另一个插件且双向对称', t => {
  const details = change => catalogDetails(t, change)
  assert.deepEqual(details(source => { source.catalog[2].id = 'core' }), ['id「core」重复'])
  // 条目重复登记入口时，名称、依赖和被顶掉的入口会连带报出，这里只认重复本身。
  assert.ok(details(source => { source.catalog[3].entry = 'dsh-tunnel-view/formal-scene' }).includes('entry「dsh-tunnel-view/formal-scene」重复'))
  assert.deepEqual(details(source => { source.catalog[2].runtimeName = 'dsh-tunnel-view' }), [
    'dsh-tunnel-view/formal-scene 的 runtimeName「dsh-tunnel-view」与入口 src/formal-scene-plugin.ts 的 name「dsh-tunnel-formal-scene」不一致',
    'runtimeName「dsh-tunnel-view」重复',
  ])
  assert.deepEqual(details(source => { source.catalog[0].exclusiveWith = 'ghost' }), [
    'exclusiveWith「ghost」不是目录中的其它插件',
    'exclusiveWith 未双向对称：legacy-bundle 指向 core，对方为「ghost」',
  ])
  // 指向自己不算互斥对象。
  assert.deepEqual(details(source => { source.catalog[0].exclusiveWith = 'core' }), [
    'exclusiveWith「core」不是目录中的其它插件',
    'exclusiveWith 未双向对称：legacy-bundle 指向 core，对方为「core」',
  ])
  assert.deepEqual(details(source => { delete source.catalog[1].exclusiveWith }),
    ['exclusiveWith 未双向对称：core 指向 legacy-bundle，对方为「undefined」'])
})

test('目录与入口只读取字面量：目录不是数组字面量或条目含表达式时按违规报告', t => {
  const files = { 'src/plugin-manager-catalog.ts': "export const pluginDirectory = shared" }
  assert.deepEqual(checkArchitecture(fixture(t, files)).violations.map(({ rule }) => rule),
    [catalogRule + '（找不到 pluginDirectory 数组字面量）'])
  files['src/plugin-manager-catalog.ts'] = "export const pluginDirectory = [{ id: 'core', entry: 'dsh-tunnel-view', required: requiredOf() }]"
  const rules = checkArchitecture(fixture(t, files)).violations.map(({ rule }) => rule)
  assert.ok(rules.includes(catalogRule + '（条目不是可静态读取的对象字面量）'), rules.join('\n'))
})
