import {pointAlong} from './transit-service.js';
import {runningGear,tramModules} from './fleet-motion.js';
import {bodyOverlap} from './traffic-collisions.js';

// The previous model is still visible until the tick boundary. In
// particular, a shorter next trip cannot release an articulated tail.
export function arrivalReservation(owner,inbound,index,pose,project) {
  const spec=index.body(inbound.trip)??{length:inbound.length,width:2.55};
  const parts=transitStaticFootprints({...pose,trip:inbound.trip,shape:inbound.shape},spec,project);
  return {id:'arrival/'+owner,owner,length:spec.length,from:0,to:0,footprints:()=>parts};
}

// A deadhead connection can turn into its departure lane in the last
// fraction of a tick. Reserve the nose clearance in the planner only.
// The articulated rear and the geometry used to audit the scene stay exact.
export function reserveTransferFront(parts, gap) {
  const front=parts[0];
  front.physical={...front};
  front.x+=front.dx*gap/2;
  front.z+=front.dz*gap/2;
  front.length+=gap;
  return parts;
}

// Limit simultaneous advances using the same articulated sections as the
// renderer. Records supply a metre-to-footprints function on their own path.
// Unprocessed vehicles remain at their previous position. Accepted movements
// are sampled at the same fractions of the tick, so a following vehicle can
// advance with its leader without reserving the leader's entire swept area.
// Records of trams on their own tracks have `rail`. A tram only takes the track in front of its nose: what is at its
// side or behind it is not in its way, though the straight boxes of two long trams on a bend may touch, and they would
// wait for each other for good. So two trams are kept apart by the track under them.
const TRACKS_APART=2.5;  // metres between the middles of two tracks on which trams pass each other
const NOSE_M=4;        // the front of a tram that is checked against a bus
const GRAZE_M=.6;      // a bus on a turn may touch a standing one by this much
// On a bend of radius r a bus needs up to BEND_M2/r metres more at either side: its nose swings out and its rear cuts in.
// Two that come towards each other there take turns when their lanes are not that far apart.
const BEND_M2=18, BEND_MOST_M=2;
const JAM_S=10;        // seconds that two buses keep each other waiting before one goes on past the other
const COUPLED=1;       // the nose of one is inside the other: their boxes are compared, as for buses

// Metres from the point p to the track under tram n, at the fraction f of its step.
function trackGap(p,n,f){
  if(n.under?.final!==n.final){
    const points=[],end=n.final+n.length/2;
    for(let m=n.from-n.length/2;;m=Math.min(end,m+2)){points.push({m,...n.position(m)});if(m>=end)break;}
    n.under={final:n.final,points};
  }
  const middle=n.from+(n.final-n.from)*f,{points}=n.under;
  let least=Infinity;
  for(let i=1;i<points.length;i++){
    const a=points[i-1],b=points[i],size=b.m-a.m;
    const lo=Math.max(0,(middle-n.length/2-a.m)/size),hi=Math.min(1,(middle+n.length/2-a.m)/size);
    if(!(lo<=hi))continue;
    const dx=b.x-a.x,dz=b.z-a.z,l2=dx*dx+dz*dz;
    const at=Math.max(lo,Math.min(hi,l2 ? ((p.x-a.x)*dx+(p.z-a.z)*dz)/l2 : 0));
    least=Math.min(least,Math.hypot(a.x+at*dx-p.x,a.z+at*dz-p.z));
  }
  return least;
}

const JOIN_M=3, JOIN_AHEAD_M=30, JOIN_STEP_M=2;
const BUS_AHEAD_M=26, ALONG_M=2.6, ALONG_COS=.7;  // buses in lanes side by side pass each other
const SWING_M=3;  // the nose of a long bus swings out of its way on a tight turn

// Each two of one kind that may be in reach of each other, from a grid with cells as large as the longest reach. A pair
// can change what the next one finds, so they come in the order of the records, as if all were compared with all.
function* pairsInReach(going) {
  const longest=rails=>going.reduce((most,r)=>Boolean(r.rail)===rails ? Math.max(most,r.length) : most,0);
  const kinds=[[longest(false)+2*BUS_AHEAD_M,new Map()],[longest(true)+2*JOIN_AHEAD_M,new Map()]];
  for(let i=0;i<going.length;i++){
    const a=going[i],rails=Boolean(a.rail),[size,cells]=kinds[Number(rails)];
    const x=Math.floor(a.origin.x/size),z=Math.floor(a.origin.z/size),before=[];
    for(let u=x-1;u<=x+1;u++)for(let w=z-1;w<=z+1;w++)before.push(...cells.get(u+','+w)??[]);
    for(const j of before.sort((p,q)=>p-q))yield [a,going[j],rails];
    const key=x+','+z;(cells.get(key)??cells.set(key,[]).get(key)).push(i);
  }
}

// Where two ways cross or join, one vehicle goes and the other waits in front of that place, out of its way. Without
// that both noses get in, and neither can go on. The first is the one already there, or else the nearer one that is not
// standing. Trams and buses take turns among their own kind: a bus and a tram meet at tracks (traffic-tracks.js).
function takeTurns(records) {
  const going=records.filter(r=>r.turns && !r.recover && r.origin);
  const way=r=>{
    if(r.ahead)return r.ahead;
    r.ahead=[];
    let last=r.position(r.from-r.length/2-JOIN_STEP_M);
    for(let at=-r.length;at<=(r.rail ? JOIN_AHEAD_M : BUS_AHEAD_M);at+=JOIN_STEP_M){
      const p=r.position(r.from+r.length/2+at),size=Math.hypot(p.x-last.x,p.z-last.z)||1;
      r.ahead.push({at,...p,dx:(p.x-last.x)/size,dz:(p.z-last.z)/size});
      last=p;
    }
    if(!r.rail)r.ahead.forEach((p,i,all)=>{
      const a=all[Math.max(0,i-2)],b=all[Math.min(all.length-1,i+2)];
      const turn=Math.abs(Math.atan2(a.dx*b.dz-a.dz*b.dx,a.dx*b.dx+a.dz*b.dz));
      p.swing=Math.min(BEND_MOST_M,BEND_M2*turn/Math.max(JOIN_STEP_M,b.at-a.at));
    });
    return r.ahead;
  };
  const meet=(p,q,rails)=>{
    const swing=rails ? 0 : p.swing+q.swing;
    if(Math.abs(p.x-q.x)>JOIN_M+swing)return false;
    const apart=Math.hypot(p.x-q.x,p.z-q.z);
    if(rails)return apart<=JOIN_M;
    const cos=p.dx*q.dx+p.dz*q.dz;
    if(cos<-ALONG_COS)return apart<=ALONG_M+swing;
    if(apart>JOIN_M)return false;
    // Behind another bus on the same way the ordinary following distance holds.
    if(cos>ALONG_COS && (p.at<=0 || q.at<=0))return false;
    return cos<=ALONG_COS || apart<=ALONG_M;
  };
  for(const [a,b,rails] of pairsInReach(going)){
    const reach=(a.length+b.length)/2+2*(rails ? JOIN_AHEAD_M : BUS_AHEAD_M);
    if(a.to<=a.from && b.to<=b.from)continue;
    // Whose turn it is did not help these two: only their bodies count now.
    if(!rails && a.jam>=JAM_S-1 && b.jam>=JAM_S-1)continue;
    if(Math.hypot(a.origin.x-b.origin.x,a.origin.z-b.origin.z)>reach)continue;
    // A tram that only passes beside the body of another one, on its own track, does not wait for it: that one may
    // stand there for a third tram, which waits for the first.
    let first=Infinity,second=Infinity,beside=rails;
    for(const p of way(a))for(const q of way(b)){
      if(!beside && p.at>=first && q.at>=second || !meet(p,q,rails))continue;
      if(p.at>0 && q.at>0 || Math.hypot(p.x-q.x,p.z-q.z)<=TRACKS_APART)beside=false;
      first=Math.min(first,p.at);second=Math.min(second,q.at);
    }
    if(first===Infinity || beside || first<=0 && second<=0)continue;
    const mine=first<=0 || second>0 && (a.standing!==b.standing ? b.standing :
      first!==second ? first<second : a.id<b.id);
    const [waits,at,goes,there]=mine ? [b,second,a,first] : [a,first,b,second];
    // A bus held elsewhere, at a stop or a light, keeps nobody waiting until it is there.
    if(!rails && there>0 && goes.to<=goes.from)continue;
    waits.to=Math.max(waits.from,Math.min(waits.to,waits.from+at-JOIN_STEP_M-(rails ? 0 : SWING_M)));
  }
}

export function limitTransitAdvances(records) {
  const cells=new Map(), size=64, key=(x,z)=>x+','+z;
  const initialOf=r=>r.sweep??(r.sweep=[r.footprints(r.from)]);
  for(const r of records){
    r.sweep=null;
    r.final=r.from;
    const p=r.position?.(r.from) ?? r.footprints(r.from)[0];
    if(!p)continue;
    // The travelled arc bounds the displacement of the body reference point.
    const radius=r.length+Math.abs(r.to-r.from)+(r.recover==='start'?r.to-r.minimum:0)+4;
    r.origin=p;r.radius=radius;
    for(let x=Math.floor((p.x-radius)/size);x<=Math.floor((p.x+radius)/size);x++)
      for(let z=Math.floor((p.z-radius)/size);z<=Math.floor((p.z+radius)/size);z++){
        const k=key(x,z);(cells.get(k)??cells.set(k,[]).get(k)).push(r);
      }
  }
  takeTurns(records);
  const limits=new Map();
  for(const r of [...records].sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0)){
    if(!r.origin){limits.set(r.id,r.from);continue;}
    const p=r.origin, near=new Set();
    for(let x=Math.floor((p.x-r.radius)/size);x<=Math.floor((p.x+r.radius)/size);x++)
      for(let z=Math.floor((p.z-r.radius)/size);z<=Math.floor((p.z+r.radius)/size);z++)
        for(const n of cells.get(key(x,z))??[])
          if(n.owner!==r.id && Math.hypot(n.origin.x-p.x,n.origin.z-p.z)<=r.radius+n.radius)near.add(n);
    near.delete(r);
    // The trams that the track keeps this one from, and how near its nose is to them now.
    const nose=m=>r.position(m+r.length/2),trams=new Map();
    if(r.rail && !r.recover)for(const n of near)if(n.rail){
      const gap=trackGap(nose(r.from),n,0);
      if(gap>=COUPLED)trams.set(n,Math.min(TRACKS_APART,gap)-.001);
      // Two that appeared in one place: one of them has to go first.
      else if(r.id<n.id && trackGap(n.position(n.from+n.length/2),r,0)<COUPLED)trams.set(n,-1);
    }
    const neighbours=new Set([...near].filter(n=>!trams.has(n)));
    if(!near.size){r.final=r.to;limits.set(r.id,r.to);continue;}
    initialOf(r);
    // At a replay's first tick a moving service may start inside a parked
    // vehicle. Place that initial sample on the nearest clear point behind it.
    // Subsequent ticks never rewind an already shown vehicle.
    if(r.recover){
      const clear=m=>{
        if(r.offTracks && !r.offTracks(m))return false;
        const parts=r.footprints(m);
        for(const n of neighbours)for(const a of parts)for(const b of initialOf(n)[0])
          if(bodyOverlap(a,b,0)>.001)return false;
        return true;
      };
      if(!clear(r.to))for(let m=r.to-1;m>=Math.max(r.minimum,r.recover==='drive'?r.from:0);m-=1){
        if(!clear(m))continue;
        if(r.recover==='start'){r.from=r.to=r.final=m;r.sweep=[r.footprints(m)];}
        else r.to=m;
        break;
      }
    }
    if(r.to<=r.from){limits.set(r.id,r.from);continue;}
    // Of a tram only its front, on the track: a bus at its side is not in its way either.
    const bodyAt=r.rail && !r.recover ? m=>{
      const a=nose(m-NOSE_M),b=nose(m),length=Math.hypot(b.x-a.x,b.z-a.z);
      if(length<NOSE_M/2)return r.footprints(m);
      return [{x:(a.x+b.x)/2,z:(a.z+b.z)/2,dx:(b.x-a.x)/length,dz:(b.z-a.z)/length,length,width:r.sweep[0][0].width}];
    } : r.footprints;
    const initial=bodyAt===r.footprints ? r.sweep[0] : bodyAt(r.from);
    const depth=(a,b,physical=false)=>{
      let max=0;
      for(const x of a)for(const y of b)max=Math.max(max,physical ?
        bodyOverlap(x.physical??x,y.physical??y,0) : bodyOverlap(x,y,0));
      return max;
    };
    const baseline=new Map([...neighbours].map(n=>[n,depth(initial,initialOf(n)[0])]));
    // A planning buffer may already overlap the next vehicle at rest.
    // Once that overlap reaches the body width the padded depth saturates.
    // Test the unpadded sections too, so no bus can drive through the queue.
    const contacts=new Map();
    for(const [n,d] of baseline)if(d>0)contacts.set(n,depth(initial,initialOf(n)[0],true));
    // Both vehicles follow their own curved path. Interpolating a sampled
    // rectangle's centre and heading can miss a corner between samples.
    // Evaluate the leader's path at the same tick fraction as the follower.
    const poses=new Map();
    const atTime=(n,f)=>{
      if(n.final===n.from)return initialOf(n)[0];
      let cache=poses.get(n);
      if(!cache){cache=new Map();poses.set(n,cache);}
      if(!cache.has(f))cache.set(f,n.footprints(n.from+(n.final-n.from)*f));
      return cache.get(f);
    };
    // A bus on a turn swings out at both ends and may graze one that stands still beside its way. The other one waits
    // for it, and neither would ever go on.
    const passesBy=(metre,n)=>r.turns && n.turns && !r.rail && !n.rail && n.final===n.from &&
      [0,2,4].every(on=>trackGap(nose(metre+on),n,0)>=ALONG_M);
    // Two that have kept each other waiting for some time: one goes on past the other.
    const squeezes=n=>r.id<n.id && r.jam>=JAM_S && n.jam>=JAM_S && Boolean(r.keptBy?.has(n.id) && n.keptBy?.has(r.id));
    const steps=Math.max(4,Math.ceil(2*Math.abs(r.to-r.from)),
      ...[...near].map(n=>Math.ceil(2*Math.abs(n.final-n.from))));
    const meets=(n,f,metre,body)=>{
      const prior=baseline.get(n), other=atTime(n,f), over=depth(body,other);
      if(over<=.001 || over<GRAZE_M && passesBy(metre,n) || squeezes(n))return false;
      return over>Math.max(.001,prior)+.001 || prior>0 && depth(body,other,true)>Math.max(.001,contacts.get(n))+.001;
    };
    const safe=to=>{
      for(let i=1;i<=steps;i++){
        const f=i/steps, metre=r.from+(to-r.from)*f;
        for(const [n,gap] of trams)if(trackGap(nose(metre),n,f)<gap)return null;
        if(!neighbours.size)continue;
        const body=bodyAt(metre);
        for(const n of neighbours)if(meets(n,f,metre,body))return null;
      }
      return true;
    };
    let to=r.to, sweep=safe(to);
    if(!sweep){
      let lo=r.from,hi=r.to;
      for(let i=0;i<8;i++){const mid=(lo+hi)/2;if(safe(mid))lo=mid;else hi=mid;}
      to=lo;sweep=safe(to);
    }
    r.final=to;limits.set(r.id,to);
    // Who keeps it where it is, for squeezes() in the next step.
    r.keeps=null;
    if(!r.rail && r.jam>=JAM_S-1 && to-r.from<.05 && r.to>to+.05){
      const metre=Math.min(r.to,r.from+.5),body=bodyAt(metre);
      r.keeps=new Set([...neighbours].filter(n=>meets(n,1,metre,body)).map(n=>n.id));
    }
  }
  return limits;
}

const rigs=new WeakMap(),blockSize=24,integrationStep=.5,jointLimit=.7,blocksPerPath=8;
const wrap=angle=>Math.atan2(Math.sin(angle),Math.cos(angle));
const eastScale=lat=>111320*Math.cos(lat*Math.PI/180);
const displacement=(a,b)=>[(b[0]-a[0])*eastScale((a[1]+b[1])/2),(b[1]-a[1])*111132];
function move(point,distance,yaw){
  return [point[0]+distance*Math.cos(yaw)/eastScale(point[1]),point[1]+distance*Math.sin(yaw)/111132,yaw];
}

function hitchAt(path,meter,gear){
  const axle=path(meter+gear.rear);
  return {axle,hinge:move(axle,-gear.hitch,axle[2])};
}
function steeringAt(path,meter,base){
  if(!path)return 0;
  const before=path(meter-1),after=path(meter+1);
  const curvature=wrap(after[2]-before[2])/Math.max(.5,Math.hypot(...displacement(before,after)));
  return Math.atan(base*curvature);
}
function trailerStep(tailYaw,prior,next,gear){
  const [dx,dn]=displacement(prior.hinge,next.hinge);
  const first=(dn*Math.cos(tailYaw)-dx*Math.sin(tailYaw))/gear.drawbar;
  const middle=tailYaw+first/2;
  const change=(dn*Math.cos(middle)-dx*Math.sin(middle))/gear.drawbar;
  const proposed=tailYaw+change,bend=wrap(proposed-next.axle[2]);
  // Keep the hinge at the geometry limit even when the map turn is too tight.
  const limited=Math.abs(bend)>jointLimit;
  return {tailYaw:limited?next.axle[2]+Math.sign(bend)*jointLimit:proposed,limited};
}

function trailerBlock(path,spec,gear,base){
  let byModel=rigs.get(path);
  if(!byModel){byModel=new Map();rigs.set(path,byModel);}
  // Catalogue wheel geometry is proportional to the body length.
  const key=spec.length;
  if(!byModel.has(key))byModel.set(key,new Map());
  const blocks=byModel.get(key);
  if(blocks.has(base)){
    const values=blocks.get(base);
    // Keep active vehicles' recent blocks around when revisiting nearby samples.
    blocks.delete(base);blocks.set(base,values);
    return values;
  }
  const warm=base-Math.ceil(gear.drawbar*15), values=[];
  let prior=hitchAt(path,warm,gear),tailYaw=prior.axle[2];
  // The warm-up before `base` only carries tailYaw and the hinge forward: the same arithmetic as hitchAt and
  // trailerStep, on numbers instead of arrays and objects (most of the allocation of a cold start; REPORT.md
  // section 13).
  let hingeLon=prior.hinge[0],hingeLat=prior.hinge[1],m=warm+integrationStep;
  for(;m<base;m+=integrationStep){
    const axle=path(m+gear.rear),axleYaw=axle[2],d=-gear.hitch;
    const lon=axle[0]+d*Math.cos(axleYaw)/eastScale(axle[1]),lat=axle[1]+d*Math.sin(axleYaw)/111132;
    const dx=(lon-hingeLon)*eastScale((hingeLat+lat)/2),dn=(lat-hingeLat)*111132;
    const first=(dn*Math.cos(tailYaw)-dx*Math.sin(tailYaw))/gear.drawbar;
    const middle=tailYaw+first/2;
    const change=(dn*Math.cos(middle)-dx*Math.sin(middle))/gear.drawbar;
    const proposed=tailYaw+change,bend=wrap(proposed-axleYaw);
    tailYaw=Math.abs(bend)>jointLimit?axleYaw+Math.sign(bend)*jointLimit:proposed;
    hingeLon=lon;hingeLat=lat;
  }
  if(m>warm+integrationStep)prior={hinge:[hingeLon,hingeLat]};
  for(;m<=base+blockSize;m+=integrationStep){
    const next=hitchAt(path,m,gear);
    const sample=trailerStep(tailYaw,prior,next,gear);
    tailYaw=sample.tailYaw;
    values.push({...sample,...next});
    prior=next;
  }
  if(blocks.size>=blocksPerPath)blocks.delete(blocks.keys().next().value);
  blocks.set(base,values);
  return values;
}

// A tram goes where its rails go. Its nose, its articulations and its tail are on the track, and each module is straight
// between two of them. As one bend in the middle of 32 m its nose would swing out by metres, into a tram beside it.
const trackSample=.5, trackBlock=64;  // metres between two kept points of a track, and points kept at once
const tracks=new WeakMap();
const onRails=(state,spec)=>spec.bodyStyle==='tram' && Boolean(state.shape || state.xyAt) &&
  !state.transfer && state.turnBend==null;

// The way of a tram as metre -> [lon, lat]. Beyond the ends of its line it goes straight on.
function trackOf(state){
  const {shape,xyAt,roadOffset}=state;
  if(!shape)return xyAt;
  const first=shape[0][2],last=shape.at(-1)[2],offset=state.offset??0;
  const beyond=(at,m)=>{
    if(m>=first && m<=last)return at(m);
    const end=m<first?first:last,inside=m<first?Math.min(last,first+1):Math.max(first,last-1);
    const a=at(end),b=at(inside),f=(m-end)/((end-inside)||1);
    return [a[0]+(a[0]-b[0])*f,a[1]+(a[1]-b[1])*f];
  };
  if(xyAt)return m=>beyond(xyAt,m);
  if(roadOffset)return m=>beyond(at=>pointAlong(shape,at,roadOffset(at)),m);
  let byOffset=tracks.get(shape);
  if(!byOffset)tracks.set(shape,byOffset=new Map());
  let blocks=byOffset.get(offset);
  if(!blocks)byOffset.set(offset,blocks=new Map());
  const kept=m=>{
    const at=(m-first)/trackSample,key=Math.floor(at/trackBlock);
    let block=blocks.get(key);
    if(!block){
      blocks.set(key,block=new Float64Array(2*trackBlock+2));
      for(let i=0;i<=trackBlock;i++){
        const p=pointAlong(shape,Math.min(last,first+(key*trackBlock+i)*trackSample),offset);
        block[2*i]=p[0];block[2*i+1]=p[1];
      }
    }
    // The last piece of a line is shorter.
    const i=2*Math.floor(at-key*trackBlock),start=first+Math.floor(at)*trackSample;
    const f=(m-start)/(Math.min(trackSample,last-start)||1);
    return [block[i]+(block[i+2]-block[i])*f,block[i+1]+(block[i+3]-block[i+1])*f];
  };
  return m=>beyond(kept,m);
}

function railRig(state,spec){
  const {meter}=state,track=trackOf(state),{gap,lengths}=tramModules(spec);
  const [lon,lat]=state.xy,mx=eastScale(lat),mz=111132;
  // Metres east and north of the vehicle's own point. Beside its track (it changes over to another place) all of it is.
  const middle=track(meter),at=m=>{const p=track(m);return [(p[0]-middle[0])*mx,(p[1]-middle[1])*mz];};
  let m=meter+spec.length/2,from=at(m),yaw=state.xy[2];
  const modules=[],bends=[];
  lengths.forEach((own,i)=>{
    const ends=(i>0)+(i<lengths.length-1),length=own+gap/2*ends;
    // The place on the track that is this far from the last one: on a bend a little more along the track.
    let on=m-length,to=at(on);
    for(let turn=0;turn<2;turn++){
      on-=length-Math.hypot(from[0]-to[0],from[1]-to[1]);
      to=at(on);
    }
    const dx=from[0]-to[0],dn=from[1]-to[1];
    // Where the way ends the module keeps the direction of the one before it.
    const next=Math.hypot(dx,dn)>length/2?Math.atan2(dn,dx):yaw;
    if(i)bends.push(wrap(next-yaw));
    yaw=next;
    const tail=[from[0]-length*Math.cos(yaw),from[1]-length*Math.sin(yaw)];
    modules.push({xy:[lon+(from[0]+tail[0])/2/mx,lat+(from[1]+tail[1])/2/mz,yaw],length});
    from=tail;m=on;
  });
  // The model hangs from its front module, whose nose is half the length ahead of the model's own point.
  const front=modules[0],ahead=(spec.length-front.length)/2;
  const gear=runningGear(spec);
  return {meter,xy:move(front.xy,-ahead,front.xy[2]),bend:bends.reduce((a,b)=>a+b,0),bends,modules,ground:state.xy,
    steer:0,wheelbase:gear.base,poweredAxle:front.xy,tailAxle:modules.at(-1).xy,hinge:front.xy,gear};
}
const moduleFootprints=(rig,state,spec,project)=>rig.modules.map(({xy,length})=>{
  const [x,z]=project(xy);
  return {x,z,dx:Math.cos(xy[2]),dz:-Math.sin(xy[2]),length,width:spec.width??2.4,id:state.trip[0],speed:state.speed??0};
});

export function transitRig(state,spec){
  const saved=state.rig;
  if(saved && saved.meter===state.meter)return saved;
  if(onRails(state,spec))return railRig(state,spec);
  const gear=runningGear(spec),meter=state.meter,path=state.xyAt;
  if(!spec.joint || !path){
    const bend=spec.joint?transitRear(state,spec).bend:0,yaw=state.xy[2];
    const poweredAxle=move(state.xy,gear.rear,yaw);
    const hinge=spec.joint?move(poweredAxle,-gear.hitch,yaw):poweredAxle;
    const tailAxle=spec.joint?move(hinge,-gear.drawbar,yaw+bend):poweredAxle;
    return {meter,xy:state.xy,bend,steer:steeringAt(path,meter+gear.rear,gear.base),wheelbase:gear.base,
      poweredAxle,tailAxle,hinge,gear};
  }
  const {axle:poweredAxle,hinge}=hitchAt(path,meter,gear),yaw=poweredAxle[2];
  const base=Math.floor(meter/blockSize)*blockSize,values=trailerBlock(path,spec,gear,base);
  const i=Math.floor((meter-base)/integrationStep),a=values[i];
  const sample=meter===base+i*integrationStep?a:trailerStep(a.tailYaw,a,{axle:poweredAxle,hinge},gear);
  const bend=wrap(sample.tailYaw-yaw);
  return {meter,xy:move(poweredAxle,-gear.rear,yaw),bend,
    steer:steeringAt(path,meter+gear.rear,gear.base),wheelbase:gear.base,poweredAxle,tailAxle:move(hinge,-gear.drawbar,yaw+bend),
    hinge,gear,limited:sample.limited};
}

export function interpolateTransitRig(a,b,f){
  // A tram is put on its track again at the metre shown.
  if(!a || !b || a.modules || b.modules)return undefined;
  const mix=(x,y)=>x+(y-x)*f,from=a.xy,to=b.xy;
  const yaw=from[2]+wrap(to[2]-from[2])*f,bend=mix(a.bend,b.bend),gear=a.gear;
  const xy=[mix(from[0],to[0]),mix(from[1],to[1]),yaw];
  const poweredAxle=move(xy,gear.rear,yaw);
  const hinge=gear.hitch==null?poweredAxle:move(poweredAxle,-gear.hitch,yaw);
  const tailAxle=gear.drawbar==null?poweredAxle:move(hinge,-gear.drawbar,yaw+bend);
  return {...a,xy,bend,steer:mix(a.steer,b.steer),meter:mix(a.meter,b.meter),
    poweredAxle,hinge,tailAxle,limited:a.limited||b.limited};
}

// The tangent at one vertex can point the ends of a long vehicle out of
// a narrow turnaround. Fit each section along its own span of the curve.
// Keep the reference point and physical articulation limit used by the rig.
export function terminalBend(xy, path, metre, length, joint) {
  const half = length/2, pivot = joint ? -.045*length : 0;
  const front = path(metre+half*.85), rear = path(metre-half*.85);
  const bearing = (a,b) => {
    const [east,north] = displacement(a,b);
    return Math.atan2(north,east);
  };
  if (!joint) {
    xy[2] = bearing(rear,front);
    return 0;
  }
  const link = path(metre+pivot);
  const yaw = bearing(link,front), delta = wrap(bearing(rear,link)-yaw);
  const bend = Math.max(-jointLimit,Math.min(jointLimit,delta));
  xy[2] = wrap(yaw+(delta-bend)/2);
  return bend;
}

export function transitRear(state,spec) {
  const meter=state.meter-spec.length*.45,yaw=state.xy[2];
  const xy=pointAlong(state.shape,meter,state.roadOffset?.(meter)??state.offset);
  let rearYaw=xy[2];
  if(spec.joint && state.roadOffset){
    const pivot=-spec.length*.045;
    const dx=(state.xy[0]-xy[0])*111320*Math.cos(state.xy[1]*Math.PI/180)+pivot*Math.cos(yaw);
    const dz=(xy[1]-state.xy[1])*111132-pivot*Math.sin(yaw);
    // The rear axle follows its own section of the lane curve, including a pull-out.
    if(dx*Math.cos(yaw)-dz*Math.sin(yaw)>.2)rearYaw=Math.atan2(-dz,dx);
  }
  const delta=rearYaw-yaw;
  const bend=Math.max(-.7,Math.min(.7,Math.atan2(Math.sin(delta),Math.cos(delta))));
  return {xy,bend:state.turnBend ?? bend};
}

// The part of transitRig that the footprints read (xy and bend), without steering, axles and gear: the stop-line
// scan samples hundreds of thousands of static poses (REPORT.md section 13). Same values as transitRig.
function footprintRig(state,spec){
  const saved=state.rig;
  if(saved && saved.meter===state.meter)return saved;
  const path=state.xyAt;
  if(!spec.joint || !path)return {xy:state.xy,bend:spec.joint?transitRear(state,spec).bend:0};
  const gear=runningGear(spec),meter=state.meter;
  const {axle:poweredAxle,hinge}=hitchAt(path,meter,gear),yaw=poweredAxle[2];
  const base=Math.floor(meter/blockSize)*blockSize,values=trailerBlock(path,spec,gear,base);
  const i=Math.floor((meter-base)/integrationStep),a=values[i];
  const sample=meter===base+i*integrationStep?a:trailerStep(a.tailYaw,a,{axle:poweredAxle,hinge},gear);
  return {xy:move(poweredAxle,-gear.rear,yaw),bend:wrap(sample.tailYaw-yaw)};
}

export function transitStaticFootprints(state,spec,project) {
  if(onRails(state,spec))return moduleFootprints(railRig(state,spec),state,spec,project);
  const rig=footprintRig(state,spec);
  const [x,z]=project(rig.xy), yaw=rig.xy[2], length=spec.length, width=spec.width??2.55;
  return bodyFootprints({x,z,yaw,length,width,id:state.trip[0],speed:state.speed,
    joint:spec.joint,bend:rig.bend});
}

export function transitFootprints(state,spec,project) {
  const rig=transitRig(state,spec);
  if(rig.modules)return moduleFootprints(rig,state,spec,project);
  const [x,z]=project(rig.xy), yaw=rig.xy[2], length=spec.length, width=spec.width??2.55;
  return bodyFootprints({x,z,yaw,length,width,id:state.trip[0],speed:state.speed,
    joint:spec.joint,bend:rig.bend});
}

export function bodyFootprints({x,z,yaw,length,width,id,speed=0,joint=false,bend=0}){
  const dx=Math.cos(yaw), dz=-Math.sin(yaw);
  if(!joint)return [{x,z,dx,dz,length,width,id,speed}];
  // Match vehicleTemplate's hinge placement. Splitting at the hinge covers the bellows.
  const pivot=-length*.045, front=length/2-pivot, rear=length/2+pivot;
  const rearYaw=yaw+bend;
  const rearDx=Math.cos(rearYaw), rearDz=-Math.sin(rearYaw);
  return [
    {x:x+dx*(pivot+front/2),z:z+dz*(pivot+front/2),dx,dz,length:front,width,id,speed},
    {x:x+dx*pivot-rearDx*rear/2,z:z+dz*pivot-rearDz*rear/2,
      dx:rearDx,dz:rearDz,length:rear,width,id,speed},
  ];
}

function clip(points,axis,bound,side){
  if(!points.length)return points;
  const result=[];
  let previous=points.at(-1), before=(previous[axis]-bound)*side;
  for(const point of points){
    const after=(point[axis]-bound)*side;
    if((after>=0)!==(before>=0)){
      const ratio=before/(before-after);
      result.push(previous.map((v,i)=>v+(point[i]-v)*ratio));
    }
    if(after>=0)result.push(point);
    previous=point;before=after;
  }
  return result;
}

// Return the occupied metres along a lane part, accounting for the approaching car's width.
export function laneFootprintInterval(part,offset,halfWidth,body){
  const length=part.length??part.len, x=part.x-part.dz*offset,z=part.z+part.dx*offset;
  const rx=body.x-x,rz=body.z-z,forward=body.length/2,side=body.width/2;
  const m=rx*part.dx+rz*part.dz,d=rz*part.dx-rx*part.dz;
  const u=body.dx*part.dx+body.dz*part.dz,v=body.dz*part.dx-body.dx*part.dz;
  const extentM=Math.abs(u)*forward+Math.abs(v)*side;
  const extentD=Math.abs(v)*forward+Math.abs(u)*side;
  if(m+extentM<0 || m-extentM>length || Math.abs(d)>extentD+halfWidth)return null;
  let points=[[forward,side],[forward,-side],[-forward,-side],[-forward,side]]
    .map(([a,b])=>[m+a*u-b*v,d+a*v+b*u]);
  for(const [axis,bound,sign] of [[0,0,1],[0,length,-1],[1,-halfWidth,1],[1,halfWidth,-1]])
    points=clip(points,axis,bound,sign);
  if(!points.length)return null;
  return [Math.min(...points.map(([along])=>along)),Math.max(...points.map(([along])=>along))];
}
