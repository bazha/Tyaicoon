// Prefetch of HLOD parent inputs (docs/MUNICIPAL.md, R8 follow-up): the leaf render files a runtime
// parent is merged from are downloaded as soon as the tile manager selects the parent, a bounded number at a
// time and nearest first, so downloads overlap the workers' builds instead of each worker job fetching its own
// inputs when it starts. Bodies are kept as raw ArrayBuffers (never parsed on the main thread: no long tasks;
// read in parent-fetch-worker.js via workerFetch) and handed to the worker job by transfer, after which nothing
// is retained.
//
// want(urls): the inputs of the parents wanted now, nearest first. Entries no longer listed and not claimed by
// a queued job are dropped (a running download is aborted). claim(urls) / release(urls): a queued build needs
// these (fetched first, kept even when no longer wanted). ready(urls): every input has arrived (or failed).
// take(urls): the bodies, removed from the cache (null where the download failed: the worker fetches that one
// itself and reports the error as before); a body another claim still needs is copied instead.
// want(urls, {keep}) / adopt(url): when the camera moves closer, a wanted parent's input can become a wanted
// leaf; `keep` holds such inputs (arrived or downloading) until the tile manager adopts them for the leaf, so
// the file is not downloaded twice.
// want(urls, {lead}): `lead` URLs (the near leaves' render files at start-up, docs/MUNICIPAL.md R8) are
// downloaded first, and nothing else starts until all of them have arrived (or failed, or were dropped), even
// after the tile manager adopted them: the near tiles, which the playable frame needs, get the whole link.
// hold(promise): other start-up downloads the playable frame needs (the base layer file); nothing but lead
// downloads starts until it settles. gate(): resolves once no lead download or hold is pending.
// concurrency: downloads started at once. Above the browser's six connections per host on purpose: the next
// download starts from a main-thread callback, which waits while the main thread is busy at start-up, so a
// deeper queue keeps the link busy (with 6 the link idled between downloads).
// Members of a tile pack (tile-pack.js) share one download: together they take one place among the `concurrency`,
// and every wanted member starts with the first, so the pack can be released once they all have their bytes.
import {packMember} from './tile-pack.js';
import {fetchNamed} from './named-fetch.js';

export function createPrefetcher({fetch: fetchBody = defaultFetch, concurrency = 16, onReady = () => {}} = {}) {
  const entries = new Map();  // url -> {state: queued|loading|done|failed|taken, buffer, controller, claims, rank}
  let loading = 0;
  const packs = new Map();  // pack URL -> its members being loaded
  let bytes = 0;
  let wantedUrls = new Set();
  const leadPending = new Set();
  const holds = new Set();
  let gateWaiters = [];
  let startScheduled = false;
  // Claims start downloads after the current task, once want() has ranked the inputs nearest first.
  function scheduleStart() {
    if (startScheduled) return;
    startScheduled = true;
    queueMicrotask(() => { startScheduled = false; start(); });
  }

  function began(url) {
    const pack = packMember(url)?.pack, members = packs.get(pack) ?? 0;
    if (pack) packs.set(pack, members + 1);
    if (!members) loading++;
  }

  function ended(url) {
    const pack = packMember(url)?.pack, members = (packs.get(pack) ?? 1) - 1;
    if (members) return packs.set(pack, members);
    packs.delete(pack);
    loading--;
  }

  // The queued members of the packs being downloaded: they cost no request of their own.
  function joinPacks() {
    if (packs.size) for (const [url, entry] of entries) if (entry.state === 'queued' && packs.has(packMember(url)?.pack)) load(url);
  }

  function drop(url) {
    const entry = entries.get(url);
    if (!entry) return;
    entries.delete(url);
    if (leadPending.delete(url)) scheduleStart();
    if (entry.state === 'loading') {
      entry.controller.abort();
      ended(url);
    }
    if (entry.buffer) bytes -= entry.buffer.byteLength;
    entry.buffer = null;
  }

  function start() {
    const gated = leadPending.size > 0 || holds.size > 0;
    if (!gated && gateWaiters.length) {
      const waiters = gateWaiters;
      gateWaiters = [];
      for (const resolve of waiters) resolve();
    }
    joinPacks();
    if (loading >= concurrency) return;
    // Lead downloads alone while any lead or hold is pending; then inputs of queued builds first, then the wanted
    // order.
    const queued = [...entries.entries()].filter(([url, entry]) => entry.state === 'queued' && (!gated || leadPending.has(url)))
      .sort(([, a], [, b]) => (b.claims > 0) - (a.claims > 0) || a.rank - b.rank).map(([url]) => url);
    for (const url of queued) {
      if (loading >= concurrency) break;
      if (entries.get(url).state !== 'queued') continue;  // started with another member of its pack
      load(url);
      if (packMember(url)) joinPacks();
    }
  }

  function load(url) {
    const entry = entries.get(url);
    entry.state = 'loading';
    entry.controller = new AbortController();
    began(url);
    entry.promise = fetchBody(url, entry.controller.signal);
    entry.promise.catch(() => {});
    entry.promise.then(buffer => {
      if (entries.get(url) !== entry || entry.state !== 'loading') return;
      entry.state = 'done';
      entry.buffer = buffer;
      bytes += buffer.byteLength;
    }, () => {
      if (entries.get(url) !== entry || entry.state !== 'loading') return;
      entry.state = 'failed';
    }).then(() => {
      if (entry.controller?.signal.aborted) return;
      entry.controller = null;
      ended(url);
      leadPending.delete(url);
      start();
      onReady();
    });
  }

  function ensure(url, rank) {
    let entry = entries.get(url);
    if (!entry) entries.set(url, entry = {state: 'queued', buffer: null, controller: null, claims: 0, rank});
    else entry.rank = Math.min(entry.rank, rank);
    return entry;
  }

  return {
    want(urls, {keep = [], lead = []} = {}) {
      urls = [...lead, ...urls];
      wantedUrls = new Set(urls);
      for (const url of lead) if (!['done', 'failed', 'taken'].includes(entries.get(url)?.state)) leadPending.add(url);
      const kept = new Set(keep);
      for (const [url, entry] of [...entries]) {
        const keepIt = kept.has(url) && ['done', 'loading'].includes(entry.state);
        if (!wantedUrls.has(url) && entry.claims === 0 && !keepIt) drop(url);
        else entry.rank = Infinity;
      }
      urls.forEach((url, rank) => ensure(url, rank));
      start();
    },
    claim(urls) {
      for (const url of urls) {
        const entry = ensure(url, Infinity);
        entry.claims++;
        if (entry.state === 'taken') entry.state = 'queued';
      }
      scheduleStart();
    },
    release(urls) {
      for (const url of urls) {
        const entry = entries.get(url);
        if (!entry) continue;
        entry.claims = Math.max(0, entry.claims - 1);
        if (!entry.claims && !wantedUrls.has(url)) drop(url);
      }
    },
    ready: urls => urls.every(url => ['done', 'failed'].includes(entries.get(url)?.state)),
    take(urls) {
      return urls.map(url => {
        const entry = entries.get(url);
        if (!entry) return null;
        entry.claims = Math.max(0, entry.claims - 1);
        const buffer = entry.buffer;
        if (entry.state !== 'done') {
          // Failed (or not arrived): the worker fetches it itself.
          if (!entry.claims && (entry.state === 'failed' || !wantedUrls.has(url))) drop(url);
          return null;
        }
        if (entry.claims > 0 && buffer) return buffer.slice(0);
        // Taken: kept as a marker while still wanted, so the next want() does not download it again.
        bytes -= buffer.byteLength;
        entry.buffer = null;
        entry.state = 'taken';
        if (!wantedUrls.has(url)) entries.delete(url);
        return buffer;
      });
    },
    // The body of an unclaimed input (a promise while it downloads), removed from the cache; null if none.
    adopt(url) {
      const entry = entries.get(url);
      if (!entry || entry.claims > 0 || !['done', 'loading'].includes(entry.state)) return null;
      entries.delete(url);
      if (entry.state === 'loading') return entry.promise;
      bytes -= entry.buffer.byteLength;
      const buffer = entry.buffer;
      entry.buffer = null;
      return Promise.resolve(buffer);
    },
    hold(promise) {
      holds.add(promise);
      const done = () => { holds.delete(promise); start(); };
      promise.then(done, done);
    },
    gate: () => new Promise(resolve => { gateWaiters.push(resolve); start(); }),
    clear() {
      for (const url of [...entries.keys()]) drop(url);
      leadPending.clear();
      wantedUrls = new Set();
    },
    get bytes() { return bytes; },
    get loading() { return loading; },
    get size() { return entries.size; },
    state: url => entries.get(url)?.state ?? null,
  };
}

async function defaultFetch(url, signal) {
  const response = await fetchNamed(url, {signal});
  if (!response.ok) throw new Error(`Tile request failed (${response.status}): ${url}`);
  return response.arrayBuffer();
}

// A fetch(url, signal) -> Promise<ArrayBuffer> served by parent-fetch-worker.js (`createWorker()` returns it,
// started on the first download), so reading the bodies does not wait for a busy main thread. dispose()
// terminates the worker; pending downloads reject.
export function workerFetch(createWorker) {
  let worker = null, nextId = 1;
  const pending = new Map();
  function fail(error) {
    for (const {reject} of pending.values()) reject(error);
    pending.clear();
  }
  function ensure() {
    if (worker) return worker;
    worker = createWorker();
    worker.onmessage = ({data}) => {
      const request = pending.get(data.id);
      if (!request) return;
      pending.delete(data.id);
      if (data.error !== undefined) request.reject(new Error(data.error));
      else request.resolve(data.buffer);
    };
    const started = worker;
    // The next download starts a fresh worker: one whose script never loaded answers nothing.
    started.onerror = started.onmessageerror = event => {
      event.preventDefault?.();
      if (worker !== started) return;
      started.terminate();
      worker = null;
      fail(new Error(event.message || 'Prefetch worker failed'));
    };
    return worker;
  }
  function fetchBody(url, signal) {
    return new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, {resolve, reject});
      signal?.addEventListener('abort', () => {
        if (!pending.delete(id)) return;
        worker?.postMessage({abort: id});
        reject(Object.assign(new Error('Prefetch cancelled'), {name: 'AbortError'}));
      }, {once: true});
      ensure().postMessage({id, url});
    });
  }
  // What the worker downloaded so far (startup.js downloadTotals), or null when it never started.
  fetchBody.report = () => worker ? new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, {resolve, reject});
    worker.postMessage({id, report: true});
  }) : Promise.resolve(null);
  fetchBody.dispose = () => {
    fail(Object.assign(new Error('Prefetch cancelled'), {name: 'AbortError'}));
    worker?.terminate();
    worker = null;
  };
  return fetchBody;
}
