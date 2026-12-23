import * as THREE from 'three';
import {railBed} from './rail-bed.js';
import {clearedStreet} from './snow.js';

// Render the active route where the city atlas does not yet contain a track.
// Index short segments once and batch the nearby ones by cell and material.
export function createJourneyRails({scene, model, tracks = [], gaugeMm = 1435}) {
  const size = 150, radius = 220, grid = new Map(), chunks = new Map();
  const materials = {
    rail: new THREE.MeshStandardMaterial({color: '#807d78', roughness: .95, side: THREE.DoubleSide}),
    railMetal: new THREE.MeshStandardMaterial({color: '#665248', roughness: .85, metalness: .5, side: THREE.DoubleSide}),
    railHead: new THREE.MeshStandardMaterial({color: '#aeb7bd', roughness: .28, metalness: .8, side: THREE.DoubleSide}),
    railTie: new THREE.MeshStandardMaterial({color: '#51443b', roughness: .85, side: THREE.DoubleSide}),
  };
  for (const kind of ['railMetal', 'railHead', 'railTie']) materials[kind].onBeforeCompile = clearedStreet;
  const seen = new Set();
  let lastX = Infinity, lastZ = Infinity, lastRefresh = -Infinity;
  for (const track of tracks) {
    const points = track.map(p => model.project(p));
    const normals = points.map((p,i) => {
      const a=points[Math.max(0,i-1)], b=points[Math.min(points.length-1,i+1)];
      const dx=b[0]-a[0], dz=b[1]-a[1], length=Math.hypot(dx,dz)||1;
      return [dz/length,-dx/length];
    });
    let distance = 0;
    for (let i=1; i<points.length; i++) {
      const a=points[i-1], b=points[i], length=Math.hypot(b[0]-a[0],b[1]-a[1]);
      if (!Number.isFinite(length) || !length) continue;
      // Two service corridors may use the same physical track out of a station.
      const segment = a + '/' + b;
      if (seen.has(segment) || seen.has(b + '/' + a)) { distance += length; continue; }
      seen.add(segment);
      const n=Math.ceil(length / 40);
      const mix=(a,b,t) => [a[0]+(b[0]-a[0])*t,a[1]+(b[1]-a[1])*t];
      for (let j=0; j<n; j++) {
        const p=mix(a,b,j/n), q=mix(a,b,(j+1)/n);
        const key=Math.floor((p[0]+q[0])/2/size)+','+Math.floor((p[1]+q[1])/2/size);
        if (!grid.has(key)) grid.set(key,[]);
        grid.get(key).push({points:[p,q], normals:[mix(normals[i-1],normals[i],j/n),mix(normals[i-1],normals[i],(j+1)/n)], distance:distance+length*j/n});
      }
      distance += length;
    }
  }
  // Sample the centreline once per four metres. The tile terrain sampler can
  // change as a leaf replaces a coarse parent. Rebuild only changed cells.
  function heights(entry) {
    const [[x,z],[u,v]] = entry.points;
    const steps = Math.ceil(Math.hypot(u-x,v-z)/4);
    return Array.from({length:steps+1}, (_,i) => model.elevation(x+(u-x)*i/steps,z+(v-z)*i/steps));
  }
  function build(entries) {
    const output = {rail: [], railMetal: [], railHead: [], railTie: []};
    for (const entry of entries) {
      // Separate overlapping atlas surfaces by 8 mm.
      const line = entry.heights = heights(entry);
      const [[x,z],[u,v]] = entry.points, dx=u-x, dz=v-z;
      const scale = (line.length-1)/(dx*dx+dz*dz);
      function elevation(px,pz) {
        const d=Math.min(line.length-1,Math.max(0,((px-x)*dx+(pz-z)*dz)*scale));
        const i=Math.min(Math.floor(d),line.length-2);
        return line[i]+(line[i+1]-line[i])*(d-i)+.012;
      }
      railBed(entry.points, elevation, gaugeMm, true, output, entry);
    }
    const group = new THREE.Group();
    for (const [kind, vertices] of Object.entries(output)) {
      if (!vertices.length) continue;
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(vertices,3));
      geometry.computeVertexNormals();
      const mesh = new THREE.Mesh(geometry,materials[kind]);
      mesh.receiveShadow = true;
      group.add(mesh);
    }
    scene.add(group);
    return group;
  }
  function remove(group) {
    scene.remove(group);
    group.traverse(object => object.geometry?.dispose());
  }
  function tick(x,z) {
    const now=performance.now();
    if (!Number.isFinite(x) || !Number.isFinite(z) ||
        (now-lastRefresh < 350 && Math.hypot(x-lastX,z-lastZ)<32)) return;
    lastRefresh=now;
    lastX=x; lastZ=z;
    const active=new Set(), reach=radius+50;
    for (let cx=Math.floor((x-reach)/size); cx<=Math.floor((x+reach)/size); cx++)
      for (let cz=Math.floor((z-reach)/size); cz<=Math.floor((z+reach)/size); cz++) {
        const key=cx+','+cz, entries=grid.get(key);
        if (!entries) continue;
        const dx=Math.max(cx*size-x,0,x-(cx+1)*size);
        const dz=Math.max(cz*size-z,0,z-(cz+1)*size);
        if (Math.hypot(dx,dz)>reach) continue;
        active.add(key);
        const current=chunks.get(key);
        if (!current || entries.some(e => heights(e).some((y,i) => Math.abs(y-e.heights[i]) > .05))) {
          if (current) remove(current);
          chunks.set(key,build(entries));
        }
      }
    for (const [key,group] of chunks) if (!active.has(key)) {remove(group); chunks.delete(key);}
  }
  function dispose() {
    for (const group of chunks.values()) remove(group);
    chunks.clear();
    for (const material of Object.values(materials)) material.dispose();
  }
  return {tick,dispose};
}
