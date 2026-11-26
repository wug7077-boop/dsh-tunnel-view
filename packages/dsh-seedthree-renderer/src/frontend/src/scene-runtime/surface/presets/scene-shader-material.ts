import * as THREE from 'three'

/** 在 main 的真实边界插入，忽略注释中的括号；不改变既有颜色、裁切或 uniform。 */
function mainBounds(source: string): { open: number; close: number } {
  const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, text => ' '.repeat(text.length))
  const main = /void\s+main\s*\(\s*(?:void\s*)?\)\s*\{/.exec(code)
  if (!main) throw new Error('场景着色器缺少 main，无法接入公共深度')
  const open = main.index + main[0].length - 1
  let depth = 1
  for (let i = open + 1; i < code.length; i++) {
    if (code[i] === '{') depth++
    if (code[i] === '}' && --depth === 0) return { open, close: i }
  }
  throw new Error('场景着色器 main 括号不完整，无法接入公共深度')
}

/** 自有 ShaderMaterial 与 GLTF/实例标准材质写同一种深度；宏关闭时保持旧渲染。 */
export function createSceneShaderMaterial(
  parameters: THREE.ShaderMaterialParameters,
): THREE.ShaderMaterial {
  const material = new THREE.ShaderMaterial(parameters)
  // 全屏模糊等没有深度语义，保持其裁剪空间输出。
  if (!material.depthTest && !material.depthWrite) return material
  if (
    !material.vertexShader.includes('scene-log-depth-vertex') &&
    !material.vertexShader.includes('logdepthbuf_vertex')
  ) {
    const { close } = mainBounds(material.vertexShader)
    const perspectiveHelper = /#include\s*<common>|bool\s+isPerspectiveMatrix\s*\(/.test(
      material.vertexShader,
    )
      ? ''
      : '#ifdef USE_LOGARITHMIC_DEPTH_BUFFER\nbool isPerspectiveMatrix(mat4 m){return m[2][3]==-1.0;}\n#endif\n'
    material.vertexShader =
      perspectiveHelper +
      '// scene-log-depth-vertex\n' +
      THREE.ShaderChunk.logdepthbuf_pars_vertex +
      '\n' +
      material.vertexShader.slice(0, close) +
      '\n' +
      THREE.ShaderChunk.logdepthbuf_vertex +
      '\n' +
      material.vertexShader.slice(close)
  }
  if (
    !material.fragmentShader.includes('scene-log-depth-fragment') &&
    !material.fragmentShader.includes('logdepthbuf_fragment')
  ) {
    const { open } = mainBounds(material.fragmentShader)
    // 放在 main 入口，早退分支也与标准材质使用同一深度，discard 仍照旧。
    material.fragmentShader =
      '// scene-log-depth-fragment\n' +
      THREE.ShaderChunk.logdepthbuf_pars_fragment +
      '\n' +
      material.fragmentShader.slice(0, open + 1) +
      '\n' +
      THREE.ShaderChunk.logdepthbuf_fragment +
      '\n' +
      material.fragmentShader.slice(open + 1)
  }
  return material
}
