// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {build} from 'vite';
import {buildCredits} from '../scripts/lib/credit-build.mjs';

test('a shallow pinned build ships merged public people once and survives a failed refresh', async t => {
  const root = mkdtempSync(join(tmpdir(),'example-credits-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const pin = 'a'.repeat(40), old = 'b'.repeat(40), future = 'c'.repeat(40);
  writeFileSync(join(root,'tyaicoon.lock'),pin);
  for (const [dir,repo] of [['.tyaicoon','engine'],['','city']]) {
    mkdirSync(join(root,dir,'configs'),{recursive:true});
    writeFileSync(join(root,dir,'configs/contributors.json'), JSON.stringify({repository:'example/'+repo,baseline:[]}));
  }
  const pull = (number,login,sha,repo='example/engine') => ({
    number, user:{login,type:'User'}, merge_commit_sha:sha, merged_at:'2026-01-01',
    base:{ref:'main',repo:{full_name:repo}}, body:'unrelated@example.org'
  });
  const prs = [pull(1,'RiverMaker',old),pull(2,'NewerThanPin',future),{...pull(3,'Declined',pin),merged_at:null}];
  async function request(path) {
    const repo = path.split('/').slice(2,4).join('/');
    if (path.endsWith(repo)) return {full_name:repo,default_branch:'main',private:false,visibility:'public'};
    if (path.includes('/commits?')) {
      assert(path.includes('sha='+pin));
      return [{sha:pin},{sha:old}];
    }
    return repo==='example/engine' ? prs : [pull(4,'TownMaker',future,repo)];
  }
  const options = {refresh:true,request};
  const first = await buildCredits(root,options);
  assert.deepEqual(first.engine.map(r=>r[1]),['RiverMaker']);
  assert.deepEqual(first.city.map(r=>r[1]),['TownMaker']);
  prs.push({...pull(5,'RiverMaker',pin),body:'Credit role: River banks'});
  const next = await buildCredits(root,options);
  assert.deepEqual(next.engine,[['River banks','RiverMaker','https://github.com/RiverMaker']]);
  const offline = async ()=>{throw Error('offline');};
  assert.deepEqual(await buildCredits(root,{refresh:false,request:offline}),next);
  assert.deepEqual(await buildCredits(root,{refresh:true,request:offline,requireSnapshot:true}),next);
  const entry = join(root,'entry.js');
  writeFileSync(entry,'document.body.textContent=JSON.stringify(__CREDIT_PEOPLE__);');
  const bundle = await build({root,configFile:false,logLevel:'silent',define:{__CREDIT_PEOPLE__:JSON.stringify(next)},
    build:{write:false,rollupOptions:{input:entry}}});
  const code = bundle.output[0].code;
  assert.equal(code.split('"RiverMaker"').length-1,1);
  assert.match(code,/TownMaker/);
  assert.doesNotMatch(code,/Declined|NewerThanPin|unrelated@/);
  assert.doesNotMatch(readFileSync(join(root,'generated/public-credits/engine.json'),'utf8'),/unrelated@/);
  writeFileSync(join(root,'tyaicoon.lock'),future);
  await assert.rejects(buildCredits(root,{refresh:true,request:offline,requireSnapshot:true}),/No verified engine/);
});
