import { mountSourcePanel } from '../device-source-panel.js'
export const mountPluginConfigPanel = (container, options) =>
  mountSourcePanel(container, options, 'simulator')
