import {
  registerOwnedCacheTextures,
  ownedCacheGpuTextures,
} from '../../rendering/resourceOwners/gpu-asset-owner'
import type * as THREE from 'three'
import type { OuterRingCardAsset } from './types'
import { outerRingCardCacheKey } from './types'
import type { OuterRingCardDescriptor } from './types'

/**
 * canopy 图集缓存：与旧卡资产缓存（engine.ts farCardAssetCache）**独立实例、
 * 独立键空间**（`s3canopy|...`），引用计数 + 并发去重 + 订阅取消语义与旧卡一致。
 * 单订阅者取消不中断其他等待者；最后一个引用释放时唯一纹理集合 dispose。
 * 不 import engine（保持 engine → canopy 单向依赖，避免 CJS bundle 循环初始化）。
 */

interface CanopyCacheEntry {
  asset: OuterRingCardAsset
  refs: number
}

interface CanopyInflightEntry {
  promise: Promise<OuterRingCardAsset | null>
  subscribers: number
  controller: AbortController
}

const canopyAssetCache = new Map<string, CanopyCacheEntry>()
const canopyAssetInflight = new Map<string, CanopyInflightEntry>()

/** canopy 纹理集合释放（双 DataTexture；几何/材质不在此——模板归调用方） */
function disposeOuterRingCardAsset(asset: OuterRingCardAsset): void {
  for (const tex of asset.textures) tex.dispose()
}

/** await 期间被取消 → resolve null（与 engine.ts 旧卡缓存同语义：正常卸载不算失败） */
function awaitUnlessAborted<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T | null> {
  return new Promise<T | null>((resolve, reject) => {
    const settle = (fn: () => void) => {
      signal?.removeEventListener('abort', onAbort)
      fn()
    }
    const onAbort = () => settle(() => resolve(null))
    if (signal?.aborted) {
      onAbort()
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    promise.then(
      v => settle(() => resolve(v)),
      e => settle(() => reject(e)),
    )
  })
}

/** 引用计数获取 canopy 图集（同键并发去重；signal 取消只解除本订阅者） */
export async function acquireOuterRingCardAsset(
  descriptor: OuterRingCardDescriptor,
  build: (request: {
    source: THREE.Object3D
    descriptor: OuterRingCardDescriptor
    signal: AbortSignal
  }) => Promise<OuterRingCardAsset | null>,
  opts: { source: THREE.Object3D; signal?: AbortSignal },
): Promise<OuterRingCardAsset | null> {
  const key = outerRingCardCacheKey(descriptor)
  if (opts.signal?.aborted) return null
  const hit = canopyAssetCache.get(key)
  if (hit) {
    hit.refs++
    return hit.asset
  }

  let entry = canopyAssetInflight.get(key)
  if (!entry) {
    const controller = new AbortController()
    const promise = build({
      source: opts.source,
      descriptor,
      signal: controller.signal,
    }).catch(() => null)
    entry = { promise, subscribers: 0, controller }
    canopyAssetInflight.set(key, entry)
    void promise.then(asset => {
      if (canopyAssetInflight.get(key) === entry) canopyAssetInflight.delete(key)
      if (!asset) return
      if (controller.signal.aborted) {
        disposeOuterRingCardAsset(asset)
        return
      }
      registerOwnedCacheTextures(asset, asset.textures)
      canopyAssetCache.set(key, { asset, refs: 0 })
    })
  }
  const inflight = entry
  inflight.subscribers++
  const onAbort = () => {
    inflight.subscribers--
    if (inflight.subscribers <= 0) inflight.controller.abort()
  }
  opts.signal?.addEventListener('abort', onAbort, { once: true })
  try {
    if (opts.signal?.aborted) {
      onAbort()
      return null
    }
    const asset = await awaitUnlessAborted(inflight.promise, opts.signal)
    if (!asset || opts.signal?.aborted) return null
    const cached = canopyAssetCache.get(key)
    if (cached) cached.refs++
    else canopyAssetCache.set(key, { asset, refs: 1 })
    return asset
  } finally {
    opts.signal?.removeEventListener('abort', onAbort)
  }
}

/** 释放引用（最后一个 → 纹理释放并出缓存；重复释放 no-op；异常键不误伤） */
export function releaseOuterRingCardAsset(key: string, asset: OuterRingCardAsset | null): void {
  if (!asset) return
  const entry = canopyAssetCache.get(key)
  if (!entry || entry.asset !== asset) return
  entry.refs--
  if (entry.refs > 0) return
  canopyAssetCache.delete(key)
  disposeOuterRingCardAsset(asset)
}

/** 测试/诊断：清空缓存并释放全部资产 */
export function __resetOuterRingCardAssetCacheForTests(): void {
  for (const entry of canopyAssetCache.values()) disposeOuterRingCardAsset(entry.asset)
  canopyAssetCache.clear()
  for (const entry of canopyAssetInflight.values()) entry.controller.abort()
  canopyAssetInflight.clear()
}

/** 该键当前引用数（诊断） */
export function outerRingCardAssetRefCount(key: string): number {
  return canopyAssetCache.get(key)?.refs ?? 0
}

export function ownedCanopyGpuTextures(key: string) {
  const e = canopyAssetCache.get(key)
  return e ? ownedCacheGpuTextures(e.asset) : []
}
