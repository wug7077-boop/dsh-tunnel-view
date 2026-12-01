import assert from 'node:assert/strict'
import { readdir, readFile, stat } from 'node:fs/promises'
import { test } from 'node:test'

const index = new URL('../docs/reference/product-flows.md', import.meta.url)
const layers = [
  /^\.\.\/\.\.\/(?:packages\/dsh-seedthree-renderer\/)?test\/[\w-]+\.test\.js$/,
  /^\.\.\/\.\.\/e2e\/specs\/[\w-]+\.spec\.mjs$/,
  /^\.\.\/\.\.\/scripts\/[\w-]+\/[\w-]+\.mjs$/,
]
const links = cell => [...cell.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)].map(([, path]) => path)

test('产品流程索引可从 L1/L2/L3 入口反查，并收录全部实包用例文件', async () => {
  const markdown = await readFile(index, 'utf8')
  const rows = markdown.split('\n').filter(line => line.startsWith('| FLOW-'))
  const flows = new Set()
  const specs = new Set()
  for (const row of rows) {
    const cells = row.split('|').slice(1, -1).map(cell => cell.trim())
    assert.equal(cells.length, 5, row)
    const [id, title, ...coverage] = cells
    assert.match(id, /^FLOW-[A-Z]+-\d{2}$/)
    assert.ok(title && !flows.has(id), id)
    flows.add(id)
    for (const [layer, cell] of coverage.entries()) {
      const paths = links(cell)
      if (layer === 2 && cell === '—') continue
      assert.ok(paths.length, `${id} 缺少 L${layer + 1} 链接`)
      for (const path of paths) {
        assert.match(path, layers[layer], id)
        if (layer === 1) specs.add(path.split('/').at(-1))
      }
    }
  }
  const files = (await readdir(new URL('../e2e/specs/', import.meta.url))).filter(name => name.endsWith('.spec.mjs'))
  assert.ok(files.length > 0)
  assert.deepEqual([...specs].sort(), files.sort())
  for (const path of new Set(links(markdown))) {
    assert.ok((await stat(new URL(path, index))).isFile(), path)
  }
})
