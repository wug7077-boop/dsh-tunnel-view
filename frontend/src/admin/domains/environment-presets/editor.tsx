import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { ConfigProvider } from 'antd'
import zhCN from 'antd/locale/zh_CN'
import { DEFAULT_SCENE_ENVIRONMENT_CONFIG, type SceneEnvironmentConfig } from '@shared/types/scene-environment'
import type { SeedthreeLightingZone } from '@shared/types/seedthree-config'
import { openDesignAntdToken } from '../../theme/openDesignAntd'
import EnvPanel from './EnvPanel'
import type { SeedthreeEnvironmentSection } from './settings'

function Settings({ config, onPatch, zone }: {
  config: SceneEnvironmentConfig
  zone: SeedthreeLightingZone
  onPatch: (patch: Partial<SceneEnvironmentConfig>) => void
}) {
  const [section, setSection] = useState<SeedthreeEnvironmentSection>('light')
  return <ConfigProvider locale={zhCN} theme={{ token: openDesignAntdToken }}>
    <EnvPanel draft={{ ...config, appearance: config.appearance ?? DEFAULT_SCENE_ENVIRONMENT_CONFIG.appearance }} onPatch={onPatch} tier="narrow" initialZone={zone}
      biomes={['temperate', 'desert']} activeSection={section} onSectionChange={setSection} />
  </ConfigProvider>
}

export function mountEnvironmentEditor(host: HTMLElement, onPatch: (patch: Partial<SceneEnvironmentConfig>) => void) {
  const root = createRoot(host)
  return {
    render(config: SceneEnvironmentConfig, key: number, zone: SeedthreeLightingZone) {
      root.render(<Settings config={config} onPatch={onPatch} zone={zone} key={key} />)
    },
    dispose() { root.unmount() },
  }
}
