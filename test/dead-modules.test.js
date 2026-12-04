import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { checkDeadModules } from '../scripts/checks/check-dead-modules.mjs'

const renderer = 'packages/dsh-seedthree-renderer'

test('孤儿模块检查对当前仓库通过', async () => {
  const { scanned, dead } = await checkDeadModules(fileURLToPath(new URL('..', import.meta.url)))
  assert.ok(scanned > 0)
  assert.deepEqual(dead, [])
})

test('孤儿模块检查只拦截未被构建入口、类型导入和测试脚本引用的文件', async t => {
  const root = mkdtempSync(join(tmpdir(), 'tunnel-dead-modules-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [file, source] of Object.entries({
    'tsconfig.frontend.json': '{"compilerOptions":{"moduleResolution":"bundler","allowJs":true,"paths":{"@shared/*":["./frontend/src/shared/*"]}}}',
    [renderer + '/tsconfig.frontend.json']: '{"compilerOptions":{"moduleResolution":"bundler"}}',
    'frontend/src/admin/management.tsx': 'import { helper } from "@shared/helper.js"\nimport type { Shape } from "@shared/types/shape.js"\n' +
      'export default helper satisfies Shape\n',
    'frontend/src/admin/domains/data-sources/entry.tsx': 'export {}\n',
    'frontend/src/admin/domains/device-simulator/entry.tsx': 'export {}\n',
    'frontend/src/admin/domains/device-linkage/entry.tsx': 'export {}\n',
    'frontend/src/admin/domains/environment-presets/editor.tsx': 'export {}\n',
    'frontend/src/admin/vegetation-editor.tsx': 'export {}\n',
    'frontend/src/shared/helper.js': 'export const helper = { side: 1 }\n',
    'frontend/src/shared/helper.d.ts': 'export declare const helper: { side: number }\n',
    'frontend/src/shared/types/shape.ts': 'export type Shape = { side: number }\n',
    'frontend/src/typecheck.d.ts': 'declare const env: string\n',
    'frontend/src/shared/test-only.js': 'export const testOnly = 1\n',
    'test/probe.test.js': 'import { testOnly } from "../frontend/src/shared/test-only.js"\nconsole.log(testOnly)\n',
    'frontend/src/shared/script-only.js': 'export const scriptOnly = 1\n',
    'e2e/harness/standalone.mjs': 'export const fixture = 1\n',
    // 即使架构检查另有违规，E2E 的引用也不应使产品孤儿源码变成可达。
    'e2e/specs/probe.spec.mjs': 'import { orphan } from "../../frontend/src/shared/orphan.js"\n',
    'scripts/probe.mjs': 'import { scriptOnly } from "../frontend/src/shared/script-only.js"\nconsole.log(scriptOnly)\n',
    [renderer + '/src/browser.ts']: 'import { leaf } from "./frontend/src/leaf.js"\nexport { leaf }\n',
    [renderer + '/src/frontend/src/leaf.ts']: 'export const leaf = 1\n',
  })) {
    const target = join(root, file)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, source)
  }
  assert.deepEqual((await checkDeadModules(root)).dead, [])
  for (const file of ['frontend/src/shared/orphan.ts', renderer + '/src/frontend/src/orphan.ts']) {
    writeFileSync(join(root, file), 'export const orphan = 1\n')
  }
  const { dead } = await checkDeadModules(root)
  assert.deepEqual(dead, ['frontend/src/shared/orphan.ts', renderer + '/src/frontend/src/orphan.ts'])
})
