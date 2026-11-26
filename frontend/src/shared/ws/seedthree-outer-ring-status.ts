/**
 * 更远环运行状态正式通道（P1-4 复审修订；canopy-sun-status 回归后改经
 * `createStatusChannel` 工厂）：大屏运行时 → admin 配置面板的同源发布/订阅。
 *
 * - 大屏侧：renderer 在外环状态变化时 `publishSeedthreeOuterRingStatus`；
 * - admin 侧：面板 `subscribeSeedthreeOuterRingStatus` 聚合显示；
 * - **快照回放**：面板后打开/刷新（晚订阅）也能看到当前状态——订阅时回放模块
 *   快照，并向在位发布方广播快照请求（跨 bundle/跨页面追平，见 status-channel.ts）；
 * - BroadcastChannel 不可用（测试/旧环境）时退化为纯模块快照，不发布、不炸；
 * - 消息只含状态摘要（无令牌、无用户数据）。
 */

import { createStatusChannel } from './status-channel'

/** 外环运行状态摘要（按 Mesh×物种一行；大屏聚合后发布） */
export interface SeedthreeOuterRingStatus {
  /** 绑定 Mesh 名（可读标识；同一 Mesh 多物种时各发一条） */
  mesh: string
  /** 物种键（单物种 = 该物种；多物种 = 'multi:<N>'） */
  species: string
  state: 'off' | 'pending' | 'ready' | 'fallback' | 'failed'
  requested: 'standard' | 'fine'
  effective: 'standard' | 'fine' | null
  reason: string | null
  /** 发布时刻（ms；admin 侧判新鲜度） */
  at: number
}

const CHANNEL_NAME = 'twin-stage-seedthree-outer-ring'

function isOuterRingStatus(v: unknown): v is SeedthreeOuterRingStatus {
  return (
    !!v &&
    typeof v === 'object' &&
    typeof (v as SeedthreeOuterRingStatus).mesh === 'string' &&
    typeof (v as SeedthreeOuterRingStatus).species === 'string'
  )
}

const channel = createStatusChannel<SeedthreeOuterRingStatus>(
  CHANNEL_NAME,
  st => `${st.mesh}\u0000${st.species}`,
  isOuterRingStatus,
)

/** 大屏侧：发布一条状态摘要（通道不可用时仍保留模块快照供同实例晚订阅） */
export function publishSeedthreeOuterRingStatus(
  status: Omit<SeedthreeOuterRingStatus, 'at'>,
): void {
  channel.publish({ ...status, at: Date.now() })
}

/** admin 侧：订阅状态摘要（含快照回放）；返回退订函数 */
export function subscribeSeedthreeOuterRingStatus(
  cb: (status: SeedthreeOuterRingStatus) => void,
): () => void {
  return channel.subscribe(cb)
}

/** 测试/诊断：清空模块快照（不影响通道监听） */
export function __resetSeedthreeOuterRingStatusForTests(): void {
  channel.__resetSnapshotForTests()
}
