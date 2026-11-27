import { createViewportCore } from './viewport-core.js'

// 单模型基线验证入口：只装配内核。正式场景的地形、模型合批、植被与图像后处理只在正式入口打包。
export function createSceneContainerInstance(host, run, onContextLost) {
  const { baseline } = run
  const core = createViewportCore(host, run, onContextLost, {
    modelUrl: run.modelUrl ?? '/twin/api/scene-verification/model?' + new URLSearchParams({ runId: run.id }),
  })
  return {
    async mount() {
      await core.mount()
      const source = baseline.environmentPreset ?? baseline.source?.lightingPreset
      const description = source ? ' 灯光使用旧预设「' + source.name + '」修订 ' + source.revision + '。' : ''
      return '「' + baseline.model.name + '」首帧已绘制 ' + core.canvas.dataset.triangles + ' 个三角面。' + description
    },
    setEnvironment: core.setEnvironment,
    setCamera: core.setCamera,
    focus: core.focus,
    dispose: core.dispose,
  }
}
