import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

// Exercise the same prepare/validate entry points as the packaged page. React is never mounted.
const compiled = await build({
  entryPoints: ['frontend/src/admin/vegetation-editor.tsx'], bundle: true, write: false,
  platform: 'node', format: 'cjs', packages: 'external', jsx: 'automatic',
  alias: { legacy: './frontend/src/admin/domains/seedthree', '@shared': './frontend/src/shared' },
  define: { 'import.meta.env.DEV': 'false' },
})
const window = {}
runInNewContext(compiled.outputFiles[0].text, { window, require: createRequire(import.meta.url), structuredClone })
const editor = window.vegEditor
const record = () => ({ name: '草稿', config: editor.initial() })

test('distance、screen 和旧缺省距离口径回显原始三环，保存校验按当前口径取值', () => {
  for (const metric of ['distance', 'screen', undefined]) {
    const draft = record()
    const tree = draft.config.trees
    tree.farCard.lodMetric = metric
    tree.rings = { nearRadius: 95, middleRadius: 70, farRadius: 12 }
    assert.deepEqual(structuredClone(editor.prepare(draft.config).trees.rings), tree.rings)
    if (metric === 'screen') assert.equal(editor.validate(draft), null)
    else assert.match(editor.validate(draft), /近景.*不得大于中景/)
    tree.rings.middleRadius = 95
    assert.equal(editor.validate(draft), null, 'equal near/mid is valid; far is independent')
    for (const far of [-1, '50', NaN, null]) {
      tree.rings.farRadius = far
      assert.equal(editor.prepare(draft.config).trees.rings.farRadius, far)
      assert.match(editor.validate(draft), /远景水平覆盖/)
    }
    tree.rings.farRadius = 0
    for (const key of ['nearRadius', 'middleRadius']) {
      for (const bad of [0, -1, '50', Infinity, null]) {
        tree.rings[key] = bad
        if (metric === 'screen') assert.equal(editor.validate(draft), null)
        else assert.match(editor.validate(draft), /有限正数/)
      }
      tree.rings[key] = 95
    }
  }
})

test('两种手动淡出口径保留反向区间和非法颗粒，停用或自动推导时保留手动草稿', () => {
  for (const mode of ['perTree', 'unified']) {
    const draft = record()
    const tree = draft.config.trees
    const fade = tree.farCard.farFade
    Object.assign(fade, { enabled: true, mode, distance: { start: 500, end: 200 } })
    for (const quality of ['balanced', 'low', 'legacy']) {
      tree.farCard.quality = quality
      assert.deepEqual(structuredClone(editor.prepare(draft.config).trees.farCard.farFade), fade)
      assert.match(editor.validate(draft), /终点必须大于起点/)
    }
    for (const value of [-1, '4', null]) {
      fade.distance.start = value
      assert.match(editor.validate(draft), /起点必须/)
    }
    fade.distance.start = 0
    fade.distance.end = '20'
    assert.match(editor.validate(draft), /终点必须为有限数值/)
    fade.distance.end = 200
    for (const grain of [7, 148.5, 501, '100', null]) {
      fade.grain = grain
      assert.equal(editor.prepare(draft.config).trees.farCard.farFade.grain, grain)
      assert.match(editor.validate(draft), /8～500 的整数/)
    }
    fade.autoDistance = true
    assert.equal(editor.validate(draft), null)
    fade.autoDistance = false
    fade.enabled = false
    assert.equal(editor.validate(draft), null)
    assert.deepEqual(structuredClone(editor.prepare(draft.config).trees.farCard.farFade), fade)
  }
})

test('名称、三环、手动淡出按旧优先级阻断，旧记录缺少整组时只回显默认值', () => {
  const draft = record()
  const tree = draft.config.trees
  draft.name = '  '
  tree.rings.nearRadius = 100
  Object.assign(tree.farCard.farFade, { enabled: true, grain: 0 })
  assert.match(editor.validate(draft), /名称不能为空/)
  draft.name = '兼容'
  assert.match(editor.validate(draft), /近景.*中景/)
  delete tree.rings
  assert.match(editor.validate(draft), /颗粒/)
  delete tree.farCard
  tree.controls['future.hidden'] = 0
  const before = structuredClone(draft)
  const displayed = editor.prepare(draft.config)
  assert.equal(displayed.trees.rings.nearRadius, 35)
  assert.equal(displayed.trees.farCard.farFade.enabled, false)
  assert.equal(editor.validate(draft), null)
  assert.deepEqual(draft, before)
})
