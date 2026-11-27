import {
  PIXEL_BATCH_SIZE,
  runSyncWork,
  runCooperativeWork,
  type BakeCheckpoint,
  type CooperativeWork,
} from './cooperative-work'

/** 两图线性数据：法线 RG、B 高四位 AO / 低四位平均法线长度、透光 A。 */
export const NEAR_SOURCE_DATA_LAYOUT = 'atlas-alb-srgb+near-oct-ao-moment4-trans-linear-3'
const sign = (v: number) => (v < 0 ? -1 : 1)
const nibble = (v: number) => Math.round(Math.min(1, Math.max(0, v)) * 15)
export const packNearSourceAoMoment = (ao: number, moment: number): number =>
  nibble(ao) * 16 + nibble(moment)
export const decodeNearSourceAoMoment = (byte: number): [number, number] => [
  (byte >> 4) / 15,
  (byte & 15) / 15,
]

function encodeOctInto(
  n: ArrayLike<number>,
  out: { [index: number]: number },
  offset: number,
  bytes: boolean,
): void {
  const sum = Math.abs(n[0]!) + Math.abs(n[1]!) + Math.abs(n[2]!)
  let x = 0,
    y = 1
  if (Number.isFinite(sum) && sum >= 1e-8) {
    x = n[0]! / sum
    y = n[1]! / sum
    if (n[2]! < 0) {
      const ox = x
      x = (1 - Math.abs(y)) * sign(ox)
      y = (1 - Math.abs(ox)) * sign(y)
    }
  }
  out[offset] = bytes ? Math.round((x * 0.5 + 0.5) * 255) : x * 0.5 + 0.5
  out[offset + 1] = bytes ? Math.round((y * 0.5 + 0.5) * 255) : y * 0.5 + 0.5
}
export function encodeNearSourceOct(n: readonly number[]): [number, number] {
  const out: [number, number] = [0, 0]
  encodeOctInto(n, out, 0, false)
  return out
}
function decodeOctInto(u: number, v: number, out: { [index: number]: number }): void {
  let x = u * 2 - 1,
    y = v * 2 - 1
  const z = 1 - Math.abs(x) - Math.abs(y),
    t = Math.max(-z, 0)
  x -= sign(x) * t
  y -= sign(y) * t
  const d = Math.hypot(x, y, z)
  out[0] = d > 1e-8 ? x / d : 0
  out[1] = d > 1e-8 ? y / d : 1
  out[2] = d > 1e-8 ? z / d : 0
}
export function decodeNearSourceOct(uv: readonly number[]): [number, number, number] {
  const out: [number, number, number] = [0, 0, 0]
  decodeOctInto(uv[0]!, uv[1]!, out)
  return out
}

function* extendEdgesWork(
  data: Uint8Array,
  coverage: Uint8Array,
  width: number,
  height: number,
): CooperativeWork<Uint8Array> {
  const out = data.slice()
  let filled = new Uint8Array(coverage.length)
  for (let i = 0; i < coverage.length; i++) {
    if (i % PIXEL_BATCH_SIZE === 0) yield
    filled[i] = coverage[i]! > 0 ? 1 : 0
  }
  // 仅补采样边的有效数据；不扩张 albedo 覆盖率，也不把空像素算进下一级滤波。
  for (let pass = 0; pass < 2; pass++) {
    const next = filled.slice()
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const i = y * width + x
        if (i % PIXEL_BATCH_SIZE === 0) yield
        if (filled[i]) continue
        const from =
          x > 0 && filled[i - 1]
            ? i - 1
            : x + 1 < width && filled[i + 1]
              ? i + 1
              : y > 0 && filled[i - width]
                ? i - width
                : y + 1 < height && filled[i + width]
                  ? i + width
                  : -1
        if (from < 0) continue
        for (let c = 0; c < 4; c++) out[i * 4 + c] = out[from * 4 + c]!
        next[i] = 1
      }
    filled = next
  }
  return out
}

export function buildNearSourceDataMipChain(
  data: Uint8Array,
  coverage: Uint8Array,
  width: number,
  height: number,
  maxLevels: number,
): Array<{ data: Uint8Array; coverage: Uint8Array; width: number; height: number }> {
  return runSyncWork(buildNearSourceDataMipWork(data, coverage, width, height, maxLevels))
}

type NearSourceDataMip = { data: Uint8Array; coverage: Uint8Array; width: number; height: number }

export function buildNearSourceDataMipChainCooperative(
  data: Uint8Array,
  coverage: Uint8Array,
  width: number,
  height: number,
  maxLevels: number,
  checkpoint: BakeCheckpoint,
): Promise<NearSourceDataMip[] | null> {
  return runCooperativeWork(
    buildNearSourceDataMipWork(data, coverage, width, height, maxLevels),
    checkpoint,
  )
}

function* buildNearSourceDataMipWork(
  data: Uint8Array,
  coverage: Uint8Array,
  width: number,
  height: number,
  maxLevels: number,
): CooperativeWork<NearSourceDataMip[]> {
  const chain: NearSourceDataMip[] = []
  let current = data.slice(),
    cov = coverage,
    w = width,
    h = height
  const normal = new Float64Array(3),
    sumNormal = new Float64Array(3)
  // 捕获端仍交付 8 位 AO。level 0 是单位法线；逐级累积必须保留向量长度，
  // 不能把一片相反叶面在每个 mip 又归一化成某一个完全朝前 / 朝后的叶面。
  for (let i = 0; i < cov.length; i++) {
    if (i % PIXEL_BATCH_SIZE === 0) yield
    if (cov[i]) current[i * 4 + 2] = packNearSourceAoMoment(current[i * 4 + 2]! / 255, 1)
  }
  while (chain.length < maxLevels) {
    chain.push({
      data: yield* extendEdgesWork(current, cov, w, h),
      coverage: cov,
      width: w,
      height: h,
    })
    if (w === 1 && h === 1) break
    const nw = Math.max(1, Math.ceil(w / 2)),
      nh = Math.max(1, Math.ceil(h / 2))
    const out = new Uint8Array(nw * nh * 4),
      ncov = new Uint8Array(nw * nh)
    for (let y = 0; y < nh; y++)
      for (let x = 0; x < nw; x++) {
        if ((y * nw + x) % PIXEL_BATCH_SIZE === 0) yield
        let sum = 0,
          ao = 0,
          transmission = 0
        sumNormal.fill(0)
        for (let dy = 0; dy < 2; dy++)
          for (let dx = 0; dx < 2; dx++) {
            const sx = x * 2 + dx,
              sy = y * 2 + dy
            if (sx >= w || sy >= h) continue
            const i = sy * w + sx,
              weight = cov[i]!
            if (!weight) continue
            const o = i * 4
            decodeOctInto(current[o]! / 255, current[o + 1]! / 255, normal)
            const [sampleAo, moment] = decodeNearSourceAoMoment(current[o + 2]!)
            sumNormal[0] += normal[0]! * weight * moment
            sumNormal[1] += normal[1]! * weight * moment
            sumNormal[2] += normal[2]! * weight * moment
            ao += sampleAo * weight
            transmission += current[o + 3]! * weight
            sum += weight
          }
        if (!sum) continue
        const i = y * nw + x
        encodeOctInto(sumNormal, out, i * 4, true)
        out[i * 4 + 2] = packNearSourceAoMoment(ao / sum, Math.hypot(...sumNormal) / sum)
        out[i * 4 + 3] = Math.round(transmission / sum)
        ncov[i] = Math.round(sum / 4)
      }
    current = out
    cov = ncov
    w = nw
    h = nh
  }
  return chain
}

/** 捕获和显示共用同一八面体公式；sign(0) 固定取正，保证 -Z 主轴可逆。 */
export const NEAR_SOURCE_OCT_GLSL = /* glsl */ `
vec2 nearSignNotZero(vec2 v){return vec2(v.x<0.0?-1.0:1.0,v.y<0.0?-1.0:1.0);}
vec2 nearEncodeOct(vec3 n){
  n/=max(abs(n.x)+abs(n.y)+abs(n.z),1e-8);
  vec2 p=n.xy;
  if(n.z<0.0)p=(1.0-abs(p.yx))*nearSignNotZero(p);
  return p*.5+.5;
}
vec3 nearDecodeOct(vec2 uv){
  vec2 p=uv*2.0-1.0;
  vec3 n=vec3(p,1.0-abs(p.x)-abs(p.y));
  n.xy-=nearSignNotZero(n.xy)*max(-n.z,0.0);
  return normalize(n);
}
`
