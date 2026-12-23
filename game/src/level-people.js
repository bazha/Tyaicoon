// SPDX-License-Identifier: GPL-3.0-or-later
import * as THREE from 'three';

const random = (i, salt) => {
  const x = Math.sin(i * 127.1 + salt * 311.7 + 17.3) * 43758.5453;
  return x - Math.floor(x);
};
const seedOf = id => [...String(id)].reduce((a,c) => (a * 31 + c.charCodeAt(0)) % 10007, 0);

// Build a deterministic itinerary from the start of the local day. Each trip
// reaches its stop line before consulting the next road hold.
function itinerary(site, windows, index, until, previous = null) {
  const id = seedOf(site.id) + index;
  const speed = 1.16 + random(id, 1) * .34;
  const stop = Math.max(.5, site.stop);
  // A fixed place in each approach queue keeps stopped walkers separated.
  const queueStop = stop + index * 1.1;
  const end = queueStop + 5 + random(id, 2) * 4;
  let t = previous?.nextTime ?? -random(id, 3) * 45;
  let sign = previous?.nextSign ?? (index % 2 ? -1 : 1);
  const legs = previous?.legs ?? [];
  while (t <= until) {
    const approach = (end - queueStop) / speed;
    const cross = 2 * queueStop / speed;
    const atStop = t + approach;
    let depart = atStop;
    // Allow time to clear the entire stop-line area before warning starts.
    for (const [start, finish] of windows) {
      if (depart + cross + 2 <= start) break;
      if (depart < finish && depart + cross + 2 > start)
        depart = finish + index * .85;
    }
    const arrived = depart + cross + approach;
    const dwell = 3 + random(id, 4) * 7;
    legs.push({t, atStop, depart, cross, arrived, sign, end, stop, queueStop, speed, dwell});
    t = arrived + dwell;
    sign *= -1;
  }
  return {id, legs, nextTime:t, nextSign:sign};
}

function sampleTrip(trip, time) {
  const {id, legs} = trip;
  let lo = 0, hi = legs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (legs[mid].t <= time) lo = mid + 1;
    else hi = mid;
  }
  if (!lo) return null;
  const leg = legs[lo - 1];
  const {t, atStop, depart, cross, arrived, sign, end, stop, queueStop, speed, dwell} = leg;
  let distance, heading = sign, moving = true, waiting = false, crossing = false, turn = 0;
  if (time < atStop) distance = sign * (-end + (time - t) * speed);
  else if (time < depart) {
    distance = -sign * queueStop;
    moving = false;
    waiting = true;
  } else if (time < depart + cross) {
    distance = sign * (-queueStop + (time - depart) * speed);
    crossing = Math.abs(distance) < stop;
  } else if (time < arrived) {
    distance = sign * (queueStop + (time - depart - cross) * speed);
  } else {
    distance = sign * end;
    moving = false;
    const u = Math.min(1, (time - arrived) / dwell);
    turn = Math.PI * u * u * (3 - 2 * u);
  }
  return {id, distance, heading, turn, moving, waiting, crossing};
}

// Pure sampling entry point for tests and offline inspection.
export function levelPeopleAt(site, state) {
  if (!Number.isFinite(state.time) || state.time < 0) return [];
  const windows = state.windows ?? [];
  const count = Math.max(0, Math.min(36, Math.floor(site.walkers ?? 0)));
  return Array.from({length: count}, (_, i) =>
    sampleTrip(itinerary(site, windows, i, state.time), state.time)).filter(Boolean);
}

const COATS = [0x38556b, 0x9b563c, 0x53634b, 0x39404b, 0xb29b76, 0x744953, 0x65768a];
const SKIN = [0xd4a17e, 0xb77e59, 0x80563e, 0xe4b694, 0x996543];

export function createLevelPeople({scene, model, site, phone = false}) {
  const capacity = Math.max(0, Math.min(phone ? 12 : 36, Math.floor(site.walkers ?? 0)));
  const root = new THREE.Group();
  scene.add(root);
  const material = new THREE.MeshStandardMaterial({roughness: .9});
  material.defines.SNOW_CLEARED = 1;
  const sphere = new THREE.SphereGeometry(1, phone ? 7 : 10, phone ? 5 : 7);
  const cylinder = new THREE.CylinderGeometry(.8, 1, 1, phone ? 7 : 9);
  const body = new THREE.CylinderGeometry(1, .78, 1, phone ? 8 : 10);
  const shade = new THREE.MeshBasicMaterial({transparent:true, opacity:.22, depthWrite:false});
  const meshes = {};
  for (const [name, geometry, multiple] of [
    ['body', body, 2], ['head', sphere, 7], ['limb', cylinder, 8],
    ['shoe', sphere, 2], ['shadow', sphere, 1]
  ]) {
    const mesh = new THREE.InstancedMesh(geometry, name === 'shadow' ? shade : material, Math.max(1, capacity * multiple));
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.frustumCulled = false;
    mesh.count = 0;
    root.add(mesh);
    meshes[name] = mesh;
  }
  const dummy = new THREE.Object3D(), color = new THREE.Color();
  const a = new THREE.Vector3(), b = new THREE.Vector3(), up = new THREE.Vector3(0,1,0);
  let cachedWindows = '', trips = [], horizon = -1;
  function update(state) {
    const counts = {total:0, waiting:0, crossing:0};
    const used = Object.fromEntries(Object.keys(meshes).map(k => [k, 0]));
    const time = state.time;
    const windows = state.windows ?? [];
    const key = JSON.stringify(windows);
    if (Number.isFinite(time) && time >= 0 && (key !== cachedWindows || horizon < time)) {
      if (key !== cachedWindows) {
        cachedWindows = key;
        trips = [];
      }
      horizon = Math.ceil(time / 300) * 300 + 300;
      trips = Array.from({length:capacity}, (_, i) => itinerary(site, windows, i, horizon, trips[i]));
    }
    function put(name, x, y, z, yaw, sx, sy, sz, tint) {
      const i = used[name]++;
      dummy.position.set(x,y,z);
      dummy.rotation.set(0,yaw,0);
      dummy.scale.set(sx,sy,sz);
      dummy.updateMatrix();
      meshes[name].setMatrixAt(i, dummy.matrix);
      meshes[name].setColorAt(i, color.setHex(tint));
    }
    for (const trip of Number.isFinite(time) && time >= 0 ? trips : []) {
      const p = sampleTrip(trip, time);
      if (!p) continue;
      counts.total++;
      if (p.waiting) counts.waiting++;
      if (p.crossing) counts.crossing++;
      const side = site.walkSide === -1 ? -1 : 1;
      const offset = side * (site.walkOffset ?? (site.width / 2 + 1.05)) + p.heading * .45 * Math.cos(p.turn);
      const x = site.x + site.dx * p.distance + site.dz * offset;
      const z = site.z + site.dz * p.distance - site.dx * offset;
      // Blend the path height to the raised rail surface near the track centre.
      const blend = Math.max(0, Math.min(1, (Math.abs(p.distance) - 3) / 3));
      const pathLift = site.walkLift ?? (Number.isFinite(site.walkOffset) ? .6 : .1);
      const lift = .35 + (pathLift - .35) * blend * blend * (3 - 2 * blend);
      const y = model.elevation(x,z) + lift;
      const yaw = Math.atan2(site.dx * p.heading, site.dz * p.heading) + p.turn;
      const sn = Math.sin(yaw), cs = Math.cos(yaw);
      const pos = (lx,ly,lz) => [x + cs*lx + sn*lz, y+ly, z-sn*lx+cs*lz];
      const part = (name,lx,ly,lz,sx,sy,sz,tint) => put(name,...pos(lx,ly,lz),yaw,sx,sy,sz,tint);
      function segment(start, finish, r, tint) {
        a.fromArray(pos(...start));
        b.fromArray(pos(...finish));
        const length = a.distanceTo(b);
        dummy.position.copy(a).add(b).multiplyScalar(.5);
        dummy.quaternion.setFromUnitVectors(up, a.sub(b).normalize());
        dummy.scale.set(r,length,r);
        dummy.updateMatrix();
        const i = used.limb++;
        meshes.limb.setMatrixAt(i,dummy.matrix);
        meshes.limb.setColorAt(i,color.setHex(tint));
      }
      const id = p.id;
      const coat = COATS[Math.floor(random(id,5)*COATS.length)];
      const skin = SKIN[Math.floor(random(id,6)*SKIN.length)];
      const hair = [0x372b24,0x594034,0x292a30,0x88705a][id%4];
      const trousers = [0x303743,0x394252,0x45443e][id%3];
      const phase = time * (5.7 + random(id,7)*.55) + id*2.4;
      const gait = p.moving ? Math.sin(phase) : 0;
      const bob = p.moving ? Math.abs(Math.cos(phase))*.018 : 0;
      part('shadow',0,.025,0,.26,.01,.22,0x242027);
      part('body',0,1.15+bob,0,.21,.49,.145,coat);
      part('head',0,1.43+bob,0,.075,.10,.075,skin);
      part('head',0,1.57+bob,.012,.125,.16,.125,skin);
      part('head',0,1.65+bob,-.015,.132,.095,.13,hair);
      if (random(id,8) < .3) part('body',0,1.16,-.16,.15,.35,.105,0x635444);
      for (const s of [-1,1]) {
        const swing = gait*s;
        const lift = p.moving ? Math.max(0,Math.cos(phase)*s)*.085 : 0;
        const knee = [s*.095,.47+lift*.45,swing*.11];
        const ankle = [s*.095,.10+lift,swing*.22];
        segment([s*.095,.87+bob,0],knee,.082,trousers);
        segment(knee,ankle,.065,trousers);
        part('shoe',s*.095,.075+lift,swing*.22+.055,.078,.065,.155,0x302d2b);
        const elbow = [s*.245,1.10,-swing*.095];
        const wrist = [s*.235,.91,-swing*.18+.025];
        segment([s*.195,1.35,0],elbow,.077,coat);
        segment(elbow,wrist,.063,coat);
        part('head',wrist[0],wrist[1]-.045,wrist[2],.052,.078,.052,skin);
      }
    }
    for (const name in meshes) {
      const mesh = meshes[name];
      mesh.count = used[name];
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    }
    return counts;
  }
  function dispose() {
    scene.remove(root);
    for (const mesh of Object.values(meshes)) mesh.dispose();
    for (const geometry of [sphere,cylinder,body]) geometry.dispose();
    material.dispose();
    shade.dispose();
  }
  return {update, dispose};
}
