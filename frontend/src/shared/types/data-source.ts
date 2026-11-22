export interface DataSource {
  id: number
  code: string
  name: string
  deviceType: string | null
  currentValues: Record<string, unknown> | null
  protocol: string | null
  protocolConfig: Record<string, unknown> | null
  createdAt: string
  updatedAt: string
}

export interface DatapointDef {
  key: string
  name: string
  unit?: string
  type: 'number' | 'enum' | 'text'
  options?: { label: string; value: string; dataValue?: number }[]
  dataType?: string
}

export interface DatapointsTemplate {
  datapoints: DatapointDef[]
}
