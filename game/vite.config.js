import {buildCredits} from './scripts/lib/credit-build.mjs';
import {execFileSync,execSync} from 'node:child_process';
import {createReadStream, mkdtempSync, readdirSync, readFileSync, rmSync, statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {defineConfig} from 'vite';
import {generatorHash} from './scripts/lib/generator-hash.mjs';

// __TILE_GENERATOR__: the generator version of baked HLOD parents (docs/PERFORMANCE.md 2.7), from the source of
// the modules this viewer is built from; tile-build.js uses a bundle's baked parents only when it matches. The
// dev server leaves it out (sources change while it runs), so there every parent is built at runtime.
// __BUILD__ {commit, time}: which build this is (build-id.js), shown in ?perf=1 and kept with the flight recorder's
// events, so a kill report says which build died. The same values go to dist/version.json, which the page fetches
// uncached at start to find out whether it is running a stale copy (version-check.js).
function buildId() {
  const git = command => { try { return execSync(command, {stdio: ['ignore', 'pipe', 'ignore']}).toString().trim(); } catch { return ''; } };
  const commit = (process.env.GITHUB_SHA ?? git('git rev-parse HEAD')).slice(0, 7) || 'unknown';
  const dirty = !process.env.GITHUB_SHA && git('git status --porcelain -- src index.html') ? '+' : '';
  return {commit: commit + dirty, time: new Date().toISOString().slice(0, 16) + 'Z'};
}

// Start in time (src/start-page.js, docs/GAME-SHELL.md): a small classic script, bundled from the viewer's own clock
// and sky modules with the bundled daylight profiles, inlined as the first element of <body>. It runs before the
// first paint and needs no request of its own.
// A configured scene has a reviewed board. OPENING_BOARD can select a local study
// for a preview, or be set to an empty string to disable the opening.
function postcardSettings(file, scene, district) {
  if (file === '' || (!scene && !file)) return null;
  if (!scene) throw Error('A postcard needs VITE_DEFAULT_SCENE');
  const board = file ? JSON.parse(readFileSync(file, 'utf8'))
    : district ?? JSON.parse(readFileSync(new URL('../configs/openings.json', import.meta.url), 'utf8'))[scene];
  if (!board) return null;
  const {opening, studies} = board;
  if (board.version !== 1 || !studies.length || studies.length > 8) throw Error('Invalid opening board');
  const shots = studies.map(study => {
    const shot = opening.shots.find(s => s.id === study.shot);
    if (study.style !== 'postcard' || !shot || shot.assessment !== 'proposed') throw Error('Expected a reviewed postcard shot');
    return {study, landmark:shot.landmark};
  });
  const {title, greetings, absence_days} = opening;
  return {scene,title,greetings,absence_days,shots,framed:board===district};
}

// Run as soon as the status markup has been parsed, before the viewer module.
function showStreetPair(profiles) {
  if (!document.body.classList.contains('game-view')) return;
  const scene = new URLSearchParams(location.search).get('scene');
  const profile = profiles.find(p=>p.scene === (scene || p.defaultScene));
  if (!profile) return;
  const root = document.querySelector('.street-pair');
  const key = 'street-pair.' + profile.scene;
  let index = 0;
  try {
    index = Math.max(0,parseInt(sessionStorage.getItem(key),10)) % profile.pairs.length || 0;
    if (!window.__postcard) sessionStorage.setItem(key, String(index + 1));
  } catch {}
  root.querySelector('.street-kicker').textContent = profile.city + ' · Street names';
  root.querySelectorAll('.street-word').forEach((el,i) => {
    const [name,meaning] = profile.pairs[index][i];
    el.querySelector('b').textContent = name;
    el.querySelector('span').textContent = meaning;
  });
  root.hidden = false;
}

function streetProfiles() {
  const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'configs');
  const read = name => JSON.parse(readFileSync(join(dir,name),'utf8'));
  return readdirSync(dir).filter(name=>name.endsWith('-entry.json')).map(file=>{
    const config = read(file);
    const {glosses} = read(read(config.facts).cards);
    const pairs = config.street_pairs.map(pair=>pair.map(name=>{
      if (!glosses[name]) throw Error('Missing street translation: ' + name);
      return [name,glosses[name]];
    }));
    return {scene:config.scene,city:config.city,pairs,defaultScene:process.env.VITE_DEFAULT_SCENE};
  });
}

function startPageScript(postcard, clock, scene) {
  let code = null, request = null;
  return {
    name: 'start-page',
    async transformIndexHtml(html, context) {
      if (context.path.endsWith('/aircraft.html') || context.path.endsWith('/flight-day.html')) return;
      if (!code) {
        const root = dirname(fileURLToPath(import.meta.url));
        const configs = join(root, '..', 'configs');
        const profiles = readdirSync(configs).filter(name => name.endsWith('-daylight.json')).sort().map(name => {
          const {timeZone, date, latitude, longitude} = JSON.parse(readFileSync(join(configs, name), 'utf8'));
          return {timeZone, date, latitude, longitude};
        });
        if (clock) profiles.unshift(clock);
        const {build} = await import('esbuild');
        const extra = postcard ? `import {paintPostcard} from './src/postcard-page.js'; paintPostcard(${JSON.stringify(postcard).replaceAll('<','\\u003c')},page,${JSON.stringify(profiles)},${process.env.VITE_CITY_TRAVEL==='1'});` : '';
        const transfer = process.env.VITE_CITY_TRAVEL==='1'
          ? "import {showTransfer} from './src/journey-cover.js'; if(page.game) showTransfer(new URLSearchParams(location.search));" : '';
        const inline = async contents => (await build({bundle: true, write: false, minify: true, format: 'iife', target: 'es2020',
          stdin: {contents, resolveDir: root, loader: 'js'}})).outputFiles[0].text.trim();
        request = await inline(`import {requestScene} from './src/scene-request.js'; requestScene(window, ${JSON.stringify(scene)});`);
        code = await inline(`import {applyStartPage} from './src/start-page.js'; const page=applyStartPage(document, window, ${JSON.stringify(profiles)}); ${transfer} ${extra}`);
      }
      const pairs = JSON.stringify(streetProfiles()).replaceAll('<','\\u003c');
      // The request goes before the style sheet, since a script behind one waits until it has downloaded, and after the
      // character set, which browsers look for in the first 1024 bytes only.
      return {html: html.replace(/<meta charset=[^>]*>/i, tag => `${tag}\n    <script>${request}</script>`),
        tags: [{tag: 'script', children: code, injectTo: 'body-prepend'},
          {tag: 'script', children: '(' + showStreetPair.toString() + ')(' + pairs + ');', injectTo: 'body'}]};
    },
  };
}

// asset-guard.js at the top of the page, with the names of the page's own scripts and styles and of those loaded later. The
// bundle is complete here, workers included.
function assetGuard() {
  let code = null, base = '/';
  return {name: 'asset-guard', apply: 'build', configResolved(config) { base = config.base; }, transformIndexHtml: {order: 'post', async handler(html, {bundle, chunk, path}) {
    if (!bundle || path.endsWith('/aircraft.html') || path.endsWith('/flight-day.html')) return;
    const needed = new Set();
    const visit = file => {
      const item = bundle[file];
      if (!item || needed.has(file)) return;
      needed.add(file);
      for (const next of [...item.imports ?? [], ...item.viteMetadata?.importedCss ?? []]) visit(next);
    };
    visit(chunk.fileName);
    const others = Object.keys(bundle).filter(file => /\.(js|css|wasm|woff2?)$/.test(file) && !needed.has(file));
    if (!code) {
      const {build} = await import('esbuild');
      code = (await build({bundle: true, write: false, minify: true, format: 'iife', globalName: 'assetGuard', target: 'es2020',
        entryPoints: [join(dirname(fileURLToPath(import.meta.url)), 'src/asset-guard.js')]})).outputFiles[0].text.trim();
    }
    const list = files => [...files].sort().map(file => base + file);
    const words = {updating: 'The city is being updated. It will open in a moment.', slow: 'Loading takes longer than usual.', reload: 'Reload'};
    const guard = `(function(){${code};assetGuard.guardAssets(window,${JSON.stringify({needed: list(needed), others: list(others), words})
      .replaceAll('<', '\\u003c')});})();`;
    // After the character set, which browsers look for in the first 1024 bytes only, and before anything that can fail.
    return html.replace(/<meta charset=[^>]*>/i, tag => `${tag}\n    <script>${guard}</script>`);
  }}};
}

// Serve the allowlisted package only. Keep the study, source cache and build diagnostics off HTTP.
function demoSite() {
  return {
    name: 'tyaicoon-local-scene',
    configureServer(server) {
      const root = join(dirname(fileURLToPath(import.meta.url)), '..');
      const run = (...args) => execFileSync(join(root,'city'), args, {cwd:root,stdio:'inherit'});
      const temp = mkdtempSync(join(tmpdir(), 'tyaicoon-dev-'));
      const cleanup = () => rmSync(temp,{recursive:true,force:true});
      server.httpServer?.once('close',cleanup);
      process.once('exit',cleanup);
      const configured = process.env.VITE_DEFAULT_SCENE;

      const url = configured || '/generated/harbor-tiles/scene.json';
      const id = url.match(/^\/generated\/([a-z0-9-]+-tiles)\/scene\.json$/)?.[1];
      if (!id) throw Error('Use /generated/<id>-tiles/scene.json for local development.');
      run('package',id,'--out',join(temp,'site'));
      server.middlewares.use('/generated/', (req,res) => {
        const path = req.url.split('?')[0];
        if (!/^\/?[a-z0-9-]+-tiles\/(facts\/)?[a-z0-9-]+\.(json|ctb)$/.test(path)) {
          res.writeHead(404).end();
          return;
        }
        const file = join(temp,'site','generated',path);
        if (!statSync(file,{throwIfNoEntry:false})?.isFile()) return res.writeHead(404).end();
        res.writeHead(200,{'Content-Type':path.endsWith('.json') ? 'application/json' : 'application/octet-stream','Cache-Control':'no-store'});
        createReadStream(file).pipe(res);
      });
    },
  };
}

export default defineConfig(async ({command,mode}) => {
  const build = command === 'build' ? buildId() : null;
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const scene = process.env.VITE_DEFAULT_SCENE || '/generated/harbor-tiles/scene.json';
  if (!build && !process.env.VITE_DEFAULT_SCENE)
    execFileSync(join(root,'city'), ['build','harbor','--tiles'], {cwd:root,stdio:'inherit'});
  const file = process.env.TYAICOON_MANIFEST ||
    (/^\/generated\/[a-z0-9-]+-tiles\/scene\.json$/.test(scene) && join(root,scene));
  const manifest = file && statSync(file,{throwIfNoEntry:false})?.isFile()
    ? JSON.parse(readFileSync(file, 'utf8')) : null;
  const opening = postcardSettings(process.env.OPENING_BOARD, scene, manifest?.presentation?.intro);
  const clock = manifest?.clock;
  const initialClock = clock && {timeZone:clock.timeZone,date:clock.date,latitude:clock.latitude,longitude:clock.longitude};
  return {
    // The catalogue is a separate opt-in site. City packages only build the game.
    ...(['aircraft','flights'].includes(mode) ? {publicDir:false} : {}),
    build: mode === 'flights'
      ? {outDir:'output/flight-site',rollupOptions:{input:{flights:'flight-day.html'}}}
      : mode === 'aircraft'
      ? {outDir:'output/aircraft-site', rollupOptions:{input:{aircraft:'aircraft.html'}}}
      : {},
    server: {host:'127.0.0.1'},
    // Keep worker URLs relative to the installed package in development.
    optimizeDeps: {exclude:['three-mesh-bvh']},
    // Workers are classic scripts, which cannot be split into chunks: the roof simplifier that the tile worker loads
    // with import() (geometry-optimize.js) is bundled into it. `worker.format: 'es'` would keep it a lazy chunk.
    worker: {rollupOptions: {output: {inlineDynamicImports: true}}},
    define: {__CREDIT_PEOPLE__:JSON.stringify(await buildCredits(root)),
      ...(build ? {__TILE_GENERATOR__: JSON.stringify(generatorHash()), __BUILD__: JSON.stringify(build)} : {})},
    plugins: [demoSite(),startPageScript(opening, initialClock, scene),assetGuard(),
      process.env.VITE_CITY_TRAVEL==='1' && {name:'city-travel',
        transformIndexHtml:()=>[{tag:'meta',attrs:{name:'tyaicoon-city',content:'1'},injectTo:'head'}]},
       ...(build ? [{
      name: 'version-file',
      generateBundle() { this.emitFile({type: 'asset', fileName: 'version.json', source: JSON.stringify(build) + '\n'}); },
    }] : [])],
  };
});
