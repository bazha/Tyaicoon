import './credits.css';
import {citySources,factDateLabel,webLink} from './credit-sources.js';
import three from '../../node_modules/three/LICENSE?raw';
import bvh from '../../node_modules/three-mesh-bvh/LICENSE?raw';
import mesh from '../../node_modules/meshoptimizer/LICENSE.md?raw';
import barlow from './fonts/OFL-Barlow.txt?raw';

function el(tag, text, cls) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}
function link(text, url) {
  const a = el('a',text);
  a.href = url;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  return a;
}
function section(root,title) {
  const details = el('details');
  details.append(el('summary',title));
  root.append(details);
  return details;
}

function contributorLink([, name, url]) {
  const href = webLink(url);
  return href?.startsWith('https://') ? link(name, href) : null;
}

async function register(root, profile, data, scene) {
  const intro = el('section');
  root.append(intro);
  if (profile) {
    intro.append(el('h3',profile.city + ' · Original city artwork'),
      el('p',profile.year ? '© '+profile.year+' '+profile.author : profile.author));
    if (profile.cityLicense && webLink(profile.cityLicenseUrl))
      intro.append(link(profile.cityLicense, profile.cityLicenseUrl));
    if (profile.adaptation) intro.append(el('p',profile.adaptation));
    intro.append(el('p','Third-party data, references, trademarks and software retain their own terms.'));
    if (webLink(profile.repository)) intro.append(link(profile.harness+' · GPL-3.0-or-later', profile.repository));
  }
  if (data.sources?.some(s => /openstreetmap/i.test([s.name,s.url].join(' '))) || profile?.usesOSM)
    intro.append(el('h3','Geography'),link('© OpenStreetMap contributors','https://www.openstreetmap.org/copyright'),
    document.createTextNode(' · '),link('ODbL 1.0','https://opendatacommons.org/licenses/odbl/1-0/'));
  const ortho = data.base?.ground_imagery?.source;
  if (ortho?.map_credit) {
    const p = el('p',ortho.map_credit+' · ');
    if (webLink(ortho.license_evidence)) p.append(link(ortho.name,ortho.license_evidence));
    intro.append(p);
  }
  const factsDate = factDateLabel(data.facts?.built);
  if (factsDate) intro.append(el('p',factsDate));
  if (data.liveTransit?.date) intro.append(el('p','Transit service date '+data.liveTransit.date));
  const sources = el('div');
  root.append(sources);
  const notices = section(root,'Type & software');
  for (const [name,text] of [['Barlow Semi Condensed',barlow],['Three.js',three],['three-mesh-bvh',bvh],['meshoptimizer',mesh]]) {
    section(notices,name).append(el('pre',text));
  }
  for (const name of ['big-shoulders-display','syne','unbounded']) {
    notices.append(link(name.replaceAll('-',' ')+' · SIL OFL','/fonts/intro/OFL-'+name+'.txt'),el('br'));
  }
  function draw(facts) {
    sources.replaceChildren();
    for (const [title, rows] of citySources(data,facts)) {
      const group = section(sources,title+' · '+rows.length);
      group.addEventListener('toggle', () => {
        if (!group.open || group.childElementCount > 1) return;
        for (const row of rows) {
          const item = el('article');
          item.append(row.url ? link(row.name,row.url) : el('b',row.name));
          if (row.date) item.append(el('small',row.date));
          if (row.credit) item.append(el('p',row.credit));
          if (row.terms) item.append(row.license ? link(row.terms,row.license) : el('p',row.terms));
          group.append(item);
        }
      });
    }
  }
  if (!data.facts?.file) return draw();
  const url = new URL('sources.json',new URL(data.facts.file,scene));
  const note = el('p','Loading source records…');
  sources.append(note);
  try {
    if (url.origin !== location.origin) throw Error();
    const response = await fetch(url);
    if (!response.ok) throw Error();
    draw(await response.json());
  } catch {
    draw();
    sources.prepend(el('p','Additional register records unavailable.'));
    if (url.origin === location.origin && webLink(url.href)) sources.append(link('Open source file',url.href));
  }
}

// Keep the whole roll in the accessibility tree. No timers run while reading.
function compose(roll, profile, people) {
  const groups = profile.groups ?? {};
  const author = [profile.role,profile.author,profile.authorUrl || profile.linkedin];
  const known = new Set();
  function unique(rows) {
    return rows.filter(([,name,url])=>{
      const key = url || name;
      if (known.has(key)) return false;
      known.add(key);
      return true;
    });
  }
  const local = unique([author,...(groups.people ?? []),...people.city]);
  const engine = unique(people.engine);
  function group(title, rows, cls='') {
    if (!rows?.length) return;
    const block = el('section',null,cls);
    block.append(el('h2',title));
    for (const row of rows) {
      const item = el('article');
      const heading = el('h3');
      heading.append(contributorLink(row) ?? row[1]);
      item.append(heading,el('p',row[0]));
      if (row === author && profile.authorUrl && profile.linkedin && webLink(profile.linkedin))
        item.append(link('LinkedIn',profile.linkedin));
      block.append(item);
    }
    roll.append(block);
  }
  group('City team',local,'film-people');
  group('Engine contributors',engine,'film-people');
  group('Credits',profile.cards?.filter(row=>!profile.repository || row[1]!==profile.harness));
  const projects = [];
  if (profile.repository)
    projects.push(['City construction & game engine',profile.harness,profile.repository]);
  if (profile.cityRepository) projects.push(['City repository',profile.city,profile.cityRepository]);
  group('Projects',projects);
  group('Models & tools',groups.tools);
  group('Data sources',groups.data);
  group('Acknowledgements',groups.thanks);
}

export function openCredits({profile,data,scene,reducedMotion,title}) {
  const dialog = el('dialog',null,'film');
  dialog.setAttribute('aria-label','Who made it?');
  dialog.innerHTML = `
    <header><span>Credits</span><button class="film-close" aria-label="Back to map" autofocus>Back to map <b aria-hidden="true">×</b></button></header>
    <div class="film-title"></div>
    <div class="film-roll" tabindex="0" role="region" aria-label="Credits"></div>
    <section class="film-list" hidden tabindex="0" aria-label="Data and licences"></section>
    <footer>
      <button class="film-play">Play credits</button>
      <button class="film-next" aria-label="Next credit" title="Next section">↓</button>
      <button class="film-switch" aria-expanded="false">Data & licences</button>
    </footer>`;
  const find = selector => dialog.querySelector(selector);
  const roll = find('.film-roll'), list = find('.film-list'), toggle = find('.film-switch');
  const play = find('.film-play'), next = find('.film-next');
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  const hasReel = !!(profile?.groups || profile?.cards?.length);
  find('.film-title').textContent = title || profile?.city || data.title;
  if (hasReel) compose(roll,profile,__CREDIT_PEOPLE__);
  let frame = 0, loaded = false;
  function pause() {
    cancelAnimationFrame(frame);
    frame = 0;
    play.textContent = 'Play credits';
    play.classList.remove('playing');
  }
  function controls() {
    pause();
    play.hidden = roll.hidden || reducedMotion || motion.matches;
    next.hidden = roll.hidden;
  }
  const atEnd = () => roll.scrollTop + roll.clientHeight >= roll.scrollHeight-1;
  function position() {
    const end = atEnd();
    if (end === next.classList.contains('back')) return;
    next.classList.toggle('back',end);
    next.textContent = end ? '↑' : '↓';
    next.title = end ? 'Back to top' : 'Next section';
    next.setAttribute('aria-label',end ? 'Back to top' : 'Next credit');
  }
  play.onclick = () => {
    if (frame) return pause();
    if (atEnd()) roll.scrollTop = 0;
    let y = roll.scrollTop, last = performance.now();
    function advance(now) {
      y += Math.min(100,now-last)*.032;
      last = now;
      roll.scrollTop = y;
      if (atEnd()) pause();
      else frame = requestAnimationFrame(advance);
    }
    play.textContent = 'Pause credits';
    play.classList.add('playing');
    frame = requestAnimationFrame(advance);
  };
  function jump(direction) {
    pause();
    const stops = [...roll.querySelectorAll('section')].map(node=>node.offsetTop);
    if (direction > 0) roll.scrollTop = atEnd() ? 0 : (stops.find(y=>y>roll.scrollTop+2) ?? roll.scrollHeight);
    else roll.scrollTop = stops.reverse().find(y=>y<roll.scrollTop-2) ?? 0;
  }
  next.onclick = () => jump(1);
  roll.addEventListener('pointerover',event=>{ if (event.target.closest('a')) pause(); });
  roll.addEventListener('scroll',position,{passive:true});
  for (const event of ['pointerdown','wheel','focusin']) roll.addEventListener(event,pause,{passive:true});
  function sources(on) {
    pause();
    list.hidden = !on;
    roll.hidden = on;
    toggle.textContent = on ? 'Back to credits' : 'Data & licences';
    toggle.setAttribute('aria-expanded',String(on));
    controls();
    if (on && !loaded) {
      loaded = true;
      register(list,profile,data,scene);
    }
    (on ? list : roll).focus({preventScroll:true});
  }
  dialog.onkeydown = event => {
    event.stopPropagation();
    if (roll.hidden) return;
    if (['ArrowLeft','ArrowRight'].includes(event.key)) {
      event.preventDefault();
      jump(event.key==='ArrowRight' ? 1 : -1);
    } else if (['Tab','ArrowUp','ArrowDown','Home','End','PageUp','PageDown'].includes(event.key)) pause();
  };
  find('.film-close').onclick = () => dialog.close();
  toggle.onclick = () => sources(list.hidden);
  motion.addEventListener('change',controls);
  dialog.addEventListener('close',()=>{
    pause();
    motion.removeEventListener('change',controls);
    dialog.remove();
  },{once:true});
  document.body.append(dialog);
  dialog.showModal();
  controls();
  if (hasReel) position();
  if (!hasReel) {
    toggle.hidden = true;
    sources(true);
  }
}
