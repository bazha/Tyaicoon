// Downloads for parent-prefetch.js (HLOD parent inputs, docs/MUNICIPAL.md R8 follow-up). A worker that does
// nothing else reads the response bodies, so downloads keep the link busy while the main thread (start-up) and
// the tile workers (builds) are occupied. Receives {id, url} or {abort: id}; answers {id, buffer} with the raw
// body transferred (never parsed here), or {id, error}.
// It also owns the tile packs (tile-pack.js): every member any part of the viewer needs is cut out here, from one
// download and one copy of its pack.
import {createPackSource, packMember} from './tile-pack.js';

const packs = self.__packs = createPackSource();
const controllers = new Map();

self.onmessage = async ({data}) => {
  if (data.abort !== undefined) {
    controllers.get(data.abort)?.abort();
    controllers.delete(data.abort);
    return;
  }
  const {id, url} = data;
  const controller = new AbortController();
  controllers.set(id, controller);
  try {
    let buffer;
    if (packMember(url)) buffer = await packs.fetchMember(url, controller.signal);
    else {
      const response = await fetch(url, {signal: controller.signal});
      if (!response.ok) throw new Error(`Tile request failed (${response.status}): ${url}`);
      buffer = await response.arrayBuffer();
    }
    if (controllers.get(id) === controller) self.postMessage({id, buffer}, [buffer]);
  } catch (error) {
    if (controllers.get(id) === controller) self.postMessage({id, error: error?.message ?? String(error)});
  } finally {
    if (controllers.get(id) === controller) controllers.delete(id);
  }
};
