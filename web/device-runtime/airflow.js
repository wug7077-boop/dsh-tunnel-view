import * as THREE from "three";
const LANES = 18;
const SEGMENTS = 64;
const SIDES = 4;
function createFlowGeometry() {
  const positions = [];
  const phases = [];
  const indices = [];
  for (let lane = 0; lane < LANES; lane += 1) {
    const azimuth = lane * Math.PI * 2 / LANES;
    const radius = 0.28 + lane % 4 * 0.18;
    for (let step = 0; step <= SEGMENTS; step += 1) {
      const t = step / SEGMENTS;
      const angle = azimuth + t * 1.15;
      const spread = radius * (1 + Math.abs(t - 0.5) * 0.56);
      const x = Math.cos(angle) * spread;
      const y = Math.sin(angle) * spread;
      for (let side = 0; side < SIDES; side += 1) {
        const cross = side * Math.PI * 2 / SIDES;
        positions.push(x + Math.cos(cross) * 9e-3, y + Math.sin(cross) * 9e-3, (t - 0.5) * 14);
        phases.push(t, lane / LANES);
        if (step < SEGMENTS) {
          const a = (lane * (SEGMENTS + 1) + step) * SIDES + side;
          const b = (lane * (SEGMENTS + 1) + step) * SIDES + (side + 1) % SIDES;
          indices.push(a, b, a + SIDES, b, b + SIDES, a + SIDES);
        }
      }
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute("flow", new THREE.Float32BufferAttribute(phases, 2));
  geometry.setIndex(indices);
  geometry.computeBoundingSphere();
  return geometry;
}
function createAirflowEffect(parent) {
  const geometry = createFlowGeometry();
  const material = new THREE.ShaderMaterial({
    uniforms: { phase: { value: 0 } },
    vertexShader: `
      attribute vec2 flow;
      varying vec2 vFlow;
      #include <common>
      #include <logdepthbuf_pars_vertex>
      void main() {
        vFlow = flow;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        #include <logdepthbuf_vertex>
      }
    `,
    fragmentShader: `
      uniform float phase;
      varying vec2 vFlow;
      #include <logdepthbuf_pars_fragment>
      void main() {
        #include <logdepthbuf_fragment>
        float pulse = fract(vFlow.x * 5.6 - phase + vFlow.y * 3.7);
        float streak = smoothstep(0.30, 0.72, pulse) * (1.0 - smoothstep(0.86, 1.0, pulse));
        float fade = smoothstep(0.0, 0.10, vFlow.x) * (1.0 - smoothstep(0.90, 1.0, vFlow.x));
        float alpha = (0.07 + streak * 0.78) * fade;
        vec3 blue = mix(vec3(0.025, 0.25, 0.9), vec3(0.22, 0.72, 1.0), streak);
        gl_FragColor = vec4(blue, alpha);
        #include <colorspace_fragment>
      }
    `,
    transparent: true,
    depthWrite: false,
    blending: THREE.NormalBlending,
    side: THREE.DoubleSide,
    toneMapped: false
  });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = "animation-blue-airflow";
  mesh.userData.animationEffect = "airflow";
  mesh.matrixAutoUpdate = false;
  mesh.visible = false;
  mesh.raycast = () => {
  };
  parent.add(mesh);
  let speed = 0;
  let phase = 0;
  let disposed = false;
  return {
    mesh,
    setSpeed(radPerS) {
      if (disposed) return;
      speed = Number.isFinite(radPerS) ? radPerS : 0;
      mesh.visible = speed !== 0;
    },
    advance(deltaSeconds) {
      if (disposed || speed === 0 || !Number.isFinite(deltaSeconds) || deltaSeconds <= 0) return;
      const rate = Math.min(1.5, 0.3 + Math.log1p(Math.abs(speed)) * 0.16);
      phase = (phase + Math.min(deltaSeconds, 0.1) * rate * Math.sign(speed) + 1) % 1;
      material.uniforms.phase.value = phase;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      mesh.removeFromParent();
      geometry.dispose();
      material.dispose();
    }
  };
}
export {
  createAirflowEffect
};
