import type {
  ModelId,
  ModelVersionId,
  ResourceIdentityIssue,
  VersionResourceRef,
} from '../types/asset-resource'

export type VersionResourceResult =
  { ok: true; resource: VersionResourceRef } | { ok: false; issue: ResourceIdentityIssue }

const positiveId = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0
const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {}

/** 只消费版本行的公开wire：id是真版本，model.id/modelId是业务模型。 */
export function normalizeVersionResource(
  row: unknown,
  origin: ResourceIdentityIssue['origin'],
): VersionResourceResult {
  const value = object(row)
  const relation = object(value.model).id
  const flat = value.modelId
  const fail = (
    code: ResourceIdentityIssue['code'],
    field: string,
    reason: string,
  ): VersionResourceResult => ({
    ok: false,
    issue: { code, severity: 'error', origin, field, reason },
  })
  if (
    (relation != null && !positiveId(relation)) ||
    (flat != null && !positiveId(flat)) ||
    (relation == null && flat == null)
  ) {
    return fail('resource-model-id-invalid', 'model.id/modelId', '版本资源缺少合法模型身份')
  }
  if (relation != null && flat != null && relation !== flat)
    return fail('resource-model-id-conflict', 'model.id/modelId', '模型身份两源冲突')
  if (!positiveId(value.id))
    return fail('resource-version-id-invalid', 'id', '版本资源缺少合法真实版本ID，不以模型ID补齐')
  if (typeof value.filePath !== 'string' || !value.filePath.trim())
    return fail('resource-asset-key-missing', 'filePath', '版本资源缺少文件定位')
  return {
    ok: true,
    resource: {
      kind: 'model-version',
      modelId: (relation ?? flat) as ModelId,
      versionId: value.id as ModelVersionId,
      assetKey: value.filePath,
    },
  }
}

/** 渲染和预取唯一的版本下载入口；品牌类型不能替代运行时防御。 */
export function isValidVersionResource(value: unknown): value is VersionResourceRef {
  const resource = object(value)
  return (
    resource.kind === 'model-version' &&
    positiveId(resource.modelId) &&
    positiveId(resource.versionId) &&
    typeof resource.assetKey === 'string' &&
    !!resource.assetKey.trim()
  )
}

export function resolveResourceDownload(resource: VersionResourceRef): string {
  if (!isValidVersionResource(resource)) {
    throw new Error('resource-identity-invalid：无法下载非法版本资源')
  }
  return `/api/model-versions/${resource.versionId}/download`
}
