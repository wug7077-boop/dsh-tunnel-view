/** 字典条目（对应 GET /dictionaries/:code/items 返回项） */
export interface DictionaryItem {
  id: number
  dictionaryId: number
  key: string
  label: string
  sortOrder: number
  enabled: boolean
  /** 扩展信息（如 device_type 的 datapoints 模板 JSON 对象）；无则 null */
  extra: Record<string, unknown> | null
}
