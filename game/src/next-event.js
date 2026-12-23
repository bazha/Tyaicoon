// SPDX-License-Identifier: GPL-3.0-or-later
// One quiet line about the next thing to watch at the place in view: "Landing from Riga in 4 min". It knows nothing about
// airports or stations. A place is a provider:
//   {id,
//    distance(camera, target, shown): metres to the place while it is in view, else null (the nearest place gets the line),
//    next(seconds, date): the next event {id, at, scheduled, lead, later, tail, fixed}, `at` in seconds from this day's midnight, or null;
//      `fixed` when the clock cannot be moved to it,
//    show(event): ease the camera to it,
//    skip(event): move the clock to just before it and show it; absent when the time cannot be changed,
//    list: {label, open(), isOpen()} of the full timetable, optional}
// frame() runs from the viewer's own loop, so there are no timers, and it looks once a second. The text is written on change.
import {nextEventText} from './next-event-text.js';

export const LOOK_MS=1000, SKIP_FROM_S=600;

export function nearestPlace(places,camera,target,current=null) {
  let best=null,distance=Infinity;
  for(const p of places) {
    const d=p.distance(camera,target,p===current);
    if(d!=null && d<distance) { best=p; distance=d; }
  }
  return best;
}

export function createNextEventLine({clock,camera,controls,parent=document.body}) {
  const places=[];
  const box=document.createElement('section');
  box.className='next-event';
  box.hidden=true;
  box.setAttribute('aria-label','Next event here');
  const button=(cls)=>{ const el=document.createElement('button'); el.type='button'; el.className=cls; box.append(el); return el; };
  const line=button('next-event-line'), skip=button('next-event-skip'), list=button('next-event-list');
  skip.textContent='Skip to it';
  line.title='Show where it happens';
  parent.append(box);
  let place=null,event=null,last=-Infinity;
  const write=(el,text)=>{ if(el.textContent!==text) el.textContent=text; };
  const hide=(el,hidden)=>{ if(el.hidden!==hidden) el.hidden=hidden; };
  function look() {
    place=nearestPlace(places,camera,controls.target,place);
    const seconds=clock.localSeconds();
    event=place ? place.next(seconds,clock.serviceDate()) : null;
    const text=nextEventText(event,seconds);
    if(!text) event=null;
    hide(box,!text && !place?.list);
    if(box.hidden) return;
    hide(line,!text);
    if(text) write(line,text);
    hide(skip,!event || !place.skip || event.fixed || event.at-seconds<=SKIP_FROM_S);
    hide(list,!place.list);
    if(place.list) {
      write(list,place.list.label);
      const open=String(Boolean(place.list.isOpen()));
      if(list.getAttribute('aria-expanded')!==open) list.setAttribute('aria-expanded',open);
    }
  }
  line.onclick=()=>{ if(event) place.show(event); };
  skip.onclick=()=>{ if(event) { place.skip(event); look(); line.focus({preventScroll:true}); } };
  list.onclick=()=>{ place?.list?.open(list); look(); };
  return {
    add(p) { places.push(p); last=-Infinity; },
    remove(p) { const i=places.indexOf(p); if(i>=0) places.splice(i,1); last=-Infinity; },
    frame(now) { if(now-last>=LOOK_MS) { last=now; look(); } },
    look,
    get place() { return place; },
    get event() { return event; },
    dispose() { box.remove(); },
  };
}
