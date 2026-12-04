import { useQuery } from '@tanstack/react-query'
import { Link, useNavigate } from 'react-router-dom'
import { Popconfirm, Switch } from 'antd'
import { modelsApi } from '@shared/api/models'
import type { Model } from '@shared/types'
import { projectModelTagAssignment } from '@shared/utils/model-tag-assignment'
import {
  DetailActions,
  DetailCard,
  EmptyState,
  NoticeBar,
  PropertyGrid,
  SectionHead,
  ShellBadge,
  ShellRule,
  TagList,
} from '../../components/pageShell'
import { IconArrow, IconSearch } from '../../components/navIcons'

/**
 * 模型管理页右侧内联详情卡（admin-shell-home-01 方案 §五 / U4）。
 *
 * 结构对齐设计稿 `modelDetail()`：eyebrow「ASSET DETAIL」+ 名称 + 徽标行 +
 * 预览插画位（`.page-shell-model-preview` 渐变框）+ property-grid +
 * 空间标签 tag-list + 场景引用块（已引用 / 未引用 / 来源失败未确认三态）+ 动作组。
 * 只读展示；写动作（标签编辑 / 启停 / 删除）经 props 回调交由页面既有 Modal /
 * mutation 承载，本组件不自带业务请求。样式全部消费 pageShell 槽位类与 kit token。
 */

/** 发布状态口径：列表取数无独立 status 字段，**有当前版本（资源快照）= 已发布**，
 *  无版本（仅登记名称）= 草稿——与「发布版本作为资源快照」的模型语义一致 */
// eslint-disable-next-line react-refresh/only-export-components
export function modelPublishStatus(m: Pick<Model, 'currentVersion'>): 'published' | 'draft' {
  return m.currentVersion != null ? 'published' : 'draft'
}

/** 文件大小展示（口径同 ModelDetail.formatFileSize / ModelMetadata 本地实现；
 *  无字节数时返回「—」而非 0，避免把缺数误读为空文件） */
// eslint-disable-next-line react-refresh/only-export-components
export function formatAssetSize(bytes?: number): string {
  if (!bytes) return '—'
  const i = Math.floor(Math.log(bytes) / Math.log(1024))
  const size = bytes / Math.pow(1024, i)
  return `${size.toFixed(i === 0 ? 0 : 2)} ${['B', 'KB', 'MB', 'GB'][i]}`
}

/** 资源格式：取当前版本文件扩展名大写（.glb → GLB）；无版本返回 null */
function formatExt(filePath?: string): string | null {
  const ext = filePath?.split('.').pop()
  return ext && filePath?.includes('.') ? ext.toUpperCase() : null
}

export interface ModelDetailCardProps {
  /** 当前选中模型（null = 无选中，渲染空态） */
  model: Model | null
  /**
   * 容器引用（来自页面既有 refsByModel 索引）：
   * `null` = 引用来源读取失败（未确认，不冒充未引用）；`[]` = 确认未引用
   */
  containerRefs: Array<{ id: string; level: string }> | null
  /** 编辑标签（打开页面既有标签编辑 Modal） */
  onEditTags: (model: Model) => void
  /** 启用/停用切换（页面既有 toggleEnabled mutation） */
  onToggleEnabled: (model: Model) => void
  /** 删除（Popconfirm 确认后调用页面既有单删 mutation） */
  onDelete: (model: Model) => void
}

/** 预览插画（设计稿 `spatialVisual()` 同源线框，与 U3 hero 插画一致；
 *  描边色以 kit token 内联，路径不改） */
function PreviewVisual() {
  return (
    <svg viewBox="0 0 300 180" aria-hidden="true" focusable="false">
      <path
        style={{ fill: 'var(--color-surface-sunken)', stroke: 'var(--color-border)' }}
        d="m24 112 125-66 124 44-121 72z"
      />
      <path
        style={{ stroke: 'var(--color-border-strong)' }}
        d="m24 112 128 50 121-72M61 92l126 50M99 71l126 49M62 128l123-64M104 145l123-65"
      />
      <path
        style={{ stroke: 'var(--color-success-mark)' }}
        d="M65 103c20-11 52-28 86-22s57 15 87 9"
      />
      <path
        style={{ stroke: 'var(--color-border-strong)' }}
        d="M84 100V70c0-30 52-30 52 0v37M121 81V51c0-30 52-30 52 0v36M158 82V54c0-30 52-30 52 0v40"
      />
      <path
        style={{ stroke: 'var(--color-success-mark)' }}
        d="M99 72c0-17 22-17 22 0v22M136 54c0-17 22-17 22 0v25M173 57c0-17 22-17 22 0v27"
      />
      <circle
        style={{ fill: 'var(--color-success-mark)', stroke: 'var(--color-success-mark)' }}
        cx="65"
        cy="103"
        r="3"
      />
      <circle
        style={{ fill: 'var(--color-success-mark)', stroke: 'var(--color-success-mark)' }}
        cx="238"
        cy="90"
        r="3"
      />
      <path style={{ stroke: 'var(--color-border-strong)' }} d="M238 90v-30h25M65 103v30H35" />
    </svg>
  )
}

export default function ModelDetailCard({
  model,
  containerRefs,
  onEditTags,
  onToggleEnabled,
  onDelete,
}: ModelDetailCardProps) {
  const navigate = useNavigate()
  const currentVersion = model?.currentVersion ?? null
  // 网格数量来自当前版本元数据（与 ModelDetail 的 ModelMetadata 同一取数键，可共享缓存）
  const { data: metadataRes } = useQuery({
    queryKey: ['model-metadata', currentVersion?.id],
    queryFn: () => modelsApi.getMetadata(currentVersion!.id),
    enabled: !!currentVersion,
  })
  const meshCount = metadataRes?.data?.meshCount

  if (!model) {
    return (
      <DetailCard label="模型详情">
        <EmptyState
          icon={<IconSearch />}
          title="选择一项资产"
          description="左侧点击模型行后，此处查看模型的基础信息、标签与场景引用。"
        />
      </DetailCard>
    )
  }

  const published = modelPublishStatus(model) === 'published'
  const instanceManaged = projectModelTagAssignment(model).mode === 'instance-managed'
  const tags = model.tags ?? []

  return (
    <DetailCard label="模型详情" eyebrow="ASSET DETAIL" title={model.name}>
      <div className="page-shell-badge-row">
        <ShellBadge tone={published ? 'success' : 'warning'}>
          {published ? '已发布' : '草稿'}
        </ShellBadge>
        <ShellBadge tone={model.isInstance ? 'info' : 'neutral'}>
          {model.isInstance ? '实例模型' : '普通模型'}
        </ShellBadge>
        <ShellBadge tone="data">
          {currentVersion ? `版本 ${currentVersion.version}` : '无版本'}
        </ShellBadge>
        {model.enabled === false && <ShellBadge tone="danger">已停用</ShellBadge>}
      </div>

      <div className="page-shell-model-preview">
        <PreviewVisual />
        <span className="page-shell-preview-caption">资产缩略图 · 布局示意</span>
      </div>

      <PropertyGrid
        items={[
          { label: '模型标识', value: `#${model.id}` },
          {
            label: '资源格式',
            value: currentVersion ? (formatExt(currentVersion.filePath) ?? '—') : '—',
          },
          {
            label: '文件大小',
            value: currentVersion ? formatAssetSize(currentVersion.fileSize) : '—',
          },
          { label: '网格数量', value: meshCount ?? '—' },
        ]}
      />

      <ShellRule />

      <SectionHead
        title="空间标签"
        trailing={
          <Link to="/tags" className="page-shell-text-link">
            查看组织 <IconArrow />
          </Link>
        }
      />
      {tags.length > 0 ? (
        <TagList>
          {tags.map(item => (
            <ShellBadge key={item.tag.id}>{item.tag.name}</ShellBadge>
          ))}
        </TagList>
      ) : (
        <div style={{ fontSize: 11, color: 'var(--color-text-muted)' }}>暂无标签</div>
      )}
      <p className="page-shell-detail-description">
        资产身份以模型 id 为唯一真相源，发布版本作为资源快照；标签仍用于模型组织与定位导航。
      </p>

      <ShellRule />

      <SectionHead
        title="场景引用"
        trailing={
          <ShellBadge
            tone={
              containerRefs === null ? 'warning' : containerRefs.length > 0 ? 'info' : 'neutral'
            }
          >
            {containerRefs === null ? '未确认' : containerRefs.length > 0 ? '已引用' : '未引用'}
          </ShellBadge>
        }
      />
      <div className="page-shell-detail-block">
        {containerRefs === null ? (
          '引用来源暂不可读，不能使用上一轮结果冒充当前引用。'
        ) : containerRefs.length > 0 ? (
          <>
            <div style={{ display: 'grid', gap: 4 }}>
              {containerRefs.map(ref => (
                <a
                  key={ref.id}
                  href={`/twin/scene-containers?id=${ref.id}`}
                  className="page-shell-text-link"
                >
                  容器 {ref.id} <IconArrow />
                </a>
              ))}
            </div>
            <div style={{ marginTop: 6 }}>
              容器为唯一写入口；模型页仅展示引用，可点击跳转工作台资产页。
            </div>
          </>
        ) : (
          '尚未被任何场景容器引用（含标签组引用展开后确认）。'
        )}
      </div>

      {containerRefs === null && (
        <NoticeBar tone="warning">
          场景引用未确认：引用来源读取失败，此处不把失败显示为「未引用」。
        </NoticeBar>
      )}

      <DetailActions>
        <button
          type="button"
          className="btn"
          data-control-kind="button"
          data-variant="primary"
          onClick={() => navigate(`/models/${model.id}`)}
        >
          查看完整详情 <IconArrow />
        </button>
        <a href="/twin/scene-containers" className="btn" data-control-kind="button" data-variant="secondary">
          查看场景容器 <IconArrow />
        </a>
      </DetailActions>

      {/* 既有单模型维护动作（标签编辑 / 启停 / 删除）收拢到详情卡尾部行，
          与批量操作（列表复选列）互不干扰 */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 16,
          flexWrap: 'wrap',
          marginTop: 16,
          fontSize: 11,
          color: 'var(--color-text-muted)',
        }}
      >
        {instanceManaged ? (
          <>
            <span role="note">元模型共享资产的标签、启停与删除由元模型管理维护</span>
            <Link to="/meta-models" className="page-shell-text-link">
              前往元模型管理 <IconArrow />
            </Link>
          </>
        ) : (
          <>
            <button type="button" className="page-shell-text-link" onClick={() => onEditTags(model)}>
              编辑标签
            </button>
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <Switch
                size="small"
                checked={model.enabled !== false}
                checkedChildren="启用"
                unCheckedChildren="停用"
                onChange={() => onToggleEnabled(model)}
              />
              启用状态
            </span>
            <Popconfirm
              title={`删除「${model.name}」`}
              description="将同时删除所有版本及关联数据（若仍被摆放引用将被拒绝），此操作不可撤销"
              okText="确认删除"
              cancelText="取消"
              onConfirm={() => onDelete(model)}
            >
              <button
                type="button"
                className="page-shell-text-link"
                style={{ color: 'var(--color-danger)' }}
              >
                删除
              </button>
            </Popconfirm>
          </>
        )}
      </div>
    </DetailCard>
  )
}
