// SPDX-License-Identifier: GPL-3.0-or-later
import {stationState, stationTrack} from './rail-service.js';

const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const wrap = a => Math.atan2(Math.sin(a), Math.cos(a));

// Distances follow the projected track, including its bends. Extrapolate at the ends
// so the entire consist remains on the same heading at terminal stops.
export function journeyPath(track, model) {
  const points = track.map(p => model.project(p)), edges = [], marks = [0];
  let length = 0;
  for (let i = 1; i < points.length; i++) {
    const [x,z] = points[i-1], [ex,ez] = points[i];
    const d = Math.hypot(ex-x, ez-z);
    if (d > .001) {
      edges.push({x,z,dx:(ex-x)/d,dz:(ez-z)/d,start:length,end:length+d});
      length += d;
    }
    marks.push(length);
  }
  if (!edges.length) throw Error('Journey needs a track with positive length');
  function pose(distance) {
    const e = edges.find(e => distance <= e.end) ?? edges.at(-1);
    const x = e.x + e.dx * (distance-e.start), z = e.z + e.dz * (distance-e.start);
    return {x,z,y:model.elevation(x,z)+.34,yaw:Math.atan2(e.dx,e.dz)};
  }
  return {pose, marks, length, edges};
}

// Integrate acceleration, cruise and braking. Fit the peak speed to the
// scheduled interval; an infeasible interval uses the minimum physical duration.
export function journeyMotion(distance, duration, elapsed, passingStart = false, passingEnd = false) {
  const a = passingStart ? Infinity : .55, b = passingEnd ? Infinity : .75, vmax = 33.3;
  if (distance <= 0) return 0;
  if (passingStart && passingEnd) return distance * clamp(elapsed / duration, 0, 1);
  const k = .5 / a + .5 / b;
  const peak = Math.min(vmax, Math.sqrt(distance / k));
  const minimum = distance / peak + k * peak;
  const total = Math.max(duration, minimum);
  const v = 2 * distance / (total + Math.sqrt(Math.max(0, total*total-4*k*distance)));
  const t = clamp(elapsed / Math.max(duration, .001), 0, 1) * total, up = v/a, down = v/b;
  if (t < up) return .5*a*t*t;
  if (t > total-down) return distance - .5*b*(total-t)**2;
  return clamp(v*(t-.5*up), 0, distance);
}

export function prepareJourneys(journeys, stations, model, repeatDaily = false) {
  const paths = new Map();
  const byId = new Map(stations.map(s => [s.profile.id,s]));
  return journeys.flatMap(input => {
    if (!paths.has(input.track)) paths.set(input.track,journeyPath(input.track,model));
    const path = paths.get(input.track);
    const stops = input.stops.map(stop => {
      const station = byId.get(stop.station);
      const call = station?.calls.find(c => String(c.number) === String(input.number) && station.profile.date === input.date);
      if (!call || !Number.isInteger(stop.at) || path.marks[stop.at] === undefined) return null;
      const at = path.marks[stop.at], yaw = path.pose(at).yaw;
      const side = (station.profile.side === -1 ? -1 : 1) *
        (Math.cos(wrap(yaw - station.centre.yaw)) < 0 ? -1 : 1);
      return {station,call,at,side};
    });
    if (stops.length < 2 || stops.some((s,i) => !s || (i && (s.at <= stops[i-1].at || s.call.arrival < stops[i-1].call.departure)))) return [];
    return [{number:String(input.number),date:input.date,repeatDaily:repeatDaily === true,line:input.line,consist:input.consist,path,stops}];
  });
}

export function journeyState(journey, time) {
  const {stops,path} = journey;
  if (time < stops[0].call.arrival || time > stops.at(-1).call.departure) return null;
  let index = 0;
  while (index < stops.length-1 && time > stops[index].call.departure) {
    const a = stops[index], b = stops[index+1];
    if (time < b.call.arrival) {
      const distance = a.at + journeyMotion(b.at-a.at, b.call.arrival-a.call.departure, time-a.call.departure, a.call.pass, b.call.pass);
      return {number:journey.number,date:journey.date,distance,total:path.length,phase:'En route',...path.pose(distance),stop:null,doorOpen:0};
    }
    index++;
  }
  const stop = stops[index];
  if (stop.call.pass) return {number:journey.number,date:journey.date,distance:stop.at,total:path.length,
    phase:'Passing',...path.pose(stop.at),stop:null,doorOpen:0};
  const local = stationState([stop.call], time, true, stop.station.profile);
  return {number:journey.number,date:journey.date,distance:stop.at,total:path.length,
    phase:local?.phase ?? 'At platform',...path.pose(stop.at),stop,doorOpen:local?.doorOpen ?? 0};
}

// Look across the consist from the boarding side. Sample a longer chord than
// the wheelbase so closely spaced switch nodes do not jerk the camera around.
export function rideCamera(trip, state, portrait, reducedMotion) {
  const d = state.distance;
  const from = trip.path.pose(d - 55), to = trip.path.pose(d + 55);
  const yaw = Math.atan2(to.x-from.x, to.z-from.z);
  const nearest = Math.min(...trip.stops.map(stop => Math.abs(stop.at-d)));
  const t = clamp(nearest / 150, 0, 1);
  const open = t*t*(3-2*t);
  const regional = trip.consist?.style === 'regional';
  const long = trip.consist?.cars === 3;
  const distance = (portrait ? (long ? 184 : regional ? 128 : 72) : (long ? 65 : regional ? 45 : 31)) + 7 * open;
  return {target:{x:state.x,y:state.y+1.6,z:state.z},distance,
    ...(!reducedMotion && {azimuth:yaw + trip.stops[0].side * (2.12 + .25*open), polar:1.16 - .43*open})};
}

// Generate one shared centreline per used platform alignment. The renderer and
// the train consume the very same vertices, including the modeled turnouts.
export function expandRailNetwork(network, profiles, model) {
  if (!network?.journeys?.length) return {tracks:[], journeys:[]};
  const variants = new Map(), platforms = new Map();
  for (const profile of profiles) {
    if (!profile.tracks?.length) continue;
    const track = stationTrack(profile, model);
    const calls = new Map(profile.calls.map(call => [call.number,call.trackIndex ?? 0]));
    platforms.set(profile.id,{track,profile,calls});
  }
  function alignment(trip) {
    const running = trip.runningOffset ?? 0;
    const offsets = [];
    for (const stop of trip.stops) {
      const station = platforms.get(stop.station);
      if (!station) continue;
      const offset = station.profile.tracks[station.calls.get(trip.number)];
      if (offset || running) offsets.push({station,offset,index:trip.reverse ? trip.end-stop.at : trip.start+stop.at});
    }
    // Express and stopping trains must share exactly one alignment through
    // unserved platforms on the same line.
    if (running) for (const station of platforms.values()) {
      if (!station.profile.tracks.includes(running) || offsets.some(o => o.station === station)) continue;
      const [x,y] = station.profile.stop;
      const index = network.tracks[trip.line].findIndex(p => p[0] === x && p[1] === y);
      if (index >= 0) offsets.push({station,offset:running,index});
    }
    offsets.sort((a,b) => a.index-b.index);
    const key = JSON.stringify([trip.line,running,offsets.map(s => [s.index,s.offset])]);
    if (variants.has(key)) return variants.get(key);
    const line = network.tracks[trip.line], indices = [], points = [];
    const marks = journeyPath(line,model).marks;
    const projected = line.map(p => model.project(p));
    const normals = projected.map((_,i) => {
      const a = projected[Math.max(0,i-1)], b = projected[Math.min(projected.length-1,i+1)];
      const dx = b[0]-a[0], dz = b[1]-a[1], length = Math.hypot(dx,dz) || 1;
      return [dz/length, -dx/length];
    });
    // Shift both tracks together through measured crossing nodes. The
    // transitions are modeled and taper out before the next station.
    const anchors=[];
    for (const site of network.crossings ?? []) {
      if (site.line!==trip.line) continue;
      const anchor=site.alignments?.find(a=>a.runningOffset===running);
      if (!anchor) continue;
      const index=line.findIndex(p=>p[0]===site.point[0] && p[1]===site.point[1]);
      const [x,z]=model.project(anchor.point);
      const shift=[x-projected[index][0],z-projected[index][1]];
      anchors.push({mark:marks[index],shift});
    }
    // The running offset is relative to the line's fixed order. Platform
    // offsets are always relative to the station's own orientation.
    function sample(p, normal, d) {
      const dx = normal[0]*running, dz = normal[1]*running;
      for (const {station,offset,index} of offsets) {
        const delta = Math.abs(d - marks[index]);
        const length = Math.max(240,Math.abs(offset)*9);
        if (delta >= length + 65) continue;
        const t = clamp((delta-65)/length,0,1);
        const yaw = station.track.pose(0).yaw;
        const blend = 1 - t*t*(3-2*t);
        return model.unproject(p[0]+dx+(offset*Math.cos(yaw)-dx)*blend,
          p[1]+dz+(-offset*Math.sin(yaw)-dz)*blend);
      }
      for (const {mark,shift} of anchors) {
        const delta=Math.abs(d-mark);
        if (delta>=300) continue;
        const t=clamp((delta-35)/265,0,1), blend=1-t*t*(3-2*t);
        return model.unproject(p[0]+dx+(shift[0]-dx)*blend,p[1]+dz+(shift[1]-dz)*blend);
      }
      return running ? model.unproject(p[0]+dx,p[1]+dz) : null;
    }
    for (let i=0; i<line.length; i++) {
      const p = projected[i];
      if (i && (offsets.some(o => marks[i] > marks[o.index]-650 && marks[i-1] < marks[o.index]+650) ||
                anchors.some(a => marks[i] > a.mark-300 && marks[i-1] < a.mark+300))) {
        const steps = Math.ceil((marks[i]-marks[i-1])/12);
        for (let k=1; k<steps; k++) {
          const t = k/steps;
          const interpolate = values => values[i].map((v,j) => values[i-1][j]*(1-t)+v*t);
          const extra = sample(interpolate(projected),interpolate(normals),marks[i-1]+t*(marks[i]-marks[i-1]));
          if (extra) points.push(extra);
        }
      }
      indices.push(points.length);
      points.push(sample(p,normals[i],marks[i]) ?? line[i]);
    }
    const value = {indices,points,sections:new Map()};
    variants.set(key,value);
    return value;
  }
  const journeys = network.journeys.map(trip => {
    const {indices,points,sections} = alignment(trip);
    const key = [trip.start,trip.end,trip.reverse].join('/');
    if (!sections.has(key)) {
      const section = points.slice(indices[trip.start],indices[trip.end]+1);
      sections.set(key,trip.reverse ? section.reverse() : section);
    }
    const start = trip.reverse ? trip.end : trip.start;
    const stops = trip.stops.map(stop => ({...stop,at:Math.abs(indices[start+(trip.reverse ? -1 : 1)*stop.at]-indices[start])}));
    return {...trip,stops,track:sections.get(key)};
  });
  return {journeys,tracks:[...variants.values()].map(v => v.points)};
}

// Mapped rail bridges may have a separate atlas deck above the ground.
// Apply one grade to rails, bogies and train cameras, including smooth approaches.
export function railGrade(model, decks) {
  if (!decks?.length) return model;
  const spans=decks.map(({ends,lift})=>{
    const [[x,z],[u,v]]=ends.map(point=>model.project(point));
    const length=Math.hypot(u-x,v-z);
    return {x,z,u,v,length,lift,dx:(u-x)/length,dz:(v-z)/length};
  });
  return {project:model.project,unproject:model.unproject,elevation(x,z) {
    const ground=model.elevation(x,z);
    for (const s of spans) {
      const along=(x-s.x)*s.dx+(z-s.z)*s.dz;
      if (along < -50 || along > s.length+50 || Math.abs((x-s.x)*s.dz-(z-s.z)*s.dx)>14) continue;
      const weight=1-Math.max(0,-along,along-s.length)/50;
      const a=model.elevation(s.x,s.z), b=model.elevation(s.u,s.v);
      const grade=a+(b-a)*clamp(along/s.length,0,1);
      return ground+(Math.max(0,grade-ground)+s.lift)*weight*weight*(3-2*weight);
    }
    return ground;
  }};
}
