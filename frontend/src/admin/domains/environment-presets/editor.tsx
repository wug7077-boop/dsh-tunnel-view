import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { ConfigProvider } from 'antd'
import zhCN from 'antd/locale/zh_CN'
import type { SceneEnvironmentConfig } from '@shared/types/scene-environment'
import { porcelainAntdToken } from '../../theme/porcelainAntd'
import EnvPanel from './EnvPanel'
import type { SeedthreeEnvironmentSection } from './settings'

function Settings({ config, onPatch }: {
  config: SceneEnvironmentConfig
  onPatch: (patch: Partial<SceneEnvironmentConfig>) => void
}) {
  const [section, setSection] = useState<SeedthreeEnvironmentSection>('light')
  return <ConfigProvider locale={zhCN} theme={{ token: porcelainAntdToken }}>
    <EnvPanel draft={config} onPatch={onPatch} tier="narrow"
      biomes={['temperate', 'desert']} activeSection={section} onSectionChange={setSection} />
  </ConfigProvider>
}

export function mountEnvironmentEditor(host: HTMLElement, onPatch: (patch: Partial<SceneEnvironmentConfig>) => void) {
  const root = createRoot(host)
  return {
    render(config: SceneEnvironmentConfig, key: number) {
      root.render(<Settings config={config} onPatch={onPatch} key={key} />)
    },
    dispose() { root.unmount() },
  }
}
