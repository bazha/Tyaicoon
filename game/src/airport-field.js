// SPDX-License-Identifier: GPL-3.0-or-later
// Where an airfield is on the ground, and the camera views of its events. Pure functions over the airfield network.
function runwayDistance(runway,x,z) {
  const [[a,b],[c,d]]=runway.ends.map(end=>end.threshold);
  const dx=c-a,dz=d-b;
  const t=Math.max(0,Math.min(1,((x-a)*dx+(z-b)*dz)/(dx*dx+dz*dz)));
  return Math.hypot(x-a-dx*t,z-b-dz*t);
}
export const fieldDistance=(field,x,z)=>field.runways.reduce((d,r)=>Math.min(d,runwayDistance(r,x,z)),Infinity);

export function onField(field,x,z) {
  // Keep the hit area close to mapped runways and parking, even for an
  // aerodrome whose reference point is in a grassy infield.
  if(field.terminal && Math.hypot(field.terminal[0]-x,field.terminal[1]-z)<110) return true;
  if(field.stands?.some(s=>Math.hypot(s.stop[0]-x,s.stop[1]-z)<95)) return true;
  return field.runways.some(r=>runwayDistance(r,x,z)<Math.max(55,r.width_m));
}

// An airport is in view while the camera is within 4.5 km of a runway and below 4 km, and some of the runway or the apron
// is on the screen. `margin` keeps a shown line from flickering at the edge.
export const VIEW_M=4500, VIEW_HEIGHT_M=4000;
// Returns how far the middle of the view is from the runway, or null.
export function airportInView(field,camera,target,point,shown=false) {
  const margin=shown?1.1:1, {x,y,z}=camera.position;
  if(y>VIEW_HEIGHT_M*margin) return null;
  if(!(fieldDistance(field,x,z)<VIEW_M*margin)) return null;
  const distance=fieldDistance(field,target.x,target.z);
  const visible=(px,pz)=>{
    point.set(px,0,pz).project(camera);
    return point.z<1 && Math.abs(point.x)<margin && Math.abs(point.y)<margin;
  };
  for(const r of field.runways) {
    const [[a,b],[c,d]]=r.ends.map(end=>end.threshold);
    for(let i=0;i<=12;i++) if(visible(a+(c-a)*i/12,b+(d-b)*i/12)) return distance;
  }
  return field.stands?.some(s=>visible(s.stop[0],s.stop[1])) ? distance : null;
}

// A building of the airfield: one that stands at the apron or beside the runway, by the press or by its outline ([x, z] points),
// or a mapped terminal within reach of the apron. No name is read: a name can be in any language.
export const TERMINAL_M=400;
export function ofField(field,x,z,{outline=[],terminal=false}={}) {
  if(onField(field,x,z) || outline.some(p=>onField(field,p[0],p[1]))) return true;
  return terminal && Boolean(field.stands?.some(s=>Math.hypot(s.stop[0]-x,s.stop[1]-z)<TERMINAL_M));
}

const turned=(heading,by)=>{ const h=heading*Math.PI/180+by; return Math.atan2(Math.sin(h),-Math.cos(h)); };
// The camera behind something that moves along `heading`, a little to its side: it and what lies ahead of it are in view.
export const behind=heading=>turned(heading,Math.PI-.4);

// Poses for controls.flyTo: the camera stands `polar` from the vertical at `azimuth` from the target (south is 0).
export function eventView(m,field,elevation=null) {
  const {end}=m, h=end.heading_deg*Math.PI/180, dx=Math.sin(h), dz=-Math.cos(h);
  const at=(x,z)=>({x,y:elevation?.(x,z) ?? end.elevation_m ?? 0,z});
  const [x,z]=end.threshold, displaced=end.displaced_m??0;
  // A landing is watched from beside the runway past the touchdown zone, looking up the approach path. The angle stays small:
  // a phone held upright sees only about 12 degrees to either side.
  if(m.direction==='arrival') return {target:at(x+dx*(displaced+120),z+dz*(displaced+120)),distance:320,azimuth:turned(end.heading_deg,.15),polar:1.47};
  // A take-off from behind the holding point, looking down the runway.
  const hold=field.nodes?.[m.hold?.node] ?? [x,z];
  const mid=[(hold[0]+x)/2+dx*60,(hold[1]+z)/2+dz*60];
  return {target:at(...mid),distance:260,azimuth:turned(end.heading_deg,Math.PI-.2),polar:1.3};
}
