import { terrainBendOffset, validateTerrainBend } from '../../src/terrain-rules.js'

function matchesTerrain(mesh, meshPattern) {
  return !meshPattern || mesh.name.startsWith(meshPattern)
}

const terrainBendVertexPars = `
      uniform float terrainBendEnabled;
      uniform float terrainBendStart;
      uniform float terrainBendRadius;
      varying vec3 terrainWorldPosition;
      #define CUSTOM_WORLD_POSITION terrainWorld
    `

const terrainBendVertexBody = `
      vec4 terrainWorld = vec4(transformed, 1.0);
      #ifdef USE_BATCHING
        terrainWorld = batchingMatrix * terrainWorld;
      #endif
      #ifdef USE_INSTANCING
        terrainWorld = instanceMatrix * terrainWorld;
      #endif
      terrainWorld = modelMatrix * terrainWorld;
      terrainWorldPosition = terrainWorld.xyz;
      float terrainDistance = length(terrainWorld.xz);
      float terrainDelta = max(0.0, terrainDistance - terrainBendStart);
      if (terrainBendEnabled > 0.5 && terrainDelta > 0.0) {
        terrainWorld.y -= (terrainDelta * terrainDelta) / (2.0 * terrainBendRadius);
      }
      #include <project_vertex>
      if (terrainBendEnabled > 0.5 && terrainDelta > 0.0) {
        mvPosition = viewMatrix * terrainWorld;
        gl_Position = projectionMatrix * mvPosition;
      }
    `

function terrainBendUniforms(bend) {
  return {
    terrainBendEnabled: { value: bend.enabled ? 1 : 0 },
    terrainBendStart: { value: bend.bendStart },
    terrainBendRadius: { value: bend.radius },
    terrainFadeStart: { value: bend.fadeStart },
    terrainFadeEnd: { value: bend.fadeEnd },
  }
}

/** 通用深度通道着色器钩子：让阴影深度渲染与远距地形弯曲及淡出保持一致，零 three 依赖。 */
function createTerrainDepthHook(bend) {
  const key = `:terrain-bend-depth:${bend.bendStart}:${bend.radius}:${bend.fadeStart}:${bend.fadeEnd}`
  return {
    key,
    expandBounds(box) {
      if (!bend.enabled || !box || box.isEmpty()) return
      const maxX = Math.max(Math.abs(box.min.x), Math.abs(box.max.x))
      const maxZ = Math.max(Math.abs(box.min.z), Math.abs(box.max.z))
      const maxDist = Math.hypot(maxX, maxZ)
      const effectiveDist = bend.fadeEnd > bend.fadeStart ? Math.min(maxDist, bend.fadeEnd) : maxDist
      const drop = terrainBendOffset(effectiveDist, 0, bend)
      if (drop < 0) box.min.y += drop
    },
    apply(shader) {
      Object.assign(shader.uniforms, terrainBendUniforms(bend))
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', `#include <common>${terrainBendVertexPars}`)
        .replace('#include <project_vertex>', terrainBendVertexBody)
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', `#include <common>
          uniform float terrainBendEnabled;
          uniform float terrainFadeStart;
          uniform float terrainFadeEnd;
          varying vec3 terrainWorldPosition;
        `)
        .replace('#include <clipping_planes_fragment>', `
          #include <clipping_planes_fragment>
          if (terrainBendEnabled > 0.5 && terrainFadeEnd > terrainFadeStart) {
            float terrainCoverage = 1.0 - smoothstep(terrainFadeStart, terrainFadeEnd, length(terrainWorldPosition.xz));
            if (terrainCoverage < 0.01) discard;
          }
        `)
    },
  }
}

function installTerrainShader(material, source, bend) {
  const fades = bend.enabled && bend.fadeEnd > bend.fadeStart
  if (fades) material.transparent = true
  const previousCompile = source.onBeforeCompile
  const previousKey = source.customProgramCacheKey?.bind(source)
  material.onBeforeCompile = function (shader, renderer) {
    previousCompile?.call(this, shader, renderer)
    Object.assign(shader.uniforms, terrainBendUniforms(bend))
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>${terrainBendVertexPars}`)
      .replace('#include <project_vertex>', terrainBendVertexBody)
      .replace('#include <worldpos_vertex>', `#include <worldpos_vertex>
        #if defined( USE_ENVMAP ) || defined( DISTANCE ) || defined ( USE_SHADOWMAP ) || defined ( USE_TRANSMISSION ) || NUM_SPOT_LIGHT_COORDS > 0
          worldPosition = terrainWorld;
        #endif
      `)
    if (fades) {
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
  }
  material.customProgramCacheKey = () => `${previousKey?.() ?? ''}:terrain-bend${fades ? ':fade' : ''}`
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
  const originalDepthHooks = new Map()
  const clones = new Map()
  const objects = new Map()
  const instances = new Map()
  const depthHook = bend.enabled ? createTerrainDepthHook(bend) : null

  function detach() {
    for (const [mesh, material] of originalMaterials) {
      mesh.material = material
      delete mesh.userData.wrappedOriginalMaterials
      const previousHook = originalDepthHooks.get(mesh)
      if (previousHook === undefined) delete mesh.userData.shadowDepthHook
      else mesh.userData.shadowDepthHook = previousHook
    }
    for (const clone of clones.values()) clone.dispose()
    originalMaterials.clear()
    originalDepthHooks.clear()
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
      mesh.userData.wrappedOriginalMaterials = mesh.material
      originalDepthHooks.set(mesh, mesh.userData.shadowDepthHook)
      mesh.userData.shadowDepthHook = depthHook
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
