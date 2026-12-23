import {trafficClock,trafficLanes,localTraffic} from './road-flow.js';
import {selectTrafficForRender,trafficPointVisible} from './traffic-presentation.js';
import {trafficControls} from './road-traffic.js';
import {startClock} from './city-clock.js';
import {readService,transitRosterWithTraffic,transitStateWithTraffic} from './transit-service.js';
import {transitFootprints} from './transit-footprints.js';
import {transitControls} from './transit-controls.js';
import {loadTrafficState} from './traffic-sim.js';
import {accessRoads} from './traffic-access.js';
import {pointInRings} from './hydrography.js';
import {platformPicker} from './transport-stops.js';
import {metres} from './street-routing.js';

const byId = (id) => document.getElementById(id);
const intersects = (a, b) => a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
const inside = (p, b) => p[0] >= b[0] && p[0] <= b[2] && p[1] >= b[1] && p[1] <= b[3];
const extent = (xy, rx, ry) => [xy[0] - rx, xy[1] - ry, xy[0] + rx, xy[1] + ry];
const controlKinds = new Set(['signal', 'sign', 'regulated']);
const sourceURL = (file, root) => new URL(file, new URL(root, location.href));
async function json(file, root) {
  const response = await fetch(sourceURL(file, root));
  if (!response.ok) throw Error('Could not load ' + file);
  return response.json();
}
async function localFeatures(atlas, root, box) {
  const pages = await Promise.all(
    atlas.tiles.filter((t) => intersects(t.bbox, box)).map((t) => json(t.file, root)),
  );
  return pages.flat().filter((f) => {
    const coords = f.geometry.coordinates;
    if (f.geometry.type === 'Point') return inside(coords, box);
    if (f.geometry.type === 'Polygon') {
      const ring = coords[0];
      const xs = ring.map(p => p[0]), ys = ring.map(p => p[1]);
      return intersects(box,[Math.min(...xs),Math.min(...ys),Math.max(...xs),Math.max(...ys)]);
    }
    return coords.some(
      (p, i) =>
        i &&
        intersects(box, [
          Math.min(p[0], coords[i - 1][0]),
          Math.min(p[1], coords[i - 1][1]),
          Math.max(p[0], coords[i - 1][0]),
          Math.max(p[1], coords[i - 1][1]),
        ]),
    );
  });
}
export async function streetScene(atlas, root, focus, detailId, studyId) {
  const detail =
    atlas.details.find((d) => d.id === detailId) ?? atlas.details.find((d) => inside(focus, d.bbox));
  const box = detail?.bbox ?? extent(focus, 0.0035, 0.0021);
  const features = await localFeatures(atlas, root, box);
  const scene = detail
    ? await json(detail.scene, root)
    : {
        version: 1,
        title: atlas.title,
        bbox: box,
        buildings: {features: []},
        landmarks: [],
        geography: {features},
      };
  if (!scene.street_lighting && atlas.lighting_tiles) {
    const tiles = atlas.lighting_tiles.filter(t=>intersects(t.bbox,box));
    const pages = await Promise.all(tiles.map(t=>json(t.file,root)));
    scene.street_lighting = {version:1, type:'FeatureCollection',
      features:pages.flat().filter(f=>inside(f.geometry.coordinates,box))};
  }
  if (!scene.outdoor_advertising && atlas.outdoor_advertising?.version === 1) {
    const hosts = new Set(scene.buildings.features.map(feature => feature.id));
    const structures = [...scene.buildings.features,
      ...scene.geography.features.filter(feature => feature.properties.structure === 'deck-outline')]
      .flatMap(({geometry}) => geometry.type === 'Polygon' ? [geometry.coordinates]
        : geometry.type === 'MultiPolygon' ? geometry.coordinates : []);
    const placed = atlas.outdoor_advertising.features.filter(({geometry, properties}) => {
      if (geometry.type !== 'Point' || !inside(geometry.coordinates, box)) return false;
      if (properties.mount === 'building') return hosts.has(properties.host_building);
      if (!detail || properties.mount !== 'freestanding') return true;
      return !structures.some(rings => pointInRings(...geometry.coordinates, rings));
    });
    scene.outdoor_advertising = {...atlas.outdoor_advertising, features: placed};
  }
  scene.clock = atlas.clock ?? scene.clock;
  scene.liveTransit = atlas.liveTransit ?? scene.liveTransit;
  scene.roadTraffic = atlas.roadTraffic ?? scene.roadTraffic;
  scene.trafficNetwork = atlas.trafficNetwork ?? scene.trafficNetwork;
  if (detail) {
    scene.geography.features = scene.geography.features.filter((f) => !controlKinds.has(f.properties.kind));
    scene.geography.features.push(...features.filter((f) => controlKinds.has(f.properties.kind)));
  }
  scene.sources = [
    ...(scene.sources ?? []),
    ...atlas.sources.filter((s) => !scene.sources?.some((old) => old.url === s.url)),
  ];
  const [lon, lat] = focus;
  const scaleX = 111320 * Math.cos((lat * Math.PI) / 180);
  const study = atlas.study_sites?.find((s) => s.id === studyId);
  let focusedWay;
  let nearest = Infinity,
    tangent = [0.8, 0.6],
    target = focus;
  for (const f of features) {
    if (!['road', 'path'].includes(f.properties.kind) || f.properties.tunnel || f.properties.indoor) continue;
    if (study && f.properties.osmId !== study.way) continue;
    const c = f.geometry.coordinates;
    for (let i = 1; i < c.length; i++) {
      const a = c[i - 1],
        b = c[i],
        dx = (b[0] - a[0]) * scaleX,
        dy = (b[1] - a[1]) * 111132,
        len = Math.hypot(dx, dy);
      if (!len) continue;
      const t = Math.max(
        0,
        Math.min(1, ((lon - a[0]) * scaleX * dx + (lat - a[1]) * 111132 * dy) / (len * len)),
      );
      const xy = [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])],
        d = metres(focus, xy);
      if (d < nearest) {
        focusedWay = f.properties.osmId;
        nearest = d;
        tangent = [dx / len, dy / len];
        target = xy;
      }
    }
  }
  const along = (forward, side) => [
    target[0] + (tangent[0] * forward + tangent[1] * side) / scaleX,
    target[1] + (tangent[1] * forward - tangent[0] * side) / 111132,
  ];
  const deck = scene.geography.features.find(
    (f) => f.properties.osmId === focusedWay && f.properties.deck_outline_id,
  )?.properties.deck_outline_id;
  const view = {
    id: 'street-focus',
    name: study?.name ?? 'Selected street',
    lon,
    lat,
    deck,
    camera: {eye: along(-32, 22), look_at: along(8, 0), eye_height_m: 33, target_height_m: 1},
    approach: {eye: along(-9, 2), look_at: along(22, 2), eye_height_m: 2.2, target_height_m: 1.55},
  };
  scene.road_views = [view, ...(scene.road_views ?? [])];
  const back = document.createElement('a');
  const url = new URL(location.href);
  url.search = new URLSearchParams({scene: root, lon, lat});
  back.onclick = () => {
    // At fast playback the trip menu can be empty while a new time slice
    // loads. The selection in the street URL persists across that update.
    const trip = new URL(location.href).searchParams.get('trip') || document.getElementById('transit-trip').value;
    if (trip) url.searchParams.set('trip',trip);
    else url.searchParams.delete('trip');
    url.searchParams.set('follow',document.getElementById('transit-follow').checked?'1':'0');
    back.href = url.href;
  };
  back.href = url.href;
  back.textContent = 'Street atlas';
  back.className = 'atlas-back';
  document.querySelector('.masthead').append(back);
  return scene;
}

export async function showAtlas(atlas, root, inspect, credits) {
  document.body.classList.add('atlas');
  byId('scene-title').textContent = atlas.title;
  byId('scene-subtitle').textContent =
    atlas.districts.length + ' districts · Street survey ' + atlas.stats.osm_snapshot.slice(0, 10);
  byId('heights-heading').closest('section').hidden = true;
  byId('scene-status').hidden = true;
  document.querySelector('.map-help').textContent = 'Drag to pan · Zoom to inspect streets';
  const panel = byId('atlas-panel');
  panel.hidden = false;
  const menu = byId('district'),
    detailMenu = byId('detail-area');
  for (const district of [...atlas.districts].sort((a, b) => a.name.localeCompare(b.name)))
    menu.add(new Option(district.name, district.id));
  for (const detail of atlas.details) detailMenu.add(new Option(detail.title, detail.id));
  const studies = document.createElement('optgroup');
  studies.label = 'Street studies';
  for (const study of atlas.study_sites ?? []) studies.append(new Option(study.name, 'study/' + study.id));
  detailMenu.append(studies);
  credits(atlas);
  const canvas = document.createElement('canvas');
  canvas.tabIndex = 0;
  canvas.setAttribute('aria-label', 'Street atlas. Arrow keys pan, plus and minus zoom.');
  byId('viewport').append(canvas);
  const ctx = canvas.getContext('2d');
  const overview = await json(atlas.overview.file, root);
  const water = overview.hydrography?.features.filter(f => !f.properties.underground) ?? [];
  const waterBounds = new Map(water.map(f => {
    const coords = f.geometry.type === 'Point' ? [f.geometry.coordinates] :
      f.geometry.type === 'Polygon' ? f.geometry.coordinates[0] : f.geometry.coordinates;
    return [f,coords.reduce((b,[x,y])=>[Math.min(b[0],x),Math.min(b[1],y),Math.max(b[2],x),Math.max(b[3],y)],
      [Infinity,Infinity,-Infinity,-Infinity])];
  }));
  let localWater = [];
  const waterRoutes = byId('water-route');
  if (water.length) {
    byId('water-panel').hidden = false;
    byId('water-route-label').hidden = false;
    waterRoutes.onchange = redraw;
  }
  const mx = 111320 * Math.cos(((atlas.bbox[1] + atlas.bbox[3]) * Math.PI) / 360),
    my = 111132;
  const midpoint = (b) => [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
  const bounds = atlas.districts.map((d) => d.bbox);
  const city = [
    Math.min(...bounds.map((b) => b[0])),
    Math.min(...bounds.map((b) => b[1])),
    Math.max(...bounds.map((b) => b[2])),
    Math.max(...bounds.map((b) => b[3])),
  ];
  let center = midpoint(city),
    scale = 1,
    width = 0,
    height = 0,
    selected = null,
    selection = null,
    anchors = [],
    legs = [],
    ride = null;
  let pendingPick = false,
    generation = 0,
    frame = 0,
    visible = [],
    activeTiles = [],
    message = '';
  const cache = new Map(),
    pending = new Map(),
    failed = new Set();
  const screen = ([x, y]) => [
    ((x - center[0]) * mx) / scale + width / 2,
    ((center[1] - y) * my) / scale + height / 2,
  ];
  const world = ([x, y]) => [
    center[0] + ((x - width / 2) * scale) / mx,
    center[1] - ((y - height / 2) * scale) / my,
  ];
  const box = () => extent(center, (width * scale) / (2 * mx), (height * scale) / (2 * my));
  function redraw() {
    if (!frame)
      frame = requestAnimationFrame(() => {
        frame = 0;
        draw();
      });
  }
  function fit(b) {
    center = midpoint(b);
    scale = Math.max(0.18, 1.14 * Math.max(((b[2] - b[0]) * mx) / width, ((b[3] - b[1]) * my) / height));
    update();
  }
  function update() {
    const b = box();
    activeTiles = scale <= 8 ? atlas.tiles.filter((t) => intersects(t.bbox, b)).map((t) => t.file) : [];
    for (const file of activeTiles) {
      if (cache.has(file) || pending.has(file) || failed.has(file)) continue;
      pending.set(
        file,
        json(file, root)
          .then((features) => {
            cache.set(file, features);
            for (const key of cache.keys()) {
              if (cache.size <= 100) break;
              if (!activeTiles.includes(key)) cache.delete(key);
            }
          })
          .catch(() => {
            failed.add(file);
          })
          .finally(() => {
            pending.delete(file);
            redraw();
          }),
      );
    }
    redraw();
  }
  function trace(coords) {
    coords.forEach((p, i) => {
      const [x, y] = screen(p);
      if (i) ctx.lineTo(x, y);
      else ctx.moveTo(x, y);
    });
  }
  function stroke(coords, color, size) {
    ctx.beginPath();
    trace(coords);
    ctx.strokeStyle = color;
    ctx.lineWidth = size;
    ctx.stroke();
  }
  function dot(xy, color, r) {
    const [x, y] = screen(xy);
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();
  }
  function draw() {
    ctx.fillStyle = '#e5eae4';
    ctx.fillRect(0, 0, width, height);
    const b = box();
    const districts = atlas.districts.filter((d) => intersects(d.bbox, b));
    for (const d of districts) {
      ctx.beginPath();
      for (const poly of d.outline.type === 'Polygon' ? [d.outline.coordinates] : d.outline.coordinates) {
        for (const ring of poly) {
          trace(ring);
          ctx.closePath();
        }
      }
      ctx.fillStyle = '#f1f2ed';
      ctx.fill('evenodd');
      ctx.strokeStyle = '#bdcbbf';
      ctx.lineWidth = 1;
      ctx.stroke();
    }
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    localWater = water.filter(f => intersects(waterBounds.get(f),b));
    for (const f of localWater) {
      const role = f.properties.role;
      if (role === 'surface') {
        ctx.beginPath();
        for (const ring of f.geometry.coordinates) { trace(ring); ctx.closePath(); }
        ctx.fillStyle = '#829f9f';
        ctx.fill('evenodd');
      } else if (role === 'channel') stroke(f.geometry.coordinates,'#829f9f',Math.max(.7,1.3/scale));
    }
    ctx.beginPath();
    for (const coords of overview.water ?? []) trace(coords);
    ctx.strokeStyle = '#91b3b8';
    ctx.lineWidth = Math.max(1.5, Math.min(95, 42 / scale));
    ctx.stroke();
    ctx.beginPath();
    for (const coords of overview.roads ?? overview) trace(coords);
    ctx.strokeStyle = '#a2a6a2';
    ctx.lineWidth = scale > 8 ? 1.15 : 2;
    ctx.stroke();
    visible = [];
    for (const file of activeTiles)
      for (const f of cache.get(file) ?? []) {
        const coords = f.geometry.coordinates;
        if (f.geometry.type === 'Point' ? inside(coords, b) : true) visible.push(f);
      }
    for (const f of visible) {
      const p = f.properties;
      if (f.geometry.type !== 'LineString' || (p.kind === 'path' && scale > 5)) continue;
      const color = p.kind === 'path' ? (p.highway === 'cycleway' ? '#985e53' : '#a6aaa6') : '#757b7c';
      stroke(
        f.geometry.coordinates,
        color,
        Math.max(p.kind === 'path' ? 0.7 : 1.2, Math.min(14, (p.width ?? 3) / scale)),
      );
    }
    if (scale <= 2.5)
      for (const f of visible) {
        const k = f.properties.kind;
        if (f.geometry.type === 'Point' && (k === 'signal' || k === 'sign' || k === 'platform' || (k === 'regulated' && scale < 1))) {
          const color = {signal: '#216b55', sign: '#aa513b', platform: '#345d80', regulated: '#948d71'}[k];
          dot(f.geometry.coordinates, color, k === 'regulated' ? 1.5 : 3.3);
        }
      }
    if (scale > 7) {
      ctx.font = '600 11px system-ui';
      ctx.textAlign = 'center';
      const labels = [];
      for (const d of districts) {
        const [x, y] = screen(d.center),
          w = ctx.measureText(d.name).width;
        const bounds = [x - w / 2 - 3, y - 11, x + w / 2 + 3, y + 3];
        if (labels.some((b) => intersects(b, bounds))) continue;
        labels.push(bounds);
        ctx.strokeStyle = '#f1f2ed';
        ctx.lineWidth = 3;
        ctx.strokeText(d.name, x, y);
        ctx.fillStyle = '#425749';
        ctx.fillText(d.name, x, y);
      }
    }
    if (waterRoutes.checked) {
      for (const f of localWater) {
        if (f.properties.role === 'route') stroke(f.geometry.coordinates,'#006e78',2.2);
        if (f.properties.role === 'pier') {dot(f.geometry.coordinates,'#fff',4.6);dot(f.geometry.coordinates,'#006e78',3);}
      }
    }
    if (ride) stroke(ride, '#ae572f', 4);
    for (const leg of legs) stroke(leg.coordinates, '#11665b', 4);
    for (const p of anchors) {
      dot(p, 'white', 6);
      dot(p, '#164e46', 4);
    }
    if (selection) {
      const [x, y] = screen(selection);
      ctx.beginPath();
      ctx.arc(x, y, 9, 0, Math.PI * 2);
      ctx.strokeStyle = '#923c23';
      ctx.lineWidth = 2;
      ctx.stroke();
    }
    const load = byId('atlas-map-status');
    load.textContent = activeTiles.some((f) => failed.has(f))
      ? 'Street tile unavailable. Click to retry.'
      : activeTiles.some((f) => pending.has(f))
        ? 'Loading streets…'
        : scale > 8
          ? 'Municipal overview'
          : scale > 2.5
            ? 'Streets and paths'
            : 'Signals · green   Signs · rust   Stops · blue';
  }
  byId('atlas-map-status').onclick = () => {
    failed.clear();
    update();
  };
  function zoom(factor, at = [width / 2, height / 2]) {
    const xy = world(at);
    scale = Math.max(0.15, Math.min(120, scale * factor));
    const after = world(at);
    center = [center[0] + xy[0] - after[0], center[1] + xy[1] - after[1]];
    update();
  }
  byId('zoom-in').onclick = () => zoom(0.6);
  byId('zoom-out').onclick = () => zoom(1 / 0.6);
  document.querySelector('[data-view="overview"]').onclick = () => {
    menu.value = '';
    fit(city);
  };
  menu.onchange = () => {
    const d = atlas.districts.find((d) => String(d.id) === menu.value);
    if (d) {
      center = d.center;
      scale = 3.5;
      update();
    } else fit(city);
  };
  function openStreet(detail, study) {
    const focus = study?.xy ?? (detail ? midpoint(detail.bbox) : (selection ?? center));
    const url = new URL(location.href);
    url.search = new URLSearchParams({
      scene: root,
      street: '1',
      lon: focus[0],
      lat: focus[1],
      view: 'street-focus',
    });
    if (!detail && !study && selected?.properties.platformVersion) url.searchParams.set('stop', selected.id);
    if (detail) url.searchParams.set('detail', detail.id);
    if (study) {
      url.searchParams.set('study', study.id);
      url.searchParams.set('view', study.view ?? 'street-focus');
    }
    location.href = url;
  }
  detailMenu.onchange = () => {
    if (detailMenu.value)
      openStreet(
        atlas.details.find((d) => d.id === detailMenu.value),
        atlas.study_sites?.find((d) => 'study/' + d.id === detailMenu.value),
      );
  };
  detailMenu.disabled = false;
  byId('street-open').onclick = () => openStreet(null);
  const worker = new Worker(new URL('./street-worker.js', import.meta.url), {type: 'module'});
  function calculate(request, summary, bus = null) {
    generation++;
    message = summary;
    legs = [];
    ride = bus;
    selected = null;
    selection = null;
    byId('route-result').textContent = 'Finding route…';
    // Binary adjacency layout when the atlas has one (docs/MUNICIPAL.md), else the JSON graph.
    worker.postMessage({id: generation, url: sourceURL((atlas.graph_binary ?? atlas.graph).file, root).href, legs: request});
    redraw();
  }
  worker.onmessage = ({data}) => {
    if (data.id !== generation) return;
    const result = byId('route-result');
    if (data.error) {
      ride = null;
      result.textContent = data.error;
      redraw();
      return;
    }
    legs = data.legs;
    result.textContent =
      message +
      ' · ' +
      legs.map((l) => Math.round(l.distance) + ' m').join(' + ') +
      ' on the network. Endpoint offsets ' +
      legs.flatMap((l) => l.offsets.map((n) => n.toFixed(1) + ' m')).join(' / ') +
      '.';
    const coords = [...legs.flatMap((l) => l.coordinates), ...(ride ?? [])];
    let b = [Infinity, Infinity, -Infinity, -Infinity];
    for (const [x, y] of coords) {
      b = [Math.min(b[0], x), Math.min(b[1], y), Math.max(b[2], x), Math.max(b[3], y)];
    }
    fit([b[0] - 0.0003, b[1] - 0.0002, b[2] + 0.0003, b[3] + 0.0002]);
  };
  worker.onerror = () => {
    byId('route-result').textContent = 'Routing graph could not be opened.';
  };
  byId('plan-route').onclick = () => {
    pendingPick = true;
    anchors = [];
    legs = [];
    ride = null;
    generation++;
    byId('route-result').textContent = 'Select the starting street on the map.';
    redraw();
  };
  const j = atlas.journey;
  byId('trip-1g').textContent = j.route + ' · ' + j.board.name + ' → ' + j.alight.name;
  byId('trip-1g').onclick = () => {
    pendingPick = false;
    anchors = [j.start, j.board.xy, j.alight.xy, j.entrance];
    calculate(
      [
        [j.start, j.board.xy, 1, null, j.board_walk_way],
        [j.alight.xy, j.entrance, 1, j.alight_walk_way],
      ],
      j.date +
        ' · ' +
        j.route +
        ' · ' +
        j.board.name +
        ' J (' +
        j.board.id +
        ') ' +
        j.departure +
        ' → ' +
        j.alight.name +
        ' (' +
        j.alight.id +
        ') ' +
        j.arrival +
        ' · Walk to ' +
        j.entrance_name,
      j.shape,
    );
  };
  byId('trip-outer').textContent = j.interchange[0].name + ' · platforms';
  byId('trip-outer').onclick = () => {
    pendingPick = false;
    anchors = j.interchange.map((s) => s.xy);
    calculate(
      anchors.slice(1).map((p, i) => [anchors[i], p, 1]),
      'Walk between platforms ' + j.interchange.map((s) => s.id).join(' → '),
    );
  };
  let markers = [], transit;
  function pick(pos) {
    const xy = world(pos);
    if (pendingPick) {
      anchors.push(xy);
      if (anchors.length === 2) {
        pendingPick = false;
        calculate(
          [[anchors[0], xy, Number(byId('route-mode').value)]],
          byId('route-mode').selectedOptions[0].text,
        );
      } else byId('route-result').textContent = 'Select the destination street.';
      redraw();
      return;
    }
    const nearestVehicle = markers.reduce((best,m)=>{
      const distance = Math.hypot(m.x-pos[0],m.y-pos[1]);
      return distance < (best?.distance ?? 6) ? {distance,id:m.id} : best;
    },null);
    if (nearestVehicle) {transit.select(nearestVehicle.id);return;}
    const waterHits = localWater.filter(f => {
      if (f.properties.role === 'surface') return pointInRings(...xy,f.geometry.coordinates);
      if (f.properties.role === 'pier') return waterRoutes.checked && metres(xy,f.geometry.coordinates)/scale < 7;
      return false;
    });
    if (scale > 8 && !waterHits.length) {
      center = xy;
      scale = 2;
      update();
      return;
    }
    let best = null,
      nearest = 11;
    const points = visible
      .filter(
        (f) =>
          f.geometry.type === 'Point' &&
          scale <= 2.5 &&
          ['signal', 'sign', 'platform', 'regulated'].includes(f.properties.kind),
      )
      .map((f) => ({
        f,
        distance: metres(f.geometry.coordinates, xy) / scale,
      }))
      .filter((hit) => hit.distance < nearest)
      .sort((a, b) => a.distance - b.distance || a.f.id.localeCompare(b.f.id));
    if (points.length) {
      const tied = points.filter((hit) => hit.distance - points[0].distance < 0.1);
      const old = tied.findIndex((hit) => hit.f.id === selected?.id);
      best = tied[(old + 1) % tied.length].f;
    }
    if (!best)
      for (const f of [...visible,...localWater.filter(f=>f.properties.role === 'channel' || (waterRoutes.checked && f.properties.role === 'route'))]) {
        if (f.geometry.type !== 'LineString') continue;
        let a;
        for (const p of f.geometry.coordinates) {
          const b = screen(p);
          if (a) {
            const dx = b[0] - a[0],
              dy = b[1] - a[1];
            const t = Math.max(
              0,
              Math.min(1, ((pos[0] - a[0]) * dx + (pos[1] - a[1]) * dy) / (dx * dx + dy * dy || 1)),
            );
            const d = Math.hypot(pos[0] - a[0] - t * dx, pos[1] - a[1] - t * dy);
            if (d < nearest) {
              nearest = d;
              best = f;
            }
          }
          a = b;
        }
      }
    best = waterHits.find(f=>f.properties.role === 'pier') ?? best ?? waterHits[0];
    selected = best;
    byId('platform-choice').value = best?.properties.platformVersion ? best.id : '';
    selection = best?.geometry.type === 'Point' ? best.geometry.coordinates : xy;
    inspect(selected, atlas.sources);
    redraw();
  }
  byId('clear-selection').onclick = () => {
    selection = null;
    selected = null;
    inspect(null, atlas.sources);
    redraw();
  };
  let drag = null;
  const local = (e) => {
    const r = canvas.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  };
  canvas.onpointerdown = (e) => {
    canvas.setPointerCapture(e.pointerId);
    drag = {id: e.pointerId, start: local(e), center: [...center], moved: false};
  };
  canvas.onpointermove = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const p = local(e),
      dx = p[0] - drag.start[0],
      dy = p[1] - drag.start[1];
    if (Math.hypot(dx, dy) > 3) drag.moved = true;
    if (drag.moved) {
      if (transit) transit.follow.checked=false;
      center = [drag.center[0] - (dx * scale) / mx, drag.center[1] + (dy * scale) / my];
      update();
    }
  };
  canvas.onpointerup = (e) => {
    if (drag?.id === e.pointerId && !drag.moved) pick(local(e));
    drag = null;
  };
  canvas.onpointercancel = () => {
    drag = null;
  };
  canvas.addEventListener(
    'wheel',
    (e) => {
      e.preventDefault();
      zoom(Math.exp(Math.sign(e.deltaY) * 0.24), local(e));
    },
    {passive: false},
  );
  canvas.onkeydown = (e) => {
    if (e.key === '+' || e.key === '=') zoom(0.7);
    else if (e.key === '-') zoom(1.4);
    else if (e.key.startsWith('Arrow')) {
      e.preventDefault();
      const step = 100 * scale;
      center = [
        center[0] + (({ArrowLeft: -1, ArrowRight: 1}[e.key] ?? 0) * step) / mx,
        center[1] + (({ArrowUp: 1, ArrowDown: -1}[e.key] ?? 0) * step) / my,
      ];
      update();
    }
  };
  if (atlas.platform_index) {
    const index = await json(atlas.platform_index.file, root);
    const locations = new Map(index.map(([id,,,xy]) => [id,xy]));
    platformPicker(index, async id => {
      center = selection = locations.get(id);
      selected = {id, properties:{platformVersion:1}};
      scale = .65;
      update();
      await Promise.all([...pending.values()]);
      if (selection !== locations.get(id)) return;
      selected = activeTiles.flatMap(file => cache.get(file) ?? []).find(f => f.id === id);
      inspect(selected, atlas.sources);
      redraw();
    });
  }
  new ResizeObserver(() => {
    const initial = !width;
    width = canvas.clientWidth;
    height = canvas.clientHeight;
    const dpr = Math.min(devicePixelRatio, 2);
    canvas.width = width * dpr;
    canvas.height = height * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (initial) {
      const params = new URLSearchParams(location.search),
        xy = [Number(params.get('lon')), Number(params.get('lat'))];
      if (inside(xy, city)) {
        center = xy;
        scale = 1;
        update();
      } else fit(city);
    } else update();
  }).observe(canvas);
  const clock = startClock(atlas,null,null,null,null,null,null,()=>{});
  if (clock) byId('street-lights-on').closest('label').hidden=true;
  const traffic=clock ? await loadTrafficState(atlas,root) : null;
  const index = atlas.liveTransit && clock ? await readService(atlas.liveTransit,root,traffic) : null;
  const roadProfile=atlas.roadTraffic;
  const flow=roadProfile && clock && trafficClock(roadProfile,atlas.clock.date);
  const roadUI=flow && trafficControls();
  const project=([lon,lat])=>[(lon-city[0])*mx,(city[3]-lat)*my];
  const flowHistory={};
  let selectedRoadCars=new Set();
  let laneKeys='', lanes=[], access=null;
  traffic?.accessFlow(packed=>{access=accessRoads(packed);laneKeys='';});
  let previous = -Infinity;
  let overlay,brush;
  if (index || flow) {
    overlay=document.createElement('canvas');
    overlay.style.pointerEvents='none';
    overlay.setAttribute('aria-hidden','true');
    canvas.after(overlay);
    brush=overlay.getContext('2d');
    if (index) transit=transitControls(index,atlas.liveTransit,clock,current=>{
      const [lon,lat]=current.xy;
      const url=new URL(location.href);
      url.search=new URLSearchParams({scene:root,street:'1',view:'street-focus',lon,lat,trip:current.trip[0],follow:'1'});
      location.assign(url);
    },(trip,time)=>transitStateWithTraffic(index,trip,time,traffic));
  }
  function tick(now) {
    clock.tick(now);
    if (overlay && width && now-previous>=100) {
      previous=now;
      const seconds=clock.seconds();
      const ready=!index || index.ready(seconds);
      if(!ready)transit.pending();
      const active=ready && index?transitRosterWithTraffic(index,seconds,traffic):[], current=ready?transit?.update(active):null;
      if (transit?.follow.checked && current?.xy && (center[0]!==current.xy[0] || center[1]!==current.xy[1])) {
        center=current.xy.slice(0,2);scale=Math.min(scale,1.5);update();
      }
      if (overlay.width!==canvas.width || overlay.height!==canvas.height) {
        overlay.width=canvas.width;overlay.height=canvas.height;
      }
      brush.setTransform(canvas.width/width,0,0,canvas.height/height,0,0);
      brush.clearRect(0,0,width,height);
      const displayed=[], inRoadCoverage=traffic?.covered(center);
      const detailed=inRoadCoverage && scale<=4 && clock.speed<600;
      const radius=Math.min(1600,Math.hypot(width,height)*scale/2);
      const laneCars=detailed ? traffic.carsForView(center,radius,seconds,1024,clock.speed===60) : null;
      const vehicleTime=detailed?traffic.displayTime(center,seconds):seconds;
      const visibleRoster=ready && index?transitRosterWithTraffic(index,vehicleTime,traffic):[];
      for(const trip of visibleRoster){
        const state=transitStateWithTraffic(index,trip,vehicleTime,traffic);
        if(!state?.xy)continue;
        const [x,y]=screen(state.xy);
        if(x>=0 && y>=0 && x<=width && y<=height)displayed.push({state,x,y});
      }
      if(flow){
        const at=flow(seconds);
        const [cx,cz]=project(center);
        let cars=[];
        if(roadUI.toggle.checked && scale<=4 && (ready || clock.speed>=600)){
          if(detailed){
            cars=laneCars;
          }else{
            const keys=activeTiles.filter(k=>cache.has(k)).sort().join('|');
            if(keys!==laneKeys){lanes=trafficLanes(activeTiles.flatMap(k=>cache.get(k)??[]),project,roadProfile.behaviour?.ambientDemand,null,undefined,access);laneKeys=keys;}
            const bodies=displayed.flatMap(({state})=>{
              const spec=index.body(state.trip);
              if(!spec)return [];
              const parts=transitFootprints(state,spec,project);
              for(const ahead of [1,2.5]){
                const next=index.state(state.trip,seconds+ahead);
                if(next?.xy)parts.push(...transitFootprints(next,spec,project).map(body=>({...body,ahead})));
              }
              return parts;
            });
            cars=localTraffic(lanes,at,cx,cz,radius,1024,{profile:roadProfile,history:flowHistory,bodies});
          }
        }
        const projectedCars=cars.map(car=>{
          const [x,y]=car.xy?screen(car.xy):[(car.x-cx)/scale+width/2,(car.z-cz)/scale+height/2];
          return {...car,x,y,visible:trafficPointVisible(x,y,width,height)};
        });
        const selectedIds=new Set(selectTrafficForRender(projectedCars.map(car=>({id:car.id,
          distanceSquared:car.dist??(car.x-cx)**2+(car.z-cz)**2,visible:car.visible})),selectedRoadCars,220,18));
        selectedRoadCars=selectedIds;
        cars=projectedCars.filter(car=>selectedIds.has(car.id));
        brush.strokeStyle='#525960';brush.lineWidth=Math.max(1.5,1.8/scale);
        brush.beginPath();
        for(const c of cars){
          const {x,y}=c;
          brush.moveTo(x-2*c.dx/scale,y-2*c.dz/scale);brush.lineTo(x+2*c.dx/scale,y+2*c.dz/scale);
        }
        brush.stroke();roadUI.report(at.level,scale<=4?cars.length:null,clock.speed>=600);
      }
      markers=[];
      for (const {state:{trip},x,y} of displayed) {
        markers.push({x,y,id:trip[0]});
        brush.fillStyle=trip[2]==='trolleybus'?'#217976':'#bf3635';
        brush.beginPath();brush.arc(x,y,trip[0]===transit.selected?6:3,0,Math.PI*2);brush.fill();
        brush.strokeStyle='white';brush.stroke();
        if (scale<=2 || trip[0]===transit.selected) {
          brush.fillStyle='#242824';brush.fillText(trip[1],x+5,y-3);
        }
      }
      transit?.reportRendered(new Set(markers.map(marker=>marker.id)));
    }
    requestAnimationFrame(tick);
  }
  if (clock) requestAnimationFrame(tick);
}
