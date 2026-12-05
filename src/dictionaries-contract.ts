import type {} from '@deepseek-ai/cordis'

export const dictionariesService = 'tunnelDictionaries'
export const dictionariesPath = '/twin/api/dictionaries'
export const dictionariesPage = '/twin/dictionaries'
export const physicalDictionariesResource = '/physical-dictionaries'

export const physicalDictionaryDefaults = {
  point_value_type: { boolean: '开关', number: '数值', enum: '枚举', string: '文本' },
  point_access_mode: { ro: '只读', rw: '读写' },
  point_quality: { good: '正常', bad: '异常', stale: '过期' },
  device_point_name: {
    running: '运行状态',
    direction: '运转方向',
    rpm: '风机转速',
    fault: '故障报警',
    mode: '指示模式',
    bearing_temp: '轴承温度',
    motor_current: '电机电流',
    power_voltage: '供电电压',
    coPpm: 'CO 浓度',
  },
  device_enum_label: {
    forward: '正向',
    reverse: '反向',
    prohibited: '禁止通行',
    off: '关闭',
    green_arrow: '绿箭通行',
    red_cross: '红叉禁行',
  },
} as const

export type PhysicalDictionaryCode = keyof typeof physicalDictionaryDefaults
export const physicalDictionaryCodes = Object.keys(physicalDictionaryDefaults) as PhysicalDictionaryCode[]

export function fixedPhysicalDictionaryKeys(code: string): string[] {
  if (code === 'point_value_type' || code === 'point_access_mode' || code === 'point_quality') {
    return Object.keys(physicalDictionaryDefaults[code])
  }
  return []
}

export interface PhysicalDictionaryOption {
  key: string
  label: string
  /** 启用的字典条目；默认文案也可作为展示兜底。 */
  fromDictionary: boolean
}

export interface PhysicalDictionarySnapshot {
  source: 'builtin' | 'dictionaries'
  categories: Record<PhysicalDictionaryCode, PhysicalDictionaryOption[]>
}

export const builtinPhysicalDictionaries: PhysicalDictionarySnapshot = {
  source: 'builtin',
  categories: Object.fromEntries(physicalDictionaryCodes.map(code => [
    code, Object.entries(physicalDictionaryDefaults[code]).map(([key, label]) => ({ key, label, fromDictionary: false })),
  ])) as PhysicalDictionarySnapshot['categories'],
}

export interface DictionaryCategory {
  id: number
  code: string
  name: string
  remark: string
  isBuiltin: boolean
  revision: number
  itemCount: number
  enabledItemCount: number
}

export interface DictionaryItem {
  id: number
  categoryId: number
  key: string
  label: string
  sortOrder: number
  enabled: boolean
  isBuiltin: boolean
  revision: number
}

/** 供装配定型与业务对象使用的字典条目，带所属类别的编码与名称。 */
export interface PlacementObjectType {
  categoryCode: string
  categoryName: string
  key: string
  label: string
  enabled: boolean
}

export interface DictionaryReadOptions {
  enabledOnly?: boolean
  timeoutMs?: number
  signal?: AbortSignal
}

export interface DictionariesService {
  /** Aborted when this instance stops serving dictionary data. */
  readonly signal?: AbortSignal
  listCategories(): Promise<DictionaryCategory[]>
  /** 条目按 sortOrder、id 升序；enabledOnly 只返回启用条目。 */
  listItems(code: string, options?: DictionaryReadOptions): Promise<DictionaryItem[]>
  /**
   * 设备类型与设施构件类型的条目，默认只含启用项。
   * 传入 enabledOnly: false 时连同停用项一起返回，供调用方识别字典来源。
   */
  listPlacementObjectTypes(options?: { enabledOnly?: boolean }): Promise<PlacementObjectType[]>
  /** 字典变更通知；监听方在收到通知后自行重新读取。 */
  subscribe(listener: () => void): () => void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    tunnelDictionaries: DictionariesService
  }
}
