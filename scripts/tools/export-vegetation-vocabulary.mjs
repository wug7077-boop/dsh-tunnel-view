// Regenerate the admin plugin's offline vocabulary from the same upstream
// endpoints and blank-draft constant consumed by the legacy editor.
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { build } from 'esbuild'

const [legacyAddress, legacyCheckout, destination] = process.argv.slice(2)
assert.ok(legacyAddress && legacyCheckout && destination,
  'Usage: node scripts/tools/export-vegetation-vocabulary.mjs <legacy URL> <legacy source checkout> <output.json>')
const base = new URL(legacyAddress)
assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(base.hostname), 'Use a local legacy instance')

async function get(path) {
  const response = await fetch(new URL('/twin/api/' + path, base), { signal: AbortSignal.timeout(60000) })
  assert.ok(response.ok, path + ' returned HTTP ' + response.status)
  const body = await response.json()
  assert.equal(body.code, 0, path)
  return body.data
}

const [species, shaderRows, constants] = await Promise.all([
  get('seedthree/species'), get('shaders'),
  build({
    stdin: {
      contents: "export { DEFAULT_SEEDTHREE_PRESET_CONFIG } from './frontend/src/shared/types/seedthree-config.ts'",
      resolveDir: resolve(legacyCheckout), loader: 'ts',
    },
    bundle: true, write: false, platform: 'node', format: 'esm',
  }),
])
assert.ok(Array.isArray(species) && species.length && new Set(species.map(s => s.key)).size === species.length)
const schemasBySpecies = Object.fromEntries(await Promise.all(species.map(async item => {
  const schema = await get('seedthree/schema/' + encodeURIComponent(item.key))
  assert.equal(schema.species, item.key)
  return [item.key, schema]
})))
const source = Buffer.from(constants.outputFiles[0].contents).toString('base64')
const { DEFAULT_SEEDTHREE_PRESET_CONFIG: defaultConfig } = await import('data:text/javascript;base64,' + source)
const shaders = shaderRows.map(({ id, name, type, config }) => ({ id, name, type, config }))
  .sort((a, b) => a.id.localeCompare(b.id, 'en'))
const catalog = { schemaVersion: 1, species, schemasBySpecies, defaultConfig, shaders }
await writeFile(destination, JSON.stringify(catalog, null, 2) + '\n')
