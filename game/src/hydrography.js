import * as THREE from 'three';
import {subdivideTriangle} from './roofs.js';
import {weather} from './weather.js';
import {TERRAIN_WATER_LIFT, bankMaterial} from './shoreline.js';
import {bankSections} from './city-ranges.js';

export function pointInRings(x, y, rings) {
  let inside = false;
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const a = ring[i], b = ring[j], ax = a[0], ay = a[1], bx = b[0], by = b[1];
      if ((ay > y) !== (by > y) && x < (bx-ax)*(y-ay)/(by-ay)+ax) inside = !inside;
    }
  }
  return inside;
}

function surfaceBounds(rings) {
  let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
  for (const ring of rings) for (const [x, z] of ring) {
    x0 = Math.min(x0, x); z0 = Math.min(z0, z);
    x1 = Math.max(x1, x); z1 = Math.max(z1, z);
  }
  return [x0, z0, x1, z1];
}

function segments(points) {
  return points.slice(1).map((b, i) => {
    const a = points[i], dx = b[0]-a[0], dz = b[1]-a[1];
    return {a, b, dx, dz, length: Math.hypot(dx, dz)};
  }).filter(s => s.length > .001);
}

function fractionAlong(x, z, edge) {
  return THREE.MathUtils.clamp(((x-edge.a[0])*edge.dx+(z-edge.a[1])*edge.dz)/edge.length**2, 0, 1);
}

function distanceSquared(x, z, edge) {
  const fraction = fractionAlong(x, z, edge);
  return (x-edge.a[0]-fraction*edge.dx)**2 + (z-edge.a[1]-fraction*edge.dz)**2;
}

// Consecutive edges usually follow the same reach. Bound them in short runs
// so a sample can skip distant bends without changing the order of the edges.
function nearestSegment(edges) {
  const blocks = [], size = 12;
  for (let start = 0; start < edges.length; start += size) {
    const end = Math.min(start + size, edges.length);
    let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
    for (let i = start; i < end; i++) {
      const {a, b} = edges[i];
      x0 = Math.min(x0, a[0], b[0]); z0 = Math.min(z0, a[1], b[1]);
      x1 = Math.max(x1, a[0], b[0]); z1 = Math.max(z1, a[1], b[1]);
    }
    // Allow for rounding in the projection onto an endpoint.
    blocks.push({start, end, x0:x0-1e-8, z0:z0-1e-8, x1:x1+1e-8, z1:z1+1e-8});
  }
  // Nearby samples often share an edge. Its distance is an upper bound only:
  // the first edge in source order must still win every tie.
  let last = 0;
  return (x, z) => {
    if (!edges.length) return;
    let best = last, min = distanceSquared(x, z, edges[last]);
    for (const block of blocks) {
      const dx = Math.max(block.x0-x, 0, x-block.x1), dz = Math.max(block.z0-z, 0, z-block.z1);
      if (dx*dx + dz*dz > min) continue;
      for (let i = block.start; i < block.end; i++) {
        const d = distanceSquared(x, z, edges[i]);
        if (d < min || (d === min && i < best)) { min = d; best = i; }
      }
    }
    last = best;
    return edges[best];
  };
}

function waterMaterial(style, clock) {
  const material = new THREE.MeshStandardMaterial({color: style?.base ?? '#48574a', side: THREE.DoubleSide,
    roughness: .47, metalness: .06});
  material.onBeforeCompile = shader => {
    shader.uniforms.waterTime = clock;
    shader.uniforms.skyTint = {value: new THREE.Color(style?.sky ?? '#82969a')};
    shader.uniforms.glint = {value: style?.glint ?? .12};
    shader.vertexShader = 'attribute vec2 current; varying vec2 waterPoint; varying vec2 drift;\n' +
      shader.vertexShader.replace('#include <begin_vertex>', '#include <begin_vertex>\nwaterPoint=position.xz; drift=current;');
    shader.fragmentShader = `#define SNOW_WATER
      uniform float waterTime, glint;
      uniform vec3 skyTint;
      varying vec2 waterPoint, drift;
      float hashPoint(vec2 v) { return fract(sin(dot(mod(v,193.),vec2(57.17,113.51)))*4375.13); }
      float noiseAt(vec2 p) {
        vec2 i=floor(p),u=fract(p); u=u*u*(3.-2.*u);
        return mix(mix(hashPoint(i),hashPoint(i+vec2(1,0)),u.x),
                   mix(hashPoint(i+vec2(0,1)),hashPoint(i+vec2(1)),u.x),u.y);
      }
      float waves(vec2 p, float t) {
        p+=2.8*vec2(noiseAt(p*.28),noiseAt(p*.22+18.));
        return .72*sin(p.x*2.9+p.y*4.2+t+3.*noiseAt(p*.63))+
               .28*sin(p.x*5.7-p.y*4.1+t*.74+2.*noiseAt(p*.92));      }\n` + shader.fragmentShader.replace('#include <color_fragment>', `#include <color_fragment>
        float t=waterTime, cycle=mod(t,16.), blend=abs(cycle-8.)/8.;
        float stillness=1.-clamp(length(drift),0.,1.);
        float w=mix(waves(waterPoint-drift*cycle*.80,t*.44*stillness),
                    waves(waterPoint-drift*mod(cycle+8.,16.)*.80,t*.44*stillness),blend);
        float detail=1.-smoothstep(.2,2.,max(fwidth(waterPoint.x),fwidth(waterPoint.y)));
        detail*=1.-cityWeather.ice;
        float fresnel=pow(1.-abs(dot(normalize(vViewPosition),mat3(viewMatrix)*vec3(0.,1.,0.))),2.);
        float reflection=.12+fresnel*(.20+.32*noiseAt(waterPoint*.073));
        diffuseColor.rgb=mix(diffuseColor.rgb,skyTint,reflection);
        diffuseColor.rgb*=1.+w*(.045+.095*(1.-stillness))*detail;
      `).replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
        float strength=(1.-.72*stillness)*detail;
        vec3 waveNormal=normalize(mat3(viewMatrix)*vec3(-.065*w*strength,1.,.05*sin(w*2.7)*strength));
        normal=waveNormal;
      `).replace('#include <opaque_fragment>', `outgoingLight+=glint*strength*pow(max(w,0.),5.)*reflectedLight.directDiffuse;
        #include <opaque_fragment>`);
  };
  return material;
}

function catamaran() {
  const boat = new THREE.Group();
  function box(w,h,l,x,y,z,color) {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(w,h,l), new THREE.MeshStandardMaterial({color, roughness:.48}));
    mesh.position.set(x,y,z); boat.add(mesh);
  }
  for (const x of [-1.55,1.55]) {
    const hull = new THREE.Mesh(new THREE.SphereGeometry(1,20,10), new THREE.MeshStandardMaterial({color:'#344948'}));
    hull.scale.set(.6,.65,6.6); hull.position.set(x,.22,0); boat.add(hull);
  }
  box(4.4,.28,11.8,0,.76,0,'#e1ded1');
  box(3.8,1.48,8.8,0,1.61,-.3,'#334e56');
  for (const z of [-4.6,-2.5,0,2.4,4.0]) for (const x of [-1.92,1.92]) box(.09,1.5,.1,x,1.61,z,'#d9dfd9');
  box(4.45,.19,10.8,0,2.45,-.2,'#d8dfdf');
  for (const z of [-3.6,-1.2,1.2,3.6]) box(3.65,.06,2.15,0,2.57,z,'#273b50');
  return boat;
}

// The water of a hydrography layer, built step by step: yields between pieces of work, returns the installed water.
// `ground(x, z)`: terrain heights the banks and surfaces are built on (the viewer's model at the time of the call).
// `gates` (calendar-gates.js, optional): a boat with an entry in the city calendar sails by it instead of by `summer`.
function* waterSteps(layer, model, scene, datum, summer, fixedFrame, ground, gates) {
  if (layer?.version !== 1) return null;
  // Surface heights read `ground` while the water is built and the live model afterwards (boats, heightAt).
  let building = true;
  const terrain = (x, z) => building ? ground(x, z) : model.elevation(x, z);
  const records = layer.features.filter(f => !f.properties.underground);
  const surfaces = [], pickable = [], time = {value:0}, materials = new Map(), boats = [];
  const banks = [], sections = bankSections();
  const channels = records.filter(f => f.properties.role === 'channel').map(f => ({
    f, edges: segments(f.geometry.coordinates.map(model.project)),
  }));
  function makeSurface(f, coords, currents) {
    if (!coords.length) return;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position',new THREE.Float32BufferAttribute(coords,3));
    geometry.setAttribute('current',new THREE.Float32BufferAttribute(currents,2));
    geometry.computeVertexNormals();
    const key = layer.appearance?.[f.properties.name] ? f.properties.name : '';
    if (!materials.has(key)) materials.set(key, waterMaterial(layer.appearance?.[key],time));
    const mesh = new THREE.Mesh(geometry,materials.get(key));
    mesh.receiveShadow = true;
    mesh.userData.feature = f; scene.add(mesh); pickable.push(mesh);
  }
  for (const f of records.filter(f => f.properties.role === 'surface')) {
    const rings = f.geometry.coordinates.map(r => r.map(model.project));
    const level = f.properties.level;
    // A winding reach can follow its downstream grade while keeping each cross-section level.
    // Profile points carry absolute elevations in the same datum as a water plane.
    const profile = segments((level?.profile ?? []).map(([lon, lat, elevation]) =>
      [...model.project([lon, lat]), elevation - datum]));
    const nearestProfile = nearestSegment(profile);
    const planeOrigin = level?.origin ? model.project(level.origin) : null;
    const height = (x, z) => {
      if (profile.length) {
        const edge = nearestProfile(x, z);
        return THREE.MathUtils.lerp(edge.a[2], edge.b[2], fractionAlong(x, z, edge));
      }
      if (!planeOrigin) return terrain(x, z) + TERRAIN_WATER_LIFT;
      const [ox, oz] = planeOrigin;
      return level.elevation - datum + (x-ox)*level.east - (z-oz)*level.north;
    };
    surfaces.push({rings, bounds: surfaceBounds(rings), height});
    const axes = channels.filter(({f:c}) => f.properties.channelIds?.includes(c.properties.hydroId));
    const shape = new THREE.Shape(rings[0].map(([x,z]) => new THREE.Vector2(x,-z)));
    shape.holes = rings.slice(1).map(r => new THREE.Path(r.map(([x,z])=>new THREE.Vector2(x,-z))));
    const flat = new THREE.ShapeGeometry(shape), pos = flat.attributes.position;
    const coords = [], currents = [], edges = axes.flatMap(({f:c,edges}) => edges.map(e => ({...e, flow:c.properties.flow})));
    const nearestCurrent = nearestSegment(edges);
    // Keep a single sample for every shared corner and subdivision midpoint.
    // Emit the same unindexed triangles so normals and picking stay unchanged.
    // A plane survives coarse triangulation. A profiled reach needs samples around bends.
    const maxEdge = profile.length ? 12 : edges.length ? 55 : Infinity;
    const corners = new Array(pos.count);
    const corner = i => corners[i] ??= new THREE.Vector2().fromBufferAttribute(pos,i);
    // The edges of the triangulation used by one triangle only: the shore, islands included, as actually drawn.
    // Each is divided as subdivideTriangle divides it, so the bank meets the surface's own vertices.
    const boundary = new Map();
    for (let i=0;i<flat.index.count;i+=3) {
      yield;
      const indices = [0, 1, 2].map(j => flat.index.getX(i + j));
      const tri = indices.map(corner);
      const longest = Math.max(...tri.map((p, j) => p.distanceTo(tri[(j + 1) % 3])));
      const steps = 2 ** Math.max(0, Math.ceil(Math.log2(longest / maxEdge)));
      for (let j = 0; j < 3; j++) {
        const k = (j + 1) % 3, from = indices[j], to = indices[k];
        const key = Math.min(from, to) * pos.count + Math.max(from, to);
        if (!boundary.delete(key)) boundary.set(key, {from, to, a: tri[j], b: tri[k], steps});
      }
      subdivideTriangle(...tri, maxEdge, (...points)=>{
        for (const point of points) {
          const {x, y, waterIndex} = point;
          if (waterIndex !== undefined) {
            coords.push(x,coords[waterIndex*3+1],-y);
            currents.push(currents[waterIndex*2],currents[waterIndex*2+1]);
            continue;
          }
          point.waterIndex = coords.length / 3;
          const e = nearestCurrent(x,-y), sign = e?.flow === 'downstream' ? 1 : e?.flow === 'reverse' ? -1 : 0;
          coords.push(x,height(x,-y),-y); currents.push(sign ? sign*e.dx/e.length : 0,sign ? sign*e.dz/e.length : 0);
        }
      });
    }
    // Close the bank below the water only: from the surface's edge down past the terrain under it. Where the ground
    // stands higher, the tile's own ground is cut along the shore and closes it (shoreline.js), so the bank follows
    // the detailed terrain of each tile, including tiles loaded after this water was built.
    // The triangles wind consistently, so the boundary edges chain into rings: walk them in order so each section
    // of the bank index (city-ranges.js bankSections) covers one stretch of shore.
    const leaving = new Map();
    for (const edge of boundary.values()) {
      if (!leaving.has(edge.from)) leaving.set(edge.from, []);
      leaving.get(edge.from).push(edge);
    }
    for (const first of boundary.values()) {
      let edge = first, newRing = true;
      while (edge && !edge.done) {
        edge.done = true;
        yield;
        const {a, b, steps} = edge;
        // A clipped river may meet lower terrain beyond the detailed surface.
        // Continue the vertical face deeper beneath long, axis-aligned cuts
        // so a low camera cannot see the background under the water.
        const cut = f.properties.waterType === 'river' && a.distanceTo(b) > 18 &&
          (Math.abs(a.x - b.x) < .001 || Math.abs(a.y - b.y) < .001);
        const depth = cut ? 10 : .75;
        const bankAt = i => {
          const x = THREE.MathUtils.lerp(a.x, b.x, i / steps), z = -THREE.MathUtils.lerp(a.y, b.y, i / steps);
          return {x, z, top: height(x, z), land: ground(x, z)};
        };
        // A long straight edge can cross a hollow between its two corners.
        // Keep terrain samples close together without bending the top edge.
        const samples = Math.ceil(a.distanceTo(b) / steps / 3);
        let p = bankAt(0);
        for (let i = 1; i <= steps; i++) {
          const q = bankAt(i);
          let low = Math.min(p.land, q.land, p.top, q.top);
          for (let j = 1; j < samples; j++) {
            const t = j / samples;
            low = Math.min(low, ground(THREE.MathUtils.lerp(p.x, q.x, t), THREE.MathUtils.lerp(p.z, q.z, t)));
          }
          const bottom = low - depth;
          sections.segment(banks.length / 3, {x: p.x, z: p.z, bottom, top: p.top}, {x: q.x, z: q.z, bottom, top: q.top}, newRing);
          newRing = false;
          banks.push(p.x,bottom,p.z, p.x,p.top,p.z, q.x,bottom,q.z,
            q.x,bottom,q.z, p.x,p.top,p.z, q.x,q.top,q.z);
          p = q;
        }
        edge = leaving.get(edge.to)?.find(next => !next.done);
      }
    }
    flat.dispose(); makeSurface(f,coords,currents);
  }
  if (banks.length) {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position',new THREE.Float32BufferAttribute(banks,3));
    geometry.computeVertexNormals();
    const bank = new THREE.Mesh(geometry, bankMaterial());
    sections.install(bank);
    bank.receiveShadow=true; scene.add(bank);
  }
  // Channel samples are only metres apart, but the surfaces span the whole city.
  // Keep the original order and let pointInRings decide all shoreline ties.
  function wetAt(x, z) {
    for (const surface of surfaces) {
      const b = surface.bounds;
      if (x < b[0] || z < b[1] || x > b[2] || z > b[3]) continue;
      if (pointInRings(x, z, surface.rings)) return surface;
    }
  }
  for (const {f,edges} of channels) {
    const coords = [], currents = [];
    const radius = (f.properties.width_m ?? ({river:6,canal:4,stream:1.6}[f.properties.waterType] ?? 1))*.5;
    const sides = [edges[0], ...edges].filter(Boolean).map((edge,i)=>{
      const next = edges[Math.min(i,edges.length-1)];
      const a=new THREE.Vector2(-edge.dz,edge.dx).normalize(), b=new THREE.Vector2(-next.dz,next.dx).normalize();
      const miter = a.clone().add(b).normalize();
      return miter.multiplyScalar(radius/Math.max(.5,miter.dot(a)));
    });
    for (const [j,e] of edges.entries()) {
      yield;
      const count = Math.ceil(e.length/3);
      const sign = f.properties.flow === 'downstream' ? 1 : f.properties.flow === 'reverse' ? -1 : 0;
      const currentX = sign*e.dx/e.length, currentZ = sign*e.dz/e.length;
      const at = u => {
        const x=e.a[0]+e.dx*u, z=e.a[1]+e.dz*u, offset=sides[j].clone().lerp(sides[j+1],u);
        const lx=x+offset.x, lz=z+offset.y, rx=x-offset.x, rz=z-offset.y;
        return [[lx,ground(lx,lz)+.2,lz],[rx,ground(rx,rz)+.2,rz]];
      };
      let previous;
      for (let i=0;i<count;i++) {
        // Adjacent strips share their terrain samples. A submerged gap breaks the strip.
        if (wetAt(e.a[0]+e.dx*(i+.5)/count,e.a[1]+e.dz*(i+.5)/count)) {
          previous = null;
          continue;
        }
        const [al,ar] = previous ?? at(i/count);
        previous = at((i+1)/count);
        const [bl,br] = previous;
        for (const [x,y,z] of [al,bl,ar,ar,bl,br]) {
          coords.push(x,y,z); currents.push(currentX,currentZ);
        }
      }
    }
    makeSurface(f,coords,currents);
  }
  const routes = records.filter(f=>f.properties.role==='route').map(f=>({f,edges:segments(f.geometry.coordinates.map(model.project))}));
  const nearestRoute = nearestSegment(routes.flatMap(r=>r.edges));
  const piers = records.filter(f=>f.properties.role==='pier');
  for (const f of piers) {
    const [x,z] = model.project(f.geometry.coordinates), e = nearestRoute(x,z);
    const dock = new THREE.Mesh(new THREE.BoxGeometry(2.4,.55,10), new THREE.MeshStandardMaterial({color:'#857e6a'}));
    dock.position.set(x,(wetAt(x,z)?.height(x,z) ?? ground(x,z))+.3,z);
    if (e) dock.rotation.y = Math.atan2(e.dx,e.dz);
    dock.userData.feature = f; scene.add(dock); pickable.push(dock);
  }
  const boundsMeshes = [...pickable];
  for (const route of routes.filter(r=>r.edges.length)) {
    const gate = gates?.of('boats', route.f.properties.hydroId) ?? null;
    if (!gate && !summer) continue;
    const boat = catamaran(), edges = route.edges;
    let length=0;
    for (const e of edges) { e.start=length; length+=e.length; }
    boat.visible = gate?.on ?? true;
    scene.add(boat);
    boat.userData.inspectMoving = () => ({read:() => boat.visible ? {
      id:'ferry-'+route.f.id,properties:{kind:'ferry',name:route.f.properties.name || 'Passenger ferry',
        inspectionRows:{Route:route.f.properties.name,'Scenario date':layer.scenarioDate,Evidence:'Modeled seasonal service'}}} : null});
    boat.traverse(o=>{if(o.isMesh) { o.userData.feature=route.f; boundsMeshes.push(o); }});
    boats.push({boat,edges,length,gate,service:route.f.properties});
  }
  let previous=-Infinity, elapsed=0;
  const bounds = new THREE.Box3();
  for (const mesh of boundsMeshes) bounds.expandByObject(mesh);
  const frustum = new THREE.Frustum(), matrix = new THREE.Matrix4();
  building = false;
  return {pickable, surfaces, heightAt: (x, z) => wetAt(x, z)?.height(x, z), tick(ms,camera,interval=40) {
    if (!pickable.length || ms-previous<interval || (weather.ice === 1 && !boats.some(({gate}) => gate?.on ?? true))) return false;
    const dt = Number.isFinite(previous) ? Math.min((ms-previous)/1000,.25) : 0;
    previous=ms;
    frustum.setFromProjectionMatrix(matrix.multiplyMatrices(camera.projectionMatrix,camera.matrixWorldInverse));
    if (!frustum.intersectsBox(bounds)) return false;
    if (!fixedFrame) elapsed+=dt;
    time.value=elapsed;
    for (const {boat,edges,length,gate,service} of boats) {
      if (gate && !gate.on) { boat.visible = false; continue; }
      const total=service.routeLengthM ?? length;
      const distance=((service.startM ?? length*.46)+elapsed*2.7)%(total*2), outbound=distance<=total;
      const chainage=outbound ? distance : 2*total-distance;
      const fraction=(chainage-(service.fromM ?? 0))/((service.toM ?? length)-(service.fromM ?? 0));
      boat.visible=fraction>=0 && fraction<=1;
      if (!boat.visible) continue;
      const along=fraction*length;
      const e=edges.find(e=>e.start+e.length>=along) ?? edges.at(-1), u=(along-e.start)/e.length;
      const x=e.a[0]+u*e.dx,z=e.a[1]+u*e.dz;
      boat.position.set(x,wetAt(x,z)?.height(x,z) ?? model.elevation(x,z),z);
      boat.rotation.y=Math.atan2(e.dx,e.dz)+(outbound ? 0 : Math.PI);
    }
    return !fixedFrame;
  }, follow() {
    // Off at once. A boat that sails again appears with the next tick, which gives it its place.
    for (const {boat, gate} of boats) if (gate && !gate.on) boat.visible = false;
    previous = -Infinity;
  }};
}

// Installs the water at once (the generator run to the end).
export function installWater(layer, model, scene, datum, summer, fixedFrame = false, gates = null) {
  const steps = waterSteps(layer, model, scene, datum, summer, fixedFrame, (x, z) => model.elevation(x, z), gates);
  for (;;) { const step = steps.next(); if (step.done) return step.value; }
}

// The same water built in slices of about `sliceMs` of main-thread time, awaiting `pause()` between slices, so
// building it costs no long task (docs/MUNICIPAL.md R8). `ground` should not change while it runs (the viewer
// passes a snapshot of the terrain loaded when it starts), so the result is the one installWater would build.
export async function installWaterSliced(layer, model, scene, datum, summer, fixedFrame = false,
  {ground = (x, z) => model.elevation(x, z), pause = () => new Promise(resolve => setTimeout(resolve, 0)), sliceMs = 8, gates = null} = {}) {
  const steps = waterSteps(layer, model, scene, datum, summer, fixedFrame, ground, gates);
  let slice = performance.now();
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
    if (performance.now() - slice > sliceMs) {
      await pause();
      slice = performance.now();
    }
  }
}
