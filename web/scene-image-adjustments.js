import { FramebufferTexture, HalfFloatType, UnsignedByteType, Vector2, WebGLRenderTarget } from 'three'
import { SMAAPass } from 'three/addons/postprocessing/SMAAPass.js'
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js'
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js'
import { CopyShader } from 'three/addons/shaders/CopyShader.js'

// Bloom's luminance threshold operates in linear light. SMAA expects display-encoded pixels.
function bloomTransfer() {
  const pass = new ShaderPass({
    name: 'DisplayBloomTransfer',
    uniforms: { tDiffuse: { value: null }, decode: { value: false } },
    vertexShader: CopyShader.vertexShader,
    fragmentShader: `
      varying vec2 vUv;
      uniform sampler2D tDiffuse;
      uniform bool decode;
      void main() {
        vec4 pixel = texture2D(tDiffuse, vUv);
        // The native transparent canvas stores premultiplied RGB. Transfer straight color
        // so a faint halo composites correctly over the host's CSS background.
        pixel.a = clamp(pixel.a, 0.0, 1.0);
        if (pixel.a > 0.0) pixel.rgb /= pixel.a;
        vec4 result = decode ? sRGBTransferEOTF(pixel) : sRGBTransferOETF(pixel);
        gl_FragColor = vec4(clamp(result.rgb, 0.0, 1.0) * pixel.a, pixel.a);
      }`,
  })
  pass.material.depthTest = pass.material.depthWrite = false
  return pass
}

export function createSceneImageAdjustments(renderer, redraw, report) {
  let capture, smaa, bloom, linearTarget, displayTarget, transfer
  let smaaReady = false
  const size = new Vector2()
  const data = renderer.domElement.dataset
  let lastSmaa, lastBloom

  function record(smaaApplied, bloomApplied) {
    if (lastSmaa === smaaApplied && lastBloom === bloomApplied) return
    lastSmaa = smaaApplied
    lastBloom = bloomApplied
    data.imageAdjustments = JSON.stringify({ smaa: smaaApplied, bloom: bloomApplied })
  }

  function release() {
    capture?.dispose()
    smaa?.dispose()
    // Three r184 leaves the high-pass filter out of UnrealBloomPass.dispose().
    bloom?.materialHighPassFilter.dispose()
    bloom?.dispose()
    linearTarget?.dispose()
    displayTarget?.dispose()
    transfer?.dispose()
    capture = smaa = bloom = linearTarget = displayTarget = transfer = null
    smaaReady = false
    record(false, false)
  }

  function resize() {
    if (!capture) return
    renderer.getDrawingBufferSize(size)
    if (capture.image.width !== size.x || capture.image.height !== size.y) {
      capture.dispose()
      capture = new FramebufferTexture(size.x, size.y)
    }
    smaa?.setSize(size.x, size.y)
    bloom?.setSize(size.x, size.y)
    linearTarget?.setSize(size.x, size.y)
    displayTarget?.setSize(size.x, size.y)
  }

  function configure(settings) {
    const useSmaa = settings?.smaa === true, useBloom = settings?.bloom === true
    delete data.imageAdjustmentsError
    if (useSmaa === Boolean(smaa) && useBloom === Boolean(bloom)) return
    release()
    if (!useSmaa && !useBloom) return
    renderer.getDrawingBufferSize(size)
    capture = new FramebufferTexture(size.x, size.y)
    const floatColor = renderer.extensions.has('EXT_color_buffer_float') || renderer.extensions.has('EXT_color_buffer_half_float')
    if (useSmaa) {
      const pass = smaa = new SMAAPass()
      pass.renderToScreen = true
      // SMAAPass gamma-blends RGB separately from alpha. At transparent silhouettes,
      // interpolate premultiplied pixels together, as the native MSAA resolve does.
      const gammaBlend = 'C.xyz = pow(C.xyz, vec3(2.2));'
      pass._materialBlend.fragmentShader = pass._materialBlend.fragmentShader.replace(gammaBlend,
        'if (C.a < 1.0 || Cop.a < 1.0) return mix(C, Cop, s);\n' + gammaBlend)
      if (!floatColor) pass._edgesRT.texture.type = pass._weightsRT.texture.type = UnsignedByteType
      // A static scene also needs a frame after the two embedded lookup images have decoded.
      Promise.all([pass._areaTexture.image.decode(), pass._searchTexture.image.decode()]).then(() => {
        if (smaa !== pass) return
        smaaReady = true
        redraw()
      }, () => {
        if (smaa !== pass) return
        if (bloom) {
          pass.dispose()
          smaa = null
          displayTarget.dispose()
          displayTarget = null
        } else release()
        data.imageAdjustmentsError = 'SMAA 查找纹理加载失败。'
        report?.(data.imageAdjustmentsError)
        redraw()
      })
    }
    if (useBloom) {
      // The overview includes bright aerial imagery; apply a restrained full-frame glow.
      bloom = new UnrealBloomPass(size, 0.12, 0.35, 0.85)
      transfer = bloomTransfer()
      for (const target of [bloom.renderTargetBright, ...bloom.renderTargetsHorizontal, ...bloom.renderTargetsVertical]) {
        target.depthBuffer = false
        if (!floatColor) target.texture.type = UnsignedByteType
      }
      linearTarget = new WebGLRenderTarget(size.x, size.y, { depthBuffer: false, type: floatColor ? HalfFloatType : UnsignedByteType })
      if (useSmaa) displayTarget = new WebGLRenderTarget(size.x, size.y, { depthBuffer: false })
    }
    resize()
  }

  return {
    configure, resize, dispose: release,
    render(scene, camera) {
      // Capture the native multisampled frame, including the existing sky shaders, CSS transparency
      // and output transfer. No second traversal, shadow draw or vegetation draw is required.
      renderer.render(scene, camera)
      const sceneTriangles = renderer.info.render.triangles
      if (bloom || smaaReady) {
        renderer.copyFramebufferToTexture(capture)
        let input = { texture: capture }
        if (bloom) {
          transfer.uniforms.decode.value = true
          transfer.renderToScreen = false
          transfer.render(renderer, linearTarget, input)
          bloom.render(renderer, null, linearTarget)
          transfer.uniforms.decode.value = false
          transfer.renderToScreen = !smaaReady
          transfer.render(renderer, displayTarget, linearTarget)
          input = displayTarget
        }
        if (smaaReady) smaa.render(renderer, null, input)
      }
      record(smaaReady, Boolean(bloom))
      return sceneTriangles
    },
  }
}
