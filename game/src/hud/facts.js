// The one small adapter between the game and the facts bundle (docs/MUNICIPAL.md): a manifest, one file per 500 m scene tile loaded on
// demand and kept (at most `keep` of them), `city` and `routes` loaded once, and `sources.json`. Everything is read through `fetchJson`,
// so the adapter runs in node tests. A tile is fetched once: concurrent askers share one request, and a tile that was evicted and is
// wanted again is fetched again (counted in `stats()`).
//
// The bundle is found from the scene manifest (`facts: {file}`, relative to the scene) or from `?facts=<url of manifest.json>`. A scene
// with neither has no facts: every method then resolves to null and the details fall back to what the scene itself carries.
import {fetchNamed} from '../named-fetch.js';

export const tileKey = (column, row) => `${column},${row}`;
const METRES_LAT = 111132, METRES_LON_EQUATOR = 111320;   // the scene grid's own constants (harness/scene_tiles.py, game/src/tiles.js)
const AROUND = [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1], [1, -1], [-1, 1]];

export function createFacts({fetchJson, keep = 12, now = () => performance.now()}) {
  let manifestUrl = null, manifest = null, manifestPromise = null;
  const tiles = new Map(), inflight = new Map(), singles = new Map();
  const log = {fetches: 0, files: {}, tileMs: [], tileBytes: [], tileLoads: 0};
  const localities = new Map();
  const resolve = file => new URL(file, manifestUrl).href;

  async function read(file, label) {
    const t0 = now();
    const {json, bytes} = await fetchJson(resolve(file));
    log.fetches++;
    log.files[file] = (log.files[file] ?? 0) + 1;
    if (label === 'tile') { log.tileLoads++; log.tileMs.push(now() - t0); log.tileBytes.push(bytes ?? 0); }
    return json;
  }
  async function init() {
    if (!manifestUrl) return null;
    manifestPromise ??= fetchJson(manifestUrl).then(({json}) => { manifest = json; return json; }).catch(() => { manifest = null; return null; });
    return manifestPromise;
  }
  function single(name) {
    if (!singles.has(name)) singles.set(name, init().then(m => (m?.[name]?.file ? read(m[name].file, name) : null)).catch(() => null));
    return singles.get(name);
  }
  return {
    // Where the bundle is; called once, when the scene is known. Returns whether there is one.
    open(url) { manifestUrl = url ? new URL(url, globalThis.location?.href ?? 'http://localhost/').href : null; manifest = null; manifestPromise = null; return Boolean(manifestUrl); },
    get available() { return Boolean(manifestUrl); },
    // The facts tile (column, row) of a place, from the bundle's own grid (the manifest's origin and tile size), so the lookup does not
    // depend on the frame of the scene that is open. Null until the manifest is loaded.
    cellOf(lon, lat) {
      const o = manifest?.scene?.origin, size = manifest?.scene?.tile_size_m;
      if (!o || !size) return null;
      const x = (lon - o[0]) * METRES_LON_EQUATOR * Math.cos(o[1] * Math.PI / 180), z = (o[1] - lat) * METRES_LAT;
      return [Math.floor(x / size), Math.floor(z / size)];
    },
    // The facts of a thing: in the tile of its cell or, near an edge, in one of the loaded tiles around it.
    thing(cell, id) { for (const [dc, dr] of AROUND) { const t = tiles.get(tileKey(cell[0] + dc, cell[1] + dr)); if (t?.things?.[id]) return t.things[id]; } return null; },
    card(cell, id) {
      for (const [dc, dr] of AROUND) {
        const card = tiles.get(tileKey(cell[0] + dc, cell[1] + dr))?.cards?.[id];
        if (card) return card;
      }
      return null;
    },
    // A street's facts, by key or name, in the cell's tile or the loaded ones around it.
    street(cell, key, name) {
      for (const [dc, dr] of AROUND) {
        const streets = tiles.get(tileKey(cell[0] + dc, cell[1] + dr))?.streets;
        if (!streets) continue;
        if (key && streets[key]) return streets[key];
        const named = Object.values(streets).find(x => x.name?.value === name);
        if (named) return named;
      }
      return null;
    },
    // Whether every tile around the cell that the bundle has is loaded (an absent tile has nothing to wait for).
    settled(cell) { return AROUND.every(([dc, dr]) => { const k = tileKey(cell[0] + dc, cell[1] + dr); return tiles.has(k) || !manifest?.tiles?.[k]; }); },
    around: AROUND,
    manifest: init,
    // The facts of one tile: {things, streets, tile, version}, or null (no bundle, no such tile, a failed read).
    async tile(column, row) {
      const key = tileKey(column, row);
      if (tiles.has(key)) { const t = tiles.get(key); tiles.delete(key); tiles.set(key, t); return t; }   // most recently used last
      if (inflight.has(key)) return inflight.get(key);
      const promise = init().then(async m => {
        const entry = m?.tiles?.[key];
        if (!entry) return null;
        const json = await read(entry.file, 'tile');
        tiles.set(key, json);
        for (const street of Object.values(json.streets ?? {})) { const name = street.locality?.value; if (name) localities.set(name, (localities.get(name) ?? 0) + 1); }
        while (tiles.size > keep) tiles.delete(tiles.keys().next().value);
        return json;
      }).catch(() => null).finally(() => inflight.delete(key));
      inflight.set(key, promise);
      return promise;
    },
    // The same, only if it is already loaded (the picker and the first paint of a view never wait for a file).
    loaded: (column, row) => tiles.get(tileKey(column, row)) ?? null,
    // The name of the city, from the localities of the streets loaded so far (the most common one), or null.
    cityName: () => [...localities].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null,
    city: () => single('city'),
    routes: () => single('routes'),
    sources: () => single('sources'),
    // Loaded singles, synchronously.
    peek: async name => (await single(name)),
    stats: () => ({...log, tiles: tiles.size, manifest: manifest ? {version: manifest.version, service_date: manifest.service_date, tiles: Object.keys(manifest.tiles ?? {}).length} : null,
      tileBytesMedian: median(log.tileBytes), tileMsMedian: median(log.tileMs), tileMsMax: Math.max(0, ...log.tileMs)}),
    // The raw and gzip size of a tile as the manifest records it (the phone profile report).
    tileSize: key => manifest?.tiles?.[key] ? {bytes: manifest.tiles[key].bytes, gzip: manifest.tiles[key].gzip_bytes} : null,
  };
}
function median(values) { const s = [...values].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : 0; }

// The default reader: JSON over fetch, with the byte length of the body.
export async function fetchJson(url) {
  const response = await fetchNamed(url);
  if (!response.ok) throw new Error(`${response.status} ${url}`);
  const text = await response.text();
  return {json: JSON.parse(text), bytes: text.length};
}
