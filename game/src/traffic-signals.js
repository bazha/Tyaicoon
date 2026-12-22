const WINDOW = 120;
const AMBER = 3;
const CLEAR = 3;
const MIN_GREEN = 7;
const MAX_GREEN = 18;
const WALK = 9;
const MAX_PLANS = 90; // Three service hours per junction before replay windows are evicted (the default).
// A device profile may keep fewer (`trafficSignalWindows`, REPORT.md section 25): a window is computed again from its
// epoch when it is needed after eviction.
const directionTolerance = Math.cos(Math.PI / 6);

function angleDifference(ax, az, bx, bz) {
  return Math.acos(Math.max(-1, Math.min(1, ax * bx + az * bz))) * 180 / Math.PI;
}

export function assignApproaches(paths) {
  const approaches = [];
  for (const lane of [...paths].sort((a, b) => a.id.localeCompare(b.id))) {
    const {dx, dz} = lane.parts.at(-1);
    let approach = approaches.find(a => a.dx * dx + a.dz * dz >= directionTolerance);
    if (!approach) {
      approach = {id: lane.id, dx, dz, lanes: []};
      approaches.push(approach);
    }
    approach.lanes.push(lane);
    lane.approach = approach;
  }
  return approaches;
}

// Synthetic stages (no supplied plan, no detector stream; docs/MUNICIPAL.md "Synthetic signal plans").
// Opposing approaches that end at the same junction node share a stage: a left-turner there yields to oncoming
// traffic through the drivers' own priority rules (check-permitted-left.mjs). Opposing approaches ending at
// different nodes of a divided junction keep separate stages: the drivers arbitrate per node, so a turner crossing
// the other carriageway would not see oncoming cars there.
export function stageGroups(approaches) {
  const groups = [], used = new Set();
  const nodes = approach => new Set(approach.lanes.map(lane => lane.to));
  for (const a of approaches) {
    if (used.has(a)) continue;
    used.add(a);
    let partner = null, best = -.8;
    for (const b of approaches) {
      if (used.has(b)) continue;
      const dot = a.dx * b.dx + a.dz * b.dz;
      const shared = [...nodes(b)].some(node => nodes(a).has(node));
      if (dot < best && shared) { best = dot; partner = b; }
    }
    if (partner) used.add(partner);
    groups.push(partner ? [a, partner] : [a]);
  }
  return groups;
}

function fixedPlan(plan, approaches, crosswalks) {
  if (!Array.isArray(plan.phases) || !plan.phases.length) throw Error('A fixed signal plan needs phases.');
  const laneApproach = new Map(approaches.flatMap(a => a.lanes.map(lane => [lane.id, a.id])));
  const knownCrossings = new Set(crosswalks.map(c => c.id));
  const result = [];
  let at = 0;
  for (const phase of plan.phases) {
    const clearance = phase.clearance ?? CLEAR;
    if (!Number.isFinite(clearance) || clearance < CLEAR) throw Error('Insufficient signal clearance.');
    if (phase.walk) {
      const ids = phase.walk === true ? [...knownCrossings] : phase.walk;
      if (!Array.isArray(ids) || !ids.length || ids.some(id => !knownCrossings.has(id)) ||
          phase.approach != null || !Number.isFinite(phase.seconds) || phase.seconds < WALK)
        throw Error('Invalid pedestrian stage.');
      result.push({walk: new Set(ids), start: at, end: at + phase.seconds});
      at += phase.seconds + clearance;
    } else {
      const id = laneApproach.get(phase.approach);
      const amber = phase.amber ?? AMBER;
      if (!id || !Number.isFinite(phase.green) || phase.green < MIN_GREEN ||
          !Number.isFinite(amber) || amber < AMBER) throw Error('Invalid vehicle stage.');
      result.push({approach: id, start: at, end: at + phase.green, amberEnd: at + phase.green + amber});
      at += phase.green + amber + clearance;
    }
  }
  if (at > 145) throw Error('Signal cycle exceeds the 145-second replay bound.');
  const served = new Set(result.map(stage => stage.approach));
  if (approaches.some(a => !served.has(a.id))) throw Error('A fixed plan must serve every vehicle approach.');
  return {stages: result, duration: at};
}

function receivedCalls(calls, ids) {
  if (calls == null) return null;
  const byId = new Map();
  for (const [id, times] of Object.entries(calls)) {
    if (!ids.has(id) || !Array.isArray(times) || times.some(t => !Number.isInteger(t)))
      throw Error('Detector calls need a known ID and whole seconds on the service clock.');
    byId.set(id, new Set(times));
  }
  return (detector, time) => byId.get(detector.id)?.has(time) ?? false;
}

export function makeController({id, paths, crosswalks, clock, fraction, detectorStream = prefix => t => fraction(prefix + t), profile, plan = {}, detectors = {}, shortCycle = false, maxWindows = MAX_PLANS}) {
  const mode = plan.mode ?? 'actuated';
  if (!['actuated', 'fixed', 'flashing', 'off'].includes(mode)) throw Error('Unknown signal controller mode.');
  if (plan.offsetSeconds != null && !Number.isFinite(plan.offsetSeconds)) throw Error('Invalid signal offset.');
  // Synthetic split (no supplied program and no detector stream): stages are built from the junction's entry lanes
  // only. A controlled lane fed by another lane of the same controller is an internal link of the junction (a divided
  // junction's crossing or turning link): it shows green while a stage of any entry it is fed from is active, through
  // its amber and the following all-red, so a car that entered on green is not held inside the junction by a stop
  // line of another stage. 415 of the network's controlled lanes were such links, each with a stage of its own.
  const splitMode = mode === 'actuated' && detectors.vehicle == null && plan.vehicleCalls == null &&
    detectors.pedestrian == null && plan.pedestrianCalls == null;
  const controlled = new Set(paths);
  const internal = splitMode ? paths.filter(lane => lane.incoming?.some(other => controlled.has(other))) : [];
  const approaches = assignApproaches(internal.length ? paths.filter(lane => !internal.includes(lane)) : paths);
  for (const lane of internal) {
    const roots = new Set(), seen = new Set([lane]), queue = [...lane.incoming.filter(other => controlled.has(other))];
    while (queue.length) {
      const other = queue.pop();
      if (seen.has(other)) continue;
      seen.add(other);
      if (other.approach && !internal.includes(other)) roots.add(other.approach.id);
      else queue.push(...(other.incoming ?? []).filter(next => controlled.has(next)));
    }
    lane.approach = null;
    lane.signalRoots = roots;
  }
  const groups = stageGroups(approaches);
  // Only for synthetic phases. Fit each approach plus amber, all-red and
  // a complete pedestrian stage into the cycle before dividing up surplus.
  const period = shortCycle && splitMode
    ? Math.max(60, CLEAR + WALK + CLEAR + groups.length * (AMBER + CLEAR + MIN_GREEN + 6))
    : WINDOW;
  const offset = plan.offsetSeconds ?? Math.floor(fraction(id) * period);
  const fixed = mode === 'fixed' ? fixedPlan(plan, approaches, crosswalks) : null;
  const windows = new Map();
  const rest = plan.restingGreen === false ? null : plan.restingGreen ?? {};
  const assignedRest = rest?.approach == null ? null : approaches.find(a =>
    a.lanes.some(lane => lane.id === rest.approach));
  if (rest?.approach != null && !assignedRest) throw Error('Unknown resting-green approach.');
  const restThreshold = rest?.belowDemand ?? .20;
  if (!Number.isFinite(restThreshold) || restThreshold < 0 || restThreshold > 1)
    throw Error('Invalid resting-green demand threshold.');
  const weight = approach => approach.lanes.reduce((sum, lane) => sum + lane.load, 0);
  const usesSyntheticVehicles = detectors.vehicle == null && plan.vehicleCalls == null;
  const detectedVehicles = receivedCalls(plan.vehicleCalls, new Set(approaches.map(a => a.id)));
  const detectedPedestrians = receivedCalls(plan.pedestrianCalls, new Set(crosswalks.map(c => c.id)));
  const vehicleStreams = new Map(approaches.map(a => [a, {
    draw: detectorStream(id + '/vehicle/' + a.id + '/'), maxLoad: Math.max(...a.lanes.map(lane => lane.load)),
  }]));
  const walkStreams = new Map(crosswalks.map(c => [c, detectorStream(id + '/walk/' + c.id + '/')]));
  const getVehicleCall = detectors.vehicle ?? detectedVehicles ?? ((approach, t) => {
    const lane = approach.lanes[0];
    const demand = profile ? profile(lane, t) : clock.level ? clock.level(t) : clock(t).level;
    const stream = vehicleStreams.get(approach);
    return stream.draw(t) < Math.min(.38, demand * .20 * stream.maxLoad / 3);
  });
  const getWalkCall = detectors.pedestrian ?? detectedPedestrians ?? ((crossing, t) =>
    walkStreams.get(crossing)(t) < .001 + .016 * (clock.level ? clock.level(t) : clock(t).level));

  // Synthetic split (every controller of the Tyaicoon network on 2026-12-06): each window of period seconds serves
  // every stage group once, in a fixed order, with green split by load: a group weighs as its heaviest lane, the
  // road-class load times the modelled demand of the hour (the detector profile where a counter is attributed). Below the resting threshold the minor groups get the minimum
  // green and the busiest group the rest. A pedestrian stage follows when a crossing is called in the window.
  // Replaces one stage per approach with green extended by synthetic arrivals: those calls did not follow the
  // simulated cars, greens gapped out after 7 s, and main approaches got 8-16 % green (REPORT.md section 19).

  // The critical lane decides: the heaviest lane of the heaviest approach. A sum over an approach's lanes counted the
  // short internal links of a divided junction several times and starved the crossing road.
  const groupWeight = (group, t) => Math.max(...group.flatMap(approach => approach.lanes.map(lane =>
    lane.load * (profile ? profile(lane, t) : clock.level ? clock.level(t) : clock(t).level))));
  function split(epoch) {
    const previous = windows.get(epoch);
    if (previous) return previous;
    let walkCalled = false;
    for (let second = -20; second < period && !walkCalled; second++)
      for (const crossing of crosswalks) if (getWalkCall(crossing, epoch + second)) { walkCalled = true; break; }
    const weights = groups.map(group => groupWeight(group, epoch));
    const lowDemand = rest && clock(epoch).level <= restThreshold;
    // At night the window holds two cycles, so a car on a quiet approach waits at most about a minute.
    const cycles = !shortCycle && lowDemand && 2 * (CLEAR + groups.length * (AMBER + CLEAR + MIN_GREEN)) + WALK + CLEAR <= period ? 2 : 1;
    const length = period / cycles;
    const lost = CLEAR + groups.length * (AMBER + CLEAR) + (walkCalled ? (WALK + CLEAR) / cycles : 0);
    const available = length - lost;
    const main = assignedRest ? groups.findIndex(group => group.includes(assignedRest))
      : weights.indexOf(Math.max(...weights));
    let greens;
    if (lowDemand) greens = groups.map((_, i) => i === main ? available - (groups.length - 1) * MIN_GREEN : MIN_GREEN);
    else {
      // Proportional to weight with the minimum green; groups at the minimum are taken out and the rest re-split.
      greens = groups.map(() => 0);
      let free = groups.map((_, i) => i), budget = available;
      for (;;) {
        const total = free.reduce((sum, i) => sum + Math.max(weights[i], 1e-6), 0);
        const short = free.filter(i => budget * Math.max(weights[i], 1e-6) / total < MIN_GREEN);
        if (!short.length) { for (const i of free) greens[i] = budget * Math.max(weights[i], 1e-6) / total; break; }
        for (const i of short) { greens[i] = MIN_GREEN; budget -= MIN_GREEN; }
        free = free.filter(i => !short.includes(i));
        if (!free.length) break;
      }
    }
    const stages = [];
    let at = CLEAR;
    for (let cycle = 0; cycle < cycles; cycle++) {
      if (cycle) at = Math.max(at, cycle * length + CLEAR);
      groups.forEach((group, i) => {
        const green = Math.max(MIN_GREEN, Math.floor(greens[i]) - (cycle && walkCalled && i === main ? WALK + CLEAR : 0));
        stages.push({approaches: new Set(group.map(approach => approach.id)), start: at, end: at + green, amberEnd: at + green + AMBER});
        at += green + AMBER + CLEAR;
      });
    }
    if (walkCalled && at + WALK <= period) stages.push({walk: new Set(crosswalks.map(c => c.id)), start: at, end: at + WALK});
    windows.set(epoch, stages);
    if (windows.size > maxWindows) windows.delete(windows.keys().next().value);
    return stages;
  }

  function actuate(epoch) {
    const previous = windows.get(epoch);
    if (previous) return previous;
    const pending = new Map(), pendingWalks = new Set(), stages = [];
    let last = -Infinity, active = null, available = CLEAR, servedWalk = false;
    const cannotFitAll = approaches.length * (MIN_GREEN + AMBER + CLEAR) + CLEAR + WALK + CLEAR > period;
    const turn = cannotFitAll ? Math.floor((epoch + offset) / period) : 0;
    const first = (turn % approaches.length + approaches.length) % approaches.length;
    const order = approaches.slice(first).concat(approaches.slice(0, first));
    const lowDemand = clock(epoch).level <= restThreshold;
    const resting = rest && lowDemand && usesSyntheticVehicles
      ? assignedRest ?? [...approaches].sort((a, b) => weight(b) - weight(a)
        || (profile?.(b.lanes[0], epoch) ?? 0) - (profile?.(a.lanes[0], epoch) ?? 0))[0]
      : null;
    // A replay's modelled sensor can miss a car. Probe each minor approach
    // sequentially on sparse windows even if its stochastic call stream is empty.
    const probes = new Map((resting ? order.filter(a => a !== resting) : []).slice(0, 6)
      .map((approach, index) => [approach, 28 + index * 14]));
    const maxGreen = Math.max(MIN_GREEN, Math.min(MAX_GREEN,
      Math.floor((period - CLEAR - WALK - CLEAR) / approaches.length) - AMBER - CLEAR));
    for (let second = -20; second < period; second++) {
      const at = epoch + second;
      for (const approach of order) {
        if (!getVehicleCall(approach, at) && probes.get(approach) !== second) continue;
        if (active?.approach === approach.id && second < active.end) last = second;
        else if (!pending.has(approach.id)) pending.set(approach.id, second);
      }
      for (const crossing of crosswalks) {
        if (!active?.walk?.has(crossing.id) && getWalkCall(crossing, at)) pendingWalks.add(crossing.id);
      }
      const conflictWaiting = pending.size > 0 || (pendingWalks.size > 0 && !servedWalk);
      if (active?.approach && second >= active.start + MIN_GREEN &&
          (second >= active.end || (active.resting ? conflictWaiting : second - last >= 3))) {
        active.end = second;
        active.amberEnd = second + AMBER;
        available = active.amberEnd + CLEAR;
        active = null;
      }
      if (active?.walk && second >= active.end) active = null;
      if (active?.approach || active?.walk || second < available) continue;
      if (pendingWalks.size && (!servedWalk || !pending.size) && second + WALK + CLEAR <= period) {
        active = {walk: new Set(pendingWalks), start: second, end: second + WALK};
        stages.push(active);
        pendingWalks.clear();
        servedWalk = true;
        available = active.end + CLEAR;
      } else if (pending.size && second + MIN_GREEN + AMBER + CLEAR <= period) {
        const [approach] = pending.keys();
        pending.delete(approach);
        last = second;
        active = {approach, start: second, end: Math.min(second + maxGreen, period - AMBER - CLEAR)};
        stages.push(active);
      } else if (resting && second + MIN_GREEN + AMBER + CLEAR <= period) {
        active = {approach: resting.id, resting: true, start: second, end: period - AMBER - CLEAR};
        last = second;
        stages.push(active);
      }
    }
    windows.set(epoch, stages);
    if (windows.size > maxWindows) windows.delete(windows.keys().next().value);
    return stages;
  }

  // The stage at time t (null between stages) and its local second in `stageLocal`; the caller checks for a dark
  // signal first. No object per query: lamps are read for every second of every queue block (REPORT.md section 13).
  let stageLocal = 0;
  function stageAt(t) {
    const duration = fixed?.duration ?? period;
    const epoch = Math.floor((t + offset) / duration) * duration - offset;
    const local = t - epoch;
    stageLocal = local;
    const stages = fixed?.stages ?? (splitMode ? split(epoch) : actuate(epoch));
    for (let i = 0; i < stages.length; i++) {
      const s = stages[i];
      if (s.start <= local && (s.amberEnd ?? s.end) > local) return s;
    }
    return null;
  }

  // An internal link: green while a stage of one of its entries is active, through amber and all-red after it.
  function linkAspect(lane, t) {
    for (const back of [0, period]) {
      const epoch = Math.floor((t + offset) / period) * period - offset - back, local = t - epoch;
      for (const s of split(epoch)) {
        if (!s.approaches || !(s.start <= local && local < s.amberEnd + CLEAR)) continue;
        for (const id of lane.signalRoots) if (s.approaches.has(id)) return 'green';
      }
    }
    return 'red';
  }
  function aspect(lane, t) {
    if (mode === 'off' || mode === 'flashing') return null;
    if (lane.signalRoots) return linkAspect(lane, t);
    const stage = stageAt(t), local = stageLocal;
    if (stage?.walk) return 'walk';
    if (!stage || (stage.approaches ? !stage.approaches.has(lane.approach.id) : stage.approach !== lane.approach.id)) return 'red';
    return local < stage.end ? 'green' : 'amber';
  }

  function walk(crossing, t) {
    if (mode === 'off' || mode === 'flashing') return null;
    const stage = stageAt(t), local = stageLocal;
    if (!stage?.walk?.has(crossing.id)) return null;
    return (local - stage.start) / (stage.end - stage.start);
  }

  // A complete recorded stream can prove that a direction will receive no more calls.
  // Pending calls from the previous window can still serve an arriving vehicle.
  const lastRecordedCall = mode === 'actuated' && detectedVehicles && !detectors.vehicle
    ? new Map(approaches.map(a => [a.id, (plan.vehicleCalls[a.id] ?? [])
      .reduce((latest, t) => Math.max(latest, t), -Infinity)])) : null;
  function searchThrough(lane, arrival) {
    return lastRecordedCall
      ? lastRecordedCall.get(lane.approach.id) + period + 20
      : arrival + 86400;
  }
  return {id, mode, paths, approaches, groups, aspect, walk, searchThrough};
}

export function matchHead(control, controller, crossings, project) {
  if (!controller || !Number.isFinite(control.bearing)) return null;
  const [x, z] = project(control.xy);
  const radians = control.bearing * Math.PI / 180;
  const dx = Math.sin(radians), dz = -Math.cos(radians);
  const pedestrian = /pedestrian|cycle/i.test(control.purpose ?? '');
  const options = [];
  if (pedestrian && control.crossing) {
    // Estimated at this very crossing (harness/osm_signals.py): no need to tell it from the cycle crossing beside it.
    for (const crossing of crossings) if (crossing.id === control.crossing)
      return crossing.paths.some(l => l.signal === controller) ? {controller, crossing, evidence: 'Mapped crossing'} : null;
    return null;
  }
  if (pedestrian) {
    for (const crossing of crossings) {
      if (!crossing.paths.some(l => l.signal === controller)) continue;
      const [cx, cz] = project(crossing.xy);
      const distance = Math.hypot(cx - x, cz - z);
      const p = crossing.paths[0].parts.at(-1);
      const bearing = angleDifference(dx, dz, -p.dz, p.dx);
      const difference = Math.min(bearing, 180 - bearing);
      if (distance <= 24 && difference <= 38) options.push({crossing, distance, difference});
    }
  } else {
    for (const approach of controller.approaches) {
      let distance = Infinity;
      for (const lane of approach.lanes) {
        const part = lane.parts.at(-1);
        const mx = part.x + part.length * part.dx, mz = part.z + part.length * part.dz;
        distance = Math.min(distance, Math.hypot(mx - x, mz - z));
      }
      const difference = angleDifference(dx, dz, -approach.dx, -approach.dz);
      if (distance <= 45 && difference <= 35) options.push({lane: approach.lanes[0], distance, difference});
    }
  }
  options.sort((a, b) => a.difference + a.distance * .7 - b.difference - b.distance * .7);
  const [best, second] = options;
  if (!best || second && second.difference - best.difference + (second.distance - best.distance) * .7 < 10)
    return null;
  return {controller, lane: best.lane, crossing: best.crossing, evidence: 'Estimated from geometry and bearing'};
}

export function signalHeadAspect(head, t) {
  if (!head) return null;
  const {controller, lane, crossing} = head;
  if (controller.mode === 'off') return 'off';
  if (controller.mode === 'flashing') return lane && Math.floor(t * 2) % 2 === 0 ? 'amber' : 'off';
  if (crossing) return controller.walk(crossing, t) == null ? 'red' : 'green';
  const aspect = controller.aspect(lane, t);
  return aspect === 'walk' ? 'red' : aspect;
}
