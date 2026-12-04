import React, { Suspense, lazy } from 'react'
import { createRoot } from 'react-dom/client'
import { HashRouter, Navigate, Outlet, Route, Routes, useParams } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { App, ConfigProvider } from 'antd'
import zhCN from 'antd/locale/zh_CN'
import { openDesignAntdToken } from './theme/openDesignAntd'
import 'antd/dist/reset.css'

const MetaModelList = lazy(() => import('./domains/meta-model/MetaModelList'))
const MetaModelDetail = lazy(() => import('./domains/meta-model/MetaModelDetail'))

const ModelList = lazy(() => import('./domains/models/ModelList'))
const ModelDetail = lazy(() => import('./domains/models/ModelDetail'))
const ModelUpload = lazy(() => import('./domains/models/ModelUpload'))
const MeshCatalog = lazy(() => import('./domains/models/MeshCatalog'))

const SpaceManagement = lazy(() => import('./domains/tags/SpaceManagement'))
const AssemblyManagement = lazy(() => import('./domains/assembly-management/AssemblyManagement'))

function ManagementCard() {
  return <section className="base-card" data-surface="card"><Outlet /></section>
}

function TagIdRedirect() {
  const { id } = useParams()
  const valid = id && /^\d+$/.test(id)
  return <Navigate to={valid ? `/tags?space=${id}` : '/tags'} replace />
}

const mount = document.getElementById('management-root')
if (!mount) throw new Error('管理页面缺少挂载节点。')

const initialRoute = location.pathname.slice('/twin'.length)
const queries = new QueryClient({ defaultOptions: { queries: { retry: false } } })
createRoot(mount).render(
  <QueryClientProvider client={queries}>
    <ConfigProvider locale={zhCN} theme={{ token: openDesignAntdToken }}>
      <App>
        <HashRouter>
          <Suspense fallback={<p role="status">正在载入管理页面…</p>}>
            <Routes>
              <Route element={<ManagementCard />}>
                <Route path="/meta-models" element={<MetaModelList />} />
                <Route path="/meta-models/:id" element={<MetaModelDetail />} />
                <Route path="/tags" element={<SpaceManagement />} />
                <Route path="/tags/:id" element={<TagIdRedirect />} />
              </Route>
              <Route path="/models" element={<ModelList />} />
              <Route path="/models/upload" element={<ModelUpload />} />
              <Route path="/models/:id" element={<ModelDetail />} />
              <Route path="/mesh-manager" element={<MeshCatalog />} />
              <Route path="/assembly-management" element={<AssemblyManagement />} />
              <Route path="*" element={<Navigate to={initialRoute} replace />} />
            </Routes>
          </Suspense>
        </HashRouter>
      </App>
    </ConfigProvider>
  </QueryClientProvider>,
)
