// SPDX-License-Identifier: GPL-3.0-or-later
// Tile packs (harness/tile_packs.py): leaves without buildings can be stored several to a file, a JSON array whose
// items are the members' files byte for byte, or, for binary tiles (tile-binary.js), a short head and those files. An entry with `pack: {file: [pack, offset, length], props: [pack,
// offset, length]}` names its render and properties files by the pack's URL and a fragment,
// `pack-….json#bytes=offset,length`, so every cache, queue and worker message keyed by a tile URL keeps working
// unchanged. Entries without `pack` never come here.
//
// One pack source serves the whole viewer: it lives in the download worker (parent-fetch-worker.js), and the main
// thread asks that worker for members too, so a pack is not downloaded or held once per realm. Without workers the
// source runs on the main thread.
//
// A pack is held for the requests waiting for its members and is dropped soon after the last of them has its bytes:
// PACK_IDLE_MS bridges requests that follow one another (the next leaf of the same block), and idle packs together
// hold at most PACK_IDLE_BYTES. The HTTP cache covers later visits; pack names are content hashes.
import {fetchNamed} from './named-fetch.js';

const MEMBER = /#bytes=(\d+),(\d+)$/;
export const PACK_IDLE_MS = 2000;
export const PACK_IDLE_BYTES = 4 * 1024 ** 2;

// The URL of one file of a tile entry: `field` 'file' (render) or 'props'. `resolve(name)` makes a name absolute.
export function tileFileUrl(entry, field, resolve) {
  if (!entry.pack) return resolve(entry[field]);
  const [pack, offset, length] = entry.pack[field];
  return `${resolve(pack)}#bytes=${offset},${length}`;
}

export function packMember(url) {
  const match = MEMBER.exec(url);
  return match ? {pack: url.slice(0, match.index), offset: Number(match[1]), length: Number(match[2])} : null;
}

const abortError = () => Object.assign(new Error('Tile load cancelled'), {name: 'AbortError'});

// fetchMember(url, signal) resolves to an ArrayBuffer of the member's own bytes (a copy the caller may transfer).
export function createPackSource({fetch: fetchPack = fetchNamed, idleMs = PACK_IDLE_MS,
  idleBytes = PACK_IDLE_BYTES} = {}) {
  const packs = new Map();  // url -> {controller, promise, buffer, waiting, timer}; idle packs longest idle first
  const stats = {downloads: 0, members: 0, peakBytes: 0};
  const held = () => { let sum = 0; for (const item of packs.values()) sum += item.buffer?.byteLength ?? 0; return sum; };

  function drop(url, item) {
    if (packs.get(url) !== item) return;
    clearTimeout(item.timer);
    packs.delete(url);
  }

  function open(url) {
    const item = {controller: new AbortController(), promise: null, buffer: null, waiting: 0, timer: null};
    stats.downloads++;
    packs.set(url, item);
    item.promise = (async () => {
      const response = await fetchPack(url, {signal: item.controller.signal});
      if (!response.ok) throw new Error(`Tile request failed (${response.status}): ${url}`);
      const buffer = await response.arrayBuffer();
      if (packs.get(url) !== item) throw abortError();
      item.buffer = buffer;
      stats.peakBytes = Math.max(stats.peakBytes, held());
      return buffer;
    })();
    // A failed download is forgotten at once, so the next request for a member asks the host again.
    item.promise.catch(() => drop(url, item));
    return item;
  }

  // The last request for this pack has gone: a download nobody waits for is cancelled, a body kept for a moment.
  function release(url, item) {
    if (--item.waiting || packs.get(url) !== item) return;
    if (!item.buffer) {
      drop(url, item);
      item.controller.abort();
      return;
    }
    packs.delete(url);
    packs.set(url, item);
    item.timer = setTimeout(() => drop(url, item), idleMs);
    item.timer.unref?.();
    let idle = 0;
    for (const other of packs.values()) if (!other.waiting) idle += other.buffer.byteLength;
    for (const [key, other] of [...packs]) {
      if (idle <= idleBytes) break;
      if (other.waiting) continue;
      idle -= other.buffer.byteLength;
      drop(key, other);
    }
  }

  async function fetchMember(url, signal) {
    const member = packMember(url);
    if (!member) throw new Error(`Not a pack member: ${url}`);
    if (signal?.aborted) throw abortError();
    const item = packs.get(member.pack) ?? open(member.pack);
    item.waiting++;
    clearTimeout(item.timer);
    let cancel;
    try {
      const cancelled = new Promise((_, reject) => { cancel = () => reject(abortError()); });
      signal?.addEventListener('abort', cancel, {once: true});
      // One download serves every waiting member: cancelling a member stops its wait, not the others'.
      const buffer = await Promise.race([item.promise, cancelled]);
      const end = member.offset + member.length;
      if (end > buffer.byteLength) {
        drop(member.pack, item);
        throw new Error(`Tile pack is shorter (${buffer.byteLength} bytes) than its member (${end}): ${member.pack}`);
      }
      stats.members++;
      return buffer.slice(member.offset, end);
    } finally {
      signal?.removeEventListener('abort', cancel);
      release(member.pack, item);
    }
  }

  return {
    fetchMember,
    stats,
    get size() { return packs.size; },
    get bytes() { return held(); },
    dispose() {
      for (const [url, item] of [...packs]) { drop(url, item); item.controller.abort(); }
    },
  };
}
