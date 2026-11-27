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
const module = { exports: {} }
runInNewContext(compiled.outputFiles[0].text, { module, exports: module.exports, require: createRequire(import.meta.url), structuredClone })
const editor = module.exports.vegEditor
const record = () => ({ name: '草稿', config: editor.initial() })

function browserStorage() {
  const entries = new Map()
  return {
    get length() { return entries.size },
    key: i => [...entries.keys()][i] ?? null,
    getItem: k => entries.get(k) ?? null,
    removeItem: k => entries.delete(k),
    setItem: (k, v) => entries.set(k, v),
  }
}

test('只升级有修改的旧草稿，干净视图不缓存服务端副本，撤销后不再恢复', () => {
  const local = browserStorage(), session = browserStorage()
  const base = { name: '旧值', config: { trees: { seed: 7 }, extension: false } }
  const reordered = { name: base.name, config: { extension: false, trees: { seed: 7 } } }
  const draft = { ...base, name: '自己修改' }
  local.setItem('vegetation-admin-drafts-v1', JSON.stringify({
    bases: [[1, base], [2, base], ['new', base]], drafts: [[1, reordered], [2, draft], ['new', draft]],
  }))
  const store = editor.createDraftStore(local, session)
  assert.deepEqual([...store.pending.keys()], [2, 'new'])
  assert.equal(local.getItem('vegetation-admin-drafts-v1'), null)
  assert.equal(local.length, 2)
  store.select('new')
  const reload = editor.createDraftStore(local, session)
  assert.equal(reload.selected, 'new')
  assert.deepEqual(structuredClone(reload.pending.get('new')), { draft, base })
  reload.set('new', reordered, base)
  reload.discard(2)
  assert.equal(local.length, 0)
  assert.equal(editor.createDraftStore(local, session).pending.size, 0)
})

test('干净标签回访读取服务端，两份有修改的标签分别恢复自己的草稿和冲突基线', () => {
  const local = browserStorage(), a = browserStorage(), b = browserStorage()
  const left = editor.createDraftStore(local, a), right = editor.createDraftStore(local, b)
  const original = record(), first = { ...original, name: '标签一草稿' }, second = { ...original, name: '标签二草稿' }
  left.select(1); right.select(1)
  left.set(1, first, original)
  assert.equal(editor.createDraftStore(local, b).pending.size, 0)
  assert.deepEqual(structuredClone(editor.createDraftStore(local, browserStorage()).pending.get(1)), { draft: first, base: original })
  right.set(1, second, original)
  left.set('new', first, { ...original, name: '' })
  assert.deepEqual(structuredClone(editor.createDraftStore(local, a).pending.get(1)), { draft: first, base: original })
  assert.deepEqual(structuredClone(editor.createDraftStore(local, b).pending.get(1)), { draft: second, base: original })
  left.discard(1)
  const recovered = editor.createDraftStore(local, browserStorage())
  assert.deepEqual(structuredClone(recovered.pending.get(1)), { draft: second, base: original })
  assert.equal(recovered.pending.get('new').draft.name, first.name)
  right.discard(1); left.discard('new')
  assert.equal(local.length, 0)
})

test('混交增删改保留原始稀疏行与扩展值，恢复单物种整份替换前行参数', () => {
  const raw = record().config
  const first = { species: 'whiteOak', seed: 9, controls: { height: 12, future: false }, lod: {}, extension: [null, 0] }
  const hidden = { species: 'redMaple', weight: 0, extension: true }
  const sparse = { species: 'whiteOak', rowExtension: { seed: false } }
  Object.assign(raw.trees, { controls: { 'paramOverrides.downAngle.1': 83 }, lod: { old: 9 }, speciesMix: [first, hidden, sparse] })
  const before = editor.prepare(raw), rows = before.trees.speciesMix
  assert.equal(rows.length, 3)
  function change(patch, action) {
    return structuredClone(editor.applyConfigChanges(raw, before, { ...before, trees: { ...before.trees, ...patch } }, action))
  }
  const added = { species: 'whiteOak', seed: 1, weight: 1, controls: {}, lod: {} }
  assert.deepEqual(change({ speciesMix: [...rows, added] }).trees.speciesMix, [first, hidden, sparse, added])
  assert.deepEqual(change({ speciesMix: [rows[0], rows[2]] }).trees.speciesMix, [first, sparse])
  assert.deepEqual(change({ speciesMix: [rows[0], rows[1], { ...rows[2], seed: 67 }] }).trees.speciesMix,
    [first, hidden, { ...sparse, seed: 67 }])
  const { species, seed, controls, lod } = first
  const single = change({ species, seed, controls, lod, speciesMix: [] }, 'restore-first-species').trees
  assert.deepEqual(single.controls, first.controls)
  assert.deepEqual(single.lod, {})
  assert.equal(single.species, first.species)
  assert.equal(single.seed, first.seed)
  assert.deepEqual(change({ speciesMix: [] }).trees.controls, raw.trees.controls)
  assert.deepEqual(raw.trees.speciesMix, [first, hidden, sparse])
})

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
