import * as THREE from 'three'

export interface SeedthreeViewportFrame {
  enabled?: boolean
  reversedDepth?: boolean
  projection: THREE.Matrix4
  cameraWorld: THREE.Matrix4
  widthCss: number
  heightCss: number
}
/** 0=实际视口，1=每边15%预加载带，2=带外；无有效矩阵时保守返回0。 */
export class SeedthreeViewportAdmission {
  private readonly signature = new Float64Array(34).fill(NaN)
  private readonly visible = new THREE.Frustum()
  private readonly preload = new THREE.Frustum()
  private valid = false
  private hidden = false
  private reversedDepth = false

  invalidate(): void {
    this.signature.fill(NaN)
  }

  update(frame: SeedthreeViewportFrame | { enabled: false } | null | undefined): boolean {
    if (frame?.enabled === false) {
      const changed = !this.hidden
      this.hidden = true
      this.valid = false
      this.invalidate()
      return changed
    }
    const wasHidden = this.hidden
    this.hidden = false
    const projection = frame?.projection?.elements
    const world = frame?.cameraWorld?.elements
    if (
      !frame ||
      !projection ||
      !world ||
      !(frame.widthCss > 0 && frame.heightCss > 0) ||
      !projection.every(Number.isFinite) ||
      !world.every(Number.isFinite) ||
      Math.abs(frame.cameraWorld.determinant()) < 1e-12 ||
      Math.abs(frame.projection.determinant()) < 1e-12
    ) {
      const changed = this.valid || wasHidden
      this.valid = false
      this.invalidate()
      return changed
    }
    const reversedDepth = frame.reversedDepth === true
    let changed = !this.valid || wasHidden || reversedDepth !== this.reversedDepth
    this.reversedDepth = reversedDepth
    for (let i = 0; i < 16; i++) {
      if (this.signature[i] !== projection[i] || this.signature[i + 16] !== world[i]) changed = true
      this.signature[i] = projection[i]!
      this.signature[i + 16] = world[i]!
    }
    if (this.signature[32] !== frame.widthCss || this.signature[33] !== frame.heightCss)
      changed = true
    this.signature[32] = frame.widthCss
    this.signature[33] = frame.heightCss
    if (!changed) return false
    const inverse = frame.cameraWorld.clone().invert()
    this.visible.setFromProjectionMatrix(
      new THREE.Matrix4().multiplyMatrices(frame.projection, inverse), THREE.WebGLCoordinateSystem, reversedDepth,
    )
    const expanded = frame.projection.clone()
    // 扩大clip x/y的范围，保留非对称投影、正交相机及近/远裁面。
    for (let col = 0; col < 4; col++) {
      expanded.elements[col * 4]! /= 1.3
      expanded.elements[col * 4 + 1]! /= 1.3
    }
    this.preload.setFromProjectionMatrix(expanded.multiply(inverse), THREE.WebGLCoordinateSystem, reversedDepth)
    this.valid = true
    return true
  }

  priority(bounds: THREE.Box3): 0 | 1 | 2 {
    if (this.hidden) return 2
    if (!this.valid || bounds.isEmpty() || this.visible.intersectsBox(bounds)) return 0
    return this.preload.intersectsBox(bounds) ? 1 : 2
  }
}
