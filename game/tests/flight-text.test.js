import test from 'node:test';
import assert from 'node:assert/strict';
import {aircraftFor,aircraftOf,activityOf,airlineOf,boardRows,cityIndex,phaseName,placeOf,typeName,typeOf,upcoming,PHASES} from '../src/flight-ui-data.js';
import {boardRow,cardLines,flightEvent,plain,stepText} from '../src/flight-text.js';
import {countdown,clockTime,nextEventText,HORIZON_S} from '../src/next-event-text.js';

const nb=text=>text.replace(/\u00a0/g,' ');
const H=3600, end={designator:'19',heading_deg:190};
const arrival={direction:'arrival',time:14*H,flight_number:'QA10',airline:'TST',airline_name:'Test Air',type:'B738',other_iata:'STN',
  other_airport:'EGSS',other_city:'London',other_country:'United Kingdom',other_name:'London Stansted',end,stand:{ref:'24',id:'s24'}};
const departure={...arrival,direction:'departure',time:15*H,flight_number:'QA11',other_iata:'BGY',other_airport:'LIME',other_city:'Milan',
  other_country:'Italy',other_name:'Milan Bergamo',otherKm:1630};
const both={arrival,departure,offset:0};
const card=(phase,seconds,a=both,extra={},options={})=>{
  const c=cardLines(a,{phase,step:null,since:null,next:null,...extra},seconds,options);
  return [nb(c.who),nb(plain(c.doing)),c.next && nb(plain(c.next))];
};

test('countdown wording never shows seconds or a zero',()=>{
  assert.equal(countdown(-5),'less than a minute');
  assert.equal(countdown(59),'less than a minute');
  assert.equal(countdown(60),'1 min');
  assert.equal(countdown(25*60+10),'25 min');
  assert.equal(countdown(3599),'1 h');
  assert.equal(countdown(65*60),'1 h 5 min');
  assert.equal(countdown(2*H),'2 h');
  assert.equal(clockTime(0),'00:00');
  assert.equal(clockTime(86400+5*H+40*60),'05:40');
  assert.equal(clockTime(-60),'23:59');
});

test('the next-event line counts down, names an hour, or is silent',()=>{
  const event={...flightEvent({m:arrival,at:14*H})};
  assert.equal(nb(nextEventText(event,14*H-240)),'Landing from London in 4 min · runway 19');
  assert.equal(nb(nextEventText(event,14*H)),'Landing from London now · runway 19');
  assert.equal(nextEventText(event,14*H-H),'Next: 14:00 arrival from London');
  assert.equal(nextEventText(event,14*H-HORIZON_S-1),null);
  assert.equal(nextEventText(null,0),null);
  assert.equal(nextEventText(flightEvent({m:departure,at:15*H}),15*H-660),'Take-off to Milan in 11 min');
  // Across midnight: tomorrow's 05:40 seen at 23:50.
  assert.equal(nextEventText(flightEvent({m:departure,at:86400+5*H+40*60}),23*H+50*60),'Next: 05:40 tomorrow, departure to Milan');
  assert.equal(nextEventText(flightEvent({m:departure,at:86400+300}),86400-300),'Take-off to Milan in 10 min');
  assert.equal(nextEventText(flightEvent({m:{direction:'departure'},at:600}),0),'Take-off in 10 min');
});

test('the card has a line for who, now and next in every phase',()=>{
  const who='Test Air · Boeing 737-800';
  assert.deepEqual(card('approaching',14*H-120),[who,'Arriving from London STN','Lands in 2 min · runway 19']);
  assert.deepEqual(card('landing',14*H),[who,'Landing from London STN','Then taxis to stand 24']);
  assert.deepEqual(card('taxi-in',14*H+120),[who,'Landed from London STN at 14:00 · taxiing to stand 24','Departs to Milan BGY in 58 min']);
  assert.deepEqual(card('stand',14*H+35*60,both,{step:'Unloading bags'}),[who,'Landed from London STN at 14:00 · unloading bags','Departs to Milan BGY in 25 min']);
  assert.deepEqual(card('stand',14*H+35*60),[who,'Landed from London STN at 14:00 · at stand 24','Departs to Milan BGY in 25 min']);
  assert.deepEqual(card('pushback',15*H-400),[who,'Leaving for Milan BGY · pushing back from stand 24','Takes off in 7 min · runway 19']);
  assert.deepEqual(card('taxi-out',15*H-120),[who,'Leaving for Milan BGY · taxiing to the runway','Takes off in 2 min · runway 19']);
  assert.deepEqual(card('takeoff',15*H),[who,'Taking off for Milan BGY','About 2 h 30 min in the air · 1,630 km']);
  assert.deepEqual(card('climb',15*H+60),[who,'Took off for Milan BGY at 15:00','About 2 h 30 min in the air · 1,630 km']);
  assert.deepEqual(card('overnight',2*H,{...both,offset:0}),[who,'Landed from London STN at 14:00 · parked overnight','Departs to Milan BGY at 15:00']);
  assert.deepEqual(card('resident',12*H,{arrival:null,departure:null,offset:0,...{arrival:{...arrival}}}),[who,'Based at this airport · stand 24','No flight planned today']);
  for(const phase of PHASES) assert.equal(card(phase,14*H).slice(0,2).every(Boolean),true,phase);
});

test('a type keeps its number on the line, and a carrier without a name shows its code',()=>{
  const words=m=>cardLines({arrival:m,departure:null,offset:0},{phase:'stand',next:null},15*H).who;
  assert.equal(words({...arrival,type:'E195'}),'Test Air · Embraer\u00a0195');
  const bare={...arrival,airline:null,airline_name:null,carrier:'0Q',flight_number:'0Q12'};
  assert.equal(words(bare),'Airline 0Q · Boeing\u00a0737-800');
  const row=boardRow({m:bare,at:0,scheduled:0},null,0);
  assert.deepEqual([row.airline,row.named,row.number,row.color],[null,false,'0Q12',null]);
});

test('the card keeps its sense with one leg, no names, a delay and midnight',()=>{
  const bare={direction:'arrival',time:14*H,type:'ZZZ9',other_airport:'EYRI',end};
  const only={arrival:bare,departure:null,offset:0};
  assert.deepEqual(card('stand',15*H,only),['Airline not known','Landed from EYRI at 14:00 · at the stand','Next flight not in this schedule']);
  assert.deepEqual(card('landing',14*H,{arrival:{direction:'arrival',time:14*H,end},departure:null,offset:0}),['Airline not known','Landing','Then taxis to parking']);
  for(const phase of PHASES) {
    assert.ok(card(phase,14*H,only)[1],phase+' without a departure');
    assert.ok(card(phase,14*H,{arrival:null,departure,offset:0})[1],phase+' without an arrival');
  }
  const late={arrival,departure:{...departure,boardInfo:{delayMinutes:15}},offset:0};
  assert.equal(card('stand',14*H+35*60,late)[2],'Departs to Milan BGY in 25 min · 15 min late');
  // A morning departure seen the evening before: the trip belongs to the next day, a day later on this clock.
  const morning={arrival:null,departure:{...departure,time:6*H},offset:86400};
  assert.equal(card('stand',23*H,morning)[2],'Departs to Milan BGY at 06:00 tomorrow');
  assert.equal(card('stand',23*H+30*60,{arrival:null,departure:{...departure,time:600},offset:86400})[2],'Departs to Milan BGY in 40 min');
});

test('names fall back without inventing anything',()=>{
  assert.equal(typeName('A20N'),'Airbus A320neo');
  assert.equal(typeName('constructor'),null);
  assert.equal(typeOf({type:'A320',typeFallback:true,sourceType:'XX1'}),null);
  assert.deepEqual(placeOf({direction:'arrival',origin:'EYRI'}),{name:'EYRI',code:null,country:null,airport:null});
  const cities=cityIndex({flights:[arrival]});
  assert.equal(placeOf({other_airport:'EGSS'},cities).name,'London');
  assert.equal(placeOf({}).name,null);
  const livery=code=>({code,name:'Pale Air',tail:'#ffffff',accent:'#0050a0'});
  assert.deepEqual(airlineOf({airline:'PAL'},livery),{name:'Pale Air',color:'#0050a0'});
  assert.deepEqual(airlineOf({airline:'PAL'},()=>({code:'DEFAULT',name:'Neutral'})),{name:null,color:null});
  assert.equal(stepText('Deplaning'),'passengers getting off');
  assert.equal(stepText('De-icing'),'de-icing');
});

const trip={start:0,end:86400,m:null,sample(t,pose) { pose.phase='parked'; return departure; }};
test('the activity module is read when it answers and the plan otherwise',()=>{
  const a={...both,trip};
  assert.equal(activityOf(a,14.5*H).phase,'stand');
  assert.deepEqual(activityOf(a,14.5*H).next,{kind:'takeoff',at:15*H});
  assert.deepEqual(activityOf(a,14.5*H,()=>({phase:'parked overnight',step:null,since:50,next:{kind:'departure',at:99}})),
    {phase:'overnight',step:null,since:50,next:{kind:'takeoff',at:99}});
  assert.equal(activityOf(a,14.5*H,()=>{ throw Error('no'); }).phase,'stand');
  assert.equal(activityOf(a,14.5*H,()=>null).phase,'stand');
  const said={approaching:'approaching',landing:'landing','taxiing in':'taxi-in','at the stand':'stand','pushing back':'pushback','taxiing out':'taxi-out',
    'taking off':'takeoff','climbing out':'climb','parked overnight':'overnight',resident:'resident',taxi_in:'taxi-in',take_off:'takeoff'};
  for(const [from,to] of Object.entries(said)) assert.equal(phaseName(from),to);
  for(const p of PHASES) assert.equal(phaseName(p),p);
  assert.equal(phaseName('dancing'),null);
});

const schedule={date:'2030-01-02',flights:[{direction:'departure',minute:340,airline:'TST',other_city:'Riga',other_iata:'RIX'}]};
const source={date:'2030-01-02',block:{schedule,options:{}},service:{plan:{movements:[{...arrival,scheduledMinute:840},{...departure,scheduledMinute:900}]}}};
test('upcoming rolls over midnight and prefers nextMovements',()=>{
  assert.deepEqual(upcoming(source,13*H,2).map(r=>r.at),[14*H,15*H]);
  const [next]=upcoming(source,23*H,1);
  assert.equal(next.at,86400+340*60);
  assert.equal(nextEventText(flightEvent(next),23*H),'Next: 05:40 tomorrow, departure to Riga');
  const seen=[];
  const plan={movements:[],nextMovements(t,n) { seen.push(t,n); return [departure]; }};
  assert.deepEqual(upcoming({...source,service:{plan}},14.5*H,1),[{m:departure,at:15*H}]);
  assert.deepEqual(seen,[14.5*H-20,1]);
  assert.equal(upcoming({...source,service:{plan}},23*H,1)[0].at,86400+15*H);
});

test('board rows: order, midnight, late and cancelled',()=>{
  const row=(m,at,t,activity=null)=>{ const r=boardRow({m,at,scheduled:at},activity,t); return [r.time,r.place,r.code,r.status,Boolean(r.late)]; };
  assert.deepEqual(row(arrival,14*H,13*H),['14:00','London','STN','Scheduled',false]);
  assert.deepEqual(row(arrival,14*H,14*H-60,{phase:'approaching'}),['14:00','London','STN','On approach',false]);
  assert.deepEqual(row(arrival,14*H,14*H+400),['14:00','London','STN','Landed',false]);
  assert.deepEqual(row(departure,15*H,14.5*H,{phase:'stand'}),['15:00','Milan','BGY','At the stand',false]);
  assert.deepEqual(row(departure,15*H,15*H+60),['15:00','Milan','BGY','Departed',false]);
  const info={scheduled:'2030-01-02T15:00',event:'2030-01-02T15:20',kind:'estimated',delayMinutes:20};
  assert.deepEqual(row({...departure,boardInfo:info},15*H+1200,14*H).slice(3),['Est. 15:20 · 20 min late',true]);
  assert.deepEqual(row({...departure,boardInfo:{kind:'cancelled',scheduled:info.scheduled}},15*H,14*H).slice(3),['Cancelled',true]);
  assert.equal(boardRow({m:{direction:'arrival'},at:0,scheduled:0},null,-60).place,'Not known');
  const cancelled={...departure,minute:870,boardInfo:{kind:'cancelled'}};
  assert.deepEqual(boardRows(source,13.9*H,[cancelled]).map(r=>r.scheduled/60),[840,870,900]);
  assert.deepEqual(boardRows(source,20*H).map(r=>[r.at/60,r.tomorrow]),[[1440+340,true]]);
});

test('a night on the stand leaves the next morning, and a resident flies nothing',()=>{
  const morning={...departure,time:6*H};
  const night={arrival:{...arrival,time:23*H},departure:morning,trip:{overnight:true}};
  assert.deepEqual(card('overnight',23.9*H,{...night,offset:0}).slice(1),['Landed from London STN at 23:00 · parked overnight','Departs to Milan BGY at 06:00 tomorrow']);
  assert.equal(card('stand',5.5*H,{...night,offset:-86400})[2],'Departs to Milan BGY in 30 min');
  assert.equal(card('taxi-out',6*H-120,{...night,offset:-86400})[2],'Takes off in 2 min · runway 19');
  const m={resident:true,role:'business',title:'Business jet',type:'C25C',direction:null,residentStand:{id:'x',ref:'7'}};
  const a=aircraftOf({start:0,end:86400,m,sample(t,pose) { pose.phase='parked'; return m; }});
  assert.equal(activityOf(a,100).phase,'resident');
  assert.deepEqual(card('resident',100,a),['Business jet · Cessna Citation CJ4','Privately operated · parked at stand 7','Not a scheduled flight']);
  assert.equal(aircraftFor({buckets:[[{target:{trip:a.trip,offset:0},start:0,end:60}]]},departure,5),null);
});

test('a stay of days says since when and until when',()=>{
  const visit={nights:3,from:0,to:3}, landed={...arrival,visit}, here={arrival:landed,departure:null,offset:-86400,trip:{overnight:true}};
  assert.deepEqual(card('overnight',10*H,here).slice(1),['Landed from London STN at 14:00 yesterday · parked overnight','Leaves in 2 days']);
  const away={arrival:null,departure:{...departure,visit},offset:0,trip:{overnight:true,m:departure}};
  assert.deepEqual(card('overnight',10*H,away).slice(1),['Here for several days · stand 24','Departs to Milan BGY at 15:00']);
  const between={arrival:null,departure:null,offset:-86400,resident:{resident:true,visit:{...visit,from:-1,to:2},airline_name:'Test Air',type:'B738',residentStand:{id:'x',ref:'7'}}};
  assert.deepEqual(card('resident',10*H,between),['Test Air · Boeing 737-800','Here for several days · stand 7','Leaves tomorrow']);
  const joined={...both,departure:{...departure,visit},arrival:landed,trip:{legs:[1,2],nights:3,overnight:true},offset:-2*86400};
  assert.deepEqual(card('overnight',10*H,joined).slice(1),['Landed from London STN at 14:00 2 days ago · parked overnight','Departs to Milan BGY at 15:00 tomorrow']);
});

test('the stand equipment says nothing about an aircraft that sleeps, and the board name wins over the city',()=>{
  const night={arrival,departure:{...departure,time:6*H},trip:{overnight:true},offset:0};
  assert.equal(card('overnight',23*H,night,{next:{kind:'takeoff',at:86400+6*H}},{step:'Servicing'})[1],'Landed from London STN at 14:00 · parked overnight');
  assert.equal(card('overnight',23*H,night,{next:{kind:'takeoff',at:86400+6*H+90}})[2],'Departs to Milan BGY at 06:00 tomorrow');
  const labelled={...arrival,other_label:'London Stansted'};
  assert.equal(placeOf(labelled).name,'London Stansted');
  assert.equal(placeOf({other_airport:'EGSS'},cityIndex({flights:[labelled]})).name,'London Stansted');
  const trip={start:0,end:86400,m:arrival,sample() { return arrival; }};
  assert.equal(aircraftFor({aircraftOf:(m,t)=>m===arrival && t===5 ? {trip,offset:0} : null},arrival,5).arrival,arrival);
  assert.equal(aircraftFor({aircraftOf:()=>null},arrival,5),null);
});

test('tomorrow comes from the service when it lists the next day',()=>{
  const early={...departure,time:5*H,flight_number:'QA13'};
  const service={plan:source.service.plan,nextMovements:(t,n)=>[{at:86400+5*H,kind:'takeoff',direction:'departure',movement:early}]};
  assert.equal(boardRows({...source,service},20*H).at(-1).m,early);
  assert.deepEqual(upcoming({...source,service},20*H,1),[{m:early,at:86400+5*H}]);
});
