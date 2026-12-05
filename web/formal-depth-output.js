import { WebGLRenderer } from 'three'

/** 单个正式视口拥有的多采样屏幕目标。颜色格式与 alpha 语义沿用原生 RGBA8 画布。 */
function createDepthOutput(renderer) {
  const gl = renderer.getContext()
  const samples = 4
  if (!renderer.capabilities.reversedDepthBuffer || gl.getParameter(gl.SAMPLES) !== 0
    || ![gl.RED_BITS, gl.GREEN_BITS, gl.BLUE_BITS, gl.ALPHA_BITS].every(channel => gl.getParameter(channel) === 8)
    || ![gl.RGBA8, gl.DEPTH_COMPONENT32F].every(format =>
      gl.getInternalformatParameter(gl.RENDERBUFFER, format, gl.SAMPLES).includes(samples))) {
    throw new Error('当前图形设备不支持多采样反向浮点深度。')
  }

  let target
  function release(resource) {
    if (!resource || gl.isContextLost()) return
    gl.deleteFramebuffer(resource.framebuffer)
    gl.deleteRenderbuffer(resource.color)
    gl.deleteRenderbuffer(resource.depth)
  }

  function allocate(width, height) {
    const previousRead = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING)
    const previousDraw = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING)
    const previousBuffer = gl.getParameter(gl.RENDERBUFFER_BINDING)
    const next = { width, height, framebuffer: gl.createFramebuffer(), color: gl.createRenderbuffer(), depth: gl.createRenderbuffer() }
    try {
      if (!next.framebuffer || !next.color || !next.depth) throw new Error('无法创建正式视口的深度目标。')
      gl.bindFramebuffer(gl.FRAMEBUFFER, next.framebuffer)
      for (const [buffer, format, attachment] of [
        [next.color, gl.RGBA8, gl.COLOR_ATTACHMENT0],
        [next.depth, gl.DEPTH_COMPONENT32F, gl.DEPTH_ATTACHMENT],
      ]) {
        gl.bindRenderbuffer(gl.RENDERBUFFER, buffer)
        gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, format, width, height)
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, attachment, gl.RENDERBUFFER, buffer)
      }
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE
        || gl.getParameter(gl.SAMPLES) !== samples || gl.getParameter(gl.DEPTH_BITS) !== 32) {
        throw new Error('正式视口的多采样深度目标不完整。')
      }
      return next
    } catch (error) {
      release(next)
      throw error
    } finally {
      gl.bindRenderbuffer(gl.RENDERBUFFER, previousBuffer)
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, previousDraw)
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, previousRead)
    }
  }

  function ensure() {
    const width = gl.drawingBufferWidth, height = gl.drawingBufferHeight
    if (target?.width === width && target.height === height) return
    if (!renderer.capabilities.reversedDepthBuffer) throw new Error('图形上下文恢复后缺少反向深度支持。')
    release(target)
    target = undefined
    target = allocate(width, height)
  }

  ensure()
  // 恢复后 Three 会重建 state，浏览器已使旧 FBO 句柄失效。下一次主绘重新验证附件。
  const lost = () => { target = undefined }
  renderer.domElement.addEventListener('webglcontextlost', lost)
  return {
    renderer,
    draw(scene, camera) {
      if (gl.isContextLost()) return 0
      ensure()
      const { framebuffer, width, height } = target
      const state = renderer.state
      const bind = state.bindFramebuffer, buffers = state.drawBuffers
      // Three r184 在阴影与透射子通道结束时用 null 切回屏幕。保留它的主通道颜色空间、
      // 色调映射和 renderLists 身份；远卡深度预写也会从实际绑定的 FBO 读到 4 个样本。
      state.bindFramebuffer = (kind, destination) => bind(kind, destination ?? framebuffer)
      state.drawBuffers = (renderTarget, destination) => {
        if (destination !== null) buffers(renderTarget, destination)
      }
      try {
        bind(gl.FRAMEBUFFER, framebuffer)
        renderer.render(scene, camera)
        const triangles = renderer.info.render.triangles
        // 以原生 resolve 提交主画布；不增加全屏网格，不覆盖主绘的统计或列表。
        bind(gl.FRAMEBUFFER, framebuffer)
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null)
        try {
          state.setScissorTest(false)
          gl.blitFramebuffer(0, 0, width, height, 0, 0, width, height, gl.COLOR_BUFFER_BIT, gl.NEAREST)
        } finally {
          gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, framebuffer)
          state.setScissorTest(renderer.getScissorTest())
        }
        return triangles
      } finally {
        state.bindFramebuffer = bind
        state.drawBuffers = buffers
        // 子通道若抛错，恢复 Three 对当前目标、viewport 及 FBO 的缓存。
        renderer.setRenderTarget(null)
      }
    },
    dispose() {
      renderer.domElement.removeEventListener('webglcontextlost', lost)
      release(target)
      target = undefined
    },
  }
}

export function createFormalRenderer(options, size) {
  // 外部注入的 canvas/context 已确定抗锯齿属性，保留调用方的上下文配置。
  if (globalThis.WebGL2RenderingContext && !options.canvas && !options.context) {
    let renderer
    try {
      renderer = new WebGLRenderer({ ...options, antialias: false, logarithmicDepthBuffer: false, reversedDepthBuffer: true })
      if (size?.width > 0 && size?.height > 0) {
        renderer.setPixelRatio(size.pixelRatio)
        renderer.setSize(size.width, size.height, false)
      }
      return createDepthOutput(renderer)
    } catch {
      renderer?.dispose()
      renderer?.forceContextLoss()
    }
  }
  const renderer = new WebGLRenderer({ ...options, logarithmicDepthBuffer: true, reversedDepthBuffer: false })
  return { renderer, draw(scene, camera) { renderer.render(scene, camera); return renderer.info.render.triangles } }
}
