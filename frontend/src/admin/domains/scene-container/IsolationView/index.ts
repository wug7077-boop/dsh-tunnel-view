import { lazy } from 'react'
import type { DomainModule } from '../../../registry/domainModule'
import { EyeOutlined } from '@ant-design/icons'

const IsolationViewConfig = lazy(() => import('./IsolationViewConfig'))

/**
 * 隔离查看域（G6 / t82）：双模式隔离 + 恢复契约的管理端落点（独立域，不改容器配置域）。
 *
 * 边界：域 → scene-runtime 禁止 ⇒ 本域只依赖 `@shared/*`（隔离请求/诊断是 shared 契约）；
 * 隔离请求的实际执行由容器侧接入运行时 `scene-runtime/isolated-view/`（经 G5 唯一显隐入口），
 * 本域零显隐写入、零落库。
 */
const domain: DomainModule = {
  id: 'isolation-view',
  label: '隔离查看',
  routes: [{ path: 'isolation-view', Component: IsolationViewConfig }],
  menu: [
    {
      key: '/isolation-view',
      label: '隔离查看',
      icon: EyeOutlined,
      order: 4,
      group: '运行与作业',
    },
  ],
}

export default domain
