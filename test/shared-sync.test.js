import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { checkSharedSync } from '../scripts/checks/check-shared-sync.mjs'

const renderer = 'packages/dsh-seedthree-renderer/'
const sides = ['frontend/src/shared', renderer + 'src/frontend/src/shared']
const files = ['types/panorama-config.ts', 'types/scene-config.ts', 'types/scene-environment.ts',
  'types/seedthree-config.ts', 'types/seedthree-mountain-config.ts', 'utils/srgb.ts']
const sha = content => createHash('sha256').update(content).digest('hex')

test('共享源码一致性检查对当前仓库通过', () => {
  const { checked, drifted } = checkSharedSync(fileURLToPath(new URL('..', import.meta.url)))
  assert.equal(checked, 6)
  assert.deepEqual(drifted, [])
})

// 每份共享文件两侧先写入相同内容（即文件路径），并放入命令行入口副本，使脚本的仓库根落在临时目录。
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'tunnel-shared-sync-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const path = (side, file) => join(root, sides[side], file)
  const write = (side, file, content) => {
    mkdirSync(dirname(path(side, file)), { recursive: true })
    writeFileSync(path(side, file), content)
  }
  for (const file of files) for (const side of [0, 1]) write(side, file, file)
  mkdirSync(join(root, 'scripts/checks'), { recursive: true })
  copyFileSync(new URL('../scripts/checks/check-shared-sync.mjs', import.meta.url), join(root, 'scripts/checks/check-shared-sync.mjs'))
  const run = () => spawnSync(process.execPath, [join(root, 'scripts/checks/check-shared-sync.mjs')], { encoding: 'utf8' })
  return { root, path, write, run }
}

test('任一侧改动或缺失都只报出该文件及其两侧摘要', t => {
  const { root, path, write } = fixture(t)
  assert.deepEqual(checkSharedSync(root).drifted, [])
  for (const file of files) for (const side of [0, 1]) {
    write(side, file, '改动后的内容')
    const [source, mirror] = side === 0 ? ['改动后的内容', file] : [file, '改动后的内容']
    assert.deepEqual(checkSharedSync(root).drifted, [{ file, source: sha(source), mirror: sha(mirror) }], `${sides[side]}/${file}`)
    write(side, file, file)
  }
  unlinkSync(path(0, files[0]))
  const missing = { file: files[0], source: null, mirror: sha(files[0]) }
  assert.deepEqual(checkSharedSync(root).drifted, [missing])
  unlinkSync(path(1, files[0]))
  assert.deepEqual(checkSharedSync(root).drifted, [{ ...missing, mirror: null }])
})

test('命令行入口在漂移时列出差异路径并以非零码退出，恢复后通过', t => {
  const { write, run } = fixture(t)
  write(1, files[0], '改动后的内容')
  const failed = run()
  assert.equal(failed.status, 1)
  assert.equal(failed.stdout, '')
  assert.ok(failed.stderr.includes(`${sides[0]}/${files[0]}`) && failed.stderr.includes(`${sides[1]}/${files[0]}`), failed.stderr)
  write(1, files[0], files[0])
  const passed = run()
  assert.equal(passed.status, 0)
  assert.match(passed.stdout, /已核对 6 份共享文件/)
})
