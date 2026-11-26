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
