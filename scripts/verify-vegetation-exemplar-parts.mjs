// Compare the individual source meshes with the actual near-equivalent capture used by the card baker.
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { build } from 'esbuild'

const { values } = parseArgs({ options: { inputs: { type: 'string' }, output: { type: 'string' } } })
assert.ok(values.inputs && values.output, 'Pass --inputs reference-inputs.json --output source-parts.json')
const fixture = JSON.parse(await readFile(values.inputs, 'utf8'))
const species = fixture.cases.filter(item => item.kind === 'species')
assert.equal(new Set(species.map(item => item.id)).size, 20)
const { outputFiles } = await build({
  stdin: { contents: `export { createTreesExemplar, prepareNearSourceCapture }
      from './packages/dsh-seedthree-renderer/src/frontend/src/scene-runtime/seedthree/engine.ts'`,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)) },
  platform: 'node', format: 'esm', bundle: true, write: false, minify: true, logLevel: 'error',
})
const { createTreesExemplar, prepareNearSourceCapture } = await import(
  'data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))
function geometry(mesh) {
  return { vertices: mesh.geometry.attributes.position.count, indices: mesh.geometry.index?.count ?? null }
}

const result = []
for (const item of species) {
  const { species: id, controls, lod, seed } = item.config.trees
  assert.equal(id, item.id)
  const { exemplar } = await createTreesExemplar({ species: id, controls, lod, seed, level: 'LOD0' })
  const source = []
  exemplar.traverse(mesh => {
    if (mesh.isMesh) source.push({ name: mesh.name, kind: mesh.isInstancedMesh ? 'cards' : 'mesh',
      cardRows: mesh.isInstancedMesh ? mesh.count : 1, ...geometry(mesh),
      material: mesh.material.type, alphaTest: mesh.material.alphaTest })
  })
  const capture = prepareNearSourceCapture(exemplar, seed)
  try {
    const retained = capture.source.children.map(mesh => ({
      ...geometry(mesh), kind: mesh.userData.isTreeCard ? 'cards' : 'mesh',
      count: mesh.count, material: mesh.material.type, alphaTest: mesh.material.alphaTest,
    }))
    const expected = [...source.filter(part => part.kind === 'mesh'), ...source.filter(part => part.kind === 'cards')]
    assert.deepEqual(retained.map(({ kind, vertices, indices, alphaTest, count }) => [kind, vertices, indices, alphaTest, count]),
      expected.map(({ kind, vertices, indices, alphaTest, cardRows }) => [kind, vertices, indices, alphaTest, cardRows]), id)
    result.push({ species: id, source, capture: retained })
  } finally {
    capture.release()
  }
}
await writeFile(values.output, JSON.stringify(result, null, 2) + '\n')
console.log(result.length + ' original species retain every near mesh and card row')
