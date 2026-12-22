// SPDX-License-Identifier: GPL-3.0-or-later
// Who waits for whom in the car bubble of a built scene (docs/JUNCTION_WAITS.md). A diagnostic: it reports, and does
// not fail.
//   node game/scripts/check-traffic-waits.mjs SCENE_DIRECTORY LON,LAT [--from 08:00] [--minutes 16] [--radius 360]
//     [--transit off]
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {createTrafficState} from '../src/traffic-sim.js';
import {parseArgs} from './lib/browser.mjs';
import {measureWaits} from './lib/traffic-waits.mjs';

const [dir,at,...rest]=process.argv.slice(2);
const opts=parseArgs(rest,{from:'08:00',minutes:'16',radius:'360',transit:'on'});
const centre=at?.split(',').map(Number),[h,m]=opts.from.split(':').map(Number);
if(!dir || centre?.length!==2 || !centre.every(Number.isFinite) || !Number.isFinite(h*60+m) || !(+opts.minutes>0))
  throw Error('Usage: node check-traffic-waits.mjs SCENE_DIRECTORY LON,LAT [--from 08:00] [--minutes 16] [--radius 360] [--transit off]');
const read=file=>JSON.parse(readFileSync(join(dir,file)));
const scene=read('scene.json'),junctions=scene.transitJunctions?read(scene.transitJunctions.file):null;
const sim=createTrafficState(read(scene.trafficNetwork.file),scene.roadTraffic,scene.clock.date,null,null,{
  limits:{carBubble:true,transitFollow:true,carBubbleRadiusM:+opts.radius},junctions,
  laneSequenceInputs:{network:scene.trafficNetwork,timetable:scene.liveTransit?.file}});
if(scene.liveTransit?.file){
  const service=read(scene.liveTransit.file);
  if(opts.transit==='off')service.trips=[];
  sim.attachService(service,scene.liveTransit.models);
}
sim.setBubble(centre);
const started=performance.now(),result=measureWaits(sim,{start:h*3600+m*60,seconds:opts.minutes*60});
const {unproject}=sim.net,place=c=>unproject(c.x,c.z).map(v=>+v.toFixed(6));
console.log(JSON.stringify({scene:dir,centre,from:opts.from,minutes:+opts.minutes,radius:+opts.radius,transit:opts.transit,
  ...result,rings:result.rings.map(r=>({...r,at:place(r.cars[0]),
    cars:r.cars.map(({id,lane,m,next,why,rule,for:ids})=>({id,lane,m:+m.toFixed(1),next,why,rule,for:ids}))})),
  runSeconds:+((performance.now()-started)/1000).toFixed(1)},null,1));
