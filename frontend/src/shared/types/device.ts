export interface DeviceMetrics {
  deviceId: string
  metrics: Record<string, number | string>
}

export interface DeviceTreeNode {
  id: string
  name: string
  type: string
  children?: DeviceTreeNode[]
}

export interface DeviceDataPayload {
  code: string
  values: Record<string, number | string>
  timestamp: number
}

export interface DeviceStateItem {
  assemblyCode: string
  meshNames: string[]
  dataSource: {
    code: string
    name: string
    deviceType: string | null
    status: string | null
    datapoints: Record<string, number | string> | null
    updatedAt: string | null
  } | null
}
