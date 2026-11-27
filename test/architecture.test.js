import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { checkArchitecture } from '../scripts/check-architecture.mjs'

test('架构检查发现绕过环境契约和纯规则中的间接依赖', t => {
  const root = mkdtempSync(join(tmpdir(), 'tunnel-architecture-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [file, source] of Object.entries({
    '../web/scene-viewport.js': 'import "./adapter.js"',
    '../web/adapter.js': 'import "dsh-seedthree-renderer"',
    'index.ts': '\nimport "./scene-reader.js"',
    'scene-reader.ts': 'export { environmentService } from "dsh-tunnel-view/environment"',
    'scene-environment-plugin.ts': 'export { registrar } from "./env-helpers.js"',
    'env-helpers.ts': 'export { registrar } from "./management/index.js"',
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
    'scripts/diagnose-vegetation-bridge.mjs': urlSource,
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
