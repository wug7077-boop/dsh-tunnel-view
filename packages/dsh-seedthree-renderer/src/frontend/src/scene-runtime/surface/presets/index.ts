import * as THREE from 'three'
import type { SurfacePreset } from '../surface-resolver'
import { createTronMaterial } from './TronShader'
import { createHologramMaterial } from './HologramShader'
import { createCyberpunkMaterial } from './CyberpunkShader'
import { createMinimalMaterial } from './MinimalShader'
import { createWireframeMaterial } from './WireframeShader'

export function createSurfacePresetMaterial(preset: SurfacePreset): THREE.Material | null {
  const config = preset.config
  switch (preset.type) {
    case 'tron': return createTronMaterial(config)
    case 'hologram': return createHologramMaterial(config)
    case 'cyberpunk': return createCyberpunkMaterial(config)
    case 'minimal': return createMinimalMaterial(config)
    case 'wireframe': return createWireframeMaterial(config)
    // Ground is a host-built terrain material in the original renderer; there is no
    // standalone ground shader to substitute for a GLTF material.
    case 'ground': return null
    case 'outline': return null
    default: return null
  }
}

export function attachSurfaceOutline(mesh: THREE.Mesh, config: Record<string, any>): () => void {
  if (config.lineEnabled === false || mesh instanceof THREE.InstancedMesh) return () => {}
  const edges = new THREE.EdgesGeometry(mesh.geometry, Number(config.wireframeThreshold ?? 1))
  const material = new THREE.LineBasicMaterial({
    color: config.primaryColor ?? '#ffffff', transparent: true,
    opacity: Number(config.lineOpacity ?? 1), depthTest: false, depthWrite: false,
  })
  const lines = new THREE.LineSegments(edges, material)
  mesh.add(lines)
  return () => {
    mesh.remove(lines)
    edges.dispose()
    material.dispose()
  }
}
