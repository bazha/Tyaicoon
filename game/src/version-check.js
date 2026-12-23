// Stale page check (REPORT.md section 28). Safari has run a page from its cache after a deploy: the automatic reload
// after a memory kill or a restored tab can take index.html, and with it the old immutable bundle, without
// revalidating. At start the page fetches version.json with cache: 'no-store' and compares it with its own build
// (build-id.js). If they differ it navigates once to the same address with ?v=<commit> (a URL the cache does not
// hold). A second mismatch for the same target within ten minutes shows a notice instead, so nothing loops.
//
// The hop must not lose what a kill left behind: the crash guard's marker (the reloaded page is still a
// recovered load) and the flight recorder's previous events are carried across it in sessionStorage
// (`carryOver` before navigating, `restoreHop` before crashGuard() and createFlightRecorder() run).
import {sameBuild} from './build-id.js';

const HOP_KEY = 'vt-version-hop-v1';
const HOP_MS = 10 * 60 * 1000;

// Before the crash guard and the flight recorder read their keys: put back what the hop carried, once.
export function restoreHop(storage = globalThis.sessionStorage, now = () => Date.now()) {
  let hop = null;
  try { hop = JSON.parse(storage?.getItem(HOP_KEY) ?? 'null'); } catch { hop = null; }
  if (!hop?.carried) return hop;
  try {
    for (const [key, value] of Object.entries(hop.carried)) if (value != null) storage.setItem(key, value);
    storage.setItem(HOP_KEY, JSON.stringify({...hop, carried: null, restoredAt: now()}));
  } catch { /* storage full or blocked */ }
  return hop;
}

// latest: version.json, or null when it cannot be read (offline, the dev server); the page then carries on.
// Returns 'current', 'unknown', 'reload' (navigated) or 'notice' (a reload already tried for this target).
export function decide({build, latest, storage = globalThis.sessionStorage, now = () => Date.now()}) {
  if (!latest?.commit || !build?.time) return 'unknown';
  if (sameBuild(build, latest)) return 'current';
  // Just after a release a location of the host can still have the version before: this page is the newer one.
  if (Date.parse(latest.time) < Date.parse(build.time)) return 'current';
  let hop = null;
  try { hop = JSON.parse(storage?.getItem(HOP_KEY) ?? 'null'); } catch { hop = null; }
  const target = `${latest.commit} ${latest.time}`;
  if (hop?.target === target && now() - hop.at < HOP_MS) return 'notice';
  return 'reload';
}

// carried: {sessionStorage key: value} to put back after the reload: the crash guard's marker and the flight
// recorder's log of the load that was killed (not of this one, which is not a crash).
export function carryOver({latest, carried, storage = globalThis.sessionStorage, now = () => Date.now()}) {
  try { storage?.setItem(HOP_KEY, JSON.stringify({target: `${latest.commit} ${latest.time}`, at: now(), carried})); } catch { /* blocked */ }
}

export function reloadUrl(href, latest) {
  const url = new URL(href);
  url.searchParams.set('v', latest.commit);
  return url.toString();
}

export async function fetchLatest(fetchImpl = globalThis.fetch, base = globalThis.document?.baseURI ?? globalThis.location?.href) {
  try {
    const response = await fetchImpl(new URL('version.json', base), {cache: 'no-store'});
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}
