import test from 'node:test';
import assert from 'node:assert/strict';
import {publicPulls} from '../scripts/lib/public-pulls.mjs';

const repo = 'example/city';
const meta = {private:false, visibility:'public', full_name:repo, default_branch:'main'};
const pr = (number, extra = {}) => ({number, merged_at:'2026-01-01', merge_commit_sha:'a'.repeat(40),
  base:{ref:'main', repo:{full_name:repo}}, user:{type:'User', login:'builder'},
  title:'Private text', body:'Private text', ...extra});
const fetchPages = pages => async path => path === '/repos/' + repo ? meta :
  pages[Number(new URL('https://api.github.com' + path).searchParams.get('page')) - 1];

test('reads public merged main requests across pages and deduplicates', async () => {
  const first = Array.from({length:100}, (_, i) => pr(i + 1));
  const result = await publicPulls(repo, 'engine', fetchPages([first, [pr(1), pr(101)]]));
  assert.equal(result.length, 101);
  assert.deepEqual(result[100], {scope:'engine', number:101, sha:'a'.repeat(40), login:'builder'});
  assert(!JSON.stringify(result).includes('Private text'));
});

test('rejects private, unexpected repositories and branches', async () => {
  for (const change of [{private:true}, {visibility:'internal'}, {full_name:'other/city'}, {default_branch:'dev'}])
    await assert.rejects(publicPulls(repo, 'city', async () => ({...meta, ...change})));
  await assert.rejects(publicPulls('../bad', 'city', async () => meta));
});

test('filters unmerged, invalid, bot and foreign requests', async () => {
  const pulls = [pr(1,{merged_at:null}), pr(2,{merge_commit_sha:null}), pr(3,{user:{type:'Bot',login:'bot'}}),
    pr(4,{base:{ref:'dev',repo:{full_name:repo}}}), pr(5,{base:{ref:'main',repo:{full_name:'other/city'}}}),
    pr(6,{user:{type:'User',login:'bad[bot]'}}), pr(7), pr(8,{user:{type:'User',login:'copilot'}})];
  assert.deepEqual((await publicPulls(repo, 'city', fetchPages([pulls]))).map(r => r.number), [7]);
});

test('only explicit safe credit directives survive', async () => {
  const pulls = [
    pr(1,{body:'Notes\nCredit name: Ana Example\nCredit link: https://github.com/ana\nCredit role: Roof geometry'}),
    pr(2,{body:'Credit: hide\nCredit name: Secret Name'}),
    pr(3,{body:'Credit name: person@example.com\nCredit link: http://example.com\nCredit role: <script>'}),
    pr(4,{body:'Credit name: A\nCredit name: B\nCredit link: https://user:pass@example.com'}),
    pr(5,{body:'Credit link: https://example.com/?token=secret'})];
  const rows = await publicPulls(repo, 'city', fetchPages([pulls]));
  assert.equal(rows[0].name, 'Ana Example');
  assert.equal(rows[0].url, 'https://github.com/ana');
  assert.equal(rows[0].role, 'Roof geometry');
  assert.equal(rows[1].hidden, true);
  for (const row of rows.slice(2)) assert.deepEqual(Object.keys(row).sort(), ['login','number','scope','sha']);
  assert(!JSON.stringify(rows).includes('Secret Name'));
});

test('rejects unsafe links and honors hidden credits in long bodies', async () => {
  const links = ['https://example.com/a%40b.com', 'https://example.com/a@b.com',
    'https://example.local/path', 'https://server.internal/path', 'https://127.0.0.1/',
    'https://localhost/', 'https://example.com/a b', 'https://example.com/a\\b'];
  const pulls = links.map((url,i) => pr(i + 1,{body:'Credit link: ' + url}));
  pulls.push(pr(20,{body:'x'.repeat(100001) + '\n  cReDiT: HIDE  '}));
  pulls.push(pr(21,{user:{type:'User',login:'helper-bot'}}));
  const rows = await publicPulls(repo, 'city', fetchPages([pulls]));
  assert(rows.slice(0,links.length).every(row => !row.url));
  assert.equal(rows.at(-1).hidden, true);
  assert.equal(rows.length, links.length + 1);
});
