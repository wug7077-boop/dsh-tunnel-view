import { terrainBendOffset, validateTerrainBend } from '../../src/terrain-rules.js'

function matchesTerrain(mesh, meshPattern) {
  return !meshPattern || mesh.name.startsWith(meshPattern)
}

function installTerrainShader(material, source, bend) {
  if (bend.fadeEnd > bend.fadeStart) material.transparent = true
  const previousCompile = source.onBeforeCompile
  const previousKey = source.customProgramCacheKey?.bind(source)
  material.onBeforeCompile = function (shader, renderer) {
    previousCompile?.call(this, shader, renderer)
    Object.assign(shader.uniforms, {
      terrainBendEnabled: { value: bend.enabled ? 1 : 0 },
      terrainBendStart: { value: bend.bendStart },
      terrainBendRadius: { value: bend.radius },
      terrainFadeStart: { value: bend.fadeStart },
      terrainFadeEnd: { value: bend.fadeEnd },
    })
    shader.vertexShader = shader.vertexShader.replace('#include <common>', `#include <common>
      uniform float terrainBendEnabled;
      uniform float terrainBendStart;
      uniform float terrainBendRadius;
      varying vec3 terrainWorldPosition;
    `).replace('#include <project_vertex>', `
      vec4 terrainWorld = modelMatrix * vec4(transformed, 1.0);
      #ifdef USE_INSTANCING
        terrainWorld = modelMatrix * instanceMatrix * vec4(transformed, 1.0);
      #endif
      terrainWorldPosition = terrainWorld.xyz;
      float terrainDistance = length(terrainWorld.xz);
      float terrainDelta = max(0.0, terrainDistance - terrainBendStart);
      if (terrainBendEnabled > 0.5 && terrainDelta > 0.0) {
        terrainWorld.y -= (terrainDelta * terrainDelta) / (2.0 * terrainBendRadius);
        mat4 terrainObjectWorld = modelMatrix;
        #ifdef USE_INSTANCING
          terrainObjectWorld = modelMatrix * instanceMatrix;
        #endif
        transformed = (inverse(terrainObjectWorld) * terrainWorld).xyz;
      }
      #include <project_vertex>
    `)
    shader.fragmentShader = shader.fragmentShader.replace('#include <common>', `#include <common>
        uniform float terrainBendEnabled;
        uniform float terrainFadeStart;
        uniform float terrainFadeEnd;
        varying vec3 terrainWorldPosition;
      `).replace('#include <dithering_fragment>', `
        if (terrainBendEnabled > 0.5 && terrainFadeEnd > terrainFadeStart) {
          float terrainCoverage = 1.0 - smoothstep(terrainFadeStart, terrainFadeEnd, length(terrainWorldPosition.xz));
          gl_FragColor.a *= terrainCoverage;
          if (gl_FragColor.a < 0.01) discard;
        }
        #include <dithering_fragment>
      `)
  }
  material.customProgramCacheKey = () => `${previousKey?.() ?? ''}:terrain-bend`
  material.needsUpdate = true
}

// The inverse parent's Y column converts a world-space vertical translation into local coordinates.
// Only translation changes. Manual matrices, including shear, keep their original basis.
function displace(matrix, inverseParent, dy) {
  if (!inverseParent) {
    matrix.elements[13] += dy
    return
  }
  for (let axis = 0; axis < 3; axis++) matrix.elements[12 + axis] += inverseParent.elements[4 + axis] * dy
}

function updateInstanceBounds(mesh) {
  mesh.instanceMatrix.needsUpdate = true
  mesh.computeBoundingSphere()
  if (mesh.boundingBox) mesh.computeBoundingBox()
}

/** Install on one terrain root. Rigid offsets use the original placement matrix on every call. */
export function createTerrainViewportExtension({ bend: input, meshPattern } = {}) {
  const bend = validateTerrainBend(input)
  const originalMaterials = new Map()
  const clones = new Map()
  const objects = new Map()
  const instances = new Map()

  function detach() {
    for (const [mesh, material] of originalMaterials) mesh.material = material
    for (const clone of clones.values()) clone.dispose()
    originalMaterials.clear()
    clones.clear()
  }

  function terrainMaterial(source) {
    if (!clones.has(source)) {
      const clone = source.clone()
      installTerrainShader(clone, source, bend)
      clones.set(source, clone)
    }
    return clones.get(source)
  }

  function attach(root) {
    detach()
    if (!bend.enabled) return
    root.traverse(mesh => {
      if (!mesh.isMesh || !matchesTerrain(mesh, meshPattern)) return
      originalMaterials.set(mesh, mesh.material)
      mesh.material = Array.isArray(mesh.material) ? mesh.material.map(terrainMaterial) : terrainMaterial(mesh.material)
    })
  }

  function updateObject(object) {
    if (object.matrixAutoUpdate) object.position.setFromMatrixPosition(object.matrix)
    object.matrixWorldNeedsUpdate = true
    object.updateWorldMatrix(true, true)
  }

  function bendObject(object) {
    if (!bend.enabled) return 0
    object.updateWorldMatrix(true, false)
    const saved = objects.get(object)
    const base = saved ?? object.matrix
    const parent = object.parent?.matrixWorld
    const world = parent ? parent.clone().multiply(base) : base
    const dy = terrainBendOffset(world.elements[12], world.elements[14], bend)
    if (!dy && !saved) return 0
    if (!saved) objects.set(object, base.clone())
    object.matrix.copy(base)
    displace(object.matrix, parent?.clone().invert(), dy)
    updateObject(object)
    if (!dy) objects.delete(object)
    return dy
  }

  function bendInstanced(mesh, inheritedY = 0) {
    if (!bend.enabled) return
    mesh.updateWorldMatrix(true, false)
    const saved = instances.get(mesh) ?? new Map()
    const local = mesh.matrix.clone()
    const world = mesh.matrixWorld.clone()
    const inverse = mesh.matrixWorld.clone().invert()
    let changed = false
    for (let index = 0; index < mesh.count; index++) {
      const original = saved.get(index)
      if (original) local.copy(original)
      else mesh.getMatrixAt(index, local)
      world.multiplyMatrices(mesh.matrixWorld, local)
      const dy = terrainBendOffset(world.elements[12], world.elements[14], bend) - inheritedY
      if (!dy && !original) continue
      if (!original) saved.set(index, local.clone())
      displace(local, inverse, dy)
      mesh.setMatrixAt(index, local)
      if (!dy) saved.delete(index)
      changed = true
    }
    if (saved.size) instances.set(mesh, saved)
    else instances.delete(mesh)
    if (changed) updateInstanceBounds(mesh)
  }

  return {
    attach, bendObject, bendInstanced,
    dispose() {
      detach()
      for (const [object, base] of objects) {
        object.matrix.copy(base)
        updateObject(object)
      }
      objects.clear()
      for (const [mesh, saved] of instances) {
        for (const [index, matrix] of saved) mesh.setMatrixAt(index, matrix)
        updateInstanceBounds(mesh)
      }
      instances.clear()
    },
  }
}
