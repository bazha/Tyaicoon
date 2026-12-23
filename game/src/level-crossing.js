// SPDX-License-Identifier: GPL-3.0-or-later
import {serviceMatches} from './rail-service.js';
import {journeyMotion} from './rail-journey.js';

// Solve against the same directed path as the renderer, including running offsets.
// Only the explicit at-grade site can trigger a hold. Bridges never enter this list.
function intersection(path, x, z, dx, dz) {
  let nearest;
  for (const e of path.edges) {
    const det = e.dx*dz - e.dz*dx;
    if (Math.abs(det) < .2) continue;
    const t = ((x-e.x)*dz - (z-e.z)*dx)/det;
    if (t < -.001 || t > e.end-e.start+.001) continue;
    const along = (e.x+e.dx*t-x)*dx + (e.z+e.dz*t-z)*dz;
    if (Math.abs(along) <= 24 && (!nearest || Math.abs(along)<Math.abs(nearest.along)))
      nearest = {at:e.start+t, along, dx:e.dx, dz:e.dz, sine:Math.abs(det)};
  }
  return nearest;
}

// The inverse of the accelerated train clock. A dwell across the site remains
// reserved from the first arrival until the last axle has left on departure.
function timeAt(stops, at, leaving) {
  if (at < stops[0].at) return stops[0].call.arrival;
  for (let i=1; i<stops.length; i++) {
    const a=stops[i-1], b=stops[i];
    if (at > b.at || (leaving && at === b.at)) continue;
    const duration=b.call.arrival-a.call.departure;
    let lo=0, hi=duration;
    for (let j=0; j<25; j++) {
      const mid=(lo+hi)/2;
      if (journeyMotion(b.at-a.at,duration,mid,a.call.pass,b.call.pass) < at-a.at) lo=mid;
      else hi=mid;
    }
    return a.call.departure+hi;
  }
  return stops.at(-1).call.departure;
}

export function prepareCrossing(profile, trips, model) {
  const [x,z]=model.project(profile.point);
  const i=profile.road.findIndex(([lon,lat]) => lon===profile.point[0] && lat===profile.point[1]);
  const [ax,az]=model.project(profile.road[i-1]), [bx,bz]=model.project(profile.road[i+1]);
  const length=Math.hypot(bx-ax,bz-az), dx=(bx-ax)/length, dz=(bz-az)/length;
  const paths=new Map(), dates=new Map();
  let min=0, max=0;
  for (const trip of trips) {
    if (trip.line!==profile.line) continue;
    if (!paths.has(trip.path)) paths.set(trip.path,intersection(trip.path,x,z,dx,dz));
    const hit=paths.get(trip.path);
    if (!hit) continue;
    min=Math.min(min,hit.along);
    max=Math.max(max,hit.along);
    const stock=trip.consist;
    const half=(stock?.length_m ?? 20*(stock?.cars ?? 2))/2;
    const clearance=half+(profile.width/2+2)/hit.sine;
    const firstAt=timeAt(trip.stops,hit.at-clearance,false);
    const lastAt=timeAt(trip.stops,hit.at+clearance,true);
    const key = JSON.stringify([trip.date, trip.repeatDaily === true]);
    if (!dates.has(key)) dates.set(key,[]);
    dates.get(key).push({date:trip.date,repeatDaily:trip.repeatDaily === true,start:firstAt-24,end:lastAt+8,firstAt,lastAt,numbers:[trip.number]});
  }
  const events=[];
  for (const day of dates.values()) {
    day.sort((a,b)=>a.start-b.start);
    for (const event of day) {
      const prev=events.at(-1);
      if (prev?.date===event.date && prev.repeatDaily===event.repeatDaily && prev.end+8>=event.start) {
        prev.end=Math.max(prev.end,event.end);
        prev.lastAt=Math.max(prev.lastAt,event.lastAt);
        prev.numbers.push(...event.numbers);
      } else events.push(event);
    }
  }
  events.sort((a,b)=>a.start-b.start);
  const middle=(min+max)/2;
  const rails=[];
  for (const hit of paths.values()) {
    if (hit && !rails.some(r=>Math.abs(r.along+middle-hit.along)<.5))
      rails.push({along:hit.along-middle,dx:hit.dx,dz:hit.dz});
  }
  return {...profile,rails,x:x+middle*dx,z:z+middle*dz,dx,dz,stop:10+(max-min)/2,trackSpan:max-min+3.6,events};
}

export function crossingState(site,date,time) {
  const day=site.events.filter(e=>serviceMatches(date,e.date,e.repeatDaily));
  const next=day.find(e=>e.end>time);
  const closed=Boolean(next && next.start<=time);
  const t=closed ? Math.max(0,Math.min(1,(time-next.start-4)/6,(next.end-time)/5)) : 0;
  return {time,closed,warning:closed,arm:t*t*(3-2*t),next,windows:day.map(e=>[e.start,e.end])};
}
