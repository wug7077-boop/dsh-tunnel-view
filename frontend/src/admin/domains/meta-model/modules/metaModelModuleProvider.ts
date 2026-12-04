import { apiClient } from '@shared/api/client'
import type { MetaModelModule, MetaModelModuleInput } from './moduleContract'

export const ANIMATION_DOMAIN_PENDING_MESSAGE =
  '动画规则域尚未落地（t30/t31）：此处仅保留入口，不在元模型域另存动画配置。'

export interface MetaModelModuleProvider {
  readonly kind: 'mock' | 'http'
  list(metaModelId: number): Promise<MetaModelModule[]>
  save(
    metaModelId: number,
    input: MetaModelModuleInput,
    selfKey?: string,
    baseline?: MetaModelModule[],
  ): Promise<MetaModelModule>
  saveBatch?(
    metaModelId: number,
    inputs: MetaModelModuleInput[],
    baseline?: MetaModelModule[],
  ): Promise<MetaModelModule[]>
  remove(metaModelId: number, moduleKey: string, baseline?: MetaModelModule[]): Promise<void>
}

/** 后端出参（D-23 规范：`pivot`/`axis` = 元组；缺省字段**不出现**；不含 `metaModelId`） */
interface ModuleWire {
  moduleKey: string
  name: string
  meshNodeIds?: number[]
  pivot?: [number, number, number]
  axis?: [number, number, number]
  revision: number
  /** U6：关键词辅助配置创作意图（原样透传；形状权威在服务端 selection-preview 面） */
  selectionRule?: unknown
  /** U6：上次解析依据的模板形状指纹（可空） */
  selectionSourceFingerprint?: string | null
}

/** 出参归一：补身份字段 `metaModelId`；缺省 `meshNodeIds`/轴心落 `[]`/`null`（与前端契约同形） */
function fromWire(metaModelId: number, w: ModuleWire): MetaModelModule {
  return {
    metaModelId,
    moduleKey: w.moduleKey,
    name: w.name,
    meshNodeIds: w.meshNodeIds ? [...w.meshNodeIds] : [],
    pivot: w.pivot ?? null,
    axis: w.axis ?? null,
    revision: w.revision,
    // U6：关键词辅助两字段原样透传（读侧不解析不重构；形状守卫在消费点 readModuleSelectionRule）
    ...(w.selectionRule !== undefined ? { selectionRule: w.selectionRule } : {}),
    ...(w.selectionSourceFingerprint != null
      ? { selectionSourceFingerprint: w.selectionSourceFingerprint }
      : {}),
  }
}

/**
 * 入参形状（对齐后端 `validateModuleInput`）：轴心**只在有值时出现** ——
 * `null` 会被后端判非法（`normalizeVec3(null) ⇒ undefined ⇒ module-pivot-invalid`），
 * 故「未填写轴心」必须**省略字段**而非传 `null`。
 * U6：`selectionRule`/`selectionSourceFingerprint` 有值时一并回传——写路径为**全量替换**语义，
 * 不回传会把已保存的关键词配置洗成 null（破坏既有数据）。
 */
function toWire(m: MetaModelModule): Record<string, unknown> {
  return {
    moduleKey: m.moduleKey,
    name: m.name,
    meshNodeIds: [...m.meshNodeIds],
    ...(m.pivot ? { pivot: [...m.pivot] } : {}),
    ...(m.axis ? { axis: [...m.axis] } : {}),
    revision: m.revision,
    ...(m.selectionRule !== undefined ? { selectionRule: m.selectionRule } : {}),
    ...(m.selectionSourceFingerprint != null
      ? { selectionSourceFingerprint: m.selectionSourceFingerprint }
      : {}),
  }
}

/** 后端错误信封（`{ code, data, message, details? }`）→ 可读文案（**如实透传**，不吞真实错误） */
function describeApiError(err: unknown): string {
  const message = (err as { response?: { data?: { message?: unknown } } })?.response?.data?.message
  if (typeof message === 'string' && message !== '') return message
  const fallback = (err as Error)?.message
  return fallback && fallback !== '' ? fallback : '元模型模块操作失败（无错误详情）'
}

/** 真实接口实现（`GET/PUT /meta-models/:id/modules`；写路径为全量替换语义） */
export function createHttpMetaModelModuleProvider(): MetaModelModuleProvider {
  const endpoint = (metaModelId: number) => `/meta-models/${metaModelId}/modules`

  /** 读整表（写路径的合并基线；失败**显式抛错**，不返回空表冒充「没有模块」） */
  const readAll = async (metaModelId: number): Promise<MetaModelModule[]> => {
    try {
      const res = await apiClient.get<{ code: number; data?: ModuleWire[] }>(endpoint(metaModelId))
      return (res.data ?? []).map(w => fromWire(metaModelId, w))
    } catch (err) {
      throw new Error(describeApiError(err), { cause: err })
    }
  }

  /** 整表替换：提交的列表即唯一真相（未出现的模块被服务端删除） */
  const replaceAll = async (
    metaModelId: number,
    modules: MetaModelModule[],
    baseline: MetaModelModule[],
  ): Promise<MetaModelModule[]> => {
    try {
      const res = await apiClient.put<{ code: number; data?: ModuleWire[] }>(
        endpoint(metaModelId),
        {
          modules: modules.map(toWire),
          expectModules: baseline.map(({ moduleKey, revision }) => ({ moduleKey, revision })),
        },
      )
      return (res.data ?? []).map(w => fromWire(metaModelId, w))
    } catch (err) {
      throw new Error(describeApiError(err), { cause: err })
    }
  }

  return {
    kind: 'http',
    list: readAll,
    async save(metaModelId, input, selfKey, baseline) {
      const current = baseline ?? (await readAll(metaModelId))
      const previousKey = selfKey ?? input.moduleKey
      const previous = current.find(m => m.moduleKey === previousKey)
      const next: MetaModelModule = {
        metaModelId,
        moduleKey: input.moduleKey,
        name: input.name,
        meshNodeIds: [...input.meshNodeIds],
        pivot: input.pivot ?? null,
        axis: input.axis ?? null,
        revision: (previous?.revision ?? 0) + 1,
        ...(input.selectionRule !== undefined
          ? { selectionRule: input.selectionRule }
          : previous?.selectionRule !== undefined
            ? { selectionRule: previous.selectionRule }
            : {}),
        ...(input.selectionSourceFingerprint !== undefined
          ? { selectionSourceFingerprint: input.selectionSourceFingerprint }
          : previous?.selectionSourceFingerprint != null
            ? { selectionSourceFingerprint: previous.selectionSourceFingerprint }
            : {}),
      }
      const saved = await replaceAll(metaModelId, [
        ...current.filter(m => m.moduleKey !== previousKey),
        next,
      ], current)
      return saved.find(m => m.moduleKey === next.moduleKey) ?? next
    },
    async saveBatch(metaModelId, inputs, baseline) {
      const current = baseline ?? (await readAll(metaModelId))
      const byKey = new Map(current.map(m => [m.moduleKey, m]))
      const nextList: MetaModelModule[] = inputs.map(input => {
        const previous = byKey.get(input.moduleKey)
        const changed =
          !previous ||
          previous.name !== input.name ||
          previous.meshNodeIds.length !== input.meshNodeIds.length ||
          previous.meshNodeIds.some((id, idx) => id !== input.meshNodeIds[idx]) ||
          input.selectionRule !== undefined ||
          input.selectionSourceFingerprint !== undefined
        return {
          metaModelId,
          moduleKey: input.moduleKey,
          name: input.name,
          meshNodeIds: [...input.meshNodeIds],
          pivot: input.pivot ?? previous?.pivot ?? null,
          axis: input.axis ?? previous?.axis ?? null,
          revision: changed ? (previous?.revision ?? 0) + 1 : previous.revision,
          ...(input.selectionRule !== undefined
            ? { selectionRule: input.selectionRule }
            : previous?.selectionRule !== undefined
              ? { selectionRule: previous.selectionRule }
              : {}),
          ...(input.selectionSourceFingerprint !== undefined
            ? { selectionSourceFingerprint: input.selectionSourceFingerprint }
            : previous?.selectionSourceFingerprint != null
              ? { selectionSourceFingerprint: previous.selectionSourceFingerprint }
              : {}),
        }
      })
      return replaceAll(metaModelId, nextList, current)
    },
    async remove(metaModelId, moduleKey, baseline) {
      const current = baseline ?? (await readAll(metaModelId))
      await replaceAll(
        metaModelId,
        current.filter(m => m.moduleKey !== moduleKey),
        current,
      )
    },
  }
}

/* ------------------------------------------------------------------ *
 * Mock 夹具（与成员候选来源同一批；仅用于 UI 推进）
 * ------------------------------------------------------------------ */

const MOCK_MODULES: Record<number, MetaModelModule[]> = {
  // 车道指示器（D-2 替代风机的代表性夹具）：灯头可绕轴旋转，面板为静态模块
  4901: [
    {
      metaModelId: 4901,
      moduleKey: 'lampHead',
      name: '灯头',
      meshNodeIds: [571001, 571002],
      pivot: [0, 1.2, 0],
      axis: [0, 1, 0],
      revision: 1,
    },
    {
      metaModelId: 4901,
      moduleKey: 'lampPanel',
      name: '面板',
      meshNodeIds: [571003],
      pivot: null,
      axis: null,
      revision: 1,
    },
  ],
  // 拱圈：静态土建构件，无模块（如实空表）
  4847: [],
  4853: [],
}

export function createMockMetaModelModuleProvider(): MetaModelModuleProvider {
  const store: Record<number, MetaModelModule[]> = JSON.parse(JSON.stringify(MOCK_MODULES))

  return {
    kind: 'mock',
    async list(metaModelId) {
      return (store[metaModelId] ?? []).map(m => ({ ...m }))
    },
    async save(metaModelId, input, selfKey) {
      const list = store[metaModelId] ?? (store[metaModelId] = [])
      const idx = selfKey ? list.findIndex(m => m.moduleKey === selfKey) : -1
      const previous = idx >= 0 ? list[idx] : undefined
      const next: MetaModelModule = {
        metaModelId,
        moduleKey: input.moduleKey,
        name: input.name,
        meshNodeIds: [...input.meshNodeIds],
        pivot: input.pivot ?? null,
        axis: input.axis ?? null,
        revision: (idx >= 0 ? list[idx].revision : 0) + 1,
        // U6：与 http 分支同款继承（输入显式 > 既有值 > 缺省）
        ...(input.selectionRule !== undefined
          ? { selectionRule: input.selectionRule }
          : previous?.selectionRule !== undefined
            ? { selectionRule: previous.selectionRule }
            : {}),
        ...(input.selectionSourceFingerprint !== undefined
          ? { selectionSourceFingerprint: input.selectionSourceFingerprint }
          : previous?.selectionSourceFingerprint != null
            ? { selectionSourceFingerprint: previous.selectionSourceFingerprint }
            : {}),
      }
      if (idx >= 0) list[idx] = next
      else list.push(next)
      return { ...next }
    },
    async remove(metaModelId, moduleKey) {
      const list = store[metaModelId] ?? []
      store[metaModelId] = list.filter(m => m.moduleKey !== moduleKey)
    },
  }
}

let mockSingleton: MetaModelModuleProvider | null = null

export function resolveMetaModelModuleProvider(kind: 'mock' | 'http'): MetaModelModuleProvider {
  if (kind === 'http') return createHttpMetaModelModuleProvider()
  mockSingleton = mockSingleton ?? createMockMetaModelModuleProvider()
  return mockSingleton
}

/** 重置 mock 单例（仅供用例隔离夹具状态；产品路径不得调用） */
export function resetMockMetaModelModuleProvider(): void {
  mockSingleton = null
}

/** 实例 → 模块（供成员选择器；先解析实例所属元模型） */
export async function listModulesForInstance(
  instanceId: number,
  metaModelIdOf: (instanceId: number) => number | undefined,
  kind: 'mock' | 'http',
): Promise<MetaModelModule[]> {
  const metaModelId = metaModelIdOf(instanceId)
  if (metaModelId == null) {
    throw new Error(`实例 ${instanceId} 未找到所属元模型，无法读取模块（不猜测）`)
  }
  return resolveMetaModelModuleProvider(kind).list(metaModelId)
}
