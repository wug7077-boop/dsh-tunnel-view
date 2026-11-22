import type { ModelCatalog } from './container-asset-resolver'

const catalogProofKey = Symbol('immutable-catalog-proof')
const proofSecret = Symbol('catalog-proof-secret')
const unsupported = Symbol('unsupported-catalog-snapshot')

class ImmutableCatalogProof {
  readonly #catalog: ModelCatalog

  constructor(secret: symbol, catalog: ModelCatalog) {
    if (secret !== proofSecret) throw new TypeError('不可变目录证明无效')
    this.#catalog = catalog
    Object.freeze(this)
  }

  isFor(catalog: unknown): boolean {
    return this.#catalog === catalog && Array.isArray(catalog) && Object.isFrozen(catalog)
  }
}

Object.freeze(ImmutableCatalogProof.prototype)
Object.freeze(ImmutableCatalogProof)

/**
 * 仅为大目录创建独立持有的不可变副本。
 * 不支持的输入原样返回，不冻结原输入，也不触发其 getter。
 */
export function createImmutableCatalogSnapshot<T extends ModelCatalog>(catalog: T): T {
  if (!Array.isArray(catalog) || catalog.length < 1_000) return catalog
  if (getImmutableCatalogSnapshotIdentity(catalog) !== null) return catalog

  try {
    const clones = new WeakMap<object, object>()
    const active = new WeakSet<object>()
    const root = clonePlainData(catalog, clones, active)
    if (root === unsupported || !Array.isArray(root)) return catalog

    freezeGraph(root, root, new WeakSet<object>())
    const snapshot = root as T
    const proof = new ImmutableCatalogProof(proofSecret, snapshot as ModelCatalog)
    Object.defineProperty(snapshot, catalogProofKey, {
      value: proof,
      enumerable: false,
      writable: false,
      configurable: false,
    })
    Object.freeze(snapshot)
    return snapshot
  } catch {
    return catalog
  }
}

/** 仅对证明绑定的确切深冻结数组返回不透明证明身份。 */
export function getImmutableCatalogSnapshotIdentity(catalog: unknown): object | null {
  try {
    if (!Array.isArray(catalog) || !Object.isFrozen(catalog)) return null
    const descriptor = Object.getOwnPropertyDescriptor(catalog, catalogProofKey)
    if (
      !descriptor ||
      !('value' in descriptor) ||
      !(descriptor.value instanceof ImmutableCatalogProof)
    )
      return null
    return descriptor.value.isFor(catalog) ? descriptor.value : null
  } catch {
    return null
  }
}

export function isImmutableCatalogSnapshot(catalog: unknown): boolean {
  return getImmutableCatalogSnapshotIdentity(catalog) !== null
}

function clonePlainData(
  value: unknown,
  clones: WeakMap<object, object>,
  active: WeakSet<object>,
): unknown | typeof unsupported {
  if (value === null || typeof value === 'undefined') return value
  if (
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean' ||
    typeof value === 'bigint'
  )
    return value
  if (typeof value !== 'object') return unsupported
  if (active.has(value)) return unsupported
  const knownClone = clones.get(value)
  if (knownClone) return knownClone

  const isArray = Array.isArray(value)
  const prototype = Object.getPrototypeOf(value)
  if (
    isArray ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null
  )
    return unsupported

  const clone: object = isArray ? new Array((value as unknown[]).length) : Object.create(prototype)
  clones.set(value, clone)
  active.add(value)
  let lengthDescriptor: PropertyDescriptor | undefined
  for (const key of Reflect.ownKeys(value)) {
    if (isArray && key === 'length') {
      lengthDescriptor = Object.getOwnPropertyDescriptor(value, key)
      continue
    }
    if (typeof key !== 'string') return unsupported
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (!descriptor || !('value' in descriptor)) return unsupported
    const clonedValue = clonePlainData(descriptor.value, clones, active)
    if (clonedValue === unsupported) return unsupported
    Object.defineProperty(clone, key, { ...descriptor, value: clonedValue })
  }
  if (lengthDescriptor) Object.defineProperty(clone, 'length', lengthDescriptor)
  active.delete(value)
  return clone
}

function freezeGraph(value: object, root: object, visited: WeakSet<object>): void {
  if (visited.has(value)) return
  visited.add(value)
  for (const key of Reflect.ownKeys(value)) {
    if (Array.isArray(value) && key === 'length') continue
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (
      descriptor &&
      'value' in descriptor &&
      descriptor.value !== null &&
      typeof descriptor.value === 'object'
    ) {
      freezeGraph(descriptor.value, root, visited)
    }
  }
  if (value !== root) Object.freeze(value)
}
