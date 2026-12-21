// SPDX-License-Identifier: GPL-3.0-or-later
// The caller supplies only reviewed, merged public pull requests.
const loginPattern = /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/i;
const bot = login => /(?:\[bot\]|-bot)$/i.test(login);

function loginKey(value) {
  if (typeof value !== 'string' || !loginPattern.test(value)) throw new Error('Invalid public login');
  return value.toLowerCase();
}

function label(value) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 150 ||
      /[@\x00-\x1f\x7f]|:\/\//.test(value)) throw new Error('Invalid public credit text');
  return value.trim();
}

function publicUrl(value) {
  if (typeof value !== 'string' || /[\s\\]/.test(value)) throw new Error('Invalid public credit URL');
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
      !url.hostname.includes('.') || /^\d+(?:\.\d+){3}$/.test(url.hostname) ||
      /(?:^|\.)(?:localhost|local|internal)$/.test(url.hostname)) throw new Error('Invalid public credit URL');
  return value;
}

export function creditPeople(records, policy = {}) {
  if (!Array.isArray(records) || !policy || typeof policy !== 'object' || Array.isArray(policy))
    throw new Error('Invalid credit input');
  const aliases = new Map(), profiles = new Map();
  for (const [login, entry] of Object.entries(policy)) {
    const key = loginKey(login);
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) ||
        (entry.aliases !== undefined && !Array.isArray(entry.aliases)) ||
        (entry.hidden !== undefined && typeof entry.hidden !== 'boolean')) throw new Error('Invalid credit policy');
    if (profiles.has(key)) throw new Error('Duplicate credit policy');
    const profile = {hidden: entry.hidden === true, login};
    if (entry.name !== undefined) profile.name = label(entry.name);
    if (entry.role !== undefined) profile.role = label(entry.role);
    if (entry.url !== undefined) profile.url = publicUrl(entry.url);
    profiles.set(key, profile);
    for (const alias of [key, ...(entry.aliases || []).map(loginKey)]) {
      if (aliases.has(alias) && aliases.get(alias) !== key) throw new Error('Conflicting credit aliases');
      aliases.set(alias, key);
    }
  }
  const people = new Map();
  for (const record of records) {
    if (!record || typeof record.login !== 'string') throw new Error('Invalid credit record');
    if (bot(record.login)) continue;
    const login = loginKey(record.login);
    if (!['engine', 'city'].includes(record.scope) || !Number.isSafeInteger(record.number) || record.number < 1 ||
        (record.hidden !== undefined && typeof record.hidden !== 'boolean')) throw new Error('Invalid credit record');
    const key = aliases.get(login) || login;
    const profile = profiles.get(key) || {};
    const person = people.get(key) || {hidden: !!profile.hidden, records: []};
    person.hidden ||= record.hidden === true;
    person.records.push({
      scope: record.scope, number: record.number, login, originalLogin: record.login,
      role: record.role === undefined ? undefined : label(record.role),
      name: record.name === undefined ? undefined : label(record.name),
      url: record.url === undefined ? undefined : publicUrl(record.url),
    });
    people.set(key, person);
  }
  const result = {engine: [], city: []};
  for (const [key, person] of [...people].sort(([a], [b]) => a.localeCompare(b))) {
    if (person.hidden) continue;
    const profile = profiles.get(key) || {};
    const sorted = person.records.sort((a, b) => b.number - a.number || a.login.localeCompare(b.login));
    const engine = sorted.filter(r => r.scope === 'engine');
    const city = sorted.filter(r => r.scope === 'city');
    const login = profile.login || person.records.find(r => r.login === key)?.originalLogin || key;
    const name = profile.name || sorted.find(r => r.name)?.name || login;
    const url = profile.url || sorted.find(r => r.url)?.url || `https://github.com/${login}`;
    const roles = [];
    if (engine.length) roles.push(engine.find(r => r.role)?.role || profile.role || `Engine contributions · PR #${engine[0].number}`);
    if (city.length) roles.push(city.find(r => r.role)?.role || (engine.length ? undefined : profile.role) || `City contributions · PR #${city[0].number}`);
    const unique = [...new Set(roles)];
    let role = unique.join(' · ');
    if (role.length > 150) {
      const shorten = (s, limit) => s.length <= limit ? s : s.slice(0, limit - 1).trimEnd() + '…';
      const firstLimit = Math.min(unique[0].length, Math.max(73, 147 - unique[1].length));
      role = [shorten(unique[0], firstLimit), shorten(unique[1], 147 - firstLimit)].join(' · ');
    }
    result[engine.length ? 'engine' : 'city'].push([role, name, url]);
  }
  return result;
}
