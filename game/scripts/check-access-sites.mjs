// SPDX-License-Identifier: GPL-3.0-or-later
// Cars of the minor roads around a place of a built scene (#45, docs/BUILD.md): what the sites ask for, what the lane
// simulation makes of it, and what a step costs. A diagnostic: it reports, and does not fail.
//   node game/scripts/check-access-sites.mjs SCENE_DIRECTORY LON,LAT [--from 08:00] [--minutes 30] [--radius 360]
//     [--cars 160] [--sites off] [--transit off]
// `--sites off` leaves the sites out and gives the rates per road class, to compare with.
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {createTrafficState} from '../src/traffic-sim.js';
import {parseArgs} from './lib/browser.mjs';

const [dir,at,...rest]=process.argv.slice(2);
const opts=parseArgs(rest,{from:'08:00',minutes:'30',radius:'360',cars:'160',sites:'on',transit:'on'});
const centre=at?.split(',').map(Number),[h,m]=opts.from.split(':').map(Number);
if(!dir || centre?.length!==2 || !centre.every(Number.isFinite) || !Number.isFinite(h*60+m) || !(+opts.minutes>0))
  throw Error('Usage: node check-access-sites.mjs SCENE_DIRECTORY LON,LAT [--from 08:00] [--minutes 30] [--radius 360] [--cars 160] [--sites off] [--transit off]');
const read=file=>JSON.parse(readFileSync(join(dir,file)));
const scene=read('scene.json'),raw=read(scene.trafficNetwork.file);
if(opts.sites==='off')delete raw.accessSites;
const setbacks=scene.transitSetbacks?read(scene.transitSetbacks.file):null;
const sim=createTrafficState(raw,scene.roadTraffic,scene.clock.date,null,setbacks,{
  limits:{carBubble:true,transitFollow:true,mobileLanes:true,carBubbleRadiusM:+opts.radius,cars:+opts.cars,signalWindows:6},  // as on a phone
  junctions:scene.transitJunctions?read(scene.transitJunctions.file):null,
  laneSequenceInputs:{network:scene.trafficNetwork,timetable:scene.liveTransit?.file}});
if(scene.liveTransit?.file){
  const service=read(scene.liveTransit.file);
  if(opts.transit==='off')service.trips=[];
  sim.attachService(service,scene.liveTransit.models);
}
sim.setBubble(centre);
const {drivers,net}=sim,start=h*3600+m*60,seconds=opts.minutes*60,costs=[],anchor=new Map(),into=new Map();
drivers.seekTo(start);
let most=0,cars=[],entered=0,streetEntered=0;
for(let t=.5;t<=seconds;t+=.5){
  const began=performance.now();
  drivers.stepToward(start+t,Infinity);
  costs.push(performance.now()-began);
  cars=sim.carsAt(drivers.tick);
  most=Math.max(most,cars.length);
  for(const c of cars){
    const a=anchor.get(c.id),lane=net.lanes.get(c.lane);
    if(a?.lane===c.lane && Math.abs(c.m-a.m)<=2)continue;
    if(a && a.lane!==c.lane){
      entered++;
      if(!lane.accessOnly)streetEntered++;
      else if(!net.lanes.get(a.lane).accessOnly)into.set(lane.way,(into.get(lane.way)??0)+1);
    }
    anchor.set(c.id,{lane:c.lane,m:c.m,t});
  }
}
costs.sort((a,b)=>a-b);
const ms=q=>+costs[Math.floor(q*(costs.length-1))].toFixed(2);
console.log(JSON.stringify({scene:dir,centre,from:opts.from,minutes:+opts.minutes,radius:+opts.radius,sites:opts.sites,transit:opts.transit,
  access:drivers.bubbleStats.access,cars:cars.length,mostCars:most,
  onAccessRoads:cars.filter(c=>net.lanes.get(c.lane).accessOnly).length,
  standing:cars.filter(c=>seconds-anchor.get(c.id).t>=90).length,entered,streetEntered,
  turnedInByWay:Object.fromEntries([...into].sort((a,b)=>b[1]-a[1]).slice(0,8)),
  stepMs:{mean:+(costs.reduce((a,b)=>a+b,0)/costs.length).toFixed(2),p50:ms(.5),p95:ms(.95),max:ms(1)}},null,1));
