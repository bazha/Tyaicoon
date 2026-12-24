import assert from 'node:assert/strict';
import test from 'node:test';
import {createCalendarAreas} from '../src/calendar-areas.js';
import {appendSource, createAreaCredits} from '../src/map-credits.js';
import {clockFormatter} from '../src/start-time.js';

// As much of a page as the credits need.
class Node {
  constructor(tag, text = '') { Object.assign(this, {tag, text, nodes: [], style: {}}); }
  get textContent() { return this.text + this.nodes.map(node => node.textContent).join(''); }
  set textContent(text) { this.text = text; this.nodes = []; }
  append(...nodes) { this.nodes.push(...nodes.map(node => typeof node === 'string' ? new Node('#text', node) : node)); }
  replaceChildren() { this.textContent = ''; }
  all(tag) { return this.nodes.flatMap(node => [...node.tag === tag ? [node] : [], ...node.all(tag)]); }
  querySelector(selector) { return this.all('a').find(node => selector === `a[href="${node.href}"]`) ?? null; }
}
test.beforeEach(() => { globalThis.document = {createElement: tag => new Node(tag), createTextNode: text => new Node('#text', text)}; });
test.afterEach(() => { delete globalThis.document; });

const survey = {name: 'Example survey', url: 'https://example.org/survey', license: 'CC BY 4.0', attribution: 'Example office'};
const market = {name: 'Market notice', url: 'https://example.org/market', map_credit: '© Market'};
const osm = {name: 'OpenStreetMap', url: 'https://www.openstreetmap.org'};
const own = i => ({name: 'Notice ' + i, url: 'https://example.org/notice/' + i});
const tasks = async () => { for (let i = 0; i < 3; i++) await new Promise(resolve => setImmediate(resolve)); };

function page(sources = []) {
  const credits = new Node('footer'), mapCredits = new Node('span');
  for (const source of sources) appendSource(source, {credits, mapCredits, title: 'Example'});
  return {credits, mapCredits, lines: () => credits.all('p').map(line => line.textContent)};
}

test('a source of the manifest has its line, its terms and its credit beside the map', () => {
  const {credits, mapCredits, lines} = page([{...own(0), status: 'Synthetic'}, survey, osm, market, osm]);
  assert.deepEqual(lines(), ['Notice 0', 'Example survey · Example office · CC BY 4.0', 'Market notice']);
  assert.equal(mapCredits.textContent, 'Fictional district · Example© OpenStreetMap contributors · © Market');
  assert.equal(credits.all('a').filter(node => /copyright/.test(node.href)).length, 1);
});

test('the sources of the districts come and go, and one that is there already is not repeated', () => {
  const {credits, mapCredits, lines} = page([survey]), area = createAreaCredits({credits, mapCredits, title: 'Example', sources: [survey]});
  const bare = {name: 'Diary', license: 'CC0 1.0'};
  area.show([market, {...survey}, osm, bare, {...market}, {license: 'CC0 1.0', name: 'Diary'}, {name: 'Diary'}]);
  assert.deepEqual(lines(), ['Example survey · Example office · CC BY 4.0', 'Market notice', 'Diary · CC0 1.0', 'Diary']);
  assert.deepEqual(area.sources().length, 4);
  assert.equal(mapCredits.textContent, ' · © Market© OpenStreetMap contributors');
  area.show([]);
  assert.deepEqual(lines(), ['Example survey · Example office · CC BY 4.0']);
  assert.deepEqual([mapCredits.textContent, credits.all('a').length, area.sources()], ['', 1, []]);
});

test('the number of credits follows the districts loaded, not the length of the index', async () => {
  const tour = async count => {
    const areas = Array.from({length: count}, (_, i) => ({id: 'd' + i, bbox: [20 * i, 0, 20 * i + 2, 2], file: `d${i}.json`}));
    const {credits, mapCredits, lines} = page([survey]), area = createAreaCredits({credits, mapCredits, title: 'Example', sources: [survey]});
    // Each district has a source of its own, one that all share and one of the manifest; the third has none.
    const calendar = createCalendarAreas({areas, baseUrl: 'https://example.org/town/', formatter: clockFormatter('Etc/UTC'),
      project: ([lon, lat]) => [lon * 1000, -lat * 1000], reach: 10500, onChange: () => area.show(calendar.sources()),
      load: async url => ({ok: true, json: async () => {
        const i = Number(url.pathname.match(/\d+/)[0]);
        return {version: 1, decorations: [], ...(i !== 2 && {sources: [own(i), market, survey]})};
      }})});
    const seen = [];
    for (const x of [1000, 11000, 21000, 41000, 1000]) {   // the first, both, the second, the third, the first from memory
      calendar.update({x, y: 100, z: -1000});
      await tasks();
      seen.push(lines().slice(1));
    }
    return seen;
  };
  const few = await tour(3);
  assert.deepEqual(few, [['Notice 0', 'Market notice'], ['Notice 0', 'Market notice', 'Notice 1'], ['Notice 1', 'Market notice'], [], ['Notice 0', 'Market notice']]);
  assert.deepEqual(await tour(300), few);
});
