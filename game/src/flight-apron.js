// SPDX-License-Identifier: GPL-3.0-or-later
// A fictional, flat practice aerodrome in scene metres. North is -Z.
import * as T from 'three';
import {createAirfieldLights, KIND_ORDER} from './airfield-lights.js';
import {carryOnFromNetwork, junctionOf} from './turnaround-layer.js';
import {POOL, mastPools} from './airfield-objects.js';

// The stand service table of this fictional apron, in the format of the scene's `manifest.airfield_objects.service`
// (harness/airfield_service.py, docs/SCENES.md) but written by hand: positions are scene metres (so `lon` is x and `lat` is
// z, `project` is the identity), every number is invented. Each stand faces east (heading 90), its nose towards the
// terminal. In the stand frame (f ahead of the nose-wheel stop = +x, l to the left = -z): the pushback tractor waits ahead
// of the nose on the axis, the ground power unit and the belt loader beside the right of the fuselage, the mobile stairs
// further ahead on the left (a jet bridge comes in beyond them, and the road vehicles take the right), the baggage tug beyond the right wingtip
// with its carts behind it. The six stands that are contact stands (`bridge: true` in the fixture network) also have a
// jet bridge: its rotunda at a small gatehouse 30 m to the left of the stand axis, 48 m ahead of the stop (a bridge reaches at most 60 m), its cab mapped 5 to 9 m short of
// the door of the aircraft types of the practice day (the doors are where the paint draws them, airframe-service.js), so that docking
// telescopes and swings it within the tolerance.
// A tiny synthetic router for this apron: from a runway hold or exit node along the parallel taxiway at x = 90, then east
// along the stand's own line. The fallback without a router is tested separately (tests/flight-service.test.js).
export function practiceRouter(airport) {
  return {route(from, to) {
    const arrival = typeof from !== 'string';
    const [x, z] = airport.stands.find(s => s.id === (arrival ? to : from)).stop;
    const [hx, hz] = airport.nodes[(arrival ? from : to).node];
    const points = [[hx, hz], [90, hz], [90, z], [x, z]];
    return {points: arrival ? points : points.reverse(), length: Math.abs(hx - 90) + Math.abs(hz - z) + Math.abs(x - 90)};
  }};
}
// The taxi graph of this apron as an airfield network (nodes, edges [a, b, kind, name, length, oneway, flat inner shape, src],
// stands with `node` and `lead`), only for the follow-me car's carry-on: every stand's lead-in joins the parallel taxiway at
// x = 90 at (90, z), and the taxiway runs from the north end (90, -1350) to the south end (90, 450) through those junctions.
export function practiceTaxiGraph(airport) {
  const nodes = [], edges = [], stands = [];
  const stops = [...airport.stands].sort((a, b) => a.stop[1] - b.stop[1]);
  const junctions = [];
  for (const stand of stops) {
    const standNode = nodes.push([stand.stop[0], stand.stop[1]]) - 1;
    const junction = nodes.push([90, stand.stop[1]]) - 1;
    junctions.push(junction);
    edges.push([standNode, junction, 'lead_in', stand.id, stand.stop[0] - 90, false, [], 'Synthetic']);
    stands.push({id: stand.id, node: standNode, lead: edges.length - 1, stop: stand.stop});
  }
  const chain = [nodes.push([90, -1350]) - 1, ...junctions, nodes.push([90, 450]) - 1];
  for (let i = 0; i + 1 < chain.length; i++) {
    const a = nodes[chain[i]], b = nodes[chain[i + 1]];
    edges.push([chain[i], chain[i + 1], 'taxiway', 'A', Math.hypot(b[0] - a[0], b[1] - a[1]), false, [], 'Synthetic']);
  }
  return {nodes, edges, stands, stand: id => stands.find(s => s.id === id) ?? null};
}
// The follow-me car's carry-on of the practice apron: the same rule as a real network's (turnaround-layer.js carryOnFromNetwork),
// run on practiceTaxiGraph.
export function practiceCarryOn(graph) {
  return (stand, movement, occupancy, context) => {
    const junction = junctionOf(graph, stand.id);
    return junction ? carryOnFromNetwork(graph, stand.id, context.headingAt(junction)) : null;
  };
}
export const PRACTICE_BRIDGE_STANDS = ['S2', 'S3', 'S5', 'S6', 'S8', 'S9'];
// The apron service roads of this fictional apron (docs/AIRPORTS.md "Apron service roads", the `roads` block of the service table), by hand:
// - a head-of-stand road along the terminal side at x = 303.5 from the north end to the south end of the stand row, a node at every stand,
//   with a short access edge from it to each stand's head point 38 m ahead of the nose (x = 288, past the equipment area); the bridges'
//   rotundas stand at x = 298 and the jet bridge tunnels slope away to the west from them, so that the road passes east of all of them
//   (the bowser depot, a fuel store, is at its north end, its parked bowsers nose south along the road);
// - a service road from a service yard west of the parallel taxiway (the bus and catering depots, x = 62), north to z = 280 and east across the
//   parallel taxiway (a `crossing` edge: the vehicle gives way to an aircraft within 60 m of the crossing, taxiing or parked), then east along z = 280
//   between S8 and S9 to the head-of-stand road: the way to every stand for the bus and the catering truck;
// - one `place` edge on the head-of-stand road beside S7 (a mapped piece that some aircraft's envelope overhangs: it is driven only while the stand
//   is empty; S7 has no flight on the practice day, so it never blocks).
// Every number is invented. The roads are in scene metres, like the rest of the table.
export const PRACTICE_ROAD_X = 303.5, PRACTICE_HEAD_X = 288, PRACTICE_SERVICE_X = 48, PRACTICE_STRIP_Z = 210, PRACTICE_TAXIWAY_X = 90;
export function practiceRoads(stands, strip = PRACTICE_STRIP_Z) {
  const kinds = ['mapped', 'derived', 'access'], depotKinds = ['bus', 'bowser', 'catering'];
  const nodes = [], edges = [], rows = [];
  const node = (x, z) => nodes.push([x, z]) - 1;
  const edge = (a, b, kind = 0, oneway = 0, crossing = 0, place = 0) => edges.push([a, b, kind, oneway, crossing, place]);
  const zs = stands.map(s => s.stop[1]).sort((a, b) => a - b), north = zs[0] - 35, south = zs.at(-1) + 35;
  // The head-of-stand road: its nodes by z, with the place edge's two ends beside S7 (the stand at index 6).
  const main = [[north, 'north'], ...zs.map(z => [z, 'stand']), [strip, 'strip'], [south, 'south']].sort((a, b) => a[0] - b[0]);
  const stand7 = zs[6] ?? zs.at(-1);
  const ids = new Map();
  let previous = null;
  for (const [z, what] of main) {
    if (previous !== null && Math.abs(z - stand7) < 1 && what === 'stand') {            // the piece beside S7: a place edge
      const a = node(PRACTICE_ROAD_X, stand7 - 12), b = node(PRACTICE_ROAD_X, stand7 + 12);
      edge(previous, a); ids.set('place-a', a); ids.set('place-b', b);
      const n = node(PRACTICE_ROAD_X, z);
      edge(a, n, 0, 0, 0, 1); edge(n, b, 0, 0, 0, 1); ids.set(`z${z}`, n); previous = b;
      continue;
    }
    const n = node(PRACTICE_ROAD_X, z);
    if (previous !== null) edge(previous, n);
    ids.set(`z${z}`, n); ids.set(what === 'stand' ? `z${z}` : what, n);
    previous = n;
  }
  const stops = stands.map(s => s.stop);
  for (const stand of stands) {
    const z = stand.stop[1], head = node(PRACTICE_HEAD_X, z);
    edge(ids.get(`z${z}`), head, 2);
    rows.push([stand.id, head]);
  }
  // The service road: the yard (the catering depot at its far end, the bus depot near the middle), north to the strip, across the parallel
  // taxiway at x = 90 (the crossing edge runs from 30 m west of its centre line to 30 m east, beyond the wingtips of the aircraft that taxi along it), and east along the strip.
  const X = PRACTICE_SERVICE_X, TX = PRACTICE_TAXIWAY_X, Z = strip, yard = strip + 120;
  const w0 = node(X, yard), wb = node(X, Z + 50), w3 = node(X, Z), w4 = node(TX - 30, Z), w5 = node(TX + 30, Z);
  edge(w0, wb); edge(wb, w3); edge(w3, w4); edge(w4, w5, 0, 0, 1);
  let a = w5;
  for (const x of [150, 220]) { const n = node(x, Z); edge(a, n); a = n; }
  edge(a, ids.get(`z${Z}`));
  const depots = [
    [depotKinds.indexOf('bowser'), ids.get('north'), PRACTICE_ROAD_X, north - 12, 180],
    [depotKinds.indexOf('catering'), w0, X, yard + 6, 0],
    [depotKinds.indexOf('bus'), wb, X, Z + 62, 0],
  ];
  return {version: 1, kinds, depotKinds, nodes,
    edges: {columns: ['a', 'b', 'kind', 'oneway', 'crossing', 'place'], rows: edges},
    stands: {columns: ['stand', 'node'], rows},
    depots: {columns: ['kind', 'node', 'lon', 'lat', 'heading'], rows: depots},
    summary: {status: 'Synthetic (fictional, hand-written)', nodes: nodes.length, edges: edges.length, stands: rows.length, crossings: 1, place: 1, stops: stops.length}};
}
export function practiceService(stands) {
  const kinds = ['stairs', 'beltloader', 'baggage', 'gpu', 'tug'];
  const columns = ['stand', 'kind', 'lon', 'lat', 'heading', 'carts'];
  const rows = [];
  const bridges = [];
  const at = (stand, kind, dx, dz, heading, carts = null) => rows.push([stand.id, kinds.indexOf(kind), stand.stop[0] + dx, stand.stop[1] + dz, heading, carts]);
  for (const [i, stand] of stands.entries()) {
    const west = (stand.heading_deg + 180) % 360;
    at(stand, 'tug', 11, 0, west);
    at(stand, 'gpu', 8.5, 7, west);
    at(stand, 'beltloader', 17, 8.3, west);
    at(stand, 'stairs', 27, -10, west);          // on the left of the axis, off the way the bus, the bowser and the catering truck take from the head point
    at(stand, 'baggage', 36, 19.5, stand.heading_deg, 2 + (i % 2));
    if (PRACTICE_BRIDGE_STANDS.includes(stand.id)) {
      const [x, z] = stand.stop;
      bridges.push([stand.id, 'jetbridge-practice-' + stand.id, x + 48, z - 30, x + 1, z - 12.5]);
    }
  }
  rows.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] - b[1]));
  return {version: 1, kinds, columns, rows, bridges: {columns: ['stand', 'object', 'rotundaLon', 'rotundaLat', 'cabLon', 'cabLat'], rows: bridges},
    roads: practiceRoads(stands),
    summary: {stands: stands.length, light: 0, lightStands: [], contact: bridges.length, status: 'Synthetic (fictional, hand-written)'}};
}

// Floodlight masts along the west (landside) edge of the practice apron, in the format of the scene's `manifest.airfield_objects`
// (docs/SCENES.md): one row per mast, `heading` the aim of its light pool, `p1` its height, `p2` the number of lamp heads. They stand 100 m
// behind the stop line of the stands, between two stands (and one beyond each end), like the masts of a real remote apron; every
// number is invented. The object layer draws them, and `practiceMastPools` gives the pools that the scene's tile lighting paints for them.
export const PRACTICE_MAST_HEIGHT_M = 30, PRACTICE_MAST_HEADS = 6, PRACTICE_MASTS_BEHIND_M = 100;
const OBJECT_COLUMNS = ['id', 'lon', 'lat', 'kind', 'heading', 'p1', 'p2', 'p3', 'status', 'paramStatus'];
const OBJECT_KINDS = ['tower', 'windsock', 'jetbridge', 'mast', 'fence', 'stairs', 'baggage', 'beltloader', 'gpu', 'bowser', 'bus', 'followme', 'deicer', 'firetruck'];
export function practiceObjects(stands) {
  const zs = stands.map(s => s.stop[1]).sort((a, b) => a - b), x = Math.min(...stands.map(s => s.stop[0])) - PRACTICE_MASTS_BEHIND_M;
  const pitch = zs.length > 1 ? (zs.at(-1) - zs[0]) / (zs.length - 1) : 70;
  const marks = [zs[0] - pitch / 2, ...zs.slice(1).map((z, i) => (z + zs[i]) / 2), zs.at(-1) + pitch / 2];
  const far = marks.map((z, i) => [`practice-mast-${i + 1}`, x, z, OBJECT_KINDS.indexOf('mast'), 90, PRACTICE_MAST_HEIGHT_M, PRACTICE_MAST_HEADS, null, 3, 3]);
  return {version: 1, columns: OBJECT_COLUMNS, kinds: OBJECT_KINDS, params: {}, statuses: ['Observed', 'Derived', 'Estimated', 'Synthetic'], far, rows: [],
    count: far.length, summary: {status: 'Synthetic (fictional, hand-written)'}};
}
// The pools of those masts as the object layer hands them to the tile lighting (mastPools), plus what a tile lighting paints from one:
// {x, z, radius, strength}: the centre `poolAhead` ahead of the mast along its aim.
export function practiceMastPools(legend, room = 24) {
  const lamps = mastPools(legend.far, legend.columns, legend.kinds, p => p, null, room);
  return lamps.map(f => {
    const [x, z] = f.geometry.coordinates, bearing = f.properties.heads[0].bearing * Math.PI / 180, p = f.properties;
    return {x: x + Math.sin(bearing) * p.poolAhead, z: z - Math.cos(bearing) * p.poolAhead, radius: p.poolRadius, strength: p.poolStrength, kelvin: POOL.kelvin};
  });
}
// The review demo has no tile lighting, which paints these pools into the ground in the game (street-lighting.js): this stands in for it,
// one additive instanced quad per pool (flat in the middle, soft at the edge), off by day. Not part of the game.
export function createPracticePoolDecals(scene, pools) {
  const geometry = new T.PlaneGeometry(2, 2).rotateX(-Math.PI / 2);
  const night = {value: 0};
  const material = new T.ShaderMaterial({
    transparent: true, depthWrite: false, blending: T.AdditiveBlending, uniforms: {uNight: night},
    vertexShader: 'attribute float aStrength; varying vec2 v; varying float k; void main() { v = position.xz; k = aStrength; gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position, 1.0); }',
    fragmentShader: `uniform float uNight; varying vec2 v; varying float k;
      void main() { float r = length(v); float a = (1.0 - smoothstep(0.35, 1.0, r)) * k * smoothstep(0.08, 0.7, uNight) * 0.17;
        gl_FragColor = vec4(vec3(1.0, 0.73, 0.45) * a, 1.0); }`,
  });
  const mesh = new T.InstancedMesh(geometry, material, Math.max(1, pools.length));
  mesh.name = 'Practice mast pools';
  mesh.frustumCulled = false;
  mesh.renderOrder = 5;
  const strength = new Float32Array(Math.max(1, pools.length)), m = new T.Matrix4();
  pools.forEach((p, i) => { m.makeScale(p.radius, 1, p.radius).setPosition(p.x, 0.04, p.z); mesh.setMatrixAt(i, m); strength[i] = p.strength; });
  geometry.setAttribute('aStrength', new T.InstancedBufferAttribute(strength, 1));
  mesh.count = pools.length;
  scene.add(mesh);
  return {mesh, setNight(value) { night.value = value; }, dispose() { scene.remove(mesh); geometry.dispose(); material.dispose(); }};
}

export function createPracticeField(scene) {
  const group=new T.Group();
  group.name='Practice aerodrome';
  scene.add(group);
  const resources=[];
  const batches=new Map();
  const materials={
    matte:new T.MeshStandardMaterial({roughness:.92}),
    glass:new T.MeshStandardMaterial({roughness:.29,metalness:.27,emissive:0x10202b,emissiveIntensity:.3}),
    metal:new T.MeshStandardMaterial({roughness:.65,metalness:.22})
  };
  resources.push(...Object.values(materials));
  const shapes={
    box:new T.BoxGeometry(1,1,1),
    crown:new T.IcosahedronGeometry(1,1),
    pine:new T.ConeGeometry(1,1,7),
    trunk:new T.CylinderGeometry(1,1,1,6)
  };
  resources.push(...Object.values(shapes));
  const dummy=new T.Object3D();
  function piece(shape,material,color,x,y,z,sx,sy,sz,rx=0,ry=0,rz=0) {
    const key=shape+'/'+material;
    if(!batches.has(key)) batches.set(key,[]);
    dummy.position.set(x,y,z); dummy.rotation.set(rx,ry,rz); dummy.scale.set(sx,sy,sz);
    dummy.updateMatrix();
    batches.get(key).push([dummy.matrix.clone(),new T.Color(color)]);
  }
  const box=(color,x,y,z,sx,sy,sz,ry=0,rz=0,material='matte')=>
    piece('box',material,color,x,y,z,sx,sy,sz,0,ry,rz);
  const grass=0x6d8050, asphalt=0x41494b, taxi=0x505859, apron=0x606666;
  const white=0xe1dfca, yellow=0xd4a948, concrete=0xa7a89c, roof=0x657277;
  box(grass,0,-1.1,0,24000,2,24000);
  // Mown strips and the runway shoulders.
  for(let z=-1450;z<1450;z+=100) {
    box((Math.round(z/100)&1)?0x748655:0x70834f,-45,-.099,z,40,.006,100);
    box((Math.round(z/100)&1)?0x738450:0x71814f,55,-.099,z,48,.006,100);
  }
  box(0x69716a,0,-.055,0,54,.09,2720);
  box(asphalt,0,-.021,0,45,.042,2700);
  // Taxiway and apron surfaces are just below the runway paint.
  box(0x666b63,90,-.068,0,29,.065,2700);
  box(taxi,90,-.038,0,23,.06,2700);
  for(const z of [-1350,-450,450,1350]) {
    const far=Math.abs(z)>1000?90:170;
    box(taxi,far/2,-.036,z,far,.06,23);
    box(yellow,far/2,.001,z,far,.008,.23);
  }
  box(yellow,90,.001,0,.23,.008,2700);
  box(apron,245,-.044,0,210,.08,880);
  for(const z of [-450,450]) {
    box(taxi,150,-.038,z*.98,50,.06,35);
  }
  // The service yard of the apron roads (practiceRoads) west of the parallel taxiway, and the road that joins it to the apron over the taxiway.
  box(concrete,PRACTICE_SERVICE_X,-.034,PRACTICE_STRIP_Z+90,20,.07,190);
  box(0x646a62,66,-.03,PRACTICE_STRIP_Z,26,.06,7);
  box(0x646a62,125,-.03,PRACTICE_STRIP_Z,40,.06,7);
  for(const z of [-315,-245,-175,-105,-35,35,105,175,245,315]) {
    // Stand lead-ins and safety envelopes, facing east.
    box(yellow,207,.004,z,86,.008,.24);
    box(yellow,250,.006,z,1,.008,12);
    for(const side of [-1,1]) {
      box(white,255,.005,z+side*24,75,.008,.19);
      box(white,292,.005,z+side*18,.19,.008,12);
    }
  }
  for(const z of [-1350,1350]) {
    for(const dz of [-.6,.6]) box(yellow,65,.007,z+dz,20,.008,.22);
    for(const dz of [-1.4,1.4]) for(let x=56;x<=74;x+=2.2)
      box(yellow,x,.007,z+dz,1.1,.008,.22);
  }
  // Low fittings sit beside the pavement. The light layer supplies their night beams.
  for(let z=-1350;z<=1350;z+=60) for(const x of [-23.3,23.3]) {
    box(0x646c62,x,.06,z,.38,.28,.38);
    box(0xd3cda9,x,.23,z,.24,.13,.24);
  }
  for(const dir of [1,-1]) for(let i=0;i<4;i++) {
    const x=dir*(45+i*9), z=-dir*1050;
    box(0x777e70,x,.05,z,1.8,.3,1.4);
    box(0x485152,x,.47,z,1.4,.6,.85,0,0,'metal');
  }
  for(let z=-1340;z<=1340;z+=40) for(const x of [78.5,101.5]) {
    box(0x71756b,x,.045,z,.28,.23,.28);
    box(0x4777b4,x,.19,z,.19,.12,.19,0,0,'glass');
  }
  // Runway edge and centreline markings.
  for(const x of [-21.2,21.2]) box(white,x,.008,0,.9,.012,2690);
  for(let z=-1210;z<1220;z+=60) box(white,0,.01,z,.9,.012,30);
  function stripe(x,z,w,l) {box(white,x,.012,z,w,.012,l);}
  // Seven-segment stencil numerals, oriented to the approaching pilot.
  const digits={1:[1,2],3:[0,1,2,3,6],6:[0,2,3,4,5,6],8:[0,1,2,3,4,5,6]};
  function digit(n,cx,cz,dir) {
    const seg=[[0,5,3.3,1],[2,2.5,1,4],[2,-2.5,1,4],[0,-5,3.3,1],
      [-2,-2.5,1,4],[-2,2.5,1,4],[0,0,3.3,1]];
    for(const s of digits[n]) {
      const [u,v,w,l]=seg[s];
      stripe(cx-dir*u,cz+dir*v,w,l);
    }
  }
  for(const dir of [1,-1]) {
    const threshold=-dir*1350;
    for(const side of [-1,1]) for(let i=0;i<6;i++)
      stripe(side*(3.3+i*3.1),threshold+dir*24,1.9,30);
    const number=dir===1?'18':'36';
    digit(number[0],dir*3.6,threshold+dir*63,dir);
    digit(number[1],-dir*3.6,threshold+dir*63,dir);
    for(const side of [-1,1]) {
      stripe(side*11,threshold+dir*300,4,45);
      for(const d of [150,450,600,750]) {
        const n=d===150?3:d===450?2:1;
        for(let i=0;i<n;i++) stripe(side*(5+i*2.7),threshold+dir*d,1.4,22);
      }
    }
  }
  // Terminal concourse and glazed bays, with layered roof and service wings.
  box(concrete,328,.06,0,48,.2,740);
  box(0xb7b9ac,328,6,0,34,12,710);
  box(0x507480,310.7,6,0,1.1,7.2,702,0,0,'glass');
  box(0x507480,345.3,6,0,1.1,7.2,702,0,0,'glass');
  for(let z=-345;z<=345;z+=8) {
    box(0xc0c1b6,309.9,6,z,.6,8,.35,0,0,'metal');
    box(0xb3b6ad,346,6,z,.6,8,.35,0,0,'metal');
  }
  box(roof,328,12.4,0,39,.8,720,0,0,'metal');
  box(0x899394,328,13.2,0,27,1,690,0,0,'metal');
  for(const z of [-315,-175,-35,105,245]) {
    box(0xb5b7aa,311.5,3.4,z,11,3.2,4.2);
    box(0x52747c,306.5,3.4,z,4,2.2,4.5,0,0,'glass');
    box(roof,311.5,5.1,z,12,.45,4.8,0,0,'metal');
    for(let i=0;i<3;i++) box(roof,307+i*3.5,1.55,z,.22,3,.22);
  }
  // Maintenance hangars at either end of the apron.
  for(const z of [-650,650]) {
    box(concrete,235,-.035,z,150,.08,110);
    box(0xa6ada8,245,9,z,92,18,85);
    box(0x536367,198.8,7.7,z,.8,14.5,72,0,0,'metal');
    for(let dz=-33;dz<=33;dz+=6) box(0x869292,198.2,7.5,z+dz,.4,14,.32);
    // Two shallow roof pitches, a ridge cap and rooftop vents.
    piece('box','metal',roof,245,19.3,z-21.5,98,1.1,44,-.055,0,0);
    piece('box','metal',roof,245,19.3,z+21.5,98,1.1,44,.055,0,0);
    box(0x768387,245,20.2,z,98,.7,3,0,0,'metal');
    for(const x of [215,245,275]) box(0x8e9997,x,20.8,z,4,1.1,4,0,0,'metal');
  }
  // Jet bridge gatehouses: the rotundas of practiceService() stand against these small blocks.
  for(const z of [-245,-175,-35,35,175,245]) {
    box(concrete,299.4,2.2,z-30,4.6,4.4,5);
    box(roof,299.4,4.5,z-30,5.2,.3,5.6,0,0,'metal');
  }
  // Parked apron equipment sits at the terminal side of the stands.
  for(const z of [-280,-140,0,140,280]) {
    box(0xddd9c5,292,.7,z,2.1,1.25,4.2);
    box(0x668694,292,1.34,z-1.1,1.85,.56,1.7,0,0,'glass');
    box(0x77796c,287,.39,z+3.5,2,.55,2.5);
    box(0xa6a692,287,.75,z+3.5,1.8,.35,2.2);
  }
  // Airfield perimeter vegetation. A fixed seed keeps the scene repeatable.
  let seed=2179;
  const random=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296;};
  for(let i=0;i<1500;i++) {
    const side=random()<.5?-1:1;
    const x=side<0?-420-random()*1300:470+random()*1400;
    const z=(random()-.5)*4300;
    if(Math.sin(z*.012)+Math.cos(x*.014)<-.8) continue;
    const h=7+random()*12, r=2.3+random()*3.5;
    piece('trunk','matte',0x66573c,x,h*.23-.1,z,.35,h*.46,.35);
    if(random()<.62) {
      piece('pine','matte',random()<.5?0x455f36:0x506741,x,h*.67-.1,z,r,h*.76,r);
    } else {
      piece('crown','matte',random()<.5?0x607a42:0x6f8249,x,h*.7-.1,z,r,h*.4,r);
    }
  }
  // A low, distant city edge, leaving both runway approaches open.
  for(let i=0;i<115;i++) {
    const side=random()<.5?-1:1, x=side*(1900+random()*2300), z=(random()-.5)*7600;
    const h=12+random()*52, sx=20+random()*50, sz=24+random()*58;
    box(random()<.5?0x929e9b:0xa7a9a0,x,h/2-.1,z,sx,h,sz);
    box(roof,x,h,z,sx+1,1,sz+1);
  }
  for(const [key,items] of batches) {
    const [shape,material]=key.split('/');
    const mesh=new T.InstancedMesh(shapes[shape],materials[material],items.length);
    items.forEach(([matrix,color],i)=>{mesh.setMatrixAt(i,matrix);mesh.setColorAt(i,color);});
    mesh.instanceMatrix.needsUpdate=true;
    mesh.instanceColor.needsUpdate=true;
    mesh.computeBoundingSphere();
    group.add(mesh);
  }
  const columns=['id','lon','lat','kind','bearing','fwd','back','angle'];
  const far=[];
  function lamp(kind,x,z,bearing,fwd,back,angle=0) {
    far.push(['practice-'+far.length,x,z,KIND_ORDER.indexOf(kind),bearing,fwd,back,angle]);
  }
  for(let z=-1350;z<=1350;z+=60) for(const x of [-22.5,22.5]) lamp('rwe',x,z,0,1,1);
  for(let z=-1320;z<=1320;z+=60) lamp('rwc',0,z,0,Math.abs(z)>900?3:1,Math.abs(z)>900?3:1);
  for(const dir of [1,-1]) {
    for(let x=-20;x<=20;x+=4) lamp('rwt',x,-dir*1350,dir===1?180:0,3,4);
    // The PAPI faces the approach. At 3 degrees two units read white and two red.
    for(let i=0;i<4;i++) lamp('papi',dir*(45+i*9),-dir*1050,dir===1?180:0,0,1,[3.5,3.167,2.833,2.5][i]);
  }
  for(let z=-1340;z<=1340;z+=40) for(const x of [78.5,101.5]) lamp('txe',x,z,0,5,5);
  const lights=createAirfieldLights({scene,manifest:{airfield_lights:{columns,far}},project:p=>p,search:''});
  return {lights,dispose() {
    lights.dispose();
    scene.remove(group);
    for(const child of group.children) if(child.isInstancedMesh) child.dispose();
    for(const resource of resources) resource.dispose();
  }};
}

// The faint service-road marking on the practice apron, so that the vehicles visibly follow something: a darker band along every edge of
// the table's `roads` and a dashed pale centre line, in one mesh (crossing edges get a white zebra of cross bars). Real cities draw their
// roads in the ground raster already: this is only for the fictional field. Not part of the game.
export const ROAD_BAND_M = 3.6, ROAD_MARK_Y = 0.004;
export function createPracticeRoadMarks(scene, roads) {
  const pos = [], col = [];
  const quad = (x0, z0, x1, z1, width, rgb, y = ROAD_MARK_Y) => {
    const dx = x1 - x0, dz = z1 - z0, length = Math.hypot(dx, dz);
    if (!(length > 0)) return;
    const nx = -dz / length * width / 2, nz = dx / length * width / 2;
    const p = [[x0 + nx, z0 + nz], [x0 - nx, z0 - nz], [x1 - nx, z1 - nz], [x1 + nx, z1 + nz]];
    for (const k of [0, 1, 2, 0, 2, 3]) { pos.push(p[k][0], y, p[k][1]); col.push(...rgb); }
  };
  const c = hex => { const k = new T.Color(hex); return [k.r, k.g, k.b]; };
  const band = c(0x4a5254), dash = c(0xb9b9a8), access = c(0x555d5f), zebra = c(0xe1dfca), placeBand = c(0x5b5545);
  const columns = Object.fromEntries(roads.edges.columns.map((name, i) => [name, i]));
  for (const row of roads.edges.rows) {
    const [x0, z0] = roads.nodes[row[columns.a]], [x1, z1] = roads.nodes[row[columns.b]];
    const isAccess = roads.kinds[row[columns.kind]] === 'access', length = Math.hypot(x1 - x0, z1 - z0);
    quad(x0, z0, x1, z1, isAccess ? ROAD_BAND_M * 0.8 : ROAD_BAND_M, row[columns.place] ? placeBand : isAccess ? access : band);
    if (isAccess) continue;
    const ux = (x1 - x0) / length, uz = (z1 - z0) / length;
    for (let s = 1; s + 2 < length; s += 6) quad(x0 + ux * s, z0 + uz * s, x0 + ux * (s + 2.5), z0 + uz * (s + 2.5), 0.14, dash, ROAD_MARK_Y + 0.0015);
    if (row[columns.crossing]) {
      for (let s = 1.5; s < length - 1; s += 1.6) quad(x0 + ux * s - uz * ROAD_BAND_M / 2, z0 + uz * s + ux * ROAD_BAND_M / 2, x0 + ux * s + uz * ROAD_BAND_M / 2, z0 + uz * s - ux * ROAD_BAND_M / 2, 0.7, zebra, ROAD_MARK_Y + 0.0015);
    }
  }
  const geometry = new T.BufferGeometry();
  geometry.setAttribute('position', new T.Float32BufferAttribute(pos, 3));
  geometry.setAttribute('color', new T.Float32BufferAttribute(col, 3));
  geometry.computeVertexNormals();
  const material = new T.MeshStandardMaterial({vertexColors: true, roughness: 0.95, metalness: 0, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2, side: T.DoubleSide});
  const mesh = new T.Mesh(geometry, material);
  mesh.name = 'Practice service roads';
  mesh.receiveShadow = true;
  scene.add(mesh);
  return {mesh, dispose() { scene.remove(mesh); geometry.dispose(); material.dispose(); }};
}
