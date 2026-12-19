// Vehicle-local axes: +X forward, +Y up, +Z right. Dimensions are metres.
import * as T from 'three';
import {coachwork} from './fleet-body.js';
import {beamArtwork,cabinArtwork,sideMarkings} from './fleet-artwork.js';
import {mergeGeometries} from 'three/addons/utils/BufferGeometryUtils.js';
import {MOVING_LAYER} from './cascades.js';

export function variation(palette, id) {
  let state = 2166136261;
  for (const c of String(id)) state = Math.imul(state ^ c.charCodeAt(0), 16777619);
  const draw = () => {
    state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
    return (state >>> 0) / 4294967296;
  };
  let ticket = draw() * 100;
  const family = palette.find(p => (ticket -= p.weight) < 0) ?? palette.at(-1);
  return {family:family.family, paint:family.tones[Math.floor(draw()*family.tones.length)], older:draw()<.5};
}

const rubber = '#25282a', glass = '#304854', trim = '#495052', metal = '#b7bdbe';
function material(color, extras={}) {
  return new T.MeshStandardMaterial({color, roughness:.74, ...extras});
}

// Sections are [longitudinal position, half width, floor, roof].
function hull(sections) {
  const pos=[], idx=[];
  // Chamfer the roof shoulders and sill. Broad faces remain flat for painted panels.
  const sides=8;
  for (const [x,w,b,t] of sections) {
    const bevel=Math.min(.085, (t-b)*.18, w*.09);
    for(const [y,z] of [[b,-w+bevel],[b+bevel,-w],[t-bevel,-w],[t,-w+bevel],
      [t,w-bevel],[t-bevel,w],[b+bevel,w],[b,w-bevel]])pos.push(x,y,z);
  }
  for(let i=0;i<sections.length-1;i++) for(let j=0;j<sides;j++) {
    const a=sides*i+j,b=sides*i+(j+1)%sides;
    idx.push(a,b,a+sides,b,b+sides,a+sides);
  }
  const last=sides*(sections.length-1);
  for(let j=1;j<sides-1;j++)idx.push(0,j+1,j,last,last+j,last+j+1);
  const g=new T.BufferGeometry();
  g.setAttribute('position',new T.Float32BufferAttribute(pos,3));
  g.setIndex(idx);
  const flat=g.toNonIndexed(); g.dispose(); flat.computeVertexNormals();
  return flat;
}

function lettering(text,ink,background,door) {
  const canvas=document.createElement('canvas');canvas.width=768;canvas.height=96;
  const c=canvas.getContext('2d');
  c.fillStyle=background;
  if(door){c.beginPath();c.roundRect(202,0,364,96,44);c.fill();}
  else c.fillRect(0,0,768,96);
  c.fillStyle=ink;c.font='bold 72px sans-serif';c.textAlign='center';c.textBaseline='middle';
  c.fillText(text,384,51,736);
  const map=new T.CanvasTexture(canvas);map.colorSpace=T.SRGBColorSpace;map.anisotropy=4;
  return map;
}

// Neutral artwork keeps the paint tint independent from glazing and fittings.
function surfaceTexture(windows) {
  const c=document.createElement('canvas');c.width=256;c.height=128;
  const ctx=c.getContext('2d'), gradient=ctx.createLinearGradient(0,0,0,128);
  for(const [at,value] of (windows?[[0,'#a9c5d0'],[.46,'#738e9b'],[.51,'#445760'],[1,'#768c95']]:
      [[0,'#f9f9f9'],[.47,'#ffffff'],[.67,'#ededed'],[1,'#b3b4b4']]))gradient.addColorStop(at,value);
  ctx.fillStyle=gradient;ctx.fillRect(0,0,256,128);
  ctx.fillStyle=windows?'rgba(220,240,249,.12)':'rgba(24,27,29,.22)';
  if(windows){ctx.beginPath();ctx.moveTo(125,0);ctx.lineTo(170,0);ctx.lineTo(90,128);ctx.lineTo(64,128);ctx.fill();}
  else {ctx.fillRect(0,100,256,2);ctx.fillRect(0,112,256,3);}
  const map=new T.CanvasTexture(c);map.colorSpace=T.SRGBColorSpace;map.wrapS=T.RepeatWrapping;
  return map;
}

// A low-floor street tram (bodyStyle "tram"): spec.sections gives the relative lengths of its modules, which
// hang one behind the other from articulations. The running rig has one bend (front module to last); pose()
// shares it evenly between the articulations, so the modules follow a curve. Doors are on the right (+Z) side,
// a pantograph stands on the middle module, and the bogies are hidden behind dark skirts.
function tramTemplate(spec,{display=''}={}) {
  const library=new Map(), root=new T.Group(), maps=[];
  const finish=spec.finish ?? {};
  const mat=key=>{
    if(!library.has(key)) library.set(key,material(key==='paint'?'#ffffff':key));
    return library.get(key);
  };
  const paintMap=surfaceTexture(false);maps.push(paintMap);mat('paint').map=paintMap;
  const glassMap=surfaceTexture(true);maps.push(glassMap);mat(glass).map=glassMap;mat(glass).color.set('#97b4c3');mat(glass).roughness=.28;
  const light=(key,color)=>library.set(key,material(color,{emissive:color,emissiveIntensity:1.2}));
  light('indicatorLeft','#ff990f');light('indicatorRight','#ff990f');light('head','#fff0bf');light('tail','#c32b22');
  if(display){
    const map=lettering(display,'#ffc759','#161c1d',false);maps.push(map);
    library.set('sign',material('#ffffff',{map,emissive:'#ffffff',emissiveMap:map,emissiveIntensity:.65}));
  }
  const cabinMap=cabinArtwork();maps.push(cabinMap);
  library.set('cabin',material('#97b4c3',{map:glassMap,emissiveMap:cabinMap}));
  const L=spec.length,W=spec.width??2.4,H=spec.height??3.5,w=W/2,gap=.55;
  const weights=spec.sections??[8,4.2,7.6,4.2,8], sum=weights.reduce((a,b)=>a+b,0);
  const lengths=weights.map(v=>v*(L-gap*(weights.length-1))/sum);
  const floor=.30, sill=.95, top=H-.16, joints=[];
  function module(len,first,last,index){
    const group=new T.Group(), batches=new Map();
    function part(geometry,key,x=0,y=0,z=0,ry=0){
      let g=geometry.index?geometry.toNonIndexed():geometry;
      if(g!==geometry)geometry.dispose();
      g.rotateY(ry);g.translate(x,y,z);
      if(key==='paint'||key===glass||key==='cabin'||key==='sign'){
        if(key!=='sign'){
          const position=g.getAttribute('position'),uv=[];
          for(let i=0;i<position.count;i++)uv.push(position.getX(i)/2,Math.max(0,Math.min(1,position.getY(i)/H)));
          g.setAttribute('uv',new T.Float32BufferAttribute(uv,2));
        }
      }else g.deleteAttribute('uv');
      if(!batches.has(key))batches.set(key,[]);
      batches.get(key).push(g);
    }
    const box=(key,x,y,z,l,h,d)=>part(new T.BoxGeometry(l,h,d),key,x,y,z);
    const f=len/2;
    // Body shell: a cab end slopes back to a raked windscreen; an inner end is cut square at the articulation.
    const nose=(sign)=>[[sign*(f-1.0),w,floor,top],[sign*(f-.32),w-.05,floor,top-.05],[sign*(f-.06),w-.24,floor+.08,top-.42],[sign*f,w-.42,floor+.22,top-.95]];
    const shell=[...(last?nose(-1).reverse():[[-f,w-.04,floor,top]]),...(first?nose(1):[[f,w-.04,floor,top]])];
    part(hull(shell),'paint');
    // Livery bands: red skirt over the bogies and a crown band under the roof.
    const skirtColour=finish.skirt??trim;
    part(hull(shell.map(([x,hw])=>[x,hw+.012,floor,sill-.42])),skirtColour);
    part(hull(shell.map(([x,hw,,t])=>[x,hw+.012,t-.32,t-.06])),finish.crown??'paint');
    box(finish.roof??metal,0,top+.06,0,len-(first||last?1.4:.4),.12,W-.36);
    // Glazing: a continuous window band, with doors (two-leaf, glazed) on the right.
    const span=len-(first?1.25:.3)-(last?1.25:.3), mid=((last?1.25:.3)-(first?1.25:.3))/2;
    const doors=len>6?[mid-span*.25,mid+span*.25]:len>3.5?[mid]:[];
    for(const side of [-1,1]){
      const z=side*(w+.014);
      box(finish.glazing??rubber,mid,(sill+top-.36)/2,z,span,top-.36-sill+.12,.02);
      const panes=Math.max(1,Math.round(span/1.45));
      for(let i=0;i<panes;i++){
        const x=mid-span/2+(i+.5)*span/panes;
        if(side===1 && doors.some(d=>Math.abs(d-x)<.75))continue;
        box('cabin',x,(sill+top-.36)/2+.04,z+side*.012,span/panes-.12,top-.36-sill-.12,.02);
      }
      if(side===1)for(const d of doors){
        box(rubber,d,(floor+top-.36)/2,z+.012,1.42,top-.36-floor,.03);
        for(const k of [-1,1])box('cabin',d+k*.34,(floor+.25+top-.42)/2,z+.03,.6,top-.42-floor-.3,.02);
        box('#e1b244',d,floor+.06,z+.03,1.42,.05,.025);
      }
    }
    // Bogies: dark wheel frames under the skirt at both ends of a cab module and under the middle module.
    const bogie=x=>{for(const side of [-1,1])box('#2b2e30',x,.22,side*(w-.18),1.9,.36,.12);box('#2b2e30',x,.16,0,1.9,.14,W-.5);};
    if(first)bogie(f-2.6);
    if(last)bogie(-f+2.6);
    if(!first && !last && len>6)bogie(0);
    // Pantograph on the middle module: a frame on the roof, two lower and two upper arms, and the collector head.
    if(index===Math.floor(weights.length/2)){
      box(trim,0,top+.18,0,2.2,.12,1.5);
      for(const k of [-1,1]){
        for(const [from,to] of [[[-.9,top+.24,k*.45],[.1,top+.95,k*.25]],[[.1,top+.95,k*.25],[-.35,top+1.55,k*.05]]]){
          const a=new T.Vector3(...from),b=new T.Vector3(...to),axis=b.clone().sub(a);
          const g=new T.CylinderGeometry(.03,.03,axis.length(),6);
          g.applyQuaternion(new T.Quaternion().setFromUnitVectors(new T.Vector3(0,1,0),axis.clone().normalize()));
          const c=a.clone().lerp(b,.5);part(g,metal,c.x,c.y,c.z);
        }
      }
      box(metal,-.35,top+1.58,0,.12,.05,1.7);
      box(rubber,-.35,top+1.62,0,.06,.03,1.5);
    }
    if(first){
      box(glass,f-.12,(top-.42+sill+.1)/2+.05,0,.05,top-.42-sill-.2,W-.9);
      if(display)part(new T.PlaneGeometry(W-1.1,.32),'sign',f-.07,top-.62,0,Math.PI/2);
      for(const s of [-1,1]){
        box('head',f-.03,.78,s*w*.62,.06,.12,.3);
        box(s<0?'indicatorLeft':'indicatorRight',f-.03,.98,s*w*.62,.06,.08,.18);
      }
      box(rubber,f-.02,.55,0,.08,.16,W-.95);
    }
    if(display && len>6){
      for(const side of [-1,1])part(new T.PlaneGeometry(1.8,.26),'sign',mid,top-.52,side*(w+.04),side===1?0:Math.PI);
    }
    if(last){
      box(glass,-f+.12,(top-.42+sill+.1)/2+.05,0,.05,top-.42-sill-.2,W-.9);
      for(const s of [-1,1]){
        box('tail',-f+.03,.85,s*w*.62,.06,.16,.28);
        box(s<0?'indicatorLeft':'indicatorRight',-f+.03,1.05,s*w*.62,.06,.08,.18);
      }
    }
    for(const [key,parts] of batches){
      const combined=mergeGeometries(parts);parts.forEach(p=>p.dispose());
      const mesh=new T.Mesh(combined,mat(key));mesh.name=key;mesh.castShadow=true;group.add(mesh);
    }
    return group;
  }
  // Module i hangs from the articulation behind module i-1; the first module's front is at +L/2.
  let parent=root, front=L/2;
  lengths.forEach((len,i)=>{
    const m=module(len,i===0,i===lengths.length-1,i);
    m.position.x=front-len/2;parent.add(m);
    if(i<lengths.length-1){
      const joint=new T.Group();joint.position.x=front-len-gap/2;parent.add(joint);
      const bellows=new T.Mesh(new T.BoxGeometry(gap+.2,top-floor-.2,W-.3),mat(rubber));
      bellows.position.y=(top+floor)/2;joint.add(bellows);
      joints.push(joint);parent=joint;front=-gap/2;
    }
  });
  function lighting(night,brake=false,beacons=false,seconds=0,indicator=null){
    for(const [side,key] of [['left','indicatorLeft'],['right','indicatorRight']]){
      const active=indicator===side && Math.floor(seconds*2.8)%2===0;
      mat(key).color.set(active?'#ffad18':'#633d14');mat(key).emissiveIntensity=active?2.5:.02;
    }
    mat('head').emissiveIntensity=night?2:.25;
    mat('tail').emissiveIntensity=brake?3:night?.95:.12;
    const cabin=mat('cabin');
    cabin.map=night?cabinMap:glassMap;
    cabin.color.set(night?'#fff5dc':'#97b4c3');
    cabin.emissive.set(night?'#ffebc5':'#000000');
    cabin.emissiveIntensity=night?.96:0;
  }
  function pose(bend=0){
    for(const joint of joints)joint.rotation.y=bend/joints.length;
  }
  pose();lighting(false);
  root.traverse(o=>o.layers.set(MOVING_LAYER));
  return {root,lighting,pose,dispose(){root.traverse(o=>o.geometry?.dispose());library.forEach(m=>m.dispose());maps.forEach(m=>m.dispose());}};
}

export function vehicleTemplate(spec,{older=false,display=''}={}) {
  if(spec.bodyStyle==='tram')return tramTemplate(spec,{display});
  const library=new Map(), root=new T.Group();
  const finish=spec.finish ?? {}, highFloor=spec.bodyStyle==='high-floor';
  const maps=[];
  function mat(key) {
    if(!library.has(key)) library.set(key,material(key==='paint'?'#ffffff':key));
    return library.get(key);
  }
  for(const key of ['paint',glass]){
    const map=surfaceTexture(key===glass);maps.push(map);mat(key).map=map;
    if(key===glass){mat(key).color.set('#97b4c3');mat(key).roughness=.28;}
  }
  const light=(key,color)=>library.set(key,material(color,{emissive:color,emissiveIntensity:1.2}));
  light('indicatorLeft','#ff990f');light('indicatorRight','#ff990f');
  light('head','#fff0bf');light('tail','#c32b22');light('blueL','#227ae6');light('blueR','#227ae6');
  if(display || spec.mark) {
    const digital=spec.body==='transit' && !highFloor, ink=highFloor?'#191916':digital?'#ffc759':'#ffffff';
    const bg=highFloor?'#eee8cd':digital?'#161c1d':spec.decalColor??(spec.id==='police'?'#126347':'#214879');
    const map=lettering(display||spec.mark,ink,bg,spec.decal==='door');maps.push(map);
    library.set('sign',material('#ffffff',{map,transparent:spec.decal==='door',...(digital?{emissive:'#ffffff',emissiveMap:map,emissiveIntensity:.65}:{})}));
  }
  if(finish.sideWordmark){
    const map=lettering(finish.sideWordmark,'#eeeae0',finish.glazing,false);
    maps.push(map);
    library.set('wordmark',material('#ffffff',{map}));
  }
  const L=spec.length,W=spec.width,H=spec.height;
  const transit=spec.body==='transit', commercial=['van','truck'].includes(spec.body);
  const mini=spec.bodyStyle==='minibus', midi=spec.bodyStyle==='midibus';
  const radius=mini ? .34 : midi ? .42 : transit?.46:spec.body==='truck'?.49:commercial?.36:older?.30:.32;
  const wheels=[], pleats=[];
  let bellows,lastBend;
  const kit=spec.serviceKit;
  if(kit){
    const map=sideMarkings(spec);maps.push(map);
    library.set('service',material('#ffffff',{map}));
  }
  if(kit==='patrol'||kit==='medical'){
    const map=lettering(spec.bonnetMark??spec.unitLabel,kit==='patrol'?'#164246':'#123f82',spec.paint,false);
    maps.push(map);library.set('bonnet',material('#ffffff',{map}));
  }
  const cabinMap=transit?cabinArtwork():null;
  if(cabinMap){
    maps.push(cabinMap);
    library.set('cabin',material('#97b4c3',{map:mat(glass).map,emissiveMap:cabinMap}));
  }
  const pivot=spec.joint?-L*.045:0;
  function segment(len,center,rear) {
    const group=new T.Group(); let batches=new Map();
    function part(geometry,key,x=0,y=0,z=0,rx=0,ry=0,rz=0) {
      let g=geometry.index?geometry.toNonIndexed():geometry;
      if(g!==geometry)geometry.dispose();

      g.rotateX(rx);g.rotateY(ry);g.rotateZ(rz);g.translate(x,y,z);
      if(key==='paint'||key===glass){
        const position=g.getAttribute('position'),uv=[];
        for(let i=0;i<position.count;i++)uv.push(position.getX(i)/2,Math.max(0,Math.min(1,position.getY(i)/H)));
        g.setAttribute('uv',new T.Float32BufferAttribute(uv,2));
      }else if(!['sign','wordmark','service','cabin','bonnet'].includes(key))g.deleteAttribute('uv');
      if(!batches.has(key))batches.set(key,[]);
      batches.get(key).push(g);
    }
    const box=(key,x,y,z,l,h,w)=>part(new T.BoxGeometry(l,h,w),key,x,y,z);
    function flush(parent){
    for(const [key,parts] of batches){
      const combined=mergeGeometries(parts);parts.forEach(p=>p.dispose());
      const mesh=new T.Mesh(combined,mat(key));mesh.name=key;mesh.castShadow=true;parent.add(mesh);
    }
    }
    const axle=x=>{
      for(const side of [-1,1]){
        if(transit){
          const arch=new T.RingGeometry(radius*1.03,radius*1.19,22,1,0,Math.PI);
          part(arch,highFloor?trim:finish.body??metal,x,radius,side*(W/2+.055),0,side===1?0:Math.PI);
        }
        const previous=batches;batches=new Map();
        const cylinder=(r,d,z,key)=>part(new T.CylinderGeometry(r,r,d,16),key,x,radius,z,Math.PI/2);
        cylinder(radius,.22,side*(W/2-.085),rubber);
        cylinder(radius*.59,.025,side*(W/2+.033),metal);
        cylinder(radius*.23,.028,side*(W/2+.049),trim);
        const holes=transit?8:5;
        for(let i=0;i<holes;i++){
          const a=i*Math.PI*2/holes;
          part(new T.CircleGeometry(radius*.055,6),rubber,x+radius*.42*Math.cos(a),
            radius+radius*.42*Math.sin(a),side*(W/2+.047),0,side===1?0:Math.PI);
        }
        const spin=new T.Group(), steering=new T.Group();
        flush(spin);batches=previous;
        const hub=new T.Vector3(x,radius,side*W/2);
        spin.children.forEach(mesh=>mesh.position.sub(hub));
        steering.position.copy(hub);steering.add(spin);group.add(steering);
        wheels.push({spin,steering,front:!rear && x>0,trailer:rear,side});
      }
    };
    const f=len/2,w=W/2;
    const sign=(x,y,z,wide,height,angle)=>part(new T.PlaneGeometry(wide,height),'sign',x,y,z,0,angle);
    if(mini){
      // Low floor electric shuttle. The single wide kerb door sits between
      // the axles. Keep the display clear of the lower roof and windscreen.
      const band=finish.glazing??rubber;
      part(hull([[-f,w-.10,.35,H-.34],[-f+.21,w,.27,H-.24],
        [f-.43,w,.27,H-.24],[f-.14,w-.05,.32,H-.35],[f,w-.13,.40,1.12]]),'paint');
      box(finish.roof??metal,0,H-.23,0,L-.55,.09,W-.24);
      part(hull([[-1.40,.54,H-.19,H-.14],[-1.20,.69,H-.19,H],
        [.62,.69,H-.19,H],[.95,.49,H-.19,H-.14]]),metal);
      for(const side of [-1,1]){
        const z=side*(w+.014);
        box(band,-.1,1.77,z,L-.54,1.27,.035);
        for(const [x,width] of [[-2.08,1.02],[-.98,1.04],[.30,1.32],[1.81,1.54]]){
          if(side===1 && x===.30){
            box(rubber,x,1.32,z+.02,width,2.14,.055);
            for(const k of [-1,1])box('cabin',x+k*.30,1.51,z+.06,.54,1.57,.026);
            box('#edb343',x,.29,z+.05,width,.06,.05);
          }else box('cabin',x,1.78,z+side*.03,width-.045,1.08,.025);
        }
        box(trim,f-.25,2.22,side*(w+.10),.28,.07,.29);
        box(rubber,f-.14,2.12,side*(w+.22),.12,.25,.10);
      }
      box(glass,f-.063,1.69,0,.07,1.13,W-.22);
      box(band,f-.085,2.37,0,.11,.29,W-.26);
      if(display)sign(f-.02,2.37,0,W-.30,.25,Math.PI/2);
      box(trim,f+.008,.54,0,.08,.105,W-.24);
      box(glass,-f-.006,1.78,0,.048,1.08,W-.26);
      box(finish.skirt??trim,-f-.022,.48,0,.065,.16,W-.22);
      axle(-f+spec.rearOverhang);
      axle(f-spec.frontOverhang);
    }else if(transit) {
      const blunt=spec.trolley?.09:.20;
      part(hull([[-f,w-.10,.37,H-.23],[-f+.24,w,.35,H-.12],[f-.33,w,.35,H-.12],[f,w-blunt,.43,H-.25]]),'paint');
      // Fascia, sill and glazing are independent colour zones shared across city profiles.
      if(finish.crown) {
        part(hull([[-f,w-.10,H-.39,H-.23],[-f+.24,w+.012,H-.40,H-.08],
          [f-.33,w+.012,H-.40,H-.08],[f,w-blunt,H-.39,H-.25]]),finish.crown);
        part(hull([[-f,w-.09,.43,.64],[-f+.24,w+.01,.35,.58],
          [f-.33,w+.01,.35,.58],[f,w-blunt,.43,.64]]),finish.skirt);
        for(const side of [-1,1])box(finish.glazing,0,2.14,side*(w+.006),len-.64,highFloor?1.00:1.32,.018);
      }
      box(finish.roof??trim,0,H-.105,0,len-.50,.11,W-.23);
      if(highFloor){
        for(const x of [-2.4,.15,2.25])box('#8d8d80',x,H+.015,0,.92,.16,.71);
      }else {
        const roofLength=len*(spec.trolley?.65:.31), halfRoof=W*(spec.trolley?.46:.31);
        part(hull([[-roofLength/2,halfRoof-.17,H-.10,H+.01],
          [-roofLength/2+.35,halfRoof,H-.10,H+.20],
          [roofLength/2-.38,halfRoof,H-.10,H+.20],
          [roofLength/2,halfRoof-.14,H-.10,H+.015]]),spec.trolley?finish.crown??trim:metal);
      }
      for(const side of [-1,1]) {
        const z=side*(w+.014);
        const bays=Math.max(4,Math.round(len/(highFloor?1.56:1.35)));
        for(let i=0;i<bays;i++){
          const x=-f+.34+(i+.5)*(len-.68)/bays, span=(len-.68)/bays-.065;
          const door=side===1 && (i===Math.floor(bays*.48) || (highFloor && i===0) || (!rear && i===bays-1));
          box(door?rubber:'cabin',x,door?1.52:highFloor?2.19:2.08,z,span-(highFloor?.07:0),door?2.16:highFloor?.98:1.19,.035);
          if(!door && i>0)box(highFloor?trim:finish.body??trim,x-span/2,.99,z,.016,.69,.018);
          if(highFloor && !door)box(trim,x,2.42,z+side*.022,span-.07,.035,.02);
          if(door){
            for(const k of [-1,1])box('cabin',x+k*span*.25,1.92,z+.03,span*.42,1.30,.025);
            if(highFloor){
              for(const k of [-.25,0,.25])box(metal,x+k*span,1.55,z+.047,.028,2.05,.02);
              for(let step=0;step<3;step++)box(trim,x,.52+step*.12,z+.052,span-.08,.045,.02);
            }
            box('#e1b244',x,.46,z+.03,span,.06,.025);
          }
        }
      }
      if(finish.sideWordmark && (!spec.joint || rear)){
        for(const side of [-1,1])part(new T.PlaneGeometry(1.20,.16),'wordmark',-f+.99,2.77,side*(w+.045),0,side===1?0:Math.PI);
      }
      if(display && !rear){
        for(const side of [-1,1])sign(f*.39,highFloor?2.16:2.44,side*(w+.04),2.3,.29,side===1?0:Math.PI);
      }
      if(!rear){
        box(glass,f-.015,1.99,0,.07,1.67,W-.26);
        if(highFloor){
          box(trim,f+.027,2.03,0,.045,1.48,.055);
          box(finish.crown??trim,f+.035,2.82,0,.06,.36,W-.18);
        }
        if(spec.noseStyle==='chevron'){
          for(const side of [-1,1])part(new T.BoxGeometry(.045,.15,W*.44),finish.skirt??trim,
            f+.042,1.10,side*w*.44,side*-.20);
        }
        box(trim,f+.011,1.30,0,.06,.12,W-.3);
        box(rubber,f+.029,.54,0,.065,.095,W-.19);
        for(const side of [-1,1]){
          const blade=new T.BoxGeometry(.035,.035,W*.33);
          part(blade,rubber,f+.046,1.52,side*w*.38,side*.22);
          box(metal,f+.031,.88,side*w*.71,.055,.21,W*.25);
          box('#ecaf35',f+.064,.87,side*w*.90,.038,.105,.07);
        }
        box('#d7dcda',f+.05,.69,0,.03,.13,.46);
        for(const side of [-1,1]){
          box(trim,f-.23,2.52,side*(w+.10),.28,.07,.29);
          box(rubber,f-.12,2.39,side*(w+.22),.12,.28,.10);
        }
        if(display)sign(f+.075,highFloor?2.82:2.67,0,highFloor?W*.63:W-.30,highFloor?.24:.34,Math.PI/2);
      }
      box(glass,-f-.005,2.08,0,.035,.94,W-.40);
      if(highFloor){
        box(trim,-f-.036,2.10,0,.03,.92,.055);
        for(const side of [-1,1]){
          part(new T.CylinderGeometry(.13,.13,.09,14),finish.skirt??trim,-f-.06,1.53,side*.37,0,0,Math.PI/2);
        }
      }
      for(let i=0;i<5;i++)box(trim,-f-.025,1.09+i*.052,0,.033,.024,W*.52);
      for(const side of [-1,1]){
        box(trim,0,.47,side*(w+.006),len-.46,.08,.04);
        if(!rear)box('#e5b34a',f-.52,1.28,side*(w+.016),.16,.06,.025);
      }
      axle(-f+(spec.rearOverhang??Math.min(1.95,len*.22)));
      if(!rear)axle(f-(spec.frontOverhang??Math.min(2.42,len*.27)));
      if(spec.trolley && (rear || !spec.joint)){
        for(const s of [-1,1]) {
          const start=new T.Vector3(.9,H+.25,s*.40),end=new T.Vector3(-3.9,H+2.10,s*.54);
          const axis=end.clone().sub(start), g=new T.CylinderGeometry(.045,.054,axis.length(),8);
          g.applyQuaternion(new T.Quaternion().setFromUnitVectors(new T.Vector3(0,1,0),axis.normalize()));
          const mid=start.lerp(end,.5);part(g,trim,mid.x,mid.y,mid.z);
          box(rubber,end.x,end.y,end.z,.39,.09,.11);
        }
      }
    } else {
      const cab=spec.body==='truck',van=spec.body==='van';
      const waist=commercial?H*.51:H*.58;
      const roofFront=cab?f-.30:len*.21;
      if(cab){
        part(hull([[-f,w*.90,.32,waist*.90],[-f+.30,w,.29,waist],[f-.45,w,.28,waist],[f,w*.87,.32,waist*.84]]),'paint');
        part(hull([[len*.17,w*.96,waist-.08,waist],[len*.19,w*.86,waist-.08,H-.08],
          [roofFront,w*.84,waist-.08,H-.08],[f-.03,w*.93,waist-.08,waist]]),glass);
        box('paint',(roofFront+len*.19)/2,H-.075,0,roofFront-len*.19+.12,.14,W*.86);
        for(const side of [-1,1])box('paint',len*.33,H*.71,side*w*.91,.09,H*.42,.10);
      }else coachwork(spec,radius,older,part,box);
      for(const side of [-1,1]){
        if(kit){
          const patchLength=cab?len*.30:len*.85, x=cab?len*.32:0;
          part(new T.PlaneGeometry(patchLength,cab?.49:waist*.43),'service',x,cab?waist*.78:waist*.88,
            side*(w+.034),0,side===1?0:Math.PI);
        }else if(spec.mark){
          const out=side*(w+.025);
          if(spec.decal!=='door')box(spec.id==='police'?'#14664a':spec.id==='ambulance'?'#2556a5':(spec.decalColor??'#dedbd6'),0,waist*.82,out,len*.80,.30,.025);
          if(spec.id==='ambulance'||spec.id==='police'){
            for(let k=0;k<10;k++)if(k%2===0)box(spec.id==='ambulance'?'#d8dc30':'#add167',(k-4.5)*len*.08,waist*.82+.20,out,len*.076,.14,.03);
          }
          sign(0,waist*.83,out+side*.022,len*.39,.28,side===1?0:Math.PI);
        }
      }
      if(!commercial) {
        box(older?trim:'paint',f-.035,waist*.55,0,.15,.13,W*.92);
        box(trim,f+.008,waist*.67,0,.055,older?.16:.09,W*.43);
      }
      if(kit){
        if(!cab){
          part(new T.PlaneGeometry(W*.58,.23),'bonnet',len*.405,H*.548,0,-Math.PI/2,Math.PI/2,0);
          // Keep the lettering on the sloping bonnet, facing an approaching observer.
          for(const side of [-1,1]){
            box(kit==='medical'?'#1e59a0':'#057d67',len*.403,H*.535,side*w*.69,.42,.048,W*.13);
            box(trim,-len*.36,H*.56,side*(w+.015),.15,.048,.03);
          }
        }
        const bumper=cab?'#d9d8d1':rubber;
        box(bumper,f-.04,.48,0,.17,.22,W*.91);
        box(trim,f+.03,waist*.77,0,.045,.30,W*.52);
        for(let i=0;i<3;i++)box(metal,f+.06,waist*.77-.09+i*.08,0,.018,.018,W*.48);
        box('#d7dad1',f+.07,.52,0,.02,.12,.43);
        if(kit==='patrol'||kit==='medical'){
          // Twin rear doors and glazing stand above the painted sill.
          box(trim,-f-.013,waist*.77,0,.04,waist*.82,.027);
          for(const side of [-1,1]){
            box(kit==='patrol'?glass:'paint',-f+.032,H*.70,side*w*.46,.09,H*.28,W*.40);
            box('tail',-f-.034,waist*.89,side*w*.89,.06,.36,.115);
          }
        }
      }
      if(cab) {
        box(spec.id==='fire'?'paint':'#d7dcda',-len*.15,H*.54,0,len*.65,H*.82,W);
        for(const s of [-1,1])for(let i=0;i<3;i++) {
          const x=-f+.88+i*len*.18;
          box(metal,x,H*.57,s*(w+.014),len*.16,H*.49,.04);
          for(let j=0;j<13;j++)box(trim,x,H*(.34+j*.035),s*(w+.04),len*.15,.009,.02);
          box(rubber,x,H*.365,s*(w+.055),.20,.045,.02);
        }
        if(kit==='pumper'){
          axle(-len*.13);
          box('#dddcd6',f+.03,H*.59,0,.048,.23,W*.92);
          box(rubber,f+.06,H*.38,0,.065,.63,W*.73);
          for(let row=0;row<5;row++)box(metal,f+.10,H*.30+.10*row,0,.03,.027,W*.64);
          for(const side of [-1,1]){
            box(trim,len*.31,H*.56,side*(w+.041),.13,.052,.025);
            box(metal,len*.166,.43,side*(w+.018),len*.105,.085,.16);
          }
          for(let k=0;k<11;k++)box(metal,-len*.42+k*len*.055,H*.99,0,.048,.045,.70);
          for(const side of [-1,1])box('#ece9df',len*.30,H*.52,side*(w+.016),len*.31,.35,.025);
        }
        if(spec.id==='fire')for(const s of [-1,1])box(metal,-len*.14,H*.99,s*.35,len*.59,.09,.085);
      }
      if(kit){
        box(metal,roofFront-.29,H+.045,0,.25,.07,W*.77);
        for(const side of [-1,1]){
          box(side<0?'blueL':'blueR',roofFront-.29,H+.13,side*w*.53,.22,.11,W*.19);
          if(kit==='medical')box(side<0?'blueL':'blueR',-f+.28,H+.01,side*w*.70,.22,.14,.18);
        }
      }
      axle(-len*.31);axle(len*.31);
    }
    for(const s of [-1,1]){
      const indicator=s<0?'indicatorLeft':'indicatorRight';
      if(!rear)box(indicator,f+.09,transit?.92:radius*1.72,s*w*.90,.07,.12,.10);
      if(!spec.joint || rear)box(indicator,-f-.07,transit?1.06:radius*2.15,s*w*.88,.06,.12,.12);
      if(!rear && spec.shape!=='hybrid-wedge')box('head',f+(transit?.075:.018),transit?.84:radius*1.72,s*w*.68,.055,older?.15:.10,W*.19);
      if(!spec.joint || rear)box('tail',-f-.02,transit?.92:radius*1.8,s*w*.74,.05,.18,W*.12);
    }
    flush(group);
    group.position.x=center;return group;
  }
  if(spec.joint){
    const gap=.83,front=L/2-pivot-gap/2,back=L/2+pivot-gap/2;
    root.add(segment(front,pivot+gap/2+front/2,false));
    const joint=new T.Group();joint.name='joint';joint.position.x=pivot;
    joint.add(segment(back,-gap/2-back/2,true));
    for(let i=0;i<7;i++){
      const rib=new T.Mesh(new T.BoxGeometry(gap/7+.04,H-.45,W*(i%2?.90:.94)),mat(i%2?rubber:trim));
      rib.position.set(pivot-gap/2+i*gap/6,(H+.27)/2,0);root.add(rib);pleats.push(rib);
    }
    // Continuous inner gaiter closes the inter-car gap as the outer ribs fan apart.
    bellows=new T.BufferGeometry();
    bellows.setAttribute('position',new T.BufferAttribute(new Float32Array(2*4*3),3));
    const indices=[];
    for(let i=0;i<4;i++){const j=(i+1)%4;indices.push(i,j,i+4,j,j+4,i+4);}
    bellows.setIndex(indices);
    const gaiterMaterial=mat('#383c3e');gaiterMaterial.side=T.DoubleSide;
    const gaiter=new T.Mesh(bellows,gaiterMaterial);gaiter.frustumCulled=false;root.add(gaiter);
    root.add(joint);
  }else root.add(segment(L,0,false));
  const map=beamArtwork();maps.push(map);
  const beamMaterial=new T.MeshBasicMaterial({map,transparent:true,opacity:.65,depthWrite:false,
    blending:T.AdditiveBlending,polygonOffset:true,polygonOffsetFactor:-1});
  library.set('beam',beamMaterial);
  const beamOrigin=new T.Group();root.add(beamOrigin);
  for(const side of [-1,1]){
    const geometry=new T.PlaneGeometry(2.8,7.8);
    geometry.rotateX(-Math.PI/2);geometry.rotateY(-Math.PI/2);
    // Plane top (the bright tip of the texture) faces back towards the headlamp.
    geometry.rotateY(Math.PI);
    const pool=new T.Mesh(geometry,beamMaterial);pool.position.set(L/2+3.82,.095,side*W*.34);
    pool.renderOrder=2;beamOrigin.add(pool);
  }
  function lighting(night,brake=false,beacons=false,seconds=0,indicator=null){
    for(const [side,key] of [['left','indicatorLeft'],['right','indicatorRight']]){
      const active=indicator===side && Math.floor(seconds*2.8)%2===0;
      mat(key).color.set(active?'#ffad18':'#633d14');mat(key).emissiveIntensity=active?2.5:.02;
    }
    const left=Math.sin(seconds*Math.PI*2*1.35)>0;
    mat('blueL').emissiveIntensity=beacons&&left?2.8:.06;
    mat('blueR').emissiveIntensity=beacons&&!left?2.8:.06;
    beamOrigin.visible=night;
    mat('head').emissiveIntensity=night?2:.25;
    mat('tail').emissiveIntensity=brake?3:night?.95:.12;
    if(cabinMap){
      const cabin=mat('cabin');
      cabin.map=night?cabinMap:mat(glass).map;
      cabin.color.set(night?'#fff5dc':'#97b4c3');
      cabin.emissive.set(night?'#ffebc5':'#000000');
      cabin.emissiveIntensity=night?.96:0;
    }
  }
  function pose(bend=0,travel=0,steer=0,base=L*.62,rearTravel=travel){
    const joint=root.getObjectByName('joint');
    if(joint)joint.rotation.y=bend;
    if(bellows && lastBend!==bend){
      const attr=bellows.getAttribute('position'), halfWidth=W*.44;
      for(let end=0;end<2;end++){
        const angle=end?bend:0,dx=end?-.47:.47;
        for(let i=0;i<4;i++){
          const side=i<2?-halfWidth:halfWidth,y=i===1||i===2?H-.19:.40;
          attr.setXYZ(4*end+i,pivot+dx*Math.cos(angle)+side*Math.sin(angle),y,-dx*Math.sin(angle)+side*Math.cos(angle));
        }
      }
      attr.needsUpdate=true;bellows.computeVertexNormals();lastBend=bend;
    }
    pleats.forEach((rib,i)=>{
      const t=1-i/(pleats.length-1), angle=bend*t;
      rib.rotation.y=angle;
      const dx=.83*(.5-t);
      rib.position.x=pivot+dx*Math.cos(angle);rib.position.z=-dx*Math.sin(angle);
    });
    for(const wheel of wheels){
      wheel.spin.rotation.z=-(wheel.trailer?rearTravel:travel)/radius;
      const k=Math.tan(steer)/base;
      wheel.steering.rotation.y=wheel.front?-Math.atan2(base*k,1-wheel.side*W*.5*k):0;
    }
  }
  pose();lighting(false);
  // Moving content: only the nearest shadow cascade renders it (cascades.js). Scheduled transit also casts
  // into cascade 1 through box stand-ins that cascades.js builds from its footprints (setTransit).
  root.traverse(o=>o.layers.set(MOVING_LAYER));
  return {root,lighting,pose,dispose(){root.traverse(o=>o.geometry?.dispose());library.forEach(m=>m.dispose());maps.forEach(m=>m.dispose());}};
}

// Build one draw batch per shared surface for many copies of the same body and pose.
export function fleetInstances(template, placements,{batchTrim=false}={}) {
  template.root.updateMatrixWorld(true);
  const group=new T.Group();
  let paintMaterial;
  const surfaces=new Map();
  const trimMaterial=batchTrim?new T.MeshStandardMaterial({vertexColors:true,roughness:.72}):null;
  template.root.traverseVisible(mesh=>{
    if(!mesh.isMesh)return;
    if(mesh.name==='paint')paintMaterial=mesh.material;
    const sharedTrim=batchTrim && !mesh.material.map && !mesh.material.transparent &&
      !['indicatorLeft','indicatorRight','tail','head','paint'].includes(mesh.name) &&
      !mesh.material.emissive?.getHex();
    const surface=sharedTrim?trimMaterial:mesh.material;
    const parts=surfaces.get(surface)??[];
    const geometry=mesh.geometry.index?mesh.geometry.toNonIndexed():mesh.geometry.clone();
    if(!mesh.material.map)geometry.deleteAttribute('uv');
    if(sharedTrim){
      const size=geometry.getAttribute('position').count;
      const colors=new Float32Array(size*3);
      for(let i=0;i<size;i++)mesh.material.color.toArray(colors,3*i);
      geometry.setAttribute('color',new T.BufferAttribute(colors,3));
    }
    parts.push(geometry.applyMatrix4(mesh.matrixWorld));
    surfaces.set(surface,parts);
  });
  for(const [surface,parts] of surfaces){
    const geometry=parts.length===1?parts[0]:mergeGeometries(parts);
    if(parts.length>1)parts.forEach(p=>p.dispose());
    const batch=new T.InstancedMesh(geometry,surface,placements.length);
    batch.name=template.root.getObjectByProperty('material',surface)?.name??'';
    batch.addEventListener('dispose',()=>geometry.dispose());
    placements.forEach(({transform,paint},i)=>{
      batch.setMatrixAt(i,transform);
      if(surface===paintMaterial)batch.setColorAt(i,new T.Color(paint));
    });
    batch.computeBoundingSphere();group.add(batch);
  }
  return group;
}
