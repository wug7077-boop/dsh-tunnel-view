import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { formalEnvironmentBindings } from '../dist/scene-environment-bindings.js'
import { serializeFileWrite, serializeSceneWrite } from '../dist/scene-config-write.js'

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'scene-config-write-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('不同文件的写入互不阻塞，同一文件的不同路径写法仍串行', { timeout: 5000 }, async t => {
  const dir = workspace(t)
  const order = []
  let release
  const held = new Promise(done => { release = done })
  const blocking = serializeFileWrite(join(dir, 'a.json'), () => held.then(() => { order.push('占位写入') }))
  // 让占位写入先排到 a.json 的队首
  await new Promise(setImmediate)
  const other = serializeFileWrite(join(dir, 'b.json'), async () => { order.push('另一文件') })
  const same = serializeFileWrite(dir + '/./a.json', async () => { order.push('同一文件') })
  await new Promise(setImmediate)
  assert.deepEqual(order, ['另一文件'], 'b.json 的写入不等 a.json 放行')
  release()
  await Promise.all([blocking, other, same])
  assert.deepEqual(order, ['另一文件', '占位写入', '同一文件'])
})

test('同一正式环境绑定文件的并发保存串行执行，不静默丢失', { timeout: 5000 }, async t => {
  const file = join(workspace(t), 'environment.json')
  const containers = Array.from({ length: 8 }, (_, index) => ({ id: 'container-' + index, name: '容器' + index, presetId: null, enabled: true }))
  const bindings = formalEnvironmentBindings(containers, file)
  const saves = await Promise.allSettled(containers.map(row => bindings.save(row.id, 'preset-a', 1)))
  // 基于同一修订的并发保存只有一个落盘，其余明确拒绝，不会后写覆盖先写
  assert.equal(saves.filter(({ status }) => status === 'fulfilled').length, 1)
  for (const { reason } of saves.filter(({ status }) => status === 'rejected')) assert.equal(reason.status, 409)
  // 被拒绝的保存按最新修订重试后，每个容器的绑定都在
  let { revision } = await bindings.read()
  for (const [index, row] of containers.entries()) {
    if (saves[index].status === 'fulfilled') continue
    await bindings.save(row.id, 'preset-a', revision++)
  }
  const saved = await bindings.read()
  assert.equal(saved.revision, containers.length + 1)
  assert.deepEqual(saved.containers.map(({ id, presetId }) => [id, presetId]), containers.map(({ id }) => [id, 'preset-a']))
})

test('全局锁内再取文件锁不死锁，同文件的写入保持串行', { timeout: 5000 }, async t => {
  const file = join(workspace(t), 'catalog.json')
  const order = []
  const pause = new Promise(setImmediate)
  // 容器绑定与预设删除同处全局锁，预设保存只取文件锁；三类写入同时提交到同一文件。
  const bind = serializeSceneWrite(() => serializeFileWrite(file, async () => {
    order.push('绑定开始')
    await pause
    order.push('绑定结束')
  }))
  const remove = serializeSceneWrite(() => serializeFileWrite(file, async () => { order.push('删除') }))
  const save = serializeFileWrite(file, async () => { order.push('保存') })
  await Promise.all([bind, remove, save])
  assert.equal(order.length, 4, '全部写入完成')
  const start = order.indexOf('绑定开始')
  assert.equal(order[start + 1], '绑定结束', '绑定期间的读改写不与其它写入交错')
  assert.equal(order.at(-1), '删除', '全局锁内的写入按提交次序执行')
})
