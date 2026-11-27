/**
 * 动画目录的权威持久目标。
 * 与旧仓库 `dsh-plugin/src/shared/animation-rule/dto.ts`（基线 `febf821b4`）的 `PersistedAnimationTarget` 同形：
 * 持久 mesh 引用一律用 `nodePath`，数字 `meshNodeId` 不持久化。
 */
export type PersistedAnimationTarget =
  | { kind: 'modelMeshes'; modelId: number; nodePaths: string[] }
  | { kind: 'instanceMeshes'; instanceId: number; nodePaths: string[] }
  | { kind: 'instanceModule'; instanceId: number; moduleKey: string }
  | { kind: 'assemblyMember'; assemblyId: number; memberId: string }
