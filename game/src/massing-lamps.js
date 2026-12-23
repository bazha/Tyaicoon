import * as THREE from 'three';
import {fetchNamed} from './named-fetch.js';

// One optional request after dusk. Interleave signed decimetres and the
// actual owner tile (which can differ from floor(xz / size) for decks).
export function lampGeometry(buffer, count) {
  if (buffer.byteLength !== count * 8) throw new Error('Distant lamp data length mismatch');
  const data = new THREE.InterleavedBuffer(new Int16Array(buffer), 4);
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.InterleavedBufferAttribute(data, 3, 0));
  geometry.setAttribute('owner', new THREE.InterleavedBufferAttribute(data, 1, 3));
  return geometry;
}

export function distantLamps(ref, indexUrl, group, uniforms, render) {
  if (ref?.version !== 1 || !ref.count) return null;
  let controller, points;
  const scale = {value: 0};
  async function load() {
    controller = new AbortController();
    try {
      const response = await fetchNamed(new URL(ref.file, indexUrl), {signal: controller.signal});
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const buffer = await response.arrayBuffer();
      if (controller.signal.aborted) return;
      const geometry = lampGeometry(buffer, ref.count);
      const material = new THREE.ShaderMaterial({
        uniforms: {...uniforms, lampScale: scale},
        depthWrite: false, transparent: true,
        vertexShader: `
          attribute float owner;
          uniform vec2 massFrame;
          uniform float massLeaf, lampScale, massNight;
          uniform vec4 massLeafRect;
          uniform sampler2D massLeaves;
          varying float brightness;
          void main() {
            vec2 leaf = vec2(floor(owner / 256.), mod(owner, 256.) - 128.);
            vec2 t = leaf - massLeafRect.xy;
            vec3 p = position * 0.1;
            p.xz += leaf * massLeaf - massFrame;
            vec4 view = modelViewMatrix * vec4(p, 1.);
            float width = lampScale * 14. / max(1., -view.z);
            gl_Position = projectionMatrix * view;
            gl_PointSize = clamp(width, 2., 15.);
            brightness = smoothstep(.18, .85, massNight) * smoothstep(.15, 2., width);
            if (all(greaterThanEqual(t, vec2(0.))) && all(lessThan(t, massLeafRect.zw)) &&
                texelFetch(massLeaves, ivec2(t), 0).r > .5) gl_Position = vec4(0.,0.,2.,1.);
          }`,
        fragmentShader: `
          varying float brightness;
          void main() {
            vec2 uv = gl_PointCoord * 2. - 1.;
            float r = dot(uv, uv);
            float light = .52 * exp(-28. * r) + .17 * max(0., 1. - r);
            gl_FragColor = vec4(.84, .76, .64, brightness * light);
          }`,
      });
      points = new THREE.Points(geometry, material);
      points.name = 'Distant street lights';
      points.frustumCulled = false; // vertices are owner-relative
      points.raycast = () => {};
      points.visible = uniforms.massNight.value > .18;
      group.add(points);
      render();
    } catch (error) {
      if (!controller.signal.aborted) console.warn('Distant lights unavailable', error);
    }
  }
  return {
    frame(pixelScale) {
      scale.value = pixelScale;
      const visible = uniforms.massNight.value > .18;
      if (points) points.visible = visible;
      else if (visible && !controller) void load();
    },
    count: () => points?.visible ? ref.count : 0,
    dispose() {
      controller?.abort();
      if (points) {
        group.remove(points);
        points.geometry.dispose();
        points.material.dispose();
      }
    },
  };
}
