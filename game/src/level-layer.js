// SPDX-License-Identifier: GPL-3.0-or-later
import {prepareCrossing, crossingState} from './level-crossing.js';
import {createLevelBarrier} from './level-barrier.js';
import {createLevelPeople} from './level-people.js';

export function createLevelCrossings({scene,model,profiles,gaugeMm,trips,clock,controls,phone,showBoard,tracking}) {
  const sites=profiles.map(profile=>prepareCrossing({...profile,gaugeMm},trips,model));
  const live=new Map();
  let active=[], replay=null, panel, button;
  if (showBoard) {
    panel=document.createElement('div');
    panel.className='rail-board crossing-panel';
    panel.hidden=true;
    button=document.createElement('button');
    button.className='rail-toggle';
    button.onclick=()=>{ if (replay) clock.playAt(replay.repeatDaily ? clock.serviceDate() : replay.date, Math.max(0,replay.start-6),1); };
    panel.append(button);
    document.body.append(panel);
  }
  function release(site) {
    const assets=live.get(site);
    assets?.barrier.dispose();
    assets?.people?.dispose();
    live.delete(site);
  }
  function tick() {
    const time=clock.localSeconds(), date=clock.serviceDate(), target=controls.target;
    let changed=false, nearest=100;
    active=[];
    replay=null;
    for (const site of sites) {
      const distance=Math.hypot(site.x-target.x,site.z-target.z);
      let assets=live.get(site);
      if (distance>(phone?300:480)) {
        if (assets) { release(site); changed=true; }
        continue;
      }
      const state=crossingState(site,date,time);
      const elevation=model.elevation(site.x,site.z);
      if (!assets || Math.abs(elevation-assets.elevation)>.025) {
        release(site);
        assets={elevation,barrier:createLevelBarrier({scene,model,site}),
          people:site.walkers ? createLevelPeople({scene,model,site,phone}) : null};
        live.set(site,assets);
        changed=true;
      }
      if (assets.time!==time || assets.date!==date) {
        assets.barrier.update(state);
        assets.counts=assets.people?.update(state);
        assets.date=date;
        assets.time=time;
        changed=true;
      }
      active.push({...site,...state,people:assets.counts});
      if (button && distance<nearest && !tracking() && site.events.length) {
        nearest=distance;
        replay=state.next ?? site.events.find(e=>e.date===date) ?? site.events[0];
        const stamp=new Date(Math.round(replay.firstAt)*1000).toISOString().slice(11,16);
        const label=(state.closed?'Replay':'Watch')+' train '+replay.numbers.join(' + ')+' · '+stamp;
        if (button.textContent!==label) button.textContent=label;
        button.title=site.name+' · '+(replay.repeatDaily ? date+' · Simulated daily repeat' : replay.date);
      }
    }
    if (panel) panel.hidden=!replay;
    return changed;
  }
  return {tick,traffic:()=>active,stats:()=>active.map(({events,road,windows,...state})=>({...state,holds:windows.length})),
    dispose(){ for (const site of live.keys()) release(site); panel?.remove(); }};
}
