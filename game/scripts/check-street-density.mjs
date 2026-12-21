// SPDX-License-Identifier: GPL-3.0-or-later
// Count estimated cars within the same ground radius, before camera occlusion or transit holds.
// Run with the uncompressed city-tiles directory and a list of [name, longitude, latitude] views.
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {readTile} from './lib/bundle-tiles.mjs';
import {trafficLanes,trafficClock,localTraffic} from '../src/road-flow.js';
import {streetDensity} from '../src/street-density.js';
import {decodeTable} from '../src/far-traffic.js';
const [dir,locations]=process.argv.slice(2);
const read=file=>JSON.parse(readFileSync(join(dir,file)));
const scene=read('scene.json'),table=decodeTable(Uint8Array.from(readFileSync(join(dir,scene.farTraffic.table.file))).buffer);
const [lon,lat]=scene.origin;
const project=([x,y])=>[(x-lon)*111320*Math.cos(lat*Math.PI/180),(lat-y)*111132];
const bind=streetDensity(table,project),profile=scene.roadTraffic,clock=trafficClock(profile,scene.clock.date);
for(const [name,x,y] of JSON.parse(locations)){
 const [cx,cz]=project([x,y]),roads=[];
 for(const t of scene.tiles){
   const [w,s,e,n]=t.content_bounds??t.bbox;
   if(e<x-.018||w>x+.018||n<y-.011||s>y+.011)continue;
   roads.push(...readTile(dir, t).geography.filter(f=>f.properties.kind==='signal'||f.properties.motorDirections?.some(Boolean)));
 }
 for(const source of ['clock','table']){
   const paths=trafficLanes(roads,project,profile.behaviour?.ambientDemand,source==='table'?bind:null);
   const length=paths.reduce((sum,l)=>sum+l.length,0);
   const matched=paths.reduce((sum,l)=>sum+(l.density?.matchedMetres??0),0);
   const hourly={};
   for(const h of [2,8,13,17.5]){
    const counts=[];
    for(let i=0;i<12;i++){
      const cars=localTraffic(paths,clock(h*3600+i*5),cx,cz,300,Infinity,{profile});
      counts.push(cars.filter(c=>(c.x-cx)**2+(c.z-cz)**2<300**2).length);
    }
    hourly[h]=+(counts.reduce((sum,c)=>sum+c,0)/counts.length).toFixed(1);
   }
   console.log(JSON.stringify({name,source,paths:paths.length,matchedFraction:+(matched/length).toFixed(3),hourly}));
 }
}
