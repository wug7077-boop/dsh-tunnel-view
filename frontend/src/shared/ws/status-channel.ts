/**
 * 跨页面状态通道工厂（canopy-sun-status 回归修补的通用化）：
 * 大屏运行时 → admin 面板的同源发布/订阅（BroadcastChannel）+ **快照回放**。
 *
 * 旧实现只发瞬时消息：晚订阅（面板后打开/刷新）收不到任何当前状态。本工厂补三件事：
 * - **模块内快照**：publish 时按 key 保留最新一条；subscribe 时先同步回放快照
 *   （同模块实例内的晚订阅立即可见）；
 * - **跨实例握手**：subscribe 同时广播「快照请求」；其他模块实例（大屏与 admin 是
 *   不同 bundle、模块状态不共享；跨 document 时 BroadcastChannel 也无历史）收到后
 *   把自己的快照重发一遍 → 晚订阅跨 bundle/跨页面也能追平；
 * - **通道常驻**：发布方保留常驻监听以应答快照请求（旧实现每次发布即关通道，
 *   结构上不可能应答）。
 *
 * 安全性：通道不可用（测试/旧环境）时整体退化为「纯模块快照」——发布/订阅仍经
 * 快照语义工作，绝不抛错；消息只含状态摘要（无令牌、无用户数据）。
 */

/** 信封消息（wire format；与裸状态消息区分，避免把状态字段误当控制指令） */
type Envelope<T> =
  | { __s3StatusChannel: 1; kind: 'status'; item: T }
  | { __s3StatusChannel: 1; kind: 'snapshot-request' }

export interface StatusChannel<T> {
  /** 发布一条状态（更新快照 + 广播；通道不可用时只更新快照） */
  publish: (item: T) => void
  /** 订阅：先同步回放当前快照，再监听后续广播（含他实例应答的快照重发） */
  subscribe: (cb: (item: T) => void) => () => void
  /** 只读快照（发布方回填参考态/诊断用；不触发订阅） */
  snapshotItems: () => readonly T[]
  /** 测试/诊断：清空模块快照（通道保持） */
  __resetSnapshotForTests: () => void
}

export function createStatusChannel<T>(
  name: string,
  keyOf: (item: T) => string,
  isValid: (item: unknown) => item is T,
): StatusChannel<T> {
  // 快照：key → 最新一条（大屏侧与 admin 侧各持有一份本模块实例，各自维护）
  let snapshot = new Map<string, T>()
  const subscribers = new Set<(item: T) => void>()
  let channel: BroadcastChannel | null = null

  function openChannel(): BroadcastChannel | null {
    if (channel) return channel
    try {
      channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(name) : null
    } catch {
      channel = null
    }
    if (!channel) return null
    channel.addEventListener('message', (ev: MessageEvent) => {
      const data = ev.data as Envelope<T> | undefined
      if (!data || typeof data !== 'object') return
      if ((data as Envelope<T>).__s3StatusChannel !== 1) return
      if (data.kind === 'snapshot-request') {
        // 他实例晚订阅：重发本实例快照（status 消息不会再触发请求，无循环）
        for (const item of snapshot.values()) post({ __s3StatusChannel: 1, kind: 'status', item })
        return
      }
      if (data.kind === 'status' && isValid(data.item)) {
        const item = data.item
        snapshot.set(keyOf(item), item)
        for (const cb of subscribers) cb(item)
      }
    })
    return channel
  }

  function post(msg: Envelope<T>): void {
    const ch = openChannel()
    if (!ch) return
    try {
      ch.postMessage(msg)
    } catch {
      // 结构化克隆失败等：状态通道不影响主链路
    }
  }

  return {
    publish(item: T): void {
      if (!isValid(item)) return
      snapshot.set(keyOf(item), item)
      // 同模块实例的订阅者直接本地投递（通道不回投自身，见 subscribe 侧跨实例接收）
      for (const cb of subscribers) cb(item)
      post({ __s3StatusChannel: 1, kind: 'status', item })
    },
    subscribe(cb: (item: T) => void): () => void {
      subscribers.add(cb)
      const ch = openChannel()
      // ① 同模块实例：先回放本地快照（晚订阅立即可见，不依赖通道）
      for (const item of snapshot.values()) cb(item)
      // ② 跨模块实例/跨页面：请求在位发布方重发其快照（无应答者时静默）
      if (ch) post({ __s3StatusChannel: 1, kind: 'snapshot-request' })
      return () => {
        subscribers.delete(cb)
      }
    },
    snapshotItems(): readonly T[] {
      return [...snapshot.values()]
    },
    __resetSnapshotForTests(): void {
      snapshot = new Map()
    },
  }
}
