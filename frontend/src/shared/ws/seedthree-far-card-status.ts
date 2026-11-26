/**
 * 旧远环（原远环三档）运行状态正式通道（2026-09-29 现有远环受光修复 · D 步骤）：
 * 大屏运行时 → admin 配置面板的同源发布/订阅，**与更远环（outer-ring）通道独立、
 * 不混记**——旧远环展示「请求画质档 / 实际生效档 / 回退原因」，新更远环状态另列。
 *
 * - 大屏侧：renderer 在旧远卡资产申请结算时 `publishSeedthreeFarCardStatus`；
 * - admin 侧：面板 `subscribeSeedthreeFarCardStatus` 聚合展示；
 * - 快照回放/跨实例握手见 `status-channel.ts`（面板后打开/刷新同样可解释当前档位）。
 *
 * ★ FC-01（实施方案 §11.2，2026-10-02）：身份版本 2——消息携带
 * runtime/viewport/container/mesh/renderer 结构化身份 + 代次 + 源合同诊断：
 * - 行键按结构化元组生成（JSON 数组，无分隔符碰撞）：同名 Mesh 同物种的多视口/
 *   多容器/多 Mesh 互不覆盖（旧实现 `mesh+species` 会相互覆盖）；
 * - v1 旧消息（无 identityVersion）落独立兼容行，admin 标注「视口／源信息未知」；
 * - 声明 identityVersion=2 却缺必要身份 = 无效诊断，直接丢弃，不伪装成旧消息；
 * - 同身份代次单调：迟到旧代 ready/off 不覆盖新代快照（发布侧按 identity 记忆最新代）；
 * - `pending` 状态：等待候选期间报告旧实际档（就绪后替换的中间态）。
 */

import { createStatusChannel } from './status-channel'

/** 旧远环运行状态摘要（v2 按身份元组一行；v1 按 Mesh 名×物种一行） */
export interface SeedthreeFarCardStatus {
  /** 绑定 Mesh 名（可读标识；v2 仅作显示，不作行键） */
  mesh: string
  /** 物种键（单物种 = 该物种；多物种 = 'multi:<N>' 或物种名） */
  species: string
  /** off = 树层关闭/解除绑定；pending = 候选构建中（旧表示仍在显示） */
  state: 'off' | 'pending' | 'ready' | 'fallback' | 'failed'
  /** 请求画质档（legacy/low/balanced） */
  requested: 'legacy' | 'low' | 'balanced'
  /** 实际生效档（null = 未取得资产） */
  effective: 'legacy' | 'low' | 'balanced' | null
  reason: string | null
  /** 发布时刻（ms；admin 侧判新鲜度——新鲜度显示用，不替代代次判断） */
  at: number
  // ---- 身份版本 2（§11.2；identityVersion=2 时下列身份字段全部必填，缺任一 = 无效诊断） ----
  identityVersion?: 2
  /** 一次页面运行标识（模块级常量；admin 与大屏是不同 bundle、各自成值） */
  runtimeId?: string
  /** 视口身份（PaneContext 'overview'/'detail'；单屏 = 'single'；不是 Mesh uuid） */
  viewportId?: string
  /** 视口当前容器 id（null = 未知/未绑定） */
  containerId?: string | null
  /** 绑定 Mesh 身份（对象 uuid；与 mesh 显示名分离） */
  meshId?: string
  /** renderer 生命周期标识（同语义槽多 Canvas 时区分） */
  rendererId?: string
  /** 本消息所属请求代次（同身份单调递增，不因组件重挂归零） */
  generation?: number
  /** 当前已挂载表示的代次（区分「最新申请」与「已挂载」） */
  activeGeneration?: number
  /** 等待候选标记（true = 候选构建中，旧表示仍在显示） */
  pending?: boolean
  // ---- 源合同诊断（资产就绪时填；legacy 无资产则为 null） ----
  /** 本次有效近环源缓存键（本仓资产身份，不含令牌/带凭据 URL） */
  sourceKey?: string | null
  /** 近环源 LOD 档（如 'LOD0'/'LOD2'） */
  sourceLod?: string | null
  /** 源降级原因（null/undefined = 未降级） */
  sourceDegraded?: string | null
  /** 已挂载资产的通道合同（增强验收必须指向 p2；旧资产/无资产为 null） */
  pipeline?: string | null
  directionSet?: string | null
  channelLayout?: string | null
  /** 图集字节（按上传尺寸估算；无资产为 null） */
  atlasBytes?: number | null
}

const CHANNEL_NAME = 'twin-stage-seedthree-far-card'

/** 一次页面运行标识（大屏/admin 各 bundle 一份；重启页面即换新） */
export const seedthreeFarCardRuntimeId = `rt-${Date.now().toString(36)}-${Math.random()
  .toString(36)
  .slice(2, 8)}`

const FAR_CARD_STATES: readonly string[] = ['off', 'pending', 'ready', 'fallback', 'failed']

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0
}

function isFarCardStatus(v: unknown): v is SeedthreeFarCardStatus {
  if (!v || typeof v !== 'object') return false
  const st = v as SeedthreeFarCardStatus
  if (!isNonEmptyString(st.mesh) || !isNonEmptyString(st.species)) return false
  if (!FAR_CARD_STATES.includes(st.state)) return false
  // §11.2：声明身份版本 2 却缺必要身份 → 无效诊断（不降级伪装成旧消息）
  if (st.identityVersion === 2) {
    if (
      !isNonEmptyString(st.runtimeId) ||
      !isNonEmptyString(st.viewportId) ||
      !isNonEmptyString(st.meshId) ||
      !isNonEmptyString(st.rendererId) ||
      typeof st.generation !== 'number' ||
      !('containerId' in st)
    ) {
      return false
    }
  }
  return true
}

/** v2 身份元组（不含 species：代次按 Mesh 身份单调，物种行共享） */
function v2IdentityTuple(st: SeedthreeFarCardStatus): Array<string | number | null> {
  return ['v2', st.runtimeId!, st.viewportId!, st.containerId ?? null, st.meshId!]
}

/**
 * 结构化行键（admin 合并与通道快照共用）：
 * v2 = runtime/viewport/container/mesh/specist 元组；v1 = 独立兼容行。
 * JSON 数组形式天然防分隔符碰撞。
 */
export function seedthreeFarCardRowKey(st: SeedthreeFarCardStatus): string {
  if (st.identityVersion === 2) return JSON.stringify([...v2IdentityTuple(st), st.species])
  return JSON.stringify(['v1', st.mesh, st.species])
}

const channel = createStatusChannel<SeedthreeFarCardStatus>(
  CHANNEL_NAME,
  seedthreeFarCardRowKey,
  isFarCardStatus,
)

/** 同身份已见最新代次（迟到旧代消息在此被丢弃） */
const lastGenerationByIdentity = new Map<string, number>()

/**
 * 大屏侧：发布一条旧远环状态摘要（通道不可用时仍保留模块快照）。
 * v2 消息按身份记忆最新代次：迟到旧代 ready/off 不覆盖新代快照。
 */
export function publishSeedthreeFarCardStatus(status: Omit<SeedthreeFarCardStatus, 'at'>): void {
  if (status.identityVersion === 2 && typeof status.generation === 'number') {
    const identityKey = JSON.stringify(v2IdentityTuple(status as SeedthreeFarCardStatus))
    const last = lastGenerationByIdentity.get(identityKey)
    if (last !== undefined && status.generation < last) return
    lastGenerationByIdentity.set(identityKey, status.generation)
  }
  channel.publish({ ...status, at: Date.now() })
}

/** admin 侧：订阅旧远环状态摘要（含快照回放）；返回退订函数 */
export function subscribeSeedthreeFarCardStatus(
  cb: (status: SeedthreeFarCardStatus) => void,
): () => void {
  return channel.subscribe(cb)
}

/** 只读快照（发布方回填 pending 的旧实际档/诊断用） */
export function seedthreeFarCardStatusSnapshot(): readonly SeedthreeFarCardStatus[] {
  return channel.snapshotItems()
}

/** 测试/诊断：清空模块快照与代次记忆 */
export function __resetSeedthreeFarCardStatusForTests(): void {
  channel.__resetSnapshotForTests()
  lastGenerationByIdentity.clear()
}
