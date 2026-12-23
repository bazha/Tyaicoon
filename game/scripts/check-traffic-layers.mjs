// SPDX-License-Identifier: GPL-3.0-or-later
// The traffic of minor roads in the three layers of a built scene (#45, docs/BUILD.md): the lane simulation, the
// estimated flow and, where there is one, the city table. All read the access sites, so they should drive the same
// distance. Fails when a layer is further than --tolerance from what the sites ask for.
//   node game/scripts/check-traffic-layers.mjs SCENE_DIRECTORY [LON,LAT] [--hours 8,14,23] [--weeks 4] [--radius 600]
//     [--tolerance 0.25] [--minutes 15] [--table FILE] [--phone 1]
// The estimated flow and the table are compared by the vehicle-kilometres an hour on the access roads within the radius,
// the simulation by the cars that turn in and out: over several weeks, as a drive with two cars an hour says little in
// one. An arrival that no car on the streets around can take is dropped (droppedShare). The table covers streets of homes but no service roads: it is compared on its own links.
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {createTrafficState} from '../src/traffic-sim.js';
import {accessRoads,createAccessDemand,siteHour} from '../src/traffic-access.js';
import {trafficLanes,trafficClock,localTraffic} from '../src/road-flow.js';
import {createFarDemand,decodeFarTable} from '../src/traffic-far-demand.js';
import {readTile} from './lib/bundle-tiles.mjs';
import {parseArgs} from './lib/browser.mjs';

const args=process.argv.slice(2),dir=args.shift(),at=args[0]?.startsWith('--') ? null : args.shift();
const opts=parseArgs(args,{hours:'8,14,23',weeks:'4',radius:'600',tolerance:'0.25',minutes:'15',table:'',phone:'0'});
if(!dir)throw Error('Usage: node check-traffic-layers.mjs SCENE_DIRECTORY [LON,LAT] [--hours 8,14,23] [--weeks 4] [--radius 600] [--tolerance 0.25] [--table FILE] [--phone 1]');
const read=file=>JSON.parse(readFileSync(join(dir,file)));
const scene=read('scene.json'),raw=read(scene.trafficNetwork.file),[w,s,e,n]=raw.bbox;
if(!raw.accessSites)throw Error('The scene was built without access_sites.');
const centre=at?.split(',').map(Number)??[(w+e)/2,(s+n)/2],radius=+opts.radius,phone=opts.phone==='1';
const sim=createTrafficState(raw,scene.roadTraffic,scene.clock.date,null,null,
  {limits:{carBubble:true,transitFollow:true,carBubbleRadiusM:radius,...(phone && {mobileLanes:true,cars:160,signalWindows:6})}});
sim.attachService({version:1,date:scene.clock.date,trips:[],stops:{},shapes:{},patterns:[]},[]);
sim.setBubble(centre);
const {net,drivers}=sim,[cx,cz]=net.project(centre),clock=trafficClock(scene.roadTraffic,scene.clock.date);
const near=(x,z)=>Math.hypot(x-cx,z-cz)<radius*.8;  // clear of the edge, where the simulation hands over
const middle=lane=>{const p=lane.parts[lane.parts.length>>1];return near(p.x+p.dx*p.length/2,p.z+p.dz*p.length/2);};
const weekday=(new Date(scene.clock.date+'T00:00:00Z').getUTCDay()+6)%7;
const demand=createAccessDemand(net),lanes=new Set([...net.lanes.values()].filter(l=>l.accessOnly && l.privateTraffic && middle(l)));

const roads=new Map();
for(const tile of scene.tiles)for(const f of readTile(dir,tile).geography??[])
  if(f.properties.kind==='signal' || f.properties.motorDirections?.some(Boolean))roads.set(f.id,f);
let access;
sim.accessFlow(packed=>{access=accessRoads(packed);});
const paths=trafficLanes([...roads.values()],net.project,scene.roadTraffic.behaviour?.ambientDemand,null,undefined,access)
  .filter(p=>p.flow);
const tableFile=opts.table || (scene.farTraffic?.table && join(dir,scene.farTraffic.table.file));
let table=null,links=[];
if(tableFile){
  table=createFarDemand(decodeFarTable(Uint8Array.from(readFileSync(tableFile)).buffer),net);
  // Only links of the same OSM way: the geometry fallback gives a service road the street beside it.
  const ways=new Set(decodeFarTable(Uint8Array.from(readFileSync(tableFile)).buffer).ways);
  links=[...lanes].filter(l=>ways.has(l.way));
}

// The simulation is judged by the cars that turn into the sites and out of them: a car starts and stops a few metres
// from the end of a drive, which is much of a short one.
const inside=[...demand.sites.values()].filter(site=>site.lanes.length && site.lanes.every(l=>lanes.has(l)));
const watched=new Set(inside.map(site=>site.id));
const km=(lane,t)=>{const f=demand.flow(lane,t);return (f.arrivals+f.departures)*lane.length/1000;};
const sum=(list,f)=>list.reduce((total,x)=>total+f(x),0);
let failed=false;
for(const hour of opts.hours.split(',').map(Number)){
  const start=hour*3600,asked=sum([...lanes],l=>km(l,start+1)),weeks=+opts.weeks,windows=Math.max(1,Math.round(60/opts.minutes));
  let simulated=0,turns=0,wanted=0,estimated=0,cars=0,due=0,dropped=0;
  for(let week=0;week<weeks;week++){
   // The hour in windows, each from a fresh start: a jam that grows for an hour would be measured instead.
   for(let window=0;window<windows;window++){
    const from=week*604800+start+window*3600/windows,last=new Map(),history={};
    drivers.seekTo(from);
    const was={...drivers.bubbleStats.access};
    for(let t=.5;t<=3600/windows;t+=.5){
      drivers.stepToward(from+t,Infinity);
      const now=sim.carsAt(drivers.tick);
      cars=Math.max(cars,now.length);
      for(const c of now){
        const lane=net.lanes.get(c.lane),old=last.get(c.id);
        if(old?.lane===c.lane && lanes.has(lane))simulated+=Math.max(0,c.m-old.m)/1000;
        else if(old && lanes.has(lane))simulated+=c.m/1000;
        const before=old && net.lanes.get(old.lane);
        if(before && before.site!==lane.site && (watched.has(before.site) || watched.has(lane.site)))turns++;
        last.set(c.id,{lane:c.lane,m:c.m});
      }
      if(t%2===0)for(const c of localTraffic(paths,clock(from+t),cx,cz,radius,Infinity,{history,unsorted:true}))
        if(near(c.x,c.z))estimated+=c.speed*2/1000;
    }
    const now=drivers.bubbleStats.access;
    due+=now.arrivalsDue+now.departuresDue-was.arrivalsDue-was.departuresDue;
    dropped+=now.arrivalsDropped+now.departuresDropped-was.arrivalsDropped-was.departuresDropped;
   }
  }
  for(const site of inside){
    const rate=siteHour(site,raw.accessSites.defaults.patterns,weekday,hour);
    wanted+=(site.entries.length?rate.arrivals:0)+(site.origins.length?rate.departures:0);
  }
  const row={hour,askedCars:wanted,simulationCars:turns/weeks,askedKm:asked,simulationKm:simulated/weeks,flowKm:estimated/weeks,mostCars:cars,droppedShare:due?dropped/due:0};
  const compare={simulation:row.simulationCars/wanted,flow:row.flowKm/asked};
  if(table && links.length){
    row.tableAskedKm=sum(links,l=>km(l,start+1));
    row.tableKm=sum(links,l=>{const d=table.read(l,start);return d.flow*3.6*l.length;});
    compare.table=row.tableKm/row.tableAskedKm;
  }
  const off=Object.entries(compare).filter(([,ratio])=>Math.abs(ratio-1)>+opts.tolerance).map(([name])=>name);
  failed||=off.length>0;
  console.log(JSON.stringify(Object.fromEntries([...Object.entries(row),...Object.entries(compare).map(([k,v])=>[k+'Ratio',v]),['off',off]]
    .map(([k,v])=>[k,typeof v==='number'?+v.toFixed(3):v]))));
}
process.exitCode=failed?1:0;
