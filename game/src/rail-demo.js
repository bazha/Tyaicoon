// SPDX-License-Identifier: GPL-3.0-or-later
import {journeyPath} from './rail-journey.js';
import {createFreightTrain, freightLength} from './rail-freight.js';
import {createSleeperTrain, sleeperLength} from './rail-sleeper.js';

// A playable excerpt of an already moving train. Keep both ends inside
// the reviewed alignment. Timings are illustrative, never passenger calls.
export function prepareDemo(demo, track, model) {
  const path=journeyPath(track.slice(0,demo.end+1),model);
  const length=(demo.kind==='freight' ? freightLength : sleeperLength)(demo.cars);
  if (length>=path.length) throw Error('Train exceeds the demonstration route');
  const start=demo.start.split(':').reduce((n,s)=>n*60+Number(s),0);
  return {...demo,path,length,start,finish:start+demo.duration};
}

export function demoState(run,time) {
  const fraction=Math.min(1,Math.max(0,(time-run.start)/run.duration));
  const distance=run.length/2+fraction*(run.path.length-run.length);
  return {distance,fraction,...run.path.pose(distance),doorOpen:0};
}

export function createRailDemos({network,model,scene,clock,controls,showBoard,reducedMotion,night}) {
  const runs=network.demonstrations.map(d=>prepareDemo(d,network.tracks[d.line],model));
  let active, train, following=false, wide=false, finished=false, previous, snapshot, resume, trackside;
  let panel, heading, progress, angle, side, action;
  function stop() {
    train?.dispose();
    active=train=snapshot=trackside=null;
    following=false;
    if (panel) panel.hidden=true;
  }
  function play(run) {
    if (!active) resume={live:clock.live,date:clock.serviceDate(),time:clock.localSeconds(),speed:clock.speed,pose:controls.pose()};
    stop();
    active=run;
    train=(run.kind==='freight' ? createFreightTrain : createSleeperTrain)(scene,run.cars);
    following=true;
    finished=wide=false;
    previous=run.start;
    clock.playAt(run.date,run.start,8);
    if (panel) {
      panel.hidden=false;
      heading.textContent=run.label+' · Demo';
      angle.textContent='Full train';
    }
  }
  function detach() { following=false; }
  function resumeFollow() {
    following=true;
    if (trackside && clock.speed===1) clock.playAt(active.date,clock.localSeconds(),trackside.speed);
    trackside=null;
  }
  controls.addEventListener('input',detach);
  if (showBoard) {
    panel=document.createElement('section');
    panel.className='rail-board rail-demo';
    panel.hidden=true;
    panel.innerHTML='<strong></strong><small></small><div><button></button><button>Trackside</button><button></button><button>Exit</button></div>';
    heading=panel.querySelector('strong');
    progress=panel.querySelector('small');
    const buttons=panel.querySelectorAll('button');
    [angle,side,action]=buttons;
    side.onclick=()=>{
      if (!active || !snapshot || finished) return;
      const ahead=Math.min(active.path.length,snapshot.distance+active.length/2+40);
      const p=active.path.pose(ahead);
      trackside={speed:trackside?.speed ?? clock.speed};
      following=false;
      controls.flyTo({target:{x:p.x,y:p.y+1.9,z:p.z},distance:30,
        azimuth:p.yaw+1.04,polar:1.33},{instant:reducedMotion});
      clock.playAt(active.date,clock.localSeconds(),1);
    };
    angle.onclick=()=>{
      wide=!wide;
      resumeFollow();
      angle.textContent=wide?'Locomotive':'Full train';
    };
    action.onclick=()=>{
      if (finished) play(active);
      else if (following) detach();
      else resumeFollow();
    };
    buttons[3].onclick=()=>{
      stop();
      controls.flyTo(resume.pose,{instant:reducedMotion});
      if (resume.live) clock.goLive();
      else clock.playAt(resume.date,resume.time,resume.speed);
    };
    document.body.append(panel);
  }
  function tick(camera) {
    if (!active) return false;
    const run=active, time=clock.localSeconds();
    if (clock.live || clock.serviceDate()!==run.date || time<run.start || time>run.finish+20) {
      stop();
      return true;
    }
    if (time>=run.finish && previous<run.finish) clock.playAt(run.date,run.finish,0);
    previous=time;
    finished=time>=run.finish;
    const state=demoState(run,time);
    const pose=d=>run.path.pose(state.distance+d);
    train.update(pose,night());
    const portrait=camera.aspect<.85;
    if (following) {
      const rise=run.highViewAfter == null ? 0 :
        Math.min(1,Math.max(0,(state.fraction-run.highViewAfter)/.04));
      const centre=wide ? (portrait ? .04*run.length : 0) : run.length/2-(portrait ? 13 : 17);
      const p=pose(centre), a=pose(centre-45), b=pose(centre+45);
      const yaw=Math.atan2(b.x-a.x,b.z-a.z);
      controls.flyTo({target:{x:p.x,y:p.y+1.9,z:p.z},
        distance:wide ? run.length*(portrait ? 2.12 : Math.max(1.15,1.8/camera.aspect)) : (portrait?107:57)+rise*12,
        ...(!reducedMotion && {azimuth:yaw+(wide?(portrait ? .24 : 1.29):.94),polar:wide?(portrait ? .64 : .92):1.19-.53*rise})},{instant:true});
    }
    if (panel) {
      side.hidden=finished;
      const where=run.route+' · '+Math.round(state.fraction*100)+'%';
      if (progress.textContent!==where) progress.textContent=where;
      const label=finished?'Replay':following?'Free camera':'Follow';
      if (action.textContent!==label) action.textContent=label;
    }
    snapshot={id:run.id,kind:run.kind,route:run.route,following,wide,finished,
      length:run.length,total:run.path.length,time,...state};
    return true;
  }
  return {runs,play,tick,stop,stats:()=>snapshot,get active(){return !!active;},
    get tracking(){return following;},
    dispose(){ stop(); controls.removeEventListener('input',detach); panel?.remove(); }};
}
