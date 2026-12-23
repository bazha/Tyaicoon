// Build the base texture and backdrop in a worker; keep it alive for local imagery windows.
import {buildBackdrop} from './backdrop-buildings.js';
import {basePalette, decodeHeights, localPalette, paintBase} from './base-paint.js';
import {indexBaseVectors} from './base-window.js';
import {imageryWindow, readGroundImage} from './ground-imagery.js';
import {fetchNamed, fetchPatiently} from './named-fetch.js';

let queryWindow, cameraImagery;
self.onmessage = async ({data: {url, size, view, lit, releaseTextureData, overviewFile}}) => {
  if (view) {
    try {
      const canvas = new OffscreenCanvas(size, size);
      const ctx = canvas.getContext('2d', {willReadFrequently: true});
      const imagery = cameraImagery ? await cameraImagery(view) : [];
      paintBase(ctx, queryWindow(view), size, localPalette, view, imagery);
      const pixels = ctx.getImageData(0, 0, size, size).data;
      canvas.width = 0; // the transferred pixels own a separate buffer
      self.postMessage({view, size, pixels, images: imagery.map(entry => entry.file)}, [pixels.buffer]);
    } catch (error) {
      self.postMessage({view, error: String(error)});
    }
    return;
  }
  try {
    // The verified manifest already names the overview. Overlap its download with
    // the vectors, but decode only the image confirmed by the base file.
    const pending = overviewFile && typeof OffscreenCanvas === 'function'
      ? fetchNamed(new URL(overviewFile, url)).then(r => r.ok ? r.blob() : null).catch(() => null) : null;
    const response = await fetchPatiently(url);
    if (!response.ok) throw new Error(`Base layer request failed (${response.status}).`);
    const base = await response.json();
    self.postMessage({downloaded: true});
    const heights = decodeHeights(base.terrain);
    let pixels = null;
    if (typeof OffscreenCanvas === 'function') {
      const canvas = new OffscreenCanvas(size, size);
      const context = canvas.getContext('2d', {willReadFrequently: true});
      const overview = [];
      if (base.ground_imagery) {
        try {
          const entry = base.ground_imagery.overview;
          const blob = entry.file === overviewFile ? await pending : null;
          overview.push(blob ? {...entry, image: await createImageBitmap(blob)} : await readGroundImage(entry, url));
        } catch (error) {
          console.warn('Using mapped land cover for the ground overview.', error);
        }
        cameraImagery = imageryWindow(base.ground_imagery, url, releaseTextureData ? 8000 : 0);
      }
      paintBase(context, base, size, basePalette, base.rect, overview);
      pixels = context.getImageData(0, 0, size, size).data;
      canvas.width = 0;
      for (const tile of overview) tile.image.close?.();
      queryWindow = indexBaseVectors(base);
    }
    const {terrain, water, rivers, green, landuse, estimated_surfaces, surfaces, roads, rails, backdrop_buildings, ...rest} = base;
    // ?night=2: lit buildings beyond the detailed tiles ([lon, lat, r, g, b]) in base-rectangle metres.
    const [lon0, lat0] = base.origin, metresLon = 111320 * Math.cos(lat0 * Math.PI / 180);
    const litLocal = lit?.map(([lon, lat, ...rgb]) => [(lon - lon0) * metresLon - base.rect[0], (lat0 - lat) * 111132 - base.rect[1], ...rgb]);
    const backdrop = backdrop_buildings?.length ? buildBackdrop(backdrop_buildings, terrain, heights, litLocal) : null;
    const message = {ok: true, heights, size, pixels, backdrop, meta: {...rest, terrain: {...terrain, heights: undefined}},
      vectors: pixels ? null : {water, rivers, green, landuse, estimated_surfaces, surfaces, roads, rails}};
    self.postMessage(message, [heights.buffer, ...(pixels ? [pixels.buffer] : []),
      ...(backdrop ? Object.values(backdrop).map(array => array.buffer) : [])]);
  } catch (error) {
    self.postMessage({ok: false, error: String(error?.message ?? error)});
  }
};
self.postMessage({ready: true});
