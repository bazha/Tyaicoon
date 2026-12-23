// SPDX-License-Identifier: GPL-3.0-or-later
import * as THREE from 'three';
import {passengerPlan} from './rail-service.js';

const COATS = [0x38556b, 0x9b563c, 0x53634b, 0x39404b, 0xb29b76, 0x744953, 0x65768a];
const SKIN = [0xd4a17e, 0xb77e59, 0x80563e, 0xe4b694, 0x996543];
const clamp = x => Math.max(0, Math.min(1, x));
const random = (i, salt) => {
  const x = Math.sin(i * 127.1 + salt * 311.7 + 17.3) * 43758.5453;
  return x - Math.floor(x);
};
const mix = (a, b, t) => a + (b - a) * t;
// A short acceleration and deceleration keeps turns legible at normal speed.
const easeWalk = t => 0.6 * t + 0.4 * t * t * (3 - 2 * t);
const walkSeconds = distance => Math.max(0.35, Math.abs(distance) * 1.2 / 1.75);

// Coordinates are distance along the platform and distance from the track centre.
// Each passenger has a fixed door, waiting place and appearance across seeks.
export function railPeopleAt(profile, state) {
  const {time,arrival,departure} = state;
  if (![time, arrival, departure].every(Number.isFinite)) return [];
  const {count,doors,width,alightCount,boardCount,crossSlot} = passengerPlan(profile,state);
  const people = [];
  const seed = [...String(state.number ?? '')].reduce((n,c) => (n*31+c.charCodeAt(0))%10007,0);
  const extended = state.kind === 'origin' ? Math.max(0,departure-arrival-60) : 0;
  for (let i = 0; i < count; i++) {
    // Separate queues allow origin and terminal calls to use the full crowd.
    const alight = i < alightCount;
    const rank = alight ? i : i - alightCount;
    const doorIndex = rank % doors.length;
    const door = doors[doorIndex];
    const slot = Math.floor(rank / doors.length);
    const end = door < 0 ? -42 : 42;
    const edge = 1.65 + width;
    const lane = 1.65 + width * (alight ? 0.76 : 0.51);
    const waitX = 1.65 + width * (0.24 + 0.16 * (Math.floor(slot / 2) % 3) + .08 * random(i, 17));
    const waitZ = door + (slot % 2 ? 1 : -1) * (0.78 + Math.floor(slot / 2) * 0.72 + .15 * random(i, 18));
    const start = arrival - 90 + rank * 1.6 + extended * random(seed+i, 31);
    const boarding = departure - 8 - Math.ceil(boardCount / doors.length) * crossSlot + slot * crossSlot;
    const finish = boarding + Math.max(1.8, walkSeconds(waitX - 0.55));
    const alignSeconds = walkSeconds(door - waitZ);
    const alignStart = boarding - alignSeconds;
    const alightStart = arrival + 5 + slot * 2.5 + doorIndex * 0.12;
    let z, x, moving = false, headingZ = 0, headingX = 0, motion = 0;
    const walkingWeight = (elapsed, duration) => {
      const t = clamp(Math.min(elapsed, duration - elapsed) / .4);
      return t * t * (3 - 2 * t);
    };
    if (alight) {
      if (time < alightStart) continue;
      const cross = Math.max(1.5, (lane - 0.55) / 1.45);
      const walk = Math.abs(end - door) / (1.3 + random(i, 1) * 0.25);
      const elapsed = time - alightStart;
      if (elapsed >= cross + walk || time >= departure + 40) continue;
      if (elapsed < cross) {
        z = door;
        x = mix(0.55, lane, elapsed / cross);
        headingX = 1;
      } else {
        z = mix(door, end, (elapsed - cross) / walk);
        x = lane;
        headingZ = Math.sign(end - door);
      }
      moving = true;
      motion = walkingWeight(elapsed, cross + walk);
    } else {
      if (time >= finish) continue;
      const approachZ = walkSeconds(waitZ - end);
      const approachX = walkSeconds(waitX - lane);
      const approachEnd = Math.min(start + approachZ + approachX, alignStart);
      // Start early enough to reach the waiting place at walking speed.
      const approachStart = approachEnd - approachZ - approachX;
      if (time < approachStart) continue;
      if (time < approachStart + approachZ) {
        z = mix(end, waitZ, easeWalk(clamp((time - approachStart) / approachZ)));
        x = lane;
        headingZ = Math.sign(waitZ - end);
        moving = true;
        motion = walkingWeight(time - approachStart, approachZ);
      } else if (time < approachEnd) {
        z = waitZ;
        x = mix(lane, waitX, easeWalk(clamp((time - approachStart - approachZ) / approachX)));
        headingX = Math.sign(waitX - lane);
        moving = true;
        motion = walkingWeight(time - approachStart - approachZ, approachX);
      } else if (time < alignStart) {
        z = waitZ;
        x = waitX;
        headingX = -1;
      } else if (time < boarding) {
        z = mix(waitZ, door, easeWalk(clamp((time - alignStart) / alignSeconds)));
        x = waitX;
        headingZ = Math.sign(door - waitZ);
        moving = true;
        motion = walkingWeight(time - alignStart, alignSeconds);
      } else {
        z = door;
        x = mix(waitX, 0.55, easeWalk(clamp((time - boarding) / (finish - boarding))));
        headingX = -1;
        moving = true;
        motion = walkingWeight(time - boarding, finish - boarding);
      }
    }
    people.push({ id: seed + i, z, x: Math.min(edge, x), moving, alight, headingZ, headingX, motion });
  }
  return people;
}

export function createRailPeople({ scene, profile, phone = false }) {
  const capacity = 36;
  const root = new THREE.Group();
  scene.add(root);
  const material = new THREE.MeshStandardMaterial({ roughness: 0.9 });
  material.defines.SNOW_CLEARED = 1;
  const sphere = new THREE.SphereGeometry(1, phone ? 7 : 10, phone ? 5 : 7);
  const taper = new THREE.CylinderGeometry(0.78, 1, 1, phone ? 7 : 9);
  const torso = new THREE.CylinderGeometry(1, 0.76, 1, phone ? 8 : 10);
  const box = new THREE.BoxGeometry(1, 1, 1);
  const cap = new THREE.SphereGeometry(1, phone ? 8 : 10, phone ? 3 : 5, 0, Math.PI * 2, 0, Math.PI * 0.57);
  const shade = new THREE.MeshBasicMaterial({transparent:true,opacity:.22,depthWrite:false});
  const meshes = {};
  for (const [name, geometry, multiple] of [
    ['coat', torso, 2], ['head', sphere, 9], ['hair', cap, 1],
    ['hairBack', sphere, 1], ['limb', taper, 8], ['shoe', sphere, 2],
    ['bag', box, 5], ['shadow', sphere, 1]
  ]) {
    const mesh = new THREE.InstancedMesh(geometry, name === 'shadow' ? shade : material, capacity * multiple);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.frustumCulled = false;
    mesh.count = 0;
    root.add(mesh);
    meshes[name] = mesh;
  }
  const dummy = new THREE.Object3D();
  const color = new THREE.Color();
  const up = new THREE.Vector3(0, 1, 0);
  const direction = new THREE.Vector3();
  const counts = {};
  function put(name, x, y, z, yaw, sx, sy, sz, tint, tilt = 0) {
    const index = counts[name]++;
    dummy.position.set(x, y, z);
    dummy.rotation.set(0, yaw, 0);
    dummy.rotateX(tilt);
    dummy.scale.set(sx, sy, sz);
    dummy.updateMatrix();
    meshes[name].setMatrixAt(index, dummy.matrix);
    meshes[name].setColorAt(index, color.setHex(tint));
  }
  // Segment endpoints are in the traveller's local coordinates. The tapered
  // meshes have their wider end at the joint nearest the torso.
  let lastCounts = { total: 0, alighting: 0, boarding: 0, waiting: 0 };
  function update(pose, state, visible = true) {
    root.visible = !!visible;
    for (const name in meshes) counts[name] = 0;
    const people = visible ? railPeopleAt(profile, state) : [];
    lastCounts = { total: people.length, alighting: 0, boarding: 0, waiting: 0 };
    const side = profile.side === -1 ? -1 : 1;
    for (const p of people) {
      const base = pose(p.z);
      const x = base.x + Math.cos(base.yaw) * p.x * side;
      const z = base.z - Math.sin(base.yaw) * p.x * side;
      const step = clamp((1.8 - p.x) / .55);
      const y = base.y + mix(profile.platformHeight ?? 0, 1.17, step);
      const idle = p.moving ? 0 : (random(p.id, 23) - .5) * .9 + .09 * Math.sin(state.time * .8 + p.id);
      const yaw = base.yaw + Math.atan2(p.headingX * side, p.headingZ) + idle;
      const sn = Math.sin(yaw), cs = Math.cos(yaw);
      const at = (lx, ly, lz) => [x + cs * lx + sn * lz, y + ly, z - sn * lx + cs * lz];
      const part = (name, lx, ly, lz, sx, sy, sz, tint, tilt = 0) =>
        put(name, ...at(lx, ly, lz), yaw, sx, sy, sz, tint, tilt);
      function segment(a, b, radius, tint) {
        const wa = at(...a), wb = at(...b);
        direction.set(wa[0] - wb[0], wa[1] - wb[1], wa[2] - wb[2]);
        const length = direction.length();
        const index = counts.limb++;
        dummy.position.set((wa[0]+wb[0])/2, (wa[1]+wb[1])/2, (wa[2]+wb[2])/2);
        dummy.quaternion.setFromUnitVectors(up, direction.normalize());
        dummy.scale.set(radius * .78, length, radius * .78);
        dummy.updateMatrix();
        meshes.limb.setMatrixAt(index, dummy.matrix);
        meshes.limb.setColorAt(index, color.setHex(tint));
      }
      const h = v => v * (0.92 + random(p.id, 2) * 0.13);
      const coat = COATS[Math.floor(random(p.id, 3) * COATS.length)];
      const skin = SKIN[Math.floor(random(p.id, 4) * SKIN.length)];
      const hair = [0x372b24, 0x594034, 0x292a30, 0x88705a, 0x705043][p.id % 5];
      const trousers = [0x303743, 0x394252, 0x45443e, 0x34363a][p.id % 4];
      const shoe = [0x302d2b, 0x49382f, 0x353639][p.id % 3];
      const phase = state.time * (5.7 + random(p.id, 6) * .55) + p.id * 2.4;
      const gait = Math.sin(phase) * p.motion;
      const bob = p.moving ? Math.abs(Math.cos(phase)) * .018 * p.motion : 0;
      const hip = .87 + bob;
      const longCoat = random(p.id, 7) > .58;
      if (p.x > 1.95) part('shadow', 0, .025, 0, .27, .01, .22, 0x242027);
      part('coat', 0, h(longCoat ? 1.09 : 1.15), 0, h(.215), h(longCoat ? .62 : .48), h(.145), coat);
      part('head', 0, h(1.43), 0, h(.075), h(.10), h(.075), skin);
      part('head', 0, h(1.57), h(.012), h(.125), h(.16), h(.125), skin);
      part('hair', 0, h(1.60), 0, h(.133), h(.145), h(.133), hair);
      if (random(p.id, 8) > .55)
        part('hairBack', 0, h(1.53), -h(.086), h(.117), h(.16), h(.068), hair);
      for (const s of [-1, 1]) {
        // Two-link legs bend at the knee on the swing half of the cycle.
        const swing = gait * s;
        const lift = p.moving ? Math.max(0, Math.cos(phase) * s) * .09 * p.motion : 0;
        const footZ = swing * .22;
        const knee = [s * h(.095), h(.47 + lift * .45), h(footZ * .52 + lift * .35)];
        const ankle = [s * h(.095), h(.10 + lift), h(footZ)];
        segment([s*h(.095), h(hip), 0], knee, h(.086), trousers);
        segment(knee, ankle, h(.066), trousers);
        part('shoe', s*h(.095), h(.075 + lift), h(footZ + .055), h(.078), h(.065), h(.155), shoe);
        const shoulder = [s*h(.195), h(1.35), 0];
        const elbow = [s*h(.245), h(1.10), h(-swing * .095)];
        const wrist = [s*h(.235), h(.91), h(-swing * .18 + .025)];
        segment(shoulder, elbow, h(.079), coat);
        segment(elbow, wrist, h(.065), coat);
        part('head', wrist[0], wrist[1] - h(.045), wrist[2], h(.052), h(.078), h(.052), skin);
      }
      // A backpack sits behind the shoulders. Small cases appear on a minority
      // of travellers and hang beside the leg.
      const luggage = random(p.id, 5);
      if (luggage < .28) {
        part('coat', 0, h(1.16), -h(.155), h(.155), h(.36), h(.105), [0x635444,0x405266,0x65525a][p.id % 3]);
      } else if (luggage > .77) {
        part('bag', h(.29), h(.62), h(.02 - gait * .10), h(.20), h(.29), h(.15), [0x554539,0x3e4959,0x795b43][p.id % 3]);
        part('bag', h(.29), h(.82), h(.02 - gait * .10), h(.035), h(.12), h(.035), 0x55595a);
      }
      if (p.alight) lastCounts.alighting++;
      else lastCounts.boarding++;
      if (!p.moving) lastCounts.waiting++;
    }
    for (const name in meshes) {
      const mesh = meshes[name];
      mesh.count = counts[name];
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    }
    return { ...lastCounts };
  }
  function dispose() {
    scene.remove(root);
    for (const mesh of Object.values(meshes)) mesh.dispose();
    for (const geometry of [sphere, taper, torso, box, cap]) geometry.dispose();
    material.dispose();
    shade.dispose();
  }
  return { update, dispose, get counts() { return { ...lastCounts }; }, root };
}
