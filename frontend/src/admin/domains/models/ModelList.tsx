import { useMemo, useState } from 'react'
import { Button, Input, Modal, Select, App } from 'antd'
import { PlusOutlined, DeleteOutlined } from '@ant-design/icons'
import { useQuery, useQueryClient, useMutation } from '@tanstack/react-query'
import { useNavigate } from 'react-router-dom'
import { modelApi, modelsApi } from '@shared/api/models'
import { useBoundedPage } from '../../components/useBoundedPage'
import { tagsApi } from '@shared/api/tags'
import { sceneContainerApi } from '@shared/api/scene-container'
import {
  buildTagParentById,
  buildContainerRefIndex,
  containerRefsModelIdIndexed,
  modelTagIdsOf,
} from '@shared/utils/container-tag-refs'
import { expandTagAncestorIds, projectModelTagAssignment } from '@shared/utils/model-tag-assignment'
import type { Tag as TagType, SceneContainerRecord } from '@shared/types'
// U5 上下文入口（U-AC-22）：模型勾选 → 聚合工作台「用所选模型聚合」，仅经对方 index.ts 公开契约
// admin-shell-home-01 §五（U4）：pageShell 统一槽位（页头 / 指标卡 / 主从双栏 / 空态 / 提示条）
import {
  AdminPageShell,
  BusinessGrid,
  EmptyState,
  ListPanel,
  NoticeBar,
  PageMetrics,
  ShellBadge,
  SkeletonBlock,
} from '../../components/pageShell'
import {
  IconCheck,
  IconCube,
  IconFlask,
  IconLayers,
  IconRefresh,
  IconSearch,
  IconUpload,
} from '../../components/navIcons'
import ModelDetailCard, { formatAssetSize, modelPublishStatus } from './ModelDetailCard'
import ModelUpload from './ModelUpload'

/** 列表行容器引用的类型（与 refsByModel 索引一致） */
type ContainerRef = { id: string; level: string }

/** 预展开索引的容器来源形态（buildContainerRefIndex 入参） */
type ContainerRefSource = Pick<SceneContainerRecord, 'id' | 'level' | 'definition'>

export default function ModelList() {
  const { message, modal } = App.useApp()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [createOpen, setCreateOpen] = useState(false)
  const [newModelName, setNewModelName] = useState('')
  const [uploadOpen, setUploadOpen] = useState(false)
  const [keyword, setKeyword] = useState('')
  const [statusFilter, setStatusFilter] = useState<'all' | 'published' | 'draft'>('all')
  const [typeFilter, setTypeFilter] = useState<'all' | 'instance' | 'normal'>('all')
  // 批量勾选（复选列）：跨页保留（批量删除按全量选中项操作）
  const [selectedIds, setSelectedIds] = useState<number[]>([])
  // 行选中：左侧列表点击行 → 右侧内联详情（不再直接跳 /models/:id）
  const [selectedModelId, setSelectedModelId] = useState<number | null>(null)
  const [batchDeleting, setBatchDeleting] = useState(false)
  const [pageSize, setPageSize] = useState(20)
  const [tagEditModel, setTagEditModel] = useState<{
    modelId: number
    tagIds: number[]
    mode: 'direct-v2' | 'legacy-unknown'
    revision: number
    treeRevision: string | null
    useV2Conditions: boolean
  } | null>(null)

  const {
    data: modelsRes,
    isLoading,
    isError: modelsFailed,
    refetch: refetchModels,
  } = useQuery({
    queryKey: ['models-list'],
    queryFn: () => modelApi.list(),
  })
  const models = useMemo(() => modelsRes?.data ?? [], [modelsRes])

  const { data: tagsRes, isError: tagsFailed } = useQuery({
    queryKey: ['tags'],
    queryFn: () => tagsApi.list(),
  })
  // useMemo 稳定引用：`?? []` 每次渲染新数组会让下游 useMemo 依赖逐次变化
  const allTags = useMemo(() => tagsRes?.data ?? [], [tagsRes])

  // Task 6：容器引用索引（只读，容器单写 + 跳转工作台资产页；数据量大后再换后端反查）
  // 2026-08-30：标签组引用（tagRefs）支持——容器引用该模型 = modelRefs 显式 或 tagRefs 标签组命中
  const { data: containersRes, isError: containersFailed } = useQuery({
    queryKey: ['scene-containers'],
    queryFn: () => sceneContainerApi.list(),
  })
  const parentById = useMemo(() => buildTagParentById(allTags), [allTags])
  // 引用索引依赖两个来源（容器列表 + 标签树）；任一失败 ⇒ 索引不可信，按「未确认」呈现（不归零、不冒充未引用）
  const refsUnavailable = containersFailed || tagsFailed
  // 预展开索引：子树闭包每 (容器×tagRef) 只算一次，查询不随模型数重复重建逆索引
  // （现场 3670 模型 × 7253 标签时旧叉乘是 ~6s 级主线程长任务）
  const containerRefIndex = useMemo(
    () => buildContainerRefIndex((containersRes?.data ?? []) as ContainerRefSource[], parentById),
    [containersRes, parentById],
  )
  const refsByModel = useMemo(() => {
    const map = new Map<number, ContainerRef[]>()
    for (const m of models) {
      const hit = containerRefsModelIdIndexed(m.id, modelTagIdsOf(m), containerRefIndex)
      if (hit.length > 0) map.set(m.id, hit)
    }
    return map
  }, [models, containerRefIndex])

  const filteredModels = models.filter(m => {
    const kw = keyword.trim().toLowerCase()
    const matchName = !kw || m.name.toLowerCase().includes(kw)
    if (!matchName) return false
    if (statusFilter !== 'all' && modelPublishStatus(m) !== statusFilter) return false
    if (typeFilter === 'all') return true
    return typeFilter === 'instance' ? !!m.isInstance : !m.isInstance
  })
  // 分页受控：搜索/筛选使列表收缩 ⇒ 页码越界时收敛（useBoundedPage 有界分页口径不变）
  const modelPage = useBoundedPage(filteredModels.length, pageSize)
  const maxPage = Math.max(1, Math.ceil(filteredModels.length / pageSize))
  const shownModels = filteredModels.slice(
    (modelPage.current - 1) * pageSize,
    modelPage.current * pageSize,
  )

  // 行选中跟随列表：显式点击优先；未命中（初始 / 筛选后 / 删除后）回退首行（设计稿同行为）。
  // 派生代价低（find 一次），不加 useMemo——手动 memo 会被 React Compiler 判定无法保留
  const selectedModel =
    filteredModels.find(m => m.id === selectedModelId) ?? filteredModels[0] ?? null

  const createMutation = useMutation({
    mutationFn: (name: string) => modelApi.create(name),
    onSuccess: () => {
      message.success('模型已创建')
      setCreateOpen(false)
      setNewModelName('')
      queryClient.invalidateQueries({ queryKey: ['models-list'] })
    },
    onError: (err: any) => {
      message.error(err?.response?.data?.message || '创建失败')
    },
  })

  const deleteMutation = useMutation({
    mutationFn: (modelId: number) => modelApi.delete(modelId),
    onSuccess: (_data, modelId) => {
      message.success('模型已删除')
      setSelectedIds(prev => prev.filter(id => id !== modelId))
      queryClient.invalidateQueries({ queryKey: ['models-list'] })
    },
    onError: (err: any) => message.error(err?.response?.data?.message || '删除失败'),
  })

  // 批量删除：逐条复用单删端点（每个模型自带事务级级联 + MinIO 清理），
  // 聚合结果——全成功清空选中，部分失败仅保留失败项以便直接重试。
  const batchDelete = async (ids: number[]) => {
    setBatchDeleting(true)
    try {
      const results = await Promise.allSettled(ids.map(id => modelApi.delete(id)))
      const failedIds = ids.filter((_, i) => results[i].status === 'rejected')
      const okCount = ids.length - failedIds.length
      if (okCount > 0) message.success(`已删除 ${okCount} 个模型`)
      if (failedIds.length > 0) {
        const rejected = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')
        const reason =
          (rejected?.reason as { response?: { data?: { message?: string } } })?.response?.data
            ?.message || '删除失败'
        message.warning(`${failedIds.length} 个模型删除失败：${reason}`)
      }
      setSelectedIds(failedIds)
      await queryClient.invalidateQueries({ queryKey: ['models-list'] })
    } finally {
      setBatchDeleting(false)
    }
  }

  const confirmBatchDelete = () => {
    if (selectedIds.length === 0) return
    const deletableIds = selectedIds.filter(id => !models.find(m => m.id === id)?.isInstance)
    const instCount = selectedIds.length - deletableIds.length
    if (deletableIds.length === 0) {
      message.warning('所选均为元模型共享资产，须前往「元模型管理」维护，不可在此删除。')
      return
    }
    const nameById = new Map(models.map(m => [m.id, m.name]))
    const names = deletableIds.map(id => nameById.get(id) ?? `#${id}`)
    const preview = names.slice(0, 5).join('、') + (names.length > 5 ? ' …' : '')
    const refCount = deletableIds.filter(id => (refsByModel.get(id)?.length ?? 0) > 0).length
    modal.confirm({
      title: `批量删除 ${deletableIds.length} 个模型`,
      okText: '确认删除',
      okButtonProps: { danger: true },
      cancelText: '取消',
      content: (
        <div>
          <div>将同时删除所选普通模型的所有版本及关联数据（被摆放引用的模型将被跳过），此操作不可撤销。</div>
          <div style={{ marginTop: 8, color: 'var(--muted)', wordBreak: 'break-all' }}>
            {preview}
          </div>
          {refCount > 0 && (
            <div style={{ marginTop: 8, color: 'var(--color-warning)' }}>
              其中 {refCount} 个已被场景容器引用，删除后需同步清理容器引用。
            </div>
          )}
          {instCount > 0 && (
            <div style={{ marginTop: 8, color: 'var(--color-warning)' }}>
              已自动跳过 {instCount} 个元模型共享资产（请前往「元模型管理」删除）。
            </div>
          )}
        </div>
      ),
      onOk: () => batchDelete(deletableIds),
    })
  }

  const toggleMutation = useMutation({
    mutationFn: (modelId: number) => modelApi.toggleEnabled(modelId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['models-list'] })
    },
    onError: (err: any) => message.error(err?.response?.data?.message || '操作失败'),
  })

  const setTagMutation = useMutation({
    mutationFn: (params: {
      modelId: number
      tagIds: number[]
      revision: number
      treeRevision: string | null
      useV2Conditions: boolean
    }) => {
      if (params.useV2Conditions && !params.treeRevision) {
        throw new Error('当前标签树缺少并发修订条件，请重新读取模型后重试')
      }
      return modelsApi.setTags(
        params.modelId,
        params.tagIds,
        params.useV2Conditions
          ? {
              assignmentMode: 'direct-v2',
              expectRevision: params.revision,
              expectTreeRevision: params.treeRevision!,
            }
          : undefined,
      )
    },
    onSuccess: () => {
      message.success('标签已更新')
      setTagEditModel(null)
      queryClient.invalidateQueries({ queryKey: ['models-list'] })
    },
    onError: (err: any) =>
      message.error(
        err?.response?.status === 409
          ? '标签或标签树已变化，草稿已保留，请重新读取后再保存'
          : err?.response?.data?.message || err?.message || '标签更新失败，草稿已保留',
      ),
  })

  /* ── 指标卡（数值全部来自现有取数；引用来源失败显示「—」，不归零）────────────── */
  const publishedCount = models.filter(m => modelPublishStatus(m) === 'published').length
  const referencedCount = models.filter(m => (refsByModel.get(m.id)?.length ?? 0) > 0).length

  /* ── 列表交互 ──────────────────────────────────────────────────────────────── */
  const toggleSelected = (modelId: number) => {
    setSelectedIds(prev =>
      prev.includes(modelId) ? prev.filter(id => id !== modelId) : [...prev, modelId],
    )
  }
  const allFilteredSelected =
    filteredModels.length > 0 && filteredModels.every(m => selectedIds.includes(m.id))
  const someSelected = selectedIds.length > 0 && !allFilteredSelected

  const resetFilters = () => {
    setKeyword('')
    setStatusFilter('all')
    setTypeFilter('all')
  }

  const refreshAll = () => {
    queryClient.invalidateQueries({ queryKey: ['models-list'] })
    queryClient.invalidateQueries({ queryKey: ['scene-containers'] })
    queryClient.invalidateQueries({ queryKey: ['tags'] })
  }

  const isNoData = models.length === 0

  return (
    <AdminPageShell
      title="模型管理"
      description="浏览模型资产、版本与空间引用。"
      actions={
        <>
          <button type="button" className="btn" data-control-kind="button" data-variant="secondary" onClick={refreshAll}>
            <IconRefresh /> 刷新
          </button>
          {/* 既有入口保留：管理标签跳转（详情卡「查看组织」同目的地，此处保页面级入口） */}
          <button type="button" className="btn" data-control-kind="button" data-variant="secondary" onClick={() => navigate('/tags')}>
            管理标签
          </button>
          {/* 既有能力保留：仅登记名称创建模型（不立即上传版本） */}
          <button type="button" className="btn" data-control-kind="button" data-variant="secondary" onClick={() => setCreateOpen(true)}>
            <PlusOutlined /> 新增模型
          </button>
          <button
            type="button"
            className="btn"
            data-control-kind="button"
            data-variant="primary"
            onClick={() => setUploadOpen(true)}
          >
            <IconUpload /> 上传模型
          </button>
        </>
      }
    >
      <section className="panel model-directory-filters" aria-labelledby="model-filters-heading">
        <h2 id="model-filters-heading">目录筛选</h2>
        <div className="fields">
          <label>
            <span>搜索模型</span>
            <input data-control-kind="input"
              value={keyword}
              onChange={e => setKeyword(e.target.value)}
              placeholder="搜索模型名称"
              aria-label="搜索模型"
            />
          </label>
          <select data-control-kind="input"
            aria-label="筛选发布状态"
            value={statusFilter}
            onChange={e => setStatusFilter(e.target.value as 'all' | 'published' | 'draft')}
          >
            <option value="all">全部状态</option>
            <option value="published">已发布</option>
            <option value="draft">草稿</option>
          </select>
          <select data-control-kind="input"
            aria-label="筛选模型类型"
            value={typeFilter}
            onChange={e => setTypeFilter(e.target.value as 'all' | 'instance' | 'normal')}
          >
            <option value="all">全部模型</option>
            <option value="instance">实例模型</option>
            <option value="normal">普通模型</option>
          </select>
          <button type="button" className="btn" data-control-kind="button" data-variant="secondary" onClick={resetFilters}>
            重置
          </button>
          <span
            style={{
              marginLeft: 'auto',
              display: 'flex',
              alignItems: 'center',
              gap: 12,
              flexWrap: 'wrap',
            }}
          >
            {selectedIds.length > 0 && (
              <span style={{ fontSize: 12, color: 'var(--muted)' }}>
                已选 {selectedIds.length} 项
              </span>
            )}
            <Button
              danger
              icon={<DeleteOutlined />}
              disabled={selectedIds.length === 0}
              loading={batchDeleting}
              onClick={confirmBatchDelete}
            >
              批量删除
            </Button>
          </span>
        </div>
      </section>

      <details className="model-directory-metrics">
        <summary>模型统计</summary>
        <PageMetrics
          items={[
            {
              label: '模型总数',
              value: modelsFailed || isLoading ? '—' : models.length,
              icon: <IconCube />,
              tone: 'info',
            },
            {
              label: '已发布',
              value: modelsFailed || isLoading ? '—' : publishedCount,
              icon: <IconCheck />,
              tone: 'success',
            },
            {
              label: '草稿',
              value: modelsFailed || isLoading ? '—' : models.length - publishedCount,
              icon: <IconFlask />,
              tone: 'warning',
            },
            {
              label: '已建立场景引用',
              value: modelsFailed || refsUnavailable || isLoading ? '—' : referencedCount,
              icon: <IconLayers />,
              tone: 'data',
            },
          ]}
        />
      </details>

      {modelsFailed && (
        <NoticeBar tone="warning">
          模型列表读取失败，指标与列表暂不可用；不把失败显示为 0，可刷新重试。
        </NoticeBar>
      )}
      {refsUnavailable && (
        <NoticeBar tone="warning">
          场景容器引用来源读取失败，引用计数未计入；资产列表仍可读，详情将单独标明引用缺口。
        </NoticeBar>
      )}

      <BusinessGrid
        list={
          <ListPanel
            label="模型列表"
            footer={
              <>
                <span>
                  {filteredModels.length} 项匹配 · 共 {models.length} 个模型
                </span>
                <div className="page-shell-pagination">
                  <select
                    aria-label="每页条数"
                    value={pageSize}
                    onChange={e => {
                      setPageSize(Number(e.target.value))
                      modelPage.set(1)
                    }}
                  >
                    {[10, 20, 50, 100].map(size => (
                      <option key={size} value={size}>
                        {size} 条/页
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    aria-label="上一页"
                    disabled={modelPage.current === 1}
                    onClick={() => modelPage.set(modelPage.current - 1)}
                  >
                    ←
                  </button>
                  <span aria-current="page">
                    {modelPage.current} / {maxPage}
                  </span>
                  <button
                    type="button"
                    aria-label="下一页"
                    disabled={modelPage.current === maxPage}
                    onClick={() => modelPage.set(modelPage.current + 1)}
                  >
                    →
                  </button>
                </div>
              </>
            }
          >
            <div className="page-shell-table-scroll">
              {isLoading ? (
                <SkeletonBlock count={6} />
              ) : modelsFailed ? (
                <EmptyState
                  icon={<IconSearch />}
                  tone="warning"
                  title="模型列表读取失败"
                  description="列表来源暂不可读，不把失败显示为空数据。"
                >
                  <button type="button" className="btn" data-control-kind="button" data-variant="secondary" onClick={() => refetchModels()}>
                    重试
                  </button>
                </EmptyState>
              ) : shownModels.length === 0 ? (
                <EmptyState
                  icon={<IconSearch />}
                  title={isNoData ? '当前范围暂无模型' : '没有匹配的模型'}
                  description={
                    isNoData
                      ? '可前往页头「上传模型」入口准备资产。'
                      : '调整关键词、发布状态或类型后再次查看。'
                  }
                >
                  <button type="button" className="btn" data-control-kind="button" data-variant="secondary" onClick={resetFilters}>
                    清除筛选
                  </button>
                </EmptyState>
              ) : (
                <table className="page-shell-data-table">
                  <thead>
                    <tr>
                      <th scope="col">
                        <input
                          type="checkbox"
                          aria-label="全选当前筛选结果"
                          checked={allFilteredSelected}
                          ref={el => {
                            if (el) el.indeterminate = someSelected
                          }}
                          onChange={() =>
                            setSelectedIds(allFilteredSelected ? [] : filteredModels.map(m => m.id))
                          }
                        />
                      </th>
                      <th scope="col">模型资产</th>
                      <th scope="col">发布状态</th>
                      <th scope="col">资源 / 版本</th>
                      <th scope="col">更新时间</th>
                    </tr>
                  </thead>
                  <tbody>
                    {shownModels.map(r => {
                      const published = modelPublishStatus(r) === 'published'
                      const isSelected = selectedModel?.id === r.id
                      const updated = r.currentVersion?.createdAt ?? r.createdAt
                      const ext = r.currentVersion?.filePath?.split('.').pop()?.toUpperCase()
                      return (
                        <tr
                          key={r.id}
                          className={isSelected ? 'selected' : undefined}
                          style={r.enabled === false ? { opacity: 0.55 } : undefined}
                          onClick={() => setSelectedModelId(r.id)}
                        >
                          <td>
                            <input
                              type="checkbox"
                              aria-label={`选择 ${r.name}`}
                              checked={selectedIds.includes(r.id)}
                              onClick={e => e.stopPropagation()}
                              onChange={() => toggleSelected(r.id)}
                            />
                          </td>
                          <td>
                            <button
                              type="button"
                              className="page-shell-select-row"
                              aria-pressed={isSelected}
                              onClick={e => {
                                e.stopPropagation()
                                setSelectedModelId(r.id)
                              }}
                            >
                              <span className="page-shell-file-symbol">
                                <IconCube />
                              </span>
                              <span>
                                <strong>{r.name}</strong>
                                <small>{`#${r.id} · ${r.isInstance ? '实例模型' : '普通模型'}`}</small>
                              </span>
                            </button>
                          </td>
                          <td>
                            <ShellBadge tone={published ? 'success' : 'warning'}>
                              {published ? '已发布' : '草稿'}
                            </ShellBadge>
                          </td>
                          <td>
                            {r.currentVersion ? (
                              <>
                                <span>
                                  {[ext, formatAssetSize(r.currentVersion.fileSize)]
                                    .filter(Boolean)
                                    .join(' · ')}
                                </span>
                                <br />
                                <span style={{ fontSize: 10, color: 'var(--color-text-muted)' }}>
                                  {r.currentVersion.version}（共 {r.versionCount ?? 0} 版）
                                </span>
                              </>
                            ) : (
                              <span style={{ color: 'var(--color-text-muted)' }}>暂无版本资源</span>
                            )}
                          </td>
                          <td style={{ fontSize: 10, color: 'var(--color-text-muted)' }}>
                            {new Date(updated).toLocaleString('zh-CN')}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              )}
            </div>
          </ListPanel>
        }
        detail={
          <ModelDetailCard
            model={selectedModel}
            containerRefs={
              refsUnavailable ? null : (refsByModel.get(selectedModel?.id ?? -1) ?? [])
            }
            onEditTags={m =>
              (() => {
                const assignment = projectModelTagAssignment(m)
                if (assignment.mode === 'instance-managed') return
                const knownDirectIds =
                  assignment.mode === 'direct-v2' ? (assignment.directTagIds ?? []) : []
                setTagEditModel({
                  modelId: m.id,
                  tagIds: knownDirectIds,
                  mode: assignment.mode,
                  revision: m.tagAssignment?.revision ?? 0,
                  treeRevision: m.tagAssignment?.treeRevision ?? null,
                  useV2Conditions: true,
                })
              })()
            }
            onToggleEnabled={m => toggleMutation.mutate(m.id)}
            onDelete={m => deleteMutation.mutate(m.id)}
          />
        }
      />

      {/* 既有能力：标签编辑 Modal（入口收拢到详情卡「编辑标签」） */}
      <Modal
        title="编辑标签"
        open={!!tagEditModel}
        onOk={() => {
          if (!tagEditModel) return
          setTagMutation.mutate({
            modelId: tagEditModel.modelId,
            tagIds: tagEditModel.tagIds,
            revision: tagEditModel.revision,
            treeRevision: tagEditModel.treeRevision,
            useV2Conditions: tagEditModel.useV2Conditions,
          })
        }}
        onCancel={() => setTagEditModel(null)}
        confirmLoading={setTagMutation.isPending}
      >
        <div data-surface="group">
          {tagEditModel?.mode === 'legacy-unknown' && (
            <NoticeBar tone="warning">
              历史标签来源未知，不能确认哪些是直接选择。请选择要直接赋值的标签后再升级保存。
            </NoticeBar>
          )}
          <label htmlFor="model-direct-tag-select">直接赋值</label>
          <Select
            id="model-direct-tag-select"
            mode="multiple"
            style={{ width: '100%' }}
            placeholder="选择直接标签"
            value={tagEditModel?.tagIds}
            onChange={v => setTagEditModel(p => (p ? { ...p, tagIds: v } : null))}
            options={allTags.map((t: TagType) => ({ label: t.name, value: t.id }))}
          />
          {tagEditModel?.mode === 'direct-v2' && (
            <div data-surface="group" aria-label="继承标签（只读）">
              <span>继承标签（只读）</span>
              {expandTagAncestorIds(tagEditModel.tagIds, parentById)
                .filter(id => !tagEditModel.tagIds.includes(id))
                .map(id => allTags.find(tag => tag.id === id)?.name ?? `#${id}`)
                .join('、') || '无'}
            </div>
          )}
        </div>
      </Modal>

      {/* 既有能力：仅登记名称创建模型（上传首版本走「上传模型」或详情页） */}
      <Modal
        title="新增模型"
        open={createOpen}
        onOk={() => {
          if (!newModelName.trim()) {
            message.warning('请输入模型名称')
            return
          }
          createMutation.mutate(newModelName.trim())
        }}
        onCancel={() => {
          setCreateOpen(false)
          setNewModelName('')
        }}
        confirmLoading={createMutation.isPending}
      >
        <Input
          placeholder="输入模型名称，例如 K12+200~K13+500 右线"
          value={newModelName}
          onChange={e => setNewModelName(e.target.value)}
          onPressEnter={() => {
            if (newModelName.trim()) createMutation.mutate(newModelName.trim())
          }}
          autoFocus
        />
      </Modal>

      {/* 页头「上传模型」primary：内嵌既有 ModelUpload 组件（不传 modelId = 新建模型并上传首个版本） */}
      <Modal
        title="上传模型"
        open={uploadOpen}
        footer={null}
        width={640}
        destroyOnHidden
        onCancel={() => setUploadOpen(false)}
      >
        {uploadOpen && (
          <ModelUpload
            onSuccess={() => {
              setUploadOpen(false)
              queryClient.invalidateQueries({ queryKey: ['models-list'] })
            }}
            onCancel={() => setUploadOpen(false)}
          />
        )}
      </Modal>
    </AdminPageShell>
  )
}
