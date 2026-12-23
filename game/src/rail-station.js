// SPDX-License-Identifier: GPL-3.0-or-later
import {stationState, stationTrack, platformTrack, timetable, serviceMatches} from './rail-service.js';
import {prepareJourneys, journeyState, rideCamera} from './rail-journey.js';
export {createLevelCrossings} from './level-layer.js';
export {expandRailNetwork, railGrade} from './rail-journey.js';
import {createRailDmu} from './rail-dmu.js';
import {createRailTrain} from './rail-train.js';
import {createRailPeople} from './rail-people.js';
import {createRailPlatform} from './rail-platform.js';
import {createRailDemos} from './rail-demo.js';
import {nextTrain} from './next-event-rail.js';
import './rail-station.css';

function hhmm(t) {
  return [Math.floor(t / 3600), Math.floor(t / 60) % 60].map(n => String(n).padStart(2, '0')).join(':');
}

const publishedArrival = call => call.kind === 'terminal' || (!call.kind && call.estimatedDeparture);
const publishedTime = call => publishedArrival(call) ? call.arrival : call.departure;
const visibleCalls = station => station.calls.filter(c => !c.pass).sort((a,b) => publishedTime(a) - publishedTime(b));

function board(watch, focus, follow, rideJourney, findJourney, demos, playDemo) {
  const panel = document.createElement('section');
  panel.className = 'rail-board';
  panel.setAttribute('aria-label', 'Railway station');
  panel.innerHTML = `<button type="button" class="rail-toggle" aria-expanded="false">
    <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
      <rect x="5" y="3" width="14" height="15" rx="4"/><path d="M5 11h14M12 3v8M9 18l-3 4m9-4 3 4M8 14.5h2m4 0h2"/>
    </svg><strong></strong><span></span></button>
    <div class="rail-sheet" hidden><div class="rail-date"></div>
    <input class="rail-search" type="search" aria-label="Filter trains" placeholder="Train, time or destination" autocomplete="off">
    <div class="rail-list"></div><div class="rail-empty" hidden>No matching trains</div>
    <button class="rail-follow" type="button" hidden>Follow train</button>
    <button class="rail-focus" type="button">View platform</button>
    <small class="rail-source"></small></div>`;
  const button = panel.querySelector('.rail-toggle'), sheet = panel.querySelector('.rail-sheet');
  const list = panel.querySelector('.rail-list'), label = button.querySelector('span');
  const ride = panel.querySelector('.rail-follow');
  ride.onclick = () => { expand(false); follow(); };
  const search = panel.querySelector('.rail-search'), empty = panel.querySelector('.rail-empty');
  const fold = value => value.normalize('NFD').replace(/\p{M}/gu,'').toLowerCase();
  search.oninput = () => {
    const query = fold(search.value.trim());
    let found = 0;
    for (const row of list.children) {
      row.hidden = !row.dataset.search.includes(query);
      if (!row.hidden) found++;
    }
    empty.hidden = found !== 0;
    list.scrollTop = 0;
  };
  search.onkeydown = event => {
    if (event.key !== 'Escape') event.stopPropagation();
  };
  let previous, active, calls = [];
  function expand(on) {
    button.setAttribute('aria-expanded', String(on));
    sheet.hidden = !on;
    if (on && !search.value) {
      const row = list.querySelector('.is-current');
      list.scrollTop = row ? Math.max(0, row.offsetTop - list.offsetTop - 36) : 0;
    }
  }
  button.onclick = () => expand(sheet.hidden);
  panel.querySelector('.rail-focus').onclick = () => { expand(false); focus(); };
  panel.onkeydown = event => {
    if (event.key === 'Escape') { expand(false); button.focus(); event.stopPropagation(); }
  };
  if (demos?.runs.length) {
    const row=document.createElement('div');
    row.className='rail-extras';
    const title=document.createElement('small');
    title.textContent='Train demos · illustrative times';
    row.append(title);
    for (const run of demos.runs) {
      const launch=document.createElement('button');
      launch.textContent=run.label;
      launch.title=run.route;
      launch.onclick=()=>{ expand(false); playDemo(run); };
      row.append(launch);
    }
    sheet.append(row);
  }
  document.body.append(panel);
  function paint(station, state, time, matches, visible, following, states = []) {
    panel.hidden = !station;
    if (!station) { expand(false); return; }
    ride.hidden = !visible;
    ride.textContent = following ? 'Stop following' : 'Follow train';
    if (station !== previous) {
      previous = station;
      const {profile} = station;
      calls = visibleCalls(station);
      search.hidden = calls.length < 10;
      search.value = '';
      empty.hidden = true;
      button.querySelector('strong').textContent = profile.name;
      panel.querySelector('.rail-date').textContent = profile.date + (station.repeatDaily ? ' · Simulated daily repeat' : '') + ' · ' + calls.length + ' scheduled trains';
      panel.querySelector('.rail-source').textContent = profile.source + '. ' + (profile.evidence ?? 'Modeled passengers and train movements.');
      list.replaceChildren(...calls.map(call => {
        const row = document.createElement('div');
        row.className = 'rail-row';
        const watchButton = document.createElement('button');
        watchButton.type = 'button';
        watchButton.className = 'rail-watch';
        const arrival = publishedArrival(call);
        const text = hhmm(arrival ? call.arrival : call.departure);
        const vehicle = {ej575:'Škoda EJ575', '620m':'PESA 620M', '730ml':'PESA 730ML', flirt:'Stadler FLIRT', ej:'Regional'}[call.family];
        row.dataset.search = fold([text,call.number,call.origin,call.destination,vehicle].join(' '));
        if (vehicle) row.title = 'Modeled train · ' + vehicle;
        for (const value of [text, call.number, 'T' + ((call.trackIndex ?? 0) + 1), arrival ? 'From ' + (call.origin ?? call.destination) : 'To ' + call.destination, 'Watch']) {
          const field = document.createElement('span');
          field.textContent = value;
          watchButton.append(field);
        }
        watchButton.onclick = () => { expand(false); watch(call); };
        row.append(watchButton);
        const journey = findJourney(station, call);
        if (journey) {
          const rideButton = document.createElement('button');
          rideButton.type = 'button';
          rideButton.className = 'rail-ride';
          rideButton.textContent = 'Ride';
          const start = journey.stops[0].station.profile.name;
          const end = journey.stops.at(-1).station.profile.name;
          rideButton.title = start + ' → ' + end;
          if (start !== (call.origin ?? start) || end !== call.destination) {
            const route = document.createElement('small');
            route.textContent = 'Ride ' + start + ' → ' + end;
            watchButton.children[3].append(route);
          }
          rideButton.setAttribute('aria-label', 'Ride train ' + call.number);
          rideButton.onclick = () => { expand(false); rideJourney(journey); };
          row.append(rideButton);
        }
        return row;
      }));
      active = undefined;
    }
    const next = matches ? calls.find(c => publishedTime(c) >= time) : null;
    const value = states.length > 1 && !following ? states.length + ' trains at platforms' : state ? state.number + ' · ' + state.phase : next ?
      'Next ' + hhmm(publishedTime(next)) : 'Timetable';
    if (value !== label.textContent) label.textContent = value;
    const current = states.map(s => s.number).join('|') + ':' + (state?.number ?? next?.number ?? '');
    if (active !== current) {
      active = current;
      const index = calls.findIndex(c => c.number === (state?.number ?? next?.number));
      for (const [i,row] of [...list.children].entries()) {
        row.classList.toggle('is-current', i === index);
        row.classList.toggle('is-active', states.some(s => s.number === calls[i]?.number));
      }
      if (index >= 0 && !search.value && sheet.hidden) list.scrollTop = Math.max(0, list.children[index].offsetTop - 38);
    }
  }
  panel.hidden = true;
  return {paint, open: () => expand(true), dispose: () => panel.remove()};
}

const trackIndex = call => Number.isInteger(call?.trackIndex) && call.trackIndex >= 0 ? call.trackIndex : 0;
const family = profile => profile.consist?.family ?? profile.consist?.style ?? 'regional';
const makeTrain = args => args.profile.consist?.style === 'dmu' && args.profile.consist.cars === 1
  ? createRailDmu(args) : createRailTrain(args);
const distanceTo = (p, target) => Math.hypot(p.x - target.x, p.z - target.z);

// Limit live GPU resources to the closest services, while keeping the followed
// service available when the camera travels between stations.
export function nearbyJourneys(candidates, target, limit, radius, followed, watched) {
  return candidates.map(c => ({...c, distance:distanceTo(c.state, target)}))
    .filter(c => c.distance < radius || c.trip === followed)
    .sort((a,b) => Number(b.trip === followed) - Number(a.trip === followed) ||
      Number(b.trip === watched) - Number(a.trip === watched) || a.distance - b.distance ||
      a.trip.number.localeCompare(b.trip.number))
    .slice(0, limit);
}

export function createRailLayer({profiles, network, journeys = [], scene, model, clock, controls, phone, showBoard, reducedMotion, night}) {
  const stations = profiles.map(profile => {
    const track = stationTrack(profile, model);
    return {profile, track, centre:track.pose(0), calls:timetable(profile), repeatDaily:network?.repeatDaily === true};
  });
  const trips = prepareJourneys(journeys, stations, model, network?.repeatDaily);
  const findJourney = (station, call) => trips.find(j => j.date === station.profile.date &&
    j.number === String(call.number) && j.stops.some(s => s.station === station));
  for (const station of stations) {
    station.localCalls = station.calls.filter(c => !findJourney(station,c));
    const count = Math.max(1, station.profile.tracks?.length ?? 0,
      ...station.calls.map(c => trackIndex(c) + 1));
    station.tracks = Array.from({length:count}, (_,i) => platformTrack(station, i));
    station.trackCalls = station.tracks.map((_,i) => station.calls.filter(c => trackIndex(c) === i));
    station.localTrackCalls = station.tracks.map((_,i) => station.localCalls.filter(c => trackIndex(c) === i));
  }
  let current, resources = [], snapshot, lastSecond, lastDate, primaryTrip;
  const liveTrips = new Map();
  let followedTrip, watchedTrip, watchedLocal, followTime, followedDate, following = false;
  function cancelFollow() {
    following = false;
    watchedTrip = followedTrip = watchedLocal = null;
    followTime = null;
    followedDate = null;
    lastSecond = null;
  }
  controls.addEventListener('input', cancelFollow);
  function focus() {
    cancelFollow();
    if (!current) return;
    const {profile} = current;
    const offsets = profile.tracks ?? [0];
    const p = current.track.pose(0,(Math.min(...offsets)+Math.max(...offsets))/2);
    const side = profile.side, dx = Math.sin(p.yaw), dz = Math.cos(p.yaw);
    const scale = phone ? 2.2 : 1;
    const [x,y,z] = profile.cameraOffset ?? [side*dz*28 - dx*23, 12, -side*dx*28 - dz*23];
    controls.moveTo({x:p.x + scale*x, y:p.y+scale*y, z:p.z + scale*z},
      {x:p.x, y:p.y+1.6, z:p.z}, {instant:reducedMotion});
  }
  function watch(call) {
    focus();
    watchedTrip = findJourney(current, call);
    watchedLocal = watchedTrip ? null : call.number;
    const first = watchedTrip?.stops[0].call;
    const start = call.kind === 'origin' ? Math.max(call.arrival, call.departure - 60) : call.arrival - 12;
    clock.playAt(current.repeatDaily ? clock.serviceDate() : current.profile.date, Math.max(first?.arrival ?? 0, start));
  }
  function follow() {
    if (following) { cancelFollow(); return; }
    if (snapshot?.journey) {
      followedTrip = primaryTrip;
      followTime = clock.localSeconds();
      followedDate = clock.serviceDate();
    } else if (!snapshot?.visible) return;
    following = true;
    lastSecond = null;
  }
  function rideJourney(journey) {
    cancelFollow();
    followedTrip = journey;
    following = true;
    const first = journey.stops[0].call;
    const start = first.kind === 'origin' ? Math.max(first.arrival, first.departure - 60) : first.arrival;
    followedDate = journey.repeatDaily ? clock.serviceDate() : journey.date;
    clock.playAt(followedDate, start, 8);
    followTime = start;
    lastSecond = null;
  }
  const demos=network?.demonstrations?.length ?
    createRailDemos({network,model,scene,clock,controls,showBoard,reducedMotion,night}) : null;
  function playDemo(run) {
    cancelFollow();
    demos.play(run);
    ui?.paint(null);
  }
  const ui = showBoard ? board(watch, focus, follow, rideJourney, findJourney, demos, playDemo) : null;
  // The next-event line (next-event.js) at the station in view, the one the board shows.
  const place = ui ? {
    id:'station',
    distance:() => current && !following && !demos?.active ? distanceTo(current.centre, controls.target) : null,
    next:(seconds, date) => nextTrain(visibleCalls(current), seconds, {timeOf:publishedTime, arrives:publishedArrival,
      runs:serviceMatches(date, current.profile.date, current.repeatDaily), repeatDaily:current.repeatDaily}),
    show:focus,
    skip:event => watch(event.call)
  } : null;
  function pick(ray, distance = Infinity, featureId) {
    if (!ui || !current || demos?.active) return false;
    const roots = resources.map(r => r.platform.group);
    const addTrain = t => {
      if (!t?.group.visible) return;
      t.group.traverse(o => { if (o.isInstancedMesh) o.computeBoundingSphere(); });
      roots.push(t.group);
    };
    for (const r of resources) addTrain(r.train);
    for (const r of liveTrips.values()) addTrain(r.train);
    const hit = ray.intersectObjects(roots,true)[0];
    if ((hit && hit.distance <= distance + .1) || (featureId && current.profile.building === featureId)) {
      ui.open();
      return true;
    }
    return false;
  }
  function clearStation() {
    for (const r of resources) {
      r.people?.dispose();
      r.train?.dispose();
      r.platform.dispose();
    }
    resources = [];
    current = null;
  }
  function clearTrips() {
    for (const r of liveTrips.values()) r.train.dispose();
    liveTrips.clear();
  }
  function journeyStats({number,distance,total,x,y,z,phase},date) {
    return {number,date,distance,total,x,y,z,phase};
  }
  function makePlatform(track) {
    return createRailPlatform({scene,profile:current.profile,pose:track.pose,phone});
  }
  function tick(camera) {
    const demoChanged=demos?.tick(camera);
    const time = clock.localSeconds(), date = clock.serviceDate();
    let changed = Boolean(demoChanged);
    const candidates = [];
    for (const trip of trips) {
      if (!serviceMatches(date, trip.date, trip.repeatDaily)) continue;
      const state = journeyState(trip, time);
      if (state) candidates.push({trip,state});
    }
    const selected = nearbyJourneys(candidates, controls.target, phone ? 6 : 12,
      phone ? 650 : 1000, followedTrip, watchedTrip);
    if (following && followedTrip && !selected.some(c => c.trip === followedTrip)) {
      const end = followedTrip.stops.at(-1), departure = end.call.departure;
      const naturalEnd = date === followedDate && followTime !== null &&
        followTime <= departure && time >= departure && time-followTime <= 20;
      if (naturalEnd) {
        clock.playAt(date, departure, 1);
        const p = platformTrack(end.station,trackIndex(end.call)).pose(0);
        controls.flyTo({target:{x:p.x,y:p.y+1.6,z:p.z}}, {instant:true});
      }
      cancelFollow();
    }
    const followingState = selected.find(c => c.trip === followedTrip);
    if (following && followingState) {
      followTime = time;
      controls.flyTo(rideCamera(followingState.trip, followingState.state, camera.aspect < .85, reducedMotion), {instant:true});
    }
    let nearest, range = phone ? 480 : 850;
    for (const station of stations) {
      const d = distanceTo(station.centre, controls.target);
      if (d < range) { range = d; nearest = station; }
    }
    if (!nearest && followingState) {
      nearest = [...followedTrip.stops].reverse().find(s => s.at <= followingState.state.distance)?.station ??
        followedTrip.stops[0].station;
    }
    if (nearest !== current) {
      clearStation();
      current = nearest;
      changed = true;
      if (!current) ui?.paint(null);
      else {
        current.centre = current.track.pose(0);
        resources = current.tracks.map(track => ({track, platform:makePlatform(track)}));
      }
    }
    if (current && Math.abs(current.track.pose(0).y - current.centre.y) > .04) {
      current.centre = current.track.pose(0);
      for (const r of resources) {
        r.platform.dispose();
        r.platform = makePlatform(r.track);
      }
      changed = true;
    }
    const wanted = new Set(selected.map(c => c.trip));
    for (const [trip,r] of liveTrips) {
      if (!wanted.has(trip)) {
        r.train.dispose();
        liveTrips.delete(trip);
        changed = true;
      }
    }
    for (const {trip,state} of selected) {
      let r = liveTrips.get(trip);
      if (!r) {
        const profile = {...trip.stops[0].station.profile,
          consist:trip.consist ?? trip.stops[0].station.profile.consist};
        r = {profile, train:makeTrain({scene,profile,phone,night})};
        liveTrips.set(trip,r);
        changed = true;
      }
      r.profile.side = state.stop?.side ?? trip.stops[0].side;
      r.train.update(d => trip.path.pose(state.distance + d), state.doorOpen, true, 1);
    }
    const trains = selected.map(({trip,state}) => ({
      number:trip.number, trackIndex:trackIndex(state.stop?.call),
      x:state.x,y:state.y,z:state.z,family:family(liveTrips.get(trip).profile),
      phase:state.phase, people:0
    }));
    if (!current) {
      const primary = followingState ?? selected[0];
      primaryTrip = primary?.trip;
      snapshot = {time,date,following,visible:!!primary,trains,
        journey:primary ? journeyStats(primary.state,date) : null};
      return Boolean(changed || selected.length);
    }
    const {centre, profile, calls} = current;
    const detail = Math.hypot(centre.x-camera.position.x, centre.z-camera.position.z, centre.y-camera.position.y) < (phone ? (profile.tracks ? 255 : 180) : 260);
    const localStates = resources.map((r,i) => {
      const local = stationState(current.localTrackCalls[i], time, serviceMatches(date, profile.date, current.repeatDaily), profile);
      const half = (profile.consist?.length_m ?? 40) / 2;
      const visible = !!local && local.offset > r.track.start-half && local.offset < r.track.end+half;
      if (visible && !r.train) {
        r.train = makeTrain({scene,profile,phone,night});
        changed = true;
      }
      if (r.train && (visible || r.train.group.visible || changed)) {
        r.train.update(d => r.track.pose(d + (local?.offset ?? 0)), local?.doorOpen, visible, local?.direction);
      }
      if (visible) {
        const p = r.track.pose(local.offset);
        trains.push({number:local.number, trackIndex:i, x:p.x,y:p.y,z:p.z,
          family:family(profile),phase:local.phase,people:0});
      }
      return {local,visible};
    });
    const states = [];
    let people = {total:0, alighting:0, boarding:0, waiting:0};
    for (let i=0; i<resources.length; i++) {
      const r = resources[i];
      const stop = selected.find(c => c.state.stop?.station === current && trackIndex(c.state.stop.call) === i);
      const state = stop ? {...stop.state.stop.call,time,offset:0,doorOpen:stop.state.doorOpen,phase:stop.state.phase} : localStates[i].local;
      if (state) states.push(state);
      const peopleState = state ?? (detail && serviceMatches(date, profile.date, current.repeatDaily) ?
        stationState(current.trackCalls[i], time, true, profile) : null);
      if (detail && peopleState && !r.people) {
        r.people = createRailPeople({scene,profile,phone});
        changed = true;
      }
      if (r.people && (peopleState || r.people.counts.total)) {
        const counts = r.people.update(r.track.pose, peopleState, detail && !!peopleState);
        for (const k of Object.keys(people)) people[k] += counts[k] ?? 0;
        const train = trains.find(t => t.number === state?.number && t.trackIndex === i);
        if (train) train.people = counts.total;
      }
    }
    const localPrimary = localStates.find(s => s.visible && s.local?.number === watchedLocal) ??
      localStates.find(s => s.visible && s.local?.number === snapshot?.state?.number) ??
      localStates.find(s => s.visible);
    const primary = followingState ?? selected.find(c => c.trip === watchedTrip) ??
      selected.find(c => c.state.stop?.station === current) ?? (localPrimary ? null : selected[0]) ?? null;
    primaryTrip = primary?.trip;
    const state = primary?.state.stop?.station === current
      ? states.find(s => s.number === primary.trip.number)
      : localPrimary?.local ?? states[0] ?? null;
    const enRoute = following && followingState && followingState.state.stop?.station !== current;
    const nextStop = enRoute && (followingState.trip.stops.find(s => s.at > followingState.state.distance) ?? followingState.trip.stops.at(-1));
    const status = enRoute ? {number:followingState.trip.number,phase:'→ ' + nextStop.station.profile.name} : state;
    if (following && !followedTrip && (!localPrimary || snapshot?.state?.number !== localPrimary.local.number)) cancelFollow();
    if (following && !followedTrip && localPrimary) {
      const i = trackIndex(localPrimary.local);
      const p = current.tracks[i].pose(localPrimary.local.offset);
      controls.flyTo({target:{x:p.x,y:p.y+1.6,z:p.z},distance:phone ? 46 : 36}, {instant:true});
    }
    if (lastSecond !== Math.floor(time) || lastDate !== date || changed || snapshot?.following !== following) {
      if (!demos?.active) ui?.paint(current, status, time, serviceMatches(date, profile.date, current.repeatDaily), trains.length > 0, following, states);
      lastSecond = Math.floor(time);
    }
    lastDate = date;
    snapshot = {id:profile.id,time,date,detail,visible:trains.length > 0,following,state,people,trains,
      calls:calls.length,journey:primary ? journeyStats(primary.state,date) : null};
    return Boolean(changed || trains.length || (detail && states.length));
  }
  return {trips, tick, pick, place, get tracking() { return following || demos?.tracking; }, ride(number) {
    const demo=demos?.runs.find(r=>r.id===number);
    if (demo) { playDemo(demo); return true; }
    const journey = trips.find(j => j.number === String(number));
    if (!journey) return false;
    demos?.stop();
    rideJourney(journey);
    return true;
  }, stats:()=>demos?.active ? {...snapshot,demo:demos.stats()} : snapshot, dispose() {
    demos?.dispose();
    controls.removeEventListener('input', cancelFollow);
    cancelFollow();
    clearStation();
    clearTrips();
    ui?.dispose();
  }};
}
