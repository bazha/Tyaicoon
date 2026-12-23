// The overview is shared by the whole city. Decode full-resolution sheets only for the current camera window.
import {fetchNamed} from './named-fetch.js';
export async function readGroundImage(entry, baseUrl) {
  const url = new URL(entry.file, baseUrl);
  if (typeof createImageBitmap !== 'function') {
    const image = new Image();
    image.src = url.href;
    await image.decode();
    return {...entry, image};
  }
  const response = await fetchNamed(url);
  if (!response.ok) throw new Error(`Ground image ${entry.file} returned ${response.status}`);
  return {...entry, image: await createImageBitmap(await response.blob())};
}

export function imageryWindow(descriptor, baseUrl, idleMs = 0) {
  // Avoid pinning the decoded city overview just in case a sheet fails.
  let fallback;
  const loaded = new Map();
  // The installed ground texture owns its pixels. The decoded WebP sheets
  // are useful only for the next repaint, often 9 MiB per sheet on a phone.
  let timer;
  function release() {
    for (const tile of loaded.values()) tile.image.close?.();
    loaded.clear();
    fallback?.image.close?.();
    fallback = null;
  }
  async function load([x0, z0, x1, z1]) {
    const visible = descriptor.tiles.filter(({rect: [w, n, e, s]}) => w < x1 && e > x0 && n < z1 && s > z0);
    for (const [file, tile] of loaded) {
      if (visible.some(entry => entry.file === file)) continue;
      tile.image.close?.();
      loaded.delete(file);
    }
    const requests = await Promise.allSettled([...new Map(visible.map(entry => [entry.file, entry])).values()].map(async entry => {
      if (!loaded.has(entry.file)) loaded.set(entry.file, await readGroundImage(entry, baseUrl));
    }));
    const failed = requests.find(result => result.status === 'rejected');
    if (failed) {
      console.warn('Using the ground overview for this camera window.', failed.reason);
      try {
        fallback ??= await readGroundImage(descriptor.overview, baseUrl);
        return [fallback];
      } catch {
        return [];
      }
    }
    fallback?.image.close?.();
    fallback = null;
    return visible.map(entry => ({...entry, image: loaded.get(entry.file).image}));
  }
  return async view => {
    // The base worker requests one window at a time and paints it
    // synchronously on resolution. Never expire a sheet mid-request.
    clearTimeout(timer);
    try { return await load(view); }
    finally { if (idleMs) timer = setTimeout(release, idleMs); }
  };
}
