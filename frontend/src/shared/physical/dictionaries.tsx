import { createContext, useContext, useEffect, useMemo, type ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { isAxiosError } from 'axios'
import {
  builtinPhysicalDictionaries,
  physicalDictionaryCodes,
  physicalDictionaryDefaults,
  physicalDictionariesResource,
  type PhysicalDictionarySnapshot,
} from '../../../../src/dictionaries-contract'
import type { PointDefinition } from '../../../../src/data-sources-contract'
import { apiClient } from '../api/client'

const enumDefaults: Record<string, Record<string, string>> = {
  direction: { forward: '正转', reverse: '反转' },
  mode: { forward: '正向通行', reverse: '反向通行' },
}

function vocabulary({ categories, source }: PhysicalDictionarySnapshot) {
  const names = new Map(categories.device_point_name.map(({ key, label }) => [key, label]))
  const choices = new Map(categories.device_enum_label.map(option => [option.key, option]))
  const quality = new Map(categories.point_quality.map(({ key, label }) => [key, label]))
  const types = categories.point_value_type.map(({ key, label }) => ({ key: key as PointDefinition['type'], label }))
  const accessModes = categories.point_access_mode.map(({ key, label }) => ({
    key: key as PointDefinition['access'], label, full: `${label} (${key.toUpperCase()})`,
  }))
  return {
    types,
    accessModes,
    qualities: categories.point_quality,
    standardPoints: categories.device_point_name.filter(option => source === 'builtin' || option.fromDictionary),
    pointName(name: string | undefined, pointKey: string) {
      return name && name !== pointKey ? name : names.get(pointKey) ?? pointKey
    },
    pointTypeLabel({ type, unit }: Pick<PointDefinition, 'type' | 'unit'>) {
      const label = types.find(option => option.key === type)?.label ?? type
      return unit ? label + ' · ' + unit : label
    },
    accessLabel(access: PointDefinition['access']) {
      const label = physicalDictionaryDefaults.point_access_mode[access]
      return accessModes.find(option => option.key === access) ?? { label, full: `${label} (${access.toUpperCase()})` }
    },
    qualityLabel(key: string | undefined) {
      return key === undefined ? '—' : quality.get(key) ?? key
    },
    formatPointValue(
      { pointKey, type, unit }: Pick<PointDefinition, 'pointKey' | 'unit'> & { type?: PointDefinition['type'] },
      value: PointDefinition['initialValue'] | null,
    ) {
      if (value == null) return '—'
      if (typeof value === 'boolean') {
        if (pointKey === 'fault') return value ? '故障' : '正常'
        if (pointKey === 'running') return value ? '运行中' : '已停机'
        return value ? '开启' : '关闭'
      }
      if (type === 'enum' && typeof value === 'string') {
        const option = choices.get(value)
        const defaults = Object.hasOwn(enumDefaults, pointKey) ? enumDefaults[pointKey] : undefined
        const contextualLabel = defaults && Object.hasOwn(defaults, value) ? defaults[value] : undefined
        return option?.fromDictionary ? option.label : contextualLabel ?? option?.label ?? value
      }
      return typeof value === 'number' && unit ? `${value} ${unit}` : String(value)
    },
  }
}

const Dictionaries = createContext(vocabulary(builtinPhysicalDictionaries))

export function PhysicalDictionariesProvider({ children }: { children: ReactNode }) {
  const { data, refetch } = useQuery<PhysicalDictionarySnapshot | null>({
    queryKey: ['physical-dictionaries'],
    retry: false,
    staleTime: 1000,
    refetchInterval: query => query.state.data === null ? false : 5000,
    refetchOnWindowFocus: query => query.state.data !== null,
    refetchOnReconnect: query => query.state.data !== null,
    async queryFn({ signal }) {
      try {
        const response = await apiClient.get<{ data: PhysicalDictionarySnapshot }>(physicalDictionariesResource, { signal })
        const snapshot = response?.data
        if (snapshot && physicalDictionaryCodes.every(code => Array.isArray(snapshot.categories?.[code]))) return snapshot
      } catch (error) {
        // An older host without the aggregate endpoint only needs one probe.
        if (isAxiosError(error) && error.response?.status === 404) return null
      }
      return builtinPhysicalDictionaries
    },
  })
  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return
    const channel = new BroadcastChannel('tunnel-storage-profile')
    channel.onmessage = () => { void refetch() }
    return () => channel.close()
  }, [refetch])
  const value = useMemo(() => vocabulary(data ?? builtinPhysicalDictionaries), [data])
  return <Dictionaries.Provider value={value}>{children}</Dictionaries.Provider>
}

export function usePhysicalDictionaries(): ReturnType<typeof vocabulary> {
  return useContext(Dictionaries)
}
