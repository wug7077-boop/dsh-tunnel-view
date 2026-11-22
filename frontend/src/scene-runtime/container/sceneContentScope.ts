/**
 * G4（t30）两类集合：`businessObjects`（Assembly 业务对象）与 `sceneContents`
 * （未业务化的普通 mesh / 装饰实例）——（纯函数，无 React/three 依赖，不落库）。
 *
 * 契约（t7 二·B / 二·H）：
 *  - `businessObjects` **只**来自稳定 Assembly 身份；不得按名称、元模型名或 GLB 粒度猜测；
 *  - `sceneContents` 允许未建 Assembly 的普通 mesh / 装饰实例，以稳定 model/instance/mesh 目标
 *    参与显示与显隐；业务筛选与场景内容筛选**不能互相冒充**；
 *  - 业务匹配数（命中的目标）与当前挂载可执行数（诊断可执行且身份键非空）**分开**；
 *  - ObjectGroup 只**引用**已有 Assembly（或保存 selector 条件），不复制/占用成员几何、
 *    不改成员归属与主对象节点；对象组**存储由联动域承载**（`object_groups`/`object_group_refs`/
 *    `object_group_selectors`，WP-1 2026-09-16 落地）⇒ 本模块仍**只输出引用键**、不携带几何载荷，
 *    也不直接读写对象组表（消费经联动域公开接口）；
 *  - 身份一律走 G1 单一算法源（`ResolvedSceneTarget.key`），本模块不另立身份算法。
 */
import type { ResolvedSceneTarget, SceneTargetDiagnosis } from '@shared/types'

/** 业务对象（Assembly 身份；几何归属仍在 owner 轴上） */
export interface SceneBusinessObject {
  assemblyId: number
  /** G1 身份级键（= `ResolvedSceneTarget.key`） */
  targetKey: string
  diagnosis: SceneTargetDiagnosis
}

/** 场景内容项（无业务对象身份：普通 mesh / 装饰实例） */
export interface SceneContentItem {
  targetKey: string
  refKind: ResolvedSceneTarget['ref']['kind']
  meshNodeIds: number[]
  modelId?: number
  instanceId?: number
  diagnosis: SceneTargetDiagnosis
}

export interface SceneContentScope {
  businessObjects: SceneBusinessObject[]
  sceneContents: SceneContentItem[]
  /** 当前挂载**可执行**的目标键（业务匹配数 ≠ 可执行数） */
  mountableTargetKeys: string[]
}

/** 可执行诊断：`resolved` 正常、`incomplete` 仍可消费已解析部分（与挂载句柄同一口径） */
const MOUNTABLE_DIAGNOSES: ReadonlySet<SceneTargetDiagnosis> = new Set<SceneTargetDiagnosis>([
  'resolved',
  'incomplete',
])

export function resolveSceneContentScope(
  targets: readonly ResolvedSceneTarget[],
): SceneContentScope {
  const businessObjects: SceneBusinessObject[] = []
  const sceneContents: SceneContentItem[] = []
  const mountableTargetKeys: string[] = []
  const seenBusiness = new Set<string>()
  const seenContent = new Set<string>()

  for (const t of targets) {
    const key = t.key
    // 无归属轴（未解析出身份）：不参与两类集合，也不进入可执行集合
    if (key === null) continue

    if (t.assemblyId !== undefined) {
      if (!seenBusiness.has(key)) {
        seenBusiness.add(key)
        businessObjects.push({ assemblyId: t.assemblyId, targetKey: key, diagnosis: t.diagnosis })
      }
    } else {
      if (!seenContent.has(key)) {
        seenContent.add(key)
        sceneContents.push({
          targetKey: key,
          refKind: t.ref.kind,
          meshNodeIds: [...t.meshNodeIds],
          ...(t.modelId !== undefined ? { modelId: t.modelId } : {}),
          ...(t.instanceId !== undefined ? { instanceId: t.instanceId } : {}),
          diagnosis: t.diagnosis,
        })
      }
    }

    if (MOUNTABLE_DIAGNOSES.has(t.diagnosis) && !mountableTargetKeys.includes(key)) {
      mountableTargetKeys.push(key)
    }
  }

  return { businessObjects, sceneContents, mountableTargetKeys }
}

/** 对象组引用（只引用已有 Assembly；选择条件归联动域，本层不拥有） */
export interface ObjectGroupReference {
  id: string
  assemblyIds?: readonly number[]
}

/** 对象组解析结果：只含**引用键**（不复制成员几何、不携带可变状态） */
export interface ObjectGroupResolution {
  groupId: string
  /** 命中的已有 Assembly 目标键（空 = 无匹配；**不扩大到全场**） */
  targetKeys: string[]
  /** 失效引用（Assembly 不存在/不可解析）显式登记，不静默吞掉 */
  missingAssemblyIds: number[]
}

export function resolveObjectGroupTargets(
  groups: readonly ObjectGroupReference[],
  targets: readonly ResolvedSceneTarget[],
): ObjectGroupResolution[] {
  return groups.map(group => {
    const targetKeys: string[] = []
    const missingAssemblyIds: number[] = []
    for (const assemblyId of group.assemblyIds ?? []) {
      const hit = targets.find(
        t => t.assemblyId === assemblyId && t.key !== null && MOUNTABLE_DIAGNOSES.has(t.diagnosis),
      )
      if (hit?.key) {
        if (!targetKeys.includes(hit.key)) targetKeys.push(hit.key)
      } else {
        missingAssemblyIds.push(assemblyId)
      }
    }
    return { groupId: group.id, targetKeys, missingAssemblyIds }
  })
}
