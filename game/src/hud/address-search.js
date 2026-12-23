import {fold} from './places.js';
import {fetchNamed} from '../named-fetch.js';

const normal = value => fold(value).replace(/[.,]/g,' ').replace(/\s+/g,' ').trim();
const streetTypes = {gatve:'g', prospektas:'pr', aikste:'a', plentas:'pl', aleja:'al', skersgatvis:'skg', takas:'tak', kelias:'kel', akligatvis:'aklg'};
const suffixes = new Set(Object.values(streetTypes));

export function looksLikeAddress(text) {
  return /\d/.test(text) && /[a-z]{2}/.test(fold(text));
}

export function addressLookup(data, scene, origin) {
  if (data.version !== 1 || data.scene !== scene || data.origin.some((n,i)=>n!==origin?.[i])) {
    throw Error('Address index does not belong to this scene');
  }
  const towns = [...new Set(data.streets.map(row=>normal(row[1])))];
  const streets = data.streets.map(([name,town,houses]) => ({
    name, town, houses, parts:normal(name).split(' '), city:normal(town)
  }));
  const lookup = (query, limit=8) => {
    let text = normal(query);
    const city = towns.find(t=>text.startsWith(t+' ') || text.endsWith(' '+t));
    if (city) text = text.startsWith(city+' ') ? text.slice(city.length+1) : text.slice(0,-city.length-1);
    // Keep digits that belong to a street (for example 5-oji) in its name.
    const match = /^(.+?)\s+(\d+\s*[a-z]?(?:\s*k\s*\d+[a-z]?)?)$/.exec(text);
    if (!match) return [];
    const words = match[1].split(' ').map(w=>Object.hasOwn(streetTypes,w) ? streetTypes[w] : w);
    const number = match[2].replace(/ /g,'');
    const streetText = words.join(' ');
    const hits = [];
    for (const street of streets) {
      if (city && street.city!==city) continue;
      const parts = street.parts;
      if (!words.every(w => w.length === 1 || suffixes.has(w)
        ? parts.includes(w) : parts.some(p => p.startsWith(w)))) continue;
      const exactStreet = parts.join(' ') === streetText || parts.slice(0,-1).join(' ') === streetText;
      for (const house of street.houses.split(';')) {
        const [label,x,y] = house.split(',');
        const key = label.toLowerCase().replace(/ /g,'');
        if (!key.startsWith(number)) continue;
        const id = street.name + ' ' + label;
        const name = id + ', ' + street.town;
        const rank = (key===number ? 0 : 4) + (exactStreet ? 0 : 1);
        hits.push({rank, place:{name,kind:'address',id:name,lon:Number(x)/1e6,lat:Number(y)/1e6,
          distance:165,heading:0,tilt:43}, ranges:[[street.name.length+1,id.length]]});
      }
    }
    return hits.sort((a,b)=>a.rank-b.rank || a.place.name.length-b.place.name.length ||
      a.place.name.localeCompare(b.place.name)).slice(0,limit);
  };
  return lookup;
}

// Asset URLs are hashed by Vite. Only the matching city is fetched, on the first numbered query.
export function addressLoader(sceneUrl, origin, assets) {
  const path = new URL(sceneUrl,location.href).pathname;
  const key = /^\/generated\/([^/]+)\/scene\.json$/.exec(path)?.[1];
  const url = assets['../addresses/'+key+'.json'];
  if (!url) return null;
  return async () => {
    const response = await fetchNamed(url);
    if (!response.ok) throw Error('Address lookup unavailable');
    return addressLookup(await response.json(),path,origin);
  };
}
