// SPDX-License-Identifier: GPL-3.0-or-later
// Vite gets display rows only. Never read commit authors or the host's GitHub credentials.
import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {creditPeople} from './credit-people.mjs';
import {publicPulls} from './public-pulls.mjs';

const read = file => JSON.parse(readFileSync(file, 'utf8'));
const git = (cwd,...args) => execFileSync('git',args,{cwd,encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim();
const validSha = sha => /^[0-9a-f]{40}$/.test(sha);

async function github(path) {
  const response = await fetch('https://api.github.com'+path, {
    redirect:'error', signal:AbortSignal.timeout(12000),
    headers:{Accept:'application/vnd.github+json','User-Agent':'Tyaicoon-credits'}
  });
  if (!response.ok) throw Error('Public metadata unavailable');
  return response.json();
}

// A depth-one checkout cannot prove ancestry. Ask for commits reachable from
// this exact object, never a moving main or a date-based approximation.
async function history(repo, pin, request) {
  const commits = new Set();
  for (let page=1; ; page++) {
    const rows = await request('/repos/'+repo+'/commits?sha='+pin+'&per_page=100&page='+page);
    if (!Array.isArray(rows) || (!commits.size && rows[0]?.sha !== pin)) throw Error('Invalid history');
    for (const {sha} of rows) {
      if (!validSha(sha)) throw Error('Invalid commit');
      commits.add(sha);
    }
    if (rows.length < 100) return commits;
  }
}

export async function buildCredits(root, {refresh=process.env.CREDITS_REFRESH==='1',requireSnapshot=process.env.CREDITS_REQUIRE_SNAPSHOT==='1',request=github}={}) {
  const lock = join(root,'tyaicoon.lock');
  const host = existsSync(lock);
  const source = host ? join(root,'.tyaicoon') : root;
  const engine = read(join(source,'configs/contributors.json'));
  const city = host ? read(join(root,'configs/contributors.json')) : null;
  const policy = {...engine.policy,...city?.policy};
  const cache = join(root,'generated','public-credits');
  let pin, ancestors;
  try {
    pin = host ? readFileSync(lock,'utf8').trim() : git(source,'rev-parse','HEAD');
    if (!validSha(pin)) throw Error('Invalid engine revision');
    if (git(source,'rev-parse','--is-shallow-repository') === 'false')
      ancestors = new Set(git(source,'rev-list',pin).split('\n'));
  } catch { /* An archive without Git still has its checked-in credits. */ }
  async function load(scope, config) {
    const repo = config.repository;
    const revision = scope === 'engine' ? pin : 'main';
    const file = join(cache,scope+'.json');
    const select = rows => rows.filter(r=>r.scope===scope && validSha(r.sha) &&
      (scope==='city' || !ancestors || ancestors.has(r.sha)));
    let previous, savedAt;
    try {
      const saved = read(file);
      if (saved.repository === repo && (saved.revision === revision || ancestors?.has(saved.revision))) {
        const rows = select(saved.rows);
        creditPeople(rows,policy);
        previous = rows;
        savedAt = saved.updated;
      }
    } catch { /* Empty or damaged cache. */ }
    if (refresh) {
      try {
        if (scope==='engine' && !ancestors) {
          if (!validSha(pin)) throw Error('Missing engine pin');
          ancestors = await history(repo,pin,request);
        }
        const accepted = select(await publicPulls(repo,scope,request));
        // A truncated response must not erase a previously verified credit.
        const numbers = new Set(accepted.map(row=>row.number));
        if (previous?.some(row=>!numbers.has(row.number))) throw Error('Incomplete public history');
        creditPeople(accepted,policy);
        mkdirSync(cache,{recursive:true});
        const tmp = file+'.'+process.pid+'.tmp';
        writeFileSync(tmp,JSON.stringify({repository:repo,revision,updated:new Date().toISOString(),rows:accepted}));
        renameSync(tmp,file);
        return accepted;
      } catch {
        if (!previous && requireSnapshot) throw Error('No verified '+scope+' credit snapshot for this release');
        console.warn('Public refresh unavailable. Using '+scope+' credits from '+(savedAt || 'the local snapshot')+'.');
      }
    }
    return previous ?? [];
  }
  const engineRows = await load('engine',engine);
  const cityRows = city ? await load('city',city) : [];
  const baseline = engine.baseline.filter(r=>!ancestors || ancestors.has(r.sha)).map(r=>({...r,scope:'engine'}));
  return creditPeople([...engineRows,...cityRows,...baseline],policy);
}
