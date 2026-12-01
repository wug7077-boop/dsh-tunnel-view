import type {} from '@deepseek-ai/cordis'

export const dictionariesService = 'tunnelDictionaries'
export const dictionariesPath = '/twin/api/dictionaries'
export const dictionariesPage = '/twin/dictionaries'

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

export interface DictionariesService {
  listCategories(): Promise<DictionaryCategory[]>
  /** 条目按 sortOrder、id 升序；enabledOnly 只返回启用条目。 */
  listItems(code: string, options?: { enabledOnly?: boolean }): Promise<DictionaryItem[]>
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
