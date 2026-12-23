// Downloads for parent-prefetch.js (HLOD parent inputs, docs/MUNICIPAL.md R8 follow-up). A worker that does
// nothing else reads the response bodies, so downloads keep the link busy while the main thread (start-up) and
// the tile workers (builds) are occupied. Receives {id, url} or {abort: id}; answers {id, buffer} with the raw
// body transferred (never parsed here), or {id, error}. {id, report: true} answers {id, buffer} with the downloads so
// far instead (startup.js downloadTotals): the page's own resource timeline does not list a worker's requests.
// It also owns the tile packs (tile-pack.js): every member any part of the viewer needs is cut out here, from one
// download and one copy of its pack.
import {createPackSource, packMember} from './tile-pack.js';
import {downloadTotals} from './startup.js';
import {fetchNamed} from './named-fetch.js';

const packs = self.__packs = createPackSource();
const controllers = new Map();

self.onmessage = async ({data}) => {
  if (data.abort !== undefined) {
    controllers.get(data.abort)?.abort();
    controllers.delete(data.abort);
    return;
  }
  const {id, url} = data;
  if (data.report) return self.postMessage({id, buffer: downloadTotals(performance.getEntriesByType('resource'))});
  const controller = new AbortController();
  controllers.set(id, controller);
  try {
    let buffer;
    if (packMember(url)) buffer = await packs.fetchMember(url, controller.signal);
    else {
      const response = await fetchNamed(url, {signal: controller.signal});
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
// A message this thread cannot read has no answer: fail loudly, so the page starts another worker.
self.onmessageerror = () => { throw new Error('Worker could not read a message'); };
self.postMessage({ready: true});
