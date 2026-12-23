// SPDX-License-Identifier: GPL-3.0-or-later
import * as THREE from 'three';

const LOCO = 20, WAGON = 19.8, GAP = .65;
function countCars(cars) {
  if (!Number.isInteger(cars) || cars < 1) throw new RangeError('cars must be a positive integer');
  return cars;
}
export function freightLength(cars = 12) {
  return LOCO + countCars(cars) * (WAGON + GAP);
}

// Cross sections run from the rear to the leading cab.
function locomotiveShell() {
  const sections = [
    [-9.8, 1.48, 4.35], [5.9, 1.48, 4.35], [7.6, 1.48, 4.28],
    [8.9, 1.37, 3.64], [9.65, 1.18, 2.85], [9.85, 1.05, 2.65],
  ];
  const p = [], index = [];
  for (const [z,w,h] of sections) {
    for (const [x,y] of [[-.85*w,1.05],[.85*w,1.05],[w,1.3],[w,h-.28],
      [.83*w,h],[-.83*w,h],[-w,h-.28],[-w,1.3]]) p.push(x,y,z);
  }
  for (let r=0;r<sections.length-1;r++) for (let j=0;j<8;j++) {
    const a=r*8+j,b=r*8+(j+1)%8;
    index.push(a,b,a+8,b,b+8,a+8);
  }
  for(let j=1;j<7;j++) {
    const n=(sections.length-1)*8;
    index.push(0,j+1,j,n,n+j,n+j+1);
  }
  const g=new THREE.BufferGeometry();
  g.setIndex(index);
  g.setAttribute('position',new THREE.Float32BufferAttribute(p,3));
  g.computeVertexNormals();
  return g;
}
function panels(quads) {
  const p=[], i=[];
  for(const q of quads) {
    const n=p.length/3;
    p.push(...q.flat());
    i.push(n,n+1,n+2,n,n+2,n+3);
  }
  const g=new THREE.BufferGeometry();
  g.setIndex(i);
  g.setAttribute('position',new THREE.Float32BufferAttribute(p,3));
  g.computeVertexNormals();
  return g;
}
// One reusable mesh holds the corrugation of an ISO 40-foot container.
function corrugation() {
  const positions=[], normals=[], indices=[];
  const box=new THREE.BoxGeometry(1,1,1);
  const bp=box.getAttribute('position'), bn=box.getAttribute('normal');
  function rib(x,y,z,sx,sy,sz) {
    const start=positions.length/3;
    for(let i=0;i<bp.count;i++) {
      positions.push(x+bp.getX(i)*sx,y+bp.getY(i)*sy,z+bp.getZ(i)*sz);
      normals.push(bn.getX(i),bn.getY(i),bn.getZ(i));
    }
    for(let i=0;i<box.index.count;i++) indices.push(start+box.index.getX(i));
  }
  for(const side of [-1,1]) {
    for(let n=0;n<40;n++) rib(side*1.225,1.29,-5.80+n*.297,.055,2.38,.085);
    for(const y of [.08,2.52]) rib(side*1.23,y,0,.09,.13,12.19);
    for(const z of [-6.04,6.04]) rib(side*1.23,1.30,z,.12,2.59,.13);
  }
  for(let n=0;n<38;n++) rib(0,2.59,-5.70+n*.306,2.38,.035,.075);
  for(const x of [-.91,-.45,.45,.91]) rib(x,1.30,-6.105,.075,2.38,.055);
  const g=new THREE.BufferGeometry();
  g.setIndex(indices);
  g.setAttribute('position',new THREE.Float32BufferAttribute(positions,3));
  g.setAttribute('normal',new THREE.Float32BufferAttribute(normals,3));
  box.dispose();
  return g;
}
export function createFreightTrain(scene, cars = 12) {
  countCars(cars);
  const length=freightLength(cars), group=new THREE.Group();
  scene.add(group);
  const geometries={
    box:new THREE.BoxGeometry(1,1,1),
    wheel:new THREE.CylinderGeometry(1,1,1,12),
    shell:locomotiveShell(),
    ribs:corrugation(),
    glass:panels([-1,1].map(s=>[
      [s*.06,4.22,7.83],[s*1.15,4.22,7.83],
      [s*1.03,3.55,9.08],[s*.06,3.55,9.08],
    ])),
  };
  const colors={
    red:0xc52c26, bright:0xe24332, stripe:0xf0d4bd, dark:0x282e32,
    steel:0x687177, glass:0x16323d, lamp:0xffe6b0, tail:0xb82016,
    frame:0x71352c, rust:0x8e452c,
    c0:0xa63d28,c1:0x286e91,c2:0xb8b5a2,c3:0x496b61,c4:0x925332,c5:0x58718b,
  };
  const materials={};
  for(const [key,color] of Object.entries(colors)) {
    materials[key]=new THREE.MeshStandardMaterial({color,roughness:key==='glass'?.24:.76,
      metalness:key==='steel'?.45:.08,side:THREE.DoubleSide});
    materials[key].defines.SNOW_CLEARED=1;
  }
  materials.lamp.emissive.set(0xffd69a);
  materials.tail.emissive.set(0xa81308);
  const batches=new Map(), dummy=new THREE.Object3D();
  function add(car, shape, mat, pos, scale=[1,1,1], rot=[0,0,0]) {
    const key=shape+':'+mat;
    if(!batches.has(key)) batches.set(key,{shape,mat,parts:[]});
    dummy.position.set(...pos);
    dummy.rotation.set(...rot);
    dummy.scale.set(...scale);
    dummy.updateMatrix();
    batches.get(key).parts.push({car,local:dummy.matrix.clone()});
  }
  const B=(c,m,x,y,z,a,b,d,r)=>add(c,'box',m,[x,y,z],[a,b,d],r);
  add(0,'shell','red',[0,0,0]);
  add(0,'glass','glass',[0,.035,0]);
  B(0,'dark',0,1.02,0,2.8,.26,19.5);
  for(const side of [-1,1]) {
    B(0,'stripe',side*1.485,1.65,-1.7,.025,.18,15.7);
    B(0,'dark',side*1.49,3.48,6.78,.045,.93,1.55);
    B(0,'glass',side*1.52,3.51,6.78,.03,.75,1.35);
    B(0,'dark',side*1.49,2.42,5.77,.035,2.2,.035);
    B(0,'steel',side*1.53,2.43,5.62,.06,.065,.30);
    for(let z=-8.8;z<4.4;z+=1.38) {
      B(0,'dark',side*1.49,3.13,z,.035,.91,1.13);
      for(let j=0;j<5;j++) B(0,'steel',side*1.515,2.78+j*.16,z,.035,.035,1.02);
    }
    B(0,'dark',side*.70,2.15,9.86,.42,.29,.15);
    B(0,'lamp',side*.70,2.15,9.95,.28,.16,.07);
  }
  B(0,'dark',0,1.05,9.9,.55,.3,.6);
  B(0,'dark',0,1.05,-9.9,.55,.3,.6);
  for(const z of [-7,-2,3]) {
    B(0,'dark',0,4.37,z,2.35,.13,3.6);
    for(let j=0;j<8;j++) B(0,'steel',0,4.46,z-1.5+j*.43,2.14,.055,.10);
  }
  B(0,'dark',0,4.38,7.85,.30,.15,.35);
  B(0,'lamp',0,4.40,8.04,.21,.10,.08);
  function runningGear(c, centers, axles) {
    for(const z of centers) {
      B(c,'dark',0,.66,z,1.9,.37,axles===3?4.7:3.2);
      for(let j=0;j<axles;j++) {
        const zz=z+(j-(axles-1)/2)*1.48;
        for(const s of [-1,1]) {
          add(c,'wheel','dark',[s*1.02,.46,zz],[.46,.22,.46],[0,0,Math.PI/2]);
          add(c,'wheel','steel',[s*1.15,.46,zz],[.19,.05,.19],[0,0,Math.PI/2]);
        }
      }
      for(const s of [-1,1]) B(c,'steel',s*1.19,.68,z,.14,.18,axles===3?4.4:2.9);
    }
  }
  runningGear(0,[-6.3,6.3],3);
  for(let c=1;c<=cars;c++) {
    B(c,'frame',0,.93,0,2.74,.26,19.35);
    for(const s of [-1,1]) {
      B(c,'dark',s*1.31,.76,0,.16,.19,19.2);
      for(const z of [-6.1,6.1]) B(c,'steel',s*1.13,1.10,z,.25,.16,.3);
    }
    for(const z of [-9.73,9.73]) B(c,'dark',0,.92,z,.50,.23,.55);
    runningGear(c,[-6.9,6.9],2);
    // Mix single 40-foot boxes and paired 20-foot boxes, with a few empty flats.
    const empty=c%9===0, paired=c%3===0;
    if(!empty) {
      const placements=paired ? [[-3.08,.495],[3.08,.495]] : [[0,1]];
      for(let j=0;j<placements.length;j++) {
        const [z,sz]=placements[j], mat='c'+((c*5+j*3)%6);
        add(c,'box',mat,[0,2.47,z],[2.43,2.59,12.2*sz]);
        add(c,'ribs',mat,[0,1.18,z],[1,1,sz]);
      }
    }
  }
  for(const side of [-1,1]) {
    B(cars,'dark',side*1.02,.92,-9.85,.30,.24,.14);
    B(cars,'tail',side*1.02,.92,-9.94,.21,.15,.06);
  }
  for(const batch of batches.values()) {
    batch.mesh=new THREE.InstancedMesh(geometries[batch.shape],materials[batch.mat],batch.parts.length);
    batch.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    batch.mesh.frustumCulled=false;
    group.add(batch.mesh);
  }
  const matrices=Array.from({length:cars+1},()=>new THREE.Matrix4());
  const forward=new THREE.Vector3(), right=new THREE.Vector3(), up=new THREE.Vector3(), m=new THREE.Matrix4();
  function update(pose,night=0) {
    const n=Math.max(0,Math.min(1,night||0));
    materials.lamp.emissiveIntensity=.65+1.5*n;
    materials.tail.emissiveIntensity=.25+.8*n;
    for(let c=0;c<=cars;c++) {
      const centre=c===0 ? length/2-LOCO/2 : length/2-LOCO-GAP-WAGON/2-(c-1)*(WAGON+GAP);
      const span=c===0?6.3:6.9, a=pose(centre-span), b=pose(centre+span);
      forward.set(b.x-a.x,b.y-a.y,b.z-a.z);
      if(forward.lengthSq()<1e-8) {
        const p=pose(centre);
        forward.set(Math.sin(p.yaw),0,Math.cos(p.yaw));
      }
      forward.normalize();
      right.set(forward.z,0,-forward.x).normalize();
      up.crossVectors(forward,right).normalize();
      matrices[c].makeBasis(right,up,forward);
      matrices[c].setPosition((a.x+b.x)/2,(a.y+b.y)/2,(a.z+b.z)/2);
    }
    for(const batch of batches.values()) {
      batch.parts.forEach(({car,local},i)=>batch.mesh.setMatrixAt(i,m.multiplyMatrices(matrices[car],local)));
      batch.mesh.instanceMatrix.needsUpdate=true;
    }
  }
  function dispose() {
    scene.remove(group);
    for(const b of batches.values()) b.mesh.dispose();
    for(const g of Object.values(geometries)) g.dispose();
    for(const m of Object.values(materials)) m.dispose();
  }
  return {update,dispose,length,group};
}
