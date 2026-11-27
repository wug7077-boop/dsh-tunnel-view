import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import ts from 'typescript'

const frozen = ['schemaVersion', 'nextId', 'templates', 'models', 'resources', 'placements', 'spaces']
const catalogOwner = 'src/management/storage.ts'
// 资产目录的咨询锁与单行 JSONB 表只属于 storage.ts。高频新域另建独立表，不复用这把全局锁。
const catalogOnly = /pg_advisory(?:_xact)?_lock\s*\(\s*20261123|20261123\s*,\s*4178|tunnel_view["'`]?\s*\.\s*["'`]?catalog/i

/** 插件源码：主仓 src/ 与各包自己的 src/。 */
function pluginSources(root) {
  return ['src', ...readdirSync(join(root, 'packages'), { withFileTypes: true })
    .filter(entry => entry.isDirectory()).map(entry => 'packages/' + entry.name + '/src')]
    .filter(dir => existsSync(join(root, dir)))
}

/** State 接口的顶级字段，按声明顺序。 */
function stateFields(source) {
  const file = ts.createSourceFile('store.ts', source, ts.ScriptTarget.Latest, true)
  const fields = []
  const visit = node => {
    if (ts.isInterfaceDeclaration(node) && node.name.text === 'State') {
      for (const member of node.members) fields.push(member.name.getText(file))
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return fields
}

/** 除目录所有者外，插件源码里出现目录锁键或目录表的每一行。 */
function catalogTrespasses(root) {
  const hits = []
  for (const dir of pluginSources(root)) {
    for (const entry of readdirSync(join(root, dir), { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !/\.ts$/.test(entry.name) || /\.d\.ts$/.test(entry.name)) continue
      const file = relative(root, join(entry.parentPath, entry.name))
      if (file === catalogOwner) continue
      readFileSync(join(root, file), 'utf8').split('\n').forEach((line, index) => {
        if (catalogOnly.test(line)) hits.push(file + ':' + (index + 1))
      })
    }
  }
  return hits.sort()
}

test('资产目录 State 的顶级字段冻结，新域不并入目录 JSONB', () => {
  const source = readFileSync(new URL('../src/management/store.ts', import.meta.url), 'utf8')
  assert.deepEqual(stateFields(source), frozen)
  // 反例：多出一个新域字段即被识别。
  const drifted = source.replace('placements: Placement[]; spaces: Space[]', 'placements: Placement[]; spaces: Space[]; labels: Label[]')
  assert.notEqual(drifted, source)
  assert.deepEqual(stateFields(drifted).filter(field => !frozen.includes(field)), ['labels'])
})

test('目录锁与 tunnel_view.catalog 只出现在 storage.ts，其它插件源码不得复用', t => {
  assert.deepEqual(catalogTrespasses(fileURLToPath(new URL('..', import.meta.url))), [])
  // 反例：会话锁、参数化键、带引号的表名和渲染包内的引用逐行报出；独立的新域表不受影响。
  const root = mkdtempSync(join(tmpdir(), 'tunnel-catalog-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [file, content] of Object.entries({
    [catalogOwner]: 'SELECT pg_advisory_xact_lock(20261123, 4178)\nSELECT body FROM tunnel_view.catalog WHERE id = 1',
    'src/metrics-plugin.ts': "const key = [20261123, 4178]\nawait client.query('SELECT pg_advisory_lock(20261123, 4178)')",
    'src/metrics-store.ts': ['SELECT body FROM tunnel_view.catalog WHERE id = 1',
      'INSERT INTO "tunnel_view"."catalog" (id, revision, body) VALUES (2, 1, $1)',
      'UPDATE tunnel_view."catalog" SET body = $1 WHERE id = 1'].join('\n'),
    'src/management/metrics.d.ts': 'declare const lock: "pg_advisory_xact_lock(20261123, 4178)"',
    'src/metrics-own-table.ts': 'SELECT * FROM tunnel_view.metrics WHERE id = $1',
    'packages/metrics-bridge/src/metrics.ts': 'SELECT pg_advisory_xact_lock(20261123, 4178)',
  })) {
    mkdirSync(dirname(join(root, file)), { recursive: true })
    writeFileSync(join(root, file), content)
  }
  assert.deepEqual(catalogTrespasses(root), [
    'packages/metrics-bridge/src/metrics.ts:1',
    'src/metrics-plugin.ts:1',
    'src/metrics-plugin.ts:2',
    'src/metrics-store.ts:1',
    'src/metrics-store.ts:2',
    'src/metrics-store.ts:3',
  ])
})
