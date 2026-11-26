import { isGpuInvalidating } from '../../rendering/resourceOwners/gpu-asset-owner'
import type * as THREE from 'three'

/** 旧远环图集准入：renderer 为域，同键含在途申请只扣一份；每次申请持有独立租约。 */
export type FarCardBudgetOwner = object | string
interface Entry {
  bytes: number
  refs: number
  committed: boolean
  limit: number
  retained: boolean
}
interface Domain {
  used: number
  assets: Map<string, Entry>
}
let rendererDomains = new WeakMap<object, Domain>()
const compatibilityDomains = new Map<string, Domain>()
function domain(owner: FarCardBudgetOwner): Domain {
  let d = typeof owner === 'string' ? compatibilityDomains.get(owner) : rendererDomains.get(owner)
  if (!d) {
    d = { used: 0, assets: new Map() }
    if (typeof owner === 'string') compatibilityDomains.set(owner, d)
    else rendererDomains.set(owner, d)
  }
  return d
}
export function farCardBudgetStats(owner: FarCardBudgetOwner): {
  used: number
  reserved: number
  resident: number
  assets: number
} {
  const d = domain(owner)
  let reserved = 0,
    resident = 0
  for (const entry of d.assets.values()) {
    if (entry.committed) resident += entry.bytes
    else reserved += entry.bytes
  }
  return { used: d.used, reserved, resident, assets: d.assets.size }
}
export function farCardBudgetHas(owner: FarCardBudgetOwner, key: string): boolean {
  return domain(owner).assets.has(key)
}
export function resetFarCardBudget(): void {
  rendererDomains = new WeakMap()
  compatibilityDomains.clear()
}
export interface FarCardBudgetLease {
  commit: (actualBytes: number) => boolean
  /** 共用 JS 纹理可在本域无引用后仍保留 GPU 副本，全部 dispose 前保守占额。 */
  retainUntilTextureDispose: (textures: readonly THREE.Texture[]) => void
  release: () => void
}
export function reserveFarCardBytes(
  owner: FarCardBudgetOwner,
  key: string,
  bytes: number,
  limit: number,
): FarCardBudgetLease | null {
  if (!Number.isFinite(bytes) || bytes < 0 || !Number.isFinite(limit) || limit < 0) return null
  const d = domain(owner)
  let entry = d.assets.get(key)
  if (!entry) {
    if (d.used + bytes > limit) return null
    entry = { bytes, refs: 0, committed: false, limit, retained: false }
    d.assets.set(key, entry)
    d.used += bytes
  }
  const current = entry
  current.refs++
  let released = false
  const removeEntry = () => {
    if (d.assets.get(key) !== current) return
    d.assets.delete(key)
    d.used = Math.max(0, d.used - current.bytes)
  }
  return {
    commit(actualBytes) {
      if (
        released ||
        d.assets.get(key) !== current ||
        !Number.isFinite(actualBytes) ||
        actualBytes < 0
      )
        return false
      if (current.committed) return actualBytes === current.bytes
      // 只有比预留新增的字节需要再次准入；其他申请不能挤掉已持有的预留。
      const next = d.used - current.bytes + actualBytes
      if (actualBytes > current.bytes && next > current.limit) return false
      d.used = next
      current.bytes = actualBytes
      current.committed = true
      return true
    },
    retainUntilTextureDispose(textures) {
      if (released || d.assets.get(key) !== current || !current.committed || current.retained)
        return
      const pending = new Set(textures)
      if (pending.size === 0) return
      current.retained = true
      const onDispose = (event: { target: THREE.Texture }) => {
        if (isGpuInvalidating(event.target)) return
        event.target.removeEventListener('dispose', onDispose)
        pending.delete(event.target)
        // 整组纹理同步销毁时也等最后一张，不能在首张事件里提前准入。
        if (pending.size === 0) {
          current.retained = false
          removeEntry()
        }
      }
      pending.forEach(texture => texture.addEventListener('dispose', onDispose))
    },
    release() {
      if (released) return
      released = true
      if (d.assets.get(key) !== current) return
      if (--current.refs === 0 && !current.retained) removeEntry()
    },
  }
}
