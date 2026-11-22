/**
 * t149 / D6-F1·F4：资产范围**预览** + 内容转 Assembly **旧范围预览**面板（管理端）。
 *
 * 关键行为（可断言）：
 *  - F1（AC-06）：**编辑面三形态**（整模型 / mesh 子集 / 实例来源）恒呈现（缺席形态为 0，来源在面板内声明）
 *    + 「**资源已加载 vs 几何已纳入**」的差异表；`rangeComplete=false` 时给出显式告警
 *    （加载成功 ≠ 范围正确）；未提供已加载集合时**不显示任何已加载数字**；
 *  - F4：转装配前展示**将新增的 mesh** 与 warning（禁止无提示扩大整模型）；
 *  - **未提供 scope ⇒ 显式「不可用 + 原因」，不显示 0**。
 *
 * 口径：全部事实来自 `previewAssetRange` / `compareLoadedVsIncluded` /
 * `previewAssemblyConversion`（只消费 G4 `resolveSceneContentScope` 输出）。
 */
import { Alert, Card, Col, Empty, Row, Space, Statistic, Table, Tag, Typography } from 'antd'
import type { SceneContentScope } from '../../../scene-runtime/container/sceneContentScope'
import {
  previewAssetRange,
  compareLoadedVsIncluded,
  previewAssemblyConversion,
  viewEditableRangeForms,
} from './assetRangePreview'

export interface AssetRangePreviewPanelProps {
  scope: SceneContentScope | null | undefined
  /** 渲染器/资产工厂实际装载的 mesh（**不得**用「模型加载成功」充当） */
  loadedMeshNodeIds?: readonly number[]
  /** 转装配预览入参（提供时才渲染 F4 区块） */
  conversion?: { assemblyId: number; assemblyMeshNodeIds: readonly number[] }
  unavailableReason?: string
}

const UNAVAILABLE_DEFAULT =
  '容器解析目标由运行时提供（G4 resolveSceneContentScope）；管理端尚未接入该解析结果 ⇒ 范围预览不可用（不显示 0）'

export default function AssetRangePreviewPanel({
  scope,
  loadedMeshNodeIds,
  conversion,
  unavailableReason = UNAVAILABLE_DEFAULT,
}: AssetRangePreviewPanelProps) {
  if (!scope) {
    return (
      <Card size="small" title="资产范围预览（D6-F1）">
        <Alert
          type="warning"
          showIcon
          message="范围预览不可用"
          description={
            <Typography.Text data-testid="asset-range-unavailable-reason">
              {unavailableReason}
            </Typography.Text>
          }
        />
      </Card>
    )
  }

  const preview = previewAssetRange(scope)
  // AC-06：三形态视图（G4 refKind 的展示投影；缺席形态为 0，未归类形态不声称几何）
  const formsView = viewEditableRangeForms(scope)
  const formRows: Array<{
    testId: string
    label: string
    count: number
    meshes: number
    meshKnown: boolean
    targetKeys: string[]
  }> = [
    ...formsView.forms.map(f => ({
      testId: `range-form-${f.form}`,
      label: f.label,
      count: f.count,
      meshes: f.meshNodeIds.length,
      meshKnown: true,
      targetKeys: f.targetKeys,
    })),
    ...formsView.unclassified.map(u => ({
      testId: `range-form-unclassified-${u.kind}`,
      label: `未归类（refKind=${u.kind}）`,
      count: u.count,
      meshes: 0,
      meshKnown: false,
      targetKeys: [] as string[],
    })),
  ]
  const diff = loadedMeshNodeIds ? compareLoadedVsIncluded(scope, loadedMeshNodeIds) : null
  const conversionPreview = conversion ? previewAssemblyConversion(scope, conversion) : null

  return (
    <Space direction="vertical" size="small" style={{ width: '100%' }}>
      <Card size="small" title="资产范围预览（D6-F1）">
        <Row gutter={16}>
          <Col span={6}>
            <Statistic title="范围内目标" value={preview.total} />
          </Col>
          <Col span={6}>
            <Statistic title="业务对象（Assembly）" value={preview.businessCount} />
          </Col>
          <Col span={6}>
            <Statistic title="场景内容（未业务化）" value={preview.contentCount} />
          </Col>
          <Col span={6}>
            <Statistic title="几何已纳入（mesh）" value={preview.includedMeshNodeIds.length} />
          </Col>
        </Row>
        <Space wrap size={6} style={{ marginTop: 8 }}>
          {Object.entries(preview.byRefKind).map(([kind, count]) => (
            <Tag key={kind} data-testid={`range-kind-${kind}`}>
              {kind}: {count}
            </Tag>
          ))}
        </Space>
      </Card>

      <Card size="small" title="范围形态（整模型 / mesh 子集 / 实例来源）">
        <Space direction="vertical" size={2} style={{ width: '100%' }}>
          {formRows.map(row => (
            <Typography.Text key={row.testId} data-testid={row.testId}>
              {row.label}：目标 {row.count}
              {row.meshKnown
                ? ` · 几何已纳入（mesh）${row.meshes}`
                : ' · 几何未展开（未归类形态不声称几何）'}
              {row.targetKeys.length > 0 ? ` · 目标键 ${row.targetKeys.join('、')}` : ''}
            </Typography.Text>
          ))}
        </Space>
        <Typography.Text
          type="secondary"
          data-testid="range-source-note"
          style={{ display: 'block', marginTop: 8 }}
        >
          数字来源：三形态目标数 = G4 resolveSceneContentScope 的 sceneContents[].refKind
          展示投影（同一 refKind
          换分组，**不做二次判定**）；业务对象（Assembly）在业务轴单列（上方「业务对象（Assembly）」），
          不并入三形态。缺席形态显示 0 —— 该 0 来自 G4 事实，不是占位数字。
        </Typography.Text>
      </Card>

      <Card size="small" title="资源已加载 ≠ 几何已纳入（D6-F1 核心区别）">
        {!diff ? (
          <Empty
            description="未提供「资源已加载」集合（须由渲染器/资产工厂提供，不得用加载成功代替）"
            image={Empty.PRESENTED_IMAGE_SIMPLE}
          />
        ) : (
          <Space direction="vertical" size={4} style={{ width: '100%' }}>
            <Typography.Text data-testid="loaded-vs-included">
              已加载 {loadedMeshNodeIds?.length ?? 0} / 已纳入 {preview.includedMeshNodeIds.length}
              ： 交集 {diff.both.length}、仅纳入 {diff.includedOnly.length}、仅加载{' '}
              {diff.loadedOnly.length}
            </Typography.Text>
            {!diff.rangeComplete && (
              <Alert
                type="warning"
                showIcon
                message="范围未闭环：不得以「资源已加载」代替「范围正确」"
                description={
                  <Space direction="vertical" size={2}>
                    {diff.includedOnly.length > 0 && (
                      <Typography.Text>
                        范围内但未加载的 mesh：{diff.includedOnly.join('、')}
                      </Typography.Text>
                    )}
                    {diff.loadedOnly.length > 0 && (
                      <Typography.Text>
                        已加载但越界的 mesh：{diff.loadedOnly.join('、')}
                      </Typography.Text>
                    )}
                  </Space>
                }
              />
            )}
          </Space>
        )}
      </Card>

      {conversionPreview && (
        <Card size="small" title="内容转 Assembly 的旧范围预览（D6-F4）">
          <Table
            size="small"
            pagination={false}
            dataSource={[
              {
                key: 'targets',
                item: '装配已有目标键',
                value: conversionPreview.assemblyTargetKeys.join('、') || '（无）',
              },
              {
                key: 'included',
                item: '当前已纳入 mesh',
                value: conversionPreview.currentIncludedMeshNodeIds.join('、') || '（无）',
              },
              {
                key: 'added',
                item: '转换将新增 mesh',
                value: conversionPreview.addedMeshNodeIds.join('、') || '（无）',
              },
            ]}
            columns={[
              { title: '项', dataIndex: 'item', width: 180 },
              { title: '值', dataIndex: 'value' },
            ]}
          />
          {conversionPreview.warning && (
            <Alert
              style={{ marginTop: 8 }}
              type="error"
              showIcon
              message="禁止无提示扩大整模型显示"
              description={
                <Typography.Text data-testid="assembly-conversion-warning">
                  {conversionPreview.warning}
                </Typography.Text>
              }
            />
          )}
        </Card>
      )}
    </Space>
  )
}
