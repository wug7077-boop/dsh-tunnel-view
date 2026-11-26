// Preset IDs may be numbers or strings. JSON encoding keeps both identities distinct.
const sharedPrefix = 'vegetation-admin-draft-v2:'
const sessionKey = 'vegetation-admin-drafts-v2'
const selectionKey = 'vegetation-admin-selection-v2'
const legacyKey = 'vegetation-admin-drafts-v1'

export function equalValues(left, right) {
  if (left === right) return true
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object' ||
      Array.isArray(left) !== Array.isArray(right)) return false
  const keys = Object.keys(left)
  return keys.length === Object.keys(right).length &&
    keys.every(key => Object.hasOwn(right, key) && equalValues(left[key], right[key]))
}

export function createDraftStore(local, session) {
  const pending = new Map()
  let storageError = false
  const keyFor = id => sharedPrefix + JSON.stringify(id)
  function read(storage, key) {
    try { return JSON.parse(storage.getItem(key)) } catch { return null }
  }
  function write(storage, key, value) {
    try {
      if (value == null) storage.removeItem(key)
      else storage.setItem(key, JSON.stringify(value))
      return true
    } catch {
      storageError = true
      return false
    }
  }
  function isDraft(entry) {
    return entry?.draft?.config && entry.base?.config && !equalValues(entry.draft, entry.base)
  }
  const pairs = list => list.filter(entry => Array.isArray(entry) && entry.length === 2 &&
    (typeof entry[0] === 'string' || typeof entry[0] === 'number'))
  function migrate(storage) {
    const legacy = read(storage, legacyKey)
    if (!Array.isArray(legacy?.drafts) || !Array.isArray(legacy.bases)) return
    const bases = new Map(pairs(legacy.bases))
    let migrated = true
    for (const [id, draft] of pairs(legacy.drafts)) {
      const entry = { draft, base: bases.get(id) }
      if (isDraft(entry) && !read(local, keyFor(id))) {
        migrated = write(local, keyFor(id), entry) && migrated
        pending.set(id, entry)
      }
    }
    if (migrated) write(storage, legacyKey, null)
  }
  migrate(local)
  migrate(session)
  const restored = read(session, sessionKey)
  const selected = read(session, selectionKey)
  if (Array.isArray(restored)) {
    for (const [id, entry] of pairs(restored)) if (isDraft(entry)) pending.set(id, entry)
  } else if (selected == null) {
    // A newly opened editor can recover drafts from a closed tab. A returning tab
    // has its own selection and reads its own edits, including a clean selection.
    try {
      for (let i = 0; i < local.length; i++) {
        const key = local.key(i)
        if (!key?.startsWith(sharedPrefix)) continue
        const entry = read(local, key)
        if (isDraft(entry)) {
          try { pending.set(JSON.parse(key.slice(sharedPrefix.length)), entry) } catch { /* damaged key */ }
        }
      }
    } catch { storageError = true }
  }
  function rememberSession() {
    write(session, sessionKey, pending.size ? [...pending] : null)
  }
  if (pending.size) rememberSession()
  function discard(id) {
    const previous = pending.get(id)
    if (!previous) return
    // Another tab may already have backed up a different edit to the same preset.
    if (equalValues(read(local, keyFor(id)), previous)) write(local, keyFor(id), null)
    pending.delete(id)
    rememberSession()
  }
  return {
    pending, selected,
    get storageError() { return storageError },
    select(id) { write(session, selectionKey, id) },
    set(id, draft, base) {
      if (equalValues(draft, base)) return discard(id)
      const entry = { draft, base }
      pending.set(id, entry)
      write(local, keyFor(id), entry)
      rememberSession()
    },
    discard,
  }
}

// Apply only changes to the prepared form. An unchanged row keeps its original
// sparse representation when another row is added, edited or removed.
function applyChanges(raw, before, after) {
  if (equalValues(before, after)) return raw
  if (Array.isArray(before) && Array.isArray(after)) {
    const original = Array.isArray(raw) ? raw : []
    if (before.length === after.length) return after.map((value, i) => applyChanges(original[i], before[i], value))
    return after.map(value => {
      const i = before.indexOf(value)
      return i < 0 ? structuredClone(value) : original[i]
    })
  }
  if (!before || !after || typeof before !== 'object' || typeof after !== 'object' ||
      Array.isArray(before) || Array.isArray(after)) return structuredClone(after)
  const result = { ...raw }
  for (const key of Object.keys(after)) {
    if (!equalValues(before[key], after[key])) result[key] = applyChanges(result[key], before[key], after[key])
  }
  return result
}

export function applyConfigChanges(raw, before, after, action) {
  const config = applyChanges(raw, before, after)
  if (action === 'restore-first-species') {
    // Leaving mix mode takes the first row's complete settings, including empty
    // dictionaries. Removing the last row instead retains the main tree fallback.
    for (const key of ['species', 'seed', 'controls', 'lod']) config.trees[key] = structuredClone(after.trees[key])
  }
  // Legacy records can omit these groups. A first edit must supply all displayed
  // endpoints for validation while unrelated edits keep the original record sparse.
  if (!equalValues(before.trees.rings, after.trees.rings)) config.trees.rings = structuredClone(after.trees.rings)
  if (!equalValues(before.trees.farCard.farFade, after.trees.farCard.farFade)) config.trees.farCard.farFade = structuredClone(after.trees.farCard.farFade)
  return config
}
