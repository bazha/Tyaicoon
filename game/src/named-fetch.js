// SPDX-License-Identifier: GPL-3.0-or-later
// Files whose name holds their content (tiles, packs, the search index): the page names them, so they exist. For a moment
// after a release some of the host's locations still answer 404 for the new ones, and a browser may keep that answer as long as
// the host's headers say, even a year. So a 404 is never believed the first time: the file is asked for once more, past the
// browser's cache, and what comes then replaces the kept answer. No imports: the workers use this too.
export async function fetchNamed(url, options) {
  const response = await fetch(url, options);
  return response.status === 404 ? fetch(url, {...options, cache: 'reload'}) : response;
}

// The same for a file that is asked for once in a visit: again after a while each time, some minute and a half in all.
export const WAITS_S = [2, 3, 5, 5, 5, 10, 10, 15, 15, 20];
export async function fetchPatiently(url, options, waits = WAITS_S) {
  let response = await fetchNamed(url, options);
  for (const seconds of waits) {
    if (response.status !== 404) break;
    await new Promise(resolve => setTimeout(resolve, 1000 * seconds));
    response = await fetchNamed(url, options);
  }
  return response;
}

export const pause = seconds => new Promise(resolve => setTimeout(resolve, 1000 * seconds));

// The JSON of a file that is needed only while `wanted` says so, or null once it is not. Just after a release a file can be missing
// for a moment, and a phone can be offline for one: it is asked for again, ever later, after each of `waits`. `tried` hears of every
// failure.
export async function readWanted(url, {load = fetchNamed, wait = pause, waits = WAITS_S, wanted, tried = () => {}}) {
  for (let tries = 0; ; tries++) {
    try {
      const response = await load(url, {priority: 'low'});
      if (!response.ok) throw new Error('HTTP ' + response.status);
      return await response.json();
    } catch (error) {
      tried();
      if (tries === waits.length) throw error;
      await wait(waits[tries]);
      if (!wanted()) return null;
    }
  }
}
