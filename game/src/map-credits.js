// SPDX-License-Identifier: GPL-3.0-or-later
// The credits of the map: a line for each source in the panel (#credits), and what a source wants said beside the map (#map-credits).
// The sources of the manifest stand for the whole visit (creditsFor in main.js). In a city joined from many districts the file of a
// district brings its own (`sources`, calendar-areas.js), and their lines come and go with it, so the panel does not grow with the
// city. The elements are given.
const OSM = {name: '© OpenStreetMap contributors', url: 'https://www.openstreetmap.org/copyright'};

export function sourceNode(value) {
  const name = typeof value === 'string' ? value : value?.name ?? value?.id ?? value?.url;
  const link = typeof value === 'object' && value?.url ? value.url : name;
  if (typeof link === 'string' && /^https?:\/\//i.test(link)) {
    const anchor = document.createElement('a');
    anchor.href = link;
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
    anchor.textContent = name;
    return anchor;
  }
  return document.createTextNode(name ?? 'Unavailable');
}

// Appends the credits of one source to `credits` and `mapCredits`. `whole`: the elements that these are parts of, if they are.
export function appendSource(source, {credits, mapCredits, title, whole = [credits, mapCredits]}) {
  if (/openstreetmap/i.test(`${source.name} ${source.url}`)) {
    [credits, mapCredits].forEach((target, i) => {
      if (!whole[i].querySelector(`a[href="${OSM.url}"]`)) target.append(sourceNode(OSM));
    });
    return;
  }
  if (source.status === 'Synthetic' && !whole[1].textContent) mapCredits.textContent = 'Fictional district · ' + title;
  const line = document.createElement('p');
  line.append(sourceNode(source));
  if (source.attribution) line.append(` · ${source.attribution}`);
  if (source.license) line.append(' · ', sourceNode({name: source.license, url: source.license_url}));
  credits.append(line);
  if (source.map_credit) {
    mapCredits.append(' · ', sourceNode({name: source.map_credit, url: source.url}));
    if (source.license_url) mapCredits.append(' (', sourceNode({name: source.license, url: source.license_url}), ')');
  }
}

// Two records are the same source by the rule of the harness (merged_manifest in scene_tiles.py): the same url, or without one the
// same record.
export const sourceKey = source => source.url || JSON.stringify(Object.entries(source).sort(([a], [b]) => a < b ? -1 : 1));

// The credits of the districts loaded, after those of the manifest (`sources`), which stay as they are.
export function createAreaCredits({credits, mapCredits, title, sources = []}) {
  const known = new Set(sources.map(sourceKey)), whole = [credits, mapCredits];
  const lines = document.createElement('div'), besideMap = document.createElement('span');
  lines.style.display = 'contents';   // its lines are rows of the panel's grid
  credits.append(lines);
  mapCredits.append(besideMap);
  let shown = [];
  return {
    // The sources of the districts loaded now, in place of those before.
    show(list) {
      shown = [...new Map(list.filter(source => !known.has(sourceKey(source))).map(source => [sourceKey(source), source])).values()];
      lines.replaceChildren();
      besideMap.replaceChildren();
      for (const source of shown) appendSource(source, {credits: lines, mapCredits: besideMap, title, whole});
    },
    sources: () => shown,
  };
}
