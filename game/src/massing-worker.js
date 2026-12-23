// Fetch, decode and build massing chunks off the main thread (massing.js, docs/MUNICIPAL.md).
import {buildChunk, decodeChunk} from './massing-decode.js';
import {fetchNamed} from './named-fetch.js';

const catalogs = Object.values(import.meta.glob('../../configs/*-massing-profiles.json', {eager: true, import: 'default'}));

self.onmessage = async ({data: {id, url, soften, footFlag, origin, chunkSize, datum}}) => {
  try {
    const t0 = performance.now();
    const response = await fetchNamed(url);
    if (!response.ok) throw new Error(`Massing chunk request failed (${response.status}).`);
    const buffer = await response.arrayBuffer();
    const t1 = performance.now();
    const decoded = decodeChunk(buffer);
    const t2 = performance.now();
    const catalog = catalogs.find(c => c.chunkSize === chunkSize && c.origin.every((v,i) => v === origin?.[i]));
    const built = buildChunk(decoded, {soften, footFlag, catalog, datum});
    // Bound the mesh here, off the animation thread.
    const min = [Infinity,Infinity,Infinity], max = [-Infinity,-Infinity,-Infinity];
    for (let i=0; i<built.positions.length; i+=3) for (let axis=0; axis<3; axis++) {
      const v = built.positions[i+axis];
      min[axis] = Math.min(min[axis],v);
      max[axis] = Math.max(max[axis],v);
    }
    built.bounds = [min,max];
    const t3 = performance.now();
    const {positions, colors, index} = built;
    self.postMessage({id, ok: true, built, fileBytes: buffer.byteLength,
      timing: {fetchMs: t1 - t0, decodeMs: t2 - t1, buildMs: t3 - t2}}, [positions.buffer, colors.buffer, index.buffer]);
  } catch (error) {
    self.postMessage({id, ok: false, error: String(error?.message ?? error)});
  }
};
