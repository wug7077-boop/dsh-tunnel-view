/**
 * 地质地表着色器预设材质构建（P10 2026-08-2x，用户指示「把这些地质材质做成
 * 着色器预设里面的一种」）——WebGL2 复刻 SeedThree 上游 `core/terrain-material.js`
 * 视觉语义（模板 TSL/three-webgpu 不可直搬，P1-POC + P5 限制），本次以材质库
 * 预设形态接入（绑定即替换 mesh 表面，无 LOD 距离切换）：
 *
 * - 纹理数组（`sampler2DArray` ×2，r184 WebGLUniforms/WebGLTextures 原生支持）：
 *   albedo(rgb + 粗糙度 g→a) / normal(rgb + 高度 r→a)，3 层 rock 变体
 *   （temperate rock2/3/4 · desert desert_rock2/3/4）；DataArrayTexture 512²×3；
 * - splat 权重链：世界高度归一（uYMin/uYRange）+ 3 通道 fbm 变体噪声 +
 *   `blend_brush.png` 锐化（同上游 sharp() 顺序混合链）；
 * - SPOM 视差遮蔽：dominant 层高度 march（世界 XZ 视线近似；fade 22→90m；
 *   无自阴影；`config.spom=false` 关闭降低开销）+ macro patina（层 0 大尺度）；
 * - 世界坐标 UV（modelMatrix×position，与模型 UV 解耦——任何模型不拉伸）；
 * - 行序翻转（P8 树卡教训：DataTexture v=0 ↔ 数组第 0 行，Image 语义底部对齐）；
 * - `fog: false`（用户反馈「远处白色=雾化」修复：地表优先显示纹理）；
 * - ★ 不要设置 material.glslVersion=GLSL3（r184 默认转换 + shims；显式版本会跳过
 *   `#define gl_FragColor pc_fragColor` → 编译失败 → mesh 透明——P9-③ 实测缺陷）；
 * - 降级：rock 数组任一层缺贴图 → 纯 ground 单组（biome 主贴图 + 世界 UV）。
 */
import * as THREE from 'three'
import type { GroundTerrainConfig } from './ground-config'

export interface GroundTerrainGroup {
  key: string
  ground: { albedo: string; normal: string; roughness: string }
  /** 数组层 rock 变体文件前缀（albedo/normal/roughness[/height]） */
  rocks: string[]
}

/** 贴图组（biome 语义沿用 SeedThree BIOMES 词汇；组映射为本实现定义，非上游词表键） */
export const GROUND_TERRAIN_GROUPS: Record<string, GroundTerrainGroup> = {
  temperate: {
    key: 'grass',
    ground: {
      albedo: 'grass_albedo.webp',
      normal: 'grass_normal.webp',
      roughness: 'grass_roughness.webp',
    },
    rocks: ['rock2', 'rock3', 'rock4'],
  },
  desert: {
    key: 'desert_ground',
    ground: {
      albedo: 'desert_ground_albedo.webp',
      normal: 'desert_ground_normal.webp',
      roughness: 'desert_ground_roughness.webp',
    },
    rocks: ['desert_rock2', 'desert_rock3', 'desert_rock4'],
  },
}

const loadTex = async (url: string, srgb: boolean): Promise<THREE.Texture | null> => {
  try {
    const tex = await new THREE.TextureLoader().loadAsync(url)
    if (srgb) tex.colorSpace = THREE.SRGBColorSpace
    return tex
  } catch {
    return null
  }
}

function createScratchCanvas(size: number): CanvasRenderingContext2D | null {
  if (typeof document === 'undefined') return null
  const cv = document.createElement('canvas')
  cv.width = size
  cv.height = size
  return cv.getContext('2d', { willReadFrequently: true })
}

function texToImageData(
  tex: THREE.Texture,
  size: number,
  ctx: CanvasRenderingContext2D | null,
): ImageData | null {
  const img = tex.image as ({ width?: number } & HTMLImageElement) | undefined
  if (!img || !ctx || !img.width) return null
  ctx.clearRect(0, 0, size, size)
  ctx.drawImage(img as CanvasImageSource, 0, 0, size, size)
  return ctx.getImageData(0, 0, size, size)
}

async function buildGroundRockArrays(
  base: string,
  rocks: string[],
  size = 512,
): Promise<{ alb: THREE.DataArrayTexture; nrm: THREE.DataArrayTexture } | null> {
  const layers = await Promise.all(
    rocks.map(async p => {
      const [a, n, r, h] = await Promise.all([
        loadTex(`${base}${p}_albedo.webp`, true),
        loadTex(`${base}${p}_normal.webp`, false),
        loadTex(`${base}${p}_roughness.webp`, false),
        loadTex(`${base}${p}_height.webp`, false),
      ])
      return { a, n, r, h }
    }),
  )
  if (!layers.every(L => L.a && L.n && L.r)) {
    for (const layer of layers) for (const texture of Object.values(layer)) texture?.dispose()
    return null
  }
  const count = layers.length
  const albData = new Uint8Array(size * size * 4 * count)
  const nrmData = new Uint8Array(size * size * 4 * count)
  const scratchCtx = createScratchCanvas(size)
  try {
    if (!scratchCtx) return null
    for (const [i, L] of layers.entries()) {
      const ai = texToImageData(L.a!, size, scratchCtx)
      const ni = texToImageData(L.n!, size, scratchCtx)
      const ri = L.r ? texToImageData(L.r, size, scratchCtx) : null
      const hi = L.h ? texToImageData(L.h, size, scratchCtx) : null
      if (!ai || !ni) return null
      const baseOff = i * size * size * 4
      for (let yi = 0; yi < size; yi++) {
        // 行序翻转（P8 树卡教训）：v=0 ↔ 数组第 0 行；Image 语义 v=0=底 → 数组行 = 图片倒行
        const sy = size - 1 - yi
        const srcOff = sy * size * 4
        const dstOff = baseOff + yi * size * 4
        for (let x = 0; x < size * 4; x += 4) {
          albData[dstOff + x] = ai.data[srcOff + x]
          albData[dstOff + x + 1] = ai.data[srcOff + x + 1]
          albData[dstOff + x + 2] = ai.data[srcOff + x + 2]
          albData[dstOff + x + 3] = ri ? ri.data[srcOff + x + 1] : 230
          nrmData[dstOff + x] = ni.data[srcOff + x]
          nrmData[dstOff + x + 1] = ni.data[srcOff + x + 1]
          nrmData[dstOff + x + 2] = ni.data[srcOff + x + 2]
          nrmData[dstOff + x + 3] = hi ? hi.data[srcOff + x] : 128
        }
      }
    }
  } finally {
    for (const layer of layers) for (const texture of Object.values(layer)) texture?.dispose()
  }
  const mk = (data: Uint8Array, srgb: boolean): THREE.DataArrayTexture => {
    const t = new THREE.DataArrayTexture(data, size, size, count)
    t.wrapS = t.wrapT = THREE.RepeatWrapping
    t.magFilter = THREE.LinearFilter
    t.minFilter = THREE.LinearFilter
    t.generateMipmaps = false
    t.anisotropy = 4
    if (srgb) t.colorSpace = THREE.SRGBColorSpace
    t.needsUpdate = true
    return t
  }
  return { alb: mk(albData, true), nrm: mk(nrmData, false) }
}

/**
 * 构建地质地表材质（标准 PBR + GLSL3 默认转换注入：splat 数组 + SPOM + 世界 UV）。
 * - assetBase：seedthree-assets URL 基（尾带斜杠；资产 = vendor/seedthree/assets/ground）；
 * - config：GroundTerrainConfig（biome/tileSize/detailAmount/spom）；
 * - heightRange：mesh 世界 y 范围（rockness 高度归一分母；缺省 0..1）。
 * 返回 null = ground 贴图组不可用（调用方不替换表面，mesh 保持原材质）。
 */
export async function buildGroundTerrainMaterial(opts: {
  assetBase: string
  config: GroundTerrainConfig
  heightRange?: { min: number; max: number } | null
}): Promise<THREE.MeshStandardMaterial | null> {
  const group = GROUND_TERRAIN_GROUPS[opts.config.biome] ?? GROUND_TERRAIN_GROUPS.temperate
  const base = `${opts.assetBase}ground/`
  const [gAlbedo, gNormal, gRough, brush] = await Promise.all([
    loadTex(base + group.ground.albedo, true),
    loadTex(base + group.ground.normal, false),
    loadTex(base + group.ground.roughness, false),
    loadTex(base + 'blend_brush.webp', false),
  ])
  if (!gAlbedo) {
    for (const texture of [gNormal, gRough, brush]) texture?.dispose()
    console.warn(`[GroundTerrain] ground 贴图组不可用（${group.ground.albedo}），地表材质跳过`)
    return null
  }
  const tileSize = Math.max(1, opts.config.tileSize)
  const detailAmount = Math.min(1, Math.max(0, opts.config.detailAmount))
  // 三 map 槽位（白图/中性法线）维持 three 法线/粗糙度链与 tbn；重点数据走自定义 sampler
  const whiteTex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1)
  whiteTex.needsUpdate = true
  const flatNormalTex = new THREE.DataTexture(new Uint8Array([128, 128, 255, 255]), 1, 1)
  flatNormalTex.needsUpdate = true
  const arrays = await buildGroundRockArrays(base, group.rocks).catch(() => null)
  if (!arrays) {
    console.warn('[GroundTerrain] rock 数组层不可用，降级为 ground 单组')
  }

  const mat = new THREE.MeshStandardMaterial({
    map: whiteTex,
    normalMap: flatNormalTex,
    roughnessMap: whiteTex,
    roughness: 1,
    metalness: 0,
    fog: false,
  })
  mat.name = 'GroundTerrainMaterial'
  const hasArrays = Boolean(arrays)
  mat.customProgramCacheKey = () =>
    hasArrays ? 'ground-terrain-arrays-v1' : 'ground-terrain-fallback-v1'

  const yMin = opts.heightRange?.min ?? 0
  const yMax = opts.heightRange?.max ?? 1
  const uniforms: Record<string, THREE.IUniform> = {
    uWorldUvScale: { value: 1 / tileSize },
    uGrassMap: { value: gAlbedo },
    uGrassNormal: { value: gNormal ?? flatNormalTex },
    uGrassRoughness: { value: gRough ?? whiteTex },
    uBrush: { value: brush ?? whiteTex },
    uYMin: { value: yMin },
    uYRange: { value: Math.max(1e-3, yMax - yMin) },
    uVarFreq: { value: 1 / (tileSize * 6) },
    uNoiseFreq: { value: 1 / (tileSize * 5) },
    uPoMScale: { value: 0.035 },
    uRockDepth: { value: 1 },
    uDetailAmount: { value: detailAmount },
    uSpom: { value: opts.config.spom ? 1 : 0 },
    uUseArrays: { value: hasArrays ? 1 : 0 },
  }
  const ownedSet = new Set<THREE.Texture>([whiteTex, flatNormalTex, gAlbedo])
  if (gNormal) ownedSet.add(gNormal)
  if (gRough) ownedSet.add(gRough)
  if (brush) ownedSet.add(brush)
  if (arrays) {
    uniforms.uAlbedoArray = { value: arrays.alb }
    uniforms.uNormalArray = { value: arrays.nrm }
    ownedSet.add(arrays.alb)
    ownedSet.add(arrays.nrm)
  }
  mat.userData.seedthreeOwnedTextures = Array.from(ownedSet)

  mat.onBeforeCompile = shader => {
    Object.assign(shader.uniforms, uniforms)
    // vertex：世界坐标 varying + uWorldUvScale（vertex 覆盖三 map varying 必须声明；
    // 只注 fragment → GLSL 编译失败 → program 丢弃 → mesh 透明，P9-② 实测缺陷）
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <uv_pars_vertex>',
        '#include <uv_pars_vertex>\nvarying vec3 vGWorldPos;\nuniform float uWorldUvScale;',
      )
      .replace(
        // ★ r184 模板 `#include <uv_vertex>` 在 `#include <begin_vertex>` **之前**——
        // vGWorldPos 赋值必须发生在 uv 覆盖之前（P9-② 实测缺陷：曾放 begin_vertex 后 uv 全 0）
        '#include <uv_vertex>',
        `vGWorldPos = ( modelMatrix * vec4( position, 1.0 ) ).xyz;
#include <uv_vertex>
#ifdef USE_MAP
	vMapUv = vGWorldPos.xz * uWorldUvScale;
#endif
#ifdef USE_NORMALMAP
	vNormalMapUv = vGWorldPos.xz * uWorldUvScale;
#endif
#ifdef USE_ROUGHNESSMAP
	vRoughnessMapUv = vGWorldPos.xz * uWorldUvScale;
#endif`,
      )
    // fragment：rock 数组不可用时直接编译掉 sampler2DArray 声明与分支，
    // 防止 WebGL2 未绑定 sampler2DArray 与 sampler2D 冲突触发 GL_INVALID_OPERATION (1282)。
    const arrayUniformAndHelpers = hasArrays
      ? `uniform sampler2DArray uAlbedoArray;
uniform sampler2DArray uNormalArray;
uniform sampler2D uBrush;
uniform float uYMin;
uniform float uYRange;
uniform float uVarFreq;
uniform float uNoiseFreq;
uniform float uPoMScale;
uniform float uRockDepth;
uniform float uSpom;
uniform float uUseArrays;
float gHash( vec2 p ) {
	p = fract( p * vec2( 234.34, 435.345 ) );
	p += dot( p, p + 34.23 );
	return fract( p.x * p.y );
}
float gValueNoise( vec2 p ) {
	vec2 i = floor( p );
	vec2 f = fract( p );
	f = f * f * ( 3.0 - 2.0 * f );
	return mix(
		mix( gHash( i ), gHash( i + vec2( 1.0, 0.0 ) ), f.x ),
		mix( gHash( i + vec2( 0.0, 1.0 ) ), gHash( i + vec2( 1.0, 1.0 ) ), f.x ),
		f.y
	);
}
float gFbm( vec2 p ) {
	float s = 0.0;
	float a = 0.5;
	for ( int i = 0; i < 3; i ++ ) {
		s += a * gValueNoise( p );
		p *= 2.02;
		a *= 0.5;
	}
	return s;
}
vec4 gSampleA( vec2 uv, float layer ) {
	return texture( uAlbedoArray, vec3( uv, layer ) );
}
vec4 gSampleN( vec2 uv, float layer ) {
	return texture( uNormalArray, vec3( uv, layer ) );
}
float gHeightAt( vec2 uv, float dom ) {
	return gSampleN( uv, dom ).a;
}
vec2 gSpomUv( vec2 uv, vec2 viewXY, float depth, float dom ) {
	float layers = 18.0;
	vec2 d = viewXY * ( depth / layers );
	vec2 uvC = uv;
	float i = 0.0;
	float hit = 0.0;
	for ( int k = 0; k < 20; k ++ ) {
		if ( hit > 0.5 || i >= layers ) break;
		uvC -= d;
		i += 1.0;
		float hCur = gHeightAt( uvC, dom );
		if ( ( i / layers ) <= hCur ) hit = 1.0;
	}
	return uvC;
}`
      : ''

    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <common>',
      `#include <common>
uniform sampler2D uGrassMap;
uniform sampler2D uGrassNormal;
uniform sampler2D uGrassRoughness;
uniform float uWorldUvScale;
uniform float uDetailAmount;
varying vec3 vGWorldPos;
${arrayUniformAndHelpers}`,
    )

    const mapFragmentBody = hasArrays
      ? `#ifdef USE_MAP
	float gHNorm = clamp( ( vGWorldPos.y - uYMin ) / uYRange, 0.0, 1.0 );
	float gNbase = gFbm( vGWorldPos.xz * uNoiseFreq );
	float gRockness = smoothstep( 0.35, 0.7, gHNorm * 0.8 + 0.2 * gNbase );
	float rv1 = gFbm( vGWorldPos.xz * uVarFreq + vec2( 37.0, 71.0 ) );
	float rv2 = gFbm( vGWorldPos.xz * ( uVarFreq * 1.17 ) + vec2( 13.0, 29.0 ) );
	float rv3 = gFbm( vGWorldPos.xz * ( uVarFreq * 1.31 ) + vec2( 61.0, 47.0 ) );
	float th = texture( uBrush, vGWorldPos.xz * 0.045 ).r * 0.7 + 0.15;
	float k1 = smoothstep( th - 0.22, th + 0.22, rv1 );
	float k2 = smoothstep( th - 0.22, th + 0.22, rv2 );
	float k3 = smoothstep( th - 0.22, th + 0.22, rv3 );
	float w0 = ( 1.0 - k1 );
	float w1 = k1 * ( 1.0 - k2 );
	float w2 = k1 * k2 * ( 1.0 - k3 );
	float wSum = max( w0 + w1 + w2, 1e-4 );
	w0 /= wSum; w1 /= wSum; w2 /= wSum;
	float domIdx = ( w1 > w0 ) ? ( ( w2 > w1 ) ? 2.0 : 1.0 ) : ( ( w2 > w0 ) ? 2.0 : 0.0 );
	vec2 gView = normalize( vGWorldPos.xz - cameraPosition.xz + vec2( 1e-5 ) );
	float gFade = smoothstep( 22.0, 90.0, length( vViewPosition ) );
	float gDepth = uPoMScale * uRockDepth * gRockness * ( 1.0 - gFade ) * 2.0;
	vec2 gRockUv = vGWorldPos.xz * uWorldUvScale * 0.55;
	vec2 gRockUvP = ( uUseArrays > 0.5 && uSpom > 0.5 ) ? gSpomUv( gRockUv, gView, gDepth, domIdx ) : gRockUv;
	vec3 gRockCol = vec3( 0.0 );
	vec3 gRockNrm = vec3( 0.5, 0.5, 1.0 );
	float gRockRgh = 1.0;
	if ( uUseArrays > 0.5 ) {
		vec4 c0 = gSampleA( gRockUvP, 0.0 );
		vec4 c1 = gSampleA( gRockUvP, 1.0 );
		vec4 c2 = gSampleA( gRockUvP, 2.0 );
		gRockCol = c0.rgb * w0 + c1.rgb * w1 + c2.rgb * w2;
		// sampler2DArray 采样返回已归一化的 [0.0, 1.0] 浮点值，不可再除以 255.0。
		gRockRgh = clamp( c0.a * w0 + c1.a * w1 + c2.a * w2, 0.0, 1.0 );
		gRockNrm = gSampleN( gRockUvP, 0.0 ).rgb * w0 + gSampleN( gRockUvP, 1.0 ).rgb * w1 + gSampleN( gRockUvP, 2.0 ).rgb * w2;
		float macro = gSampleA( vGWorldPos.xz * uWorldUvScale * 0.11, 0.0 ).r * 0.8 + 0.58;
		gRockCol = gRockCol * macro;
	}
	vec2 gGrassUv = vGWorldPos.xz * uWorldUvScale;
	vec3 gGrassCol = texture( uGrassMap, gGrassUv ).rgb;
	vec3 gBase = mix( gGrassCol, gRockCol, gRockness * ( uUseArrays > 0.5 ? 1.0 : 0.0 ) );
	diffuseColor.rgb = gBase;
#endif`
      : `#ifdef USE_MAP
	vec2 gGrassUv = vGWorldPos.xz * uWorldUvScale;
	diffuseColor.rgb = texture( uGrassMap, gGrassUv ).rgb;
#endif`

    shader.fragmentShader = shader.fragmentShader.replace('#include <map_fragment>', mapFragmentBody)

    const normalMixSnippet = hasArrays
      ? `\tif ( uUseArrays > 0.5 ) {\n\t\tgMapN = mix( gMapN, gRockNrm, gRockness );\n\t}\n`
      : ''
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <normal_fragment_maps>',
      `#if defined( USE_NORMALMAP_TANGENTSPACE )
	vec3 gMapN = texture( uGrassNormal, gGrassUv ).rgb;
${normalMixSnippet}	vec3 gMapNormal = gMapN * 2.0 - 1.0;
	gMapNormal.xy *= normalScale;
	normal = normalize( tbn * gMapNormal );
#elif defined( USE_BUMPMAP )
	normal = perturbNormalArb( - vViewPosition, normal, dHdxy_fwd(), faceDirection );
#endif`,
    )

    const roughMixSnippet = hasArrays
      ? `\tif ( uUseArrays > 0.5 ) {\n\t\tgRghTex = mix( gRghTex, gRockRgh, gRockness );\n\t}\n`
      : ''
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <roughnessmap_fragment>',
      `float roughnessFactor = roughness;
#ifdef USE_ROUGHNESSMAP
	float gRghTex = texture( uGrassRoughness, gGrassUv ).g;
${roughMixSnippet}	roughnessFactor *= gRghTex + uDetailAmount * 0.1;
#endif`,
    )
  }
  return mat
}

/** 释放地质地表材质（自持贴图数组 + map 槽位白图；调用方先恢复 mesh 原材质） */
export function disposeGroundTerrainMaterial(mat: THREE.Material | null): void {
  if (!mat) return
  const owned = (mat.userData as { seedthreeOwnedTextures?: THREE.Texture[] })
    .seedthreeOwnedTextures
  owned?.forEach(t => t.dispose())
  mat.dispose()
}
