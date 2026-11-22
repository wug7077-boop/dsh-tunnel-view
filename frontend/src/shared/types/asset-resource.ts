declare const modelIdBrand: unique symbol
declare const modelVersionIdBrand: unique symbol

/** 品牌仅用于区分身份，HTTP输入仍须运行时校验。 */
export type ModelId = number & { readonly [modelIdBrand]: 'model' }
export type ModelVersionId = number & { readonly [modelVersionIdBrand]: 'model-version' }

export interface VersionResourceRef {
  kind: 'model-version'
  modelId: ModelId
  versionId: ModelVersionId
  assetKey: string
}

export interface ResourceIdentityIssue {
  code:
    | 'resource-model-id-invalid'
    | 'resource-model-id-conflict'
    | 'resource-version-id-invalid'
    | 'resource-asset-key-missing'
  severity: 'error'
  origin: 'ordinary' | 'instance'
  field: string
  reason: string
}
