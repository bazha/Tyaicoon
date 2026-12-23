// SPDX-License-Identifier: GPL-3.0-or-later
// Road approaches to mapped level crossings. Coordinates and distances are in model metres.
// Only paths aligned with the crossing road can be stopped.
export function crossingApproaches(lane,crossings){
  const gates=[];
  for(const c of crossings){
    if(!Number.isFinite(c.stop) || c.stop<=0)continue;
    const margin=c.stop+12;
    if(c.x+margin<lane.x0 || c.x-margin>lane.x1 || c.z+margin<lane.z0 || c.z-margin>lane.z1)continue;
    let best=null, nearest=Infinity;
    for(const p of lane.parts){
      if(p.levelEligible===false)continue;
      const along=p.dx*c.dx+p.dz*c.dz;
      if(Math.abs(along)<.75)continue;
      // Project the crossing centre onto the centreline, including the lane offset.
      const x=p.x-p.dz*p.offset,z=p.z+p.dx*p.offset;
      if(c.roadPoint){
        const alongPoint=(c.roadPoint[0]-x)*p.dx+(c.roadPoint[1]-z)*p.dz;
        const nearestPoint=Math.max(0,Math.min(p.len,alongPoint));
        if(Math.hypot(x+p.dx*nearestPoint-c.roadPoint[0],z+p.dz*nearestPoint-c.roadPoint[1])>
          Math.max(4,(c.width||7)/2+2))continue;
      }
      const d=(c.x-x)*p.dx+(c.z-z)*p.dz;
      const at=p.start+d, extent=c.stop/Math.abs(along);
      // A crossing can lie just beyond a streamed path endpoint while its
      // approach stop line is still on this path.
      if(d<0 && (p.start!==0 || at+extent<0) ||
         d>p.len && (p!==lane.parts.at(-1) || at-extent>p.start+p.len))continue;
      const lateral=Math.hypot(x+p.dx*d-c.x,z+p.dz*d-c.z);
      if(lateral>Math.max(4,(c.width||16)/2+2) || lateral>=nearest)continue;
      nearest=lateral;
      best={id:c.id,centre:p.start+d,extent:c.stop/Math.abs(along)};
    }
    if(best)gates.push({id:best.id,stop:best.centre-best.extent,exit:best.centre+best.extent});
  }
  return gates.sort((a,b)=>a.stop-b.stop);
}

// Stop the front bumper at the line. Cars already inside when the gate closes
// continue out. Previous positions preserve queue order through a closure.
export function crossingLimit(gates,closed,m,speed,length,lastM){
  if(!gates || !closed?.size)return {m,speed};
  for(const gate of gates){
    if(!closed.has(gate.id))continue;
    const line=gate.stop-length/2;
    if(lastM!=null && lastM>line+.05)continue;
    if(lastM==null && m>gate.exit+length/2)continue;
    if(m>line)m=line;
    const distance=Math.max(0,line-m);
    speed=Math.min(speed,Math.sqrt(2*2.2*distance));
  }
  return {m,speed};
}

// Where detailed street tiles do not cover both approaches, use the mapped
// road geometry as a short estimated-flow path. Both directions use the same
// vehicle simulation as the surrounding streets.
// Clip the mapped road by distance along its centreline, retaining the exact
// road vertices. The two directions share the centre between the running tracks.
export function crossingRoad(c,project){
  const points=c.road.map(p=>project(p));
  if(points.length<2)return null;
  const target=[c.x,c.z];
  let best=Infinity,at=0,total=0;
  const chain=[0];
  for(let i=1;i<points.length;i++){
    const [x,z]=points[i-1],[ex,ez]=points[i],dx=ex-x,dz=ez-z,len=Math.hypot(dx,dz);
    const t=len ? Math.max(0,Math.min(1,((target[0]-x)*dx+(target[1]-z)*dz)/(len*len))) : 0;
    const d=(x+t*dx-target[0])**2+(z+t*dz-target[1])**2;
    if(d<best){best=d;at=total+t*len;}
    total+=len;chain.push(total);
  }
  if(total<.1)return null;
  const lo=Math.max(0,at-100),hi=Math.min(total,at+100);
  function pointAt(d){
    for(let i=1;i<chain.length;i++)if(chain[i]>=d && chain[i]>chain[i-1]){
      const t=(d-chain[i-1])/(chain[i]-chain[i-1]),a=points[i-1],b=points[i];
      return [a[0]+t*(b[0]-a[0]),a[1]+t*(b[1]-a[1])];
    }
    return points.at(-1);
  }
  const clipped=[pointAt(lo)];
  for(let i=1;i<points.length-1;i++)if(chain[i]>lo && chain[i]<hi)clipped.push(points[i]);
  clipped.push(pointAt(hi));
  return {points:clipped,centre:at-lo,length:hi-lo};
}

function fallbackPaths(c,road){
  const result=[];
  for(const reverse of [false,true]){
    const line=reverse?[...road.points].reverse():road.points;
    const parts=[];
    let length=0,x0=Infinity,z0=Infinity,x1=-Infinity,z1=-Infinity;
    for(let i=1;i<line.length;i++){
      const [x,z]=line[i-1], [ex,ez]=line[i], len=Math.hypot(ex-x,ez-z);
      if(len<.1)continue;
      parts.push({x,z,dx:(ex-x)/len,dz:(ez-z)/len,len,start:length,
        offset:Math.min(2,Math.max(1.2,(c.width||7)/4)),deck:null});
      length+=len;x0=Math.min(x0,x,ex);x1=Math.max(x1,x,ex);z0=Math.min(z0,z,ez);z1=Math.max(z1,z,ez);
    }
    if(!parts.length)continue;
    const centre=reverse?road.length-road.centre:road.centre;
    const key='rail-road/'+c.id+'/'+Number(reverse);
    result.push({key,parts,length,x0,z0,x1,z1,maxOffset:2,stopLines:[],speed:11.1,load:1,demand:1,
      phase:reverse?7:17,density:{spacing:23,hourly:Array(24).fill(35)},merge:null,hosts:false,
      levelGates:[{id:c.id,stop:centre-c.stop,exit:centre+c.stop}]});
  }
  return result;
}

// Suppress native cars only on the short replacement corridor, so a partially
// loaded street cannot draw a second stream on top of the fallback.
function roadCorridor(c,road){
  const points=road.points,r=Math.max(4,(c.width||7)/2+2);
  const x0=Math.min(...points.map(p=>p[0]))-r,x1=Math.max(...points.map(p=>p[0]))+r;
  const z0=Math.min(...points.map(p=>p[1]))-r,z1=Math.max(...points.map(p=>p[1]))+r;
  return (x,z)=>{
    if(x<x0 || x>x1 || z<z0 || z>z1)return false;
    for(let i=1;i<points.length;i++){
      const [ax,az]=points[i-1],[bx,bz]=points[i],dx=bx-ax,dz=bz-az,d2=dx*dx+dz*dz;
      if(!d2)continue;
      const t=Math.max(0,Math.min(1,((x-ax)*dx+(z-az)*dz)/d2));
      if((x-ax-t*dx)**2+(z-az-t*dz)**2<=r*r)return true;
    }
    return false;
  };
}

export function levelTrafficRoutes(project){
  let previous=null,signature='',combined=[],corridors=[];
  return (paths,crossings)=>{
    if(!crossings.length)return {paths,nativeVisible:null,closed:null};
    // Geometry is immutable for the lifetime of this scene.
    const next=JSON.stringify(crossings.map(c=>c.id));
    if(previous!==paths || signature!==next){
      previous=paths;signature=next;corridors=[];combined=paths;
      const mapped=crossings.map(c=>c.point ? {...c,roadPoint:project(c.point)} : c);
      for(const lane of paths)lane.levelGates=crossingApproaches(lane,mapped);
      for(const c of crossings){
        if(!Array.isArray(c.road) || c.road.length<2)continue;
        let forward=false,backward=false;
        for(const lane of paths)for(const gate of lane.levelGates??[]){
          if(gate.id!==c.id || gate.stop<15 || gate.exit>lane.length-15)continue;
          const part=lane.parts.find(p=>p.start<=gate.stop+c.stop && p.start+p.len>=gate.stop+c.stop);
          if(!part)continue;
          if(part.dx*c.dx+part.dz*c.dz>0)forward=true;else backward=true;
        }
        if(forward && backward)continue;
        const road=crossingRoad(c,project);
        if(!road)continue;
        const extra=fallbackPaths(c,road);
        if(!extra.length)continue;
        if(combined===paths)combined=[...paths];
        corridors.push(roadCorridor(c,road));
        combined.push(...extra);
      }
    }
    const nativeVisible=corridors.length ? (x,z)=>!corridors.some(contains=>contains(x,z)) : null;
    return {paths:combined,nativeVisible,closed:new Set(crossings.filter(c=>c.closed).map(c=>c.id))};
  };
}
