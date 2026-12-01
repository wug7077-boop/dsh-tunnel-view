import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { Client } from 'minio'

const [sourceFile, targetFile, manifestFile] = process.argv.slice(2)
assert.ok(sourceFile && targetFile && manifestFile, '请指定源和目标配置以及校验清单路径。')
async function connect(file) {
  const configuration = JSON.parse(await readFile(file, 'utf8'))
  const { bucket, ...options } = configuration.objectStore
  const client = new Client(options)
  const inventory = new Map()
  for await (const object of client.listObjectsV2(bucket, '', true)) inventory.set(object.name, object.size)
  const sha256 = async key => {
    const hash = createHash('sha256')
    for await (const chunk of await client.getObject(bucket, key)) hash.update(chunk)
    return hash.digest('hex')
  }
  return { inventory, sha256 }
}
const [source, target] = await Promise.all([connect(sourceFile), connect(targetFile)])
assert.deepEqual(target.inventory, source.inventory, '源与目标的完整对象清单不一致。')
const manifest = {}
const keys = [...source.inventory.keys()]
let cursor = 0
await Promise.all(Array.from({ length: 4 }, async () => {
  while (cursor < keys.length) {
    const key = keys[cursor++]
    const [before, after] = await Promise.all([source.sha256(key), target.sha256(key)])
    assert.equal(before, after, '对象内容不一致：' + key)
    manifest[key] = { sha256: before, size: source.inventory.get(key) }
  }
}))
await writeFile(manifestFile, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
console.log('对象内容逐一核对通过', keys.length)
