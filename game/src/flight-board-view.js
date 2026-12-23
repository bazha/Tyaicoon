// SPDX-License-Identifier: GPL-3.0-or-later
// The arrivals and departures of one airport for the next hours. The only flight board of the game: the airport itself, the
// "Flights" button beside the next-event line and the keyboard all open this one. Rows are built only while it is open.
import {eventLabel} from './flight-text.js';

const format = (stamp,zone) => new Intl.DateTimeFormat('en-GB',{
  timeZone:zone,hourCycle:'h23',hour:'2-digit',minute:'2-digit',
}).format(stamp);
export {eventLabel};

export function boardLines(m) {
  const b=m.boardInfo;
  if(!b) return [];
  return ['Scheduled '+b.scheduled.slice(11)+' local'+(b.event?' · '+eventLabel(b):''),
    b.source+' · '+(b.code?'Status':'Schedule')+' updated '+format(b.updatedAt,b.zone)];
}
// Where the rows come from, in one line under the list. `live` is the applied board or null for the reference timetable.
export function boardSourceLine(live,source,zone) {
  return live ? source+' · '+(live.mode==='status'?'board':'schedule')+' updated '+format(live.updatedAt,zone)+' · simulated movements'
    : 'Reference timetable · simulated movements';
}

export function add(parent,tag,text,cls) {
  const el=document.createElement(tag);
  if(cls) el.className=cls;
  if(text!=null) el.textContent=text;
  parent.append(el);
  return el;
}
export function chip(parent,color) {
  const el=add(parent,'i',null,'flight-chip');
  if(color) el.style.background=color;
  else el.dataset.unknown='';
  el.setAttribute('aria-hidden','true');
}

export function closeButton(parent,label) {
  const el=add(parent,'button',null,'flight-close');
  el.type='button';
  el.setAttribute('aria-label',label);
  el.innerHTML='<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>';
  return el;
}

// rows(): the board rows now ({time, tomorrow, place, code, airline, status, late, arrival, color, present}); choose(index): a row was pressed;
// travel(): {label, open()} or null, asked again on every opening.
export function boardView({name,rows,note,choose,travel=()=>null,onToggle=()=>{},parent=document.body}) {
  const panel=add(parent,'section',null,'flight-board');
  panel.hidden=true;
  panel.setAttribute('aria-label','Arrivals and departures');
  const head=add(panel,'header');
  add(head,'h2',name);
  const close=closeButton(head,'Close arrivals and departures');
  const list=add(panel,'div',null,'flight-rows');
  const foot=add(panel,'footer');
  const fly=add(foot,'button',null,'flight-action');
  fly.type='button';
  fly.hidden=true;
  const source=add(foot,'small');
  // The day's heading goes with its first row: alone at the lower edge it would name an empty day.
  function fit() {
    const edge=list.scrollTop+list.clientHeight;
    for(let i=0;i<list.children.length-1;i++) {
      const el=list.children[i], row=list.children[i+1];
      if(el.className==='flight-day') el.style.visibility=row.offsetTop-list.offsetTop+44>edge ? 'hidden' : '';
    }
  }
  list.addEventListener('scroll',fit,{passive:true});
  let signature,back=null,offered=null,lines=[];
  function draw() {
    const now=rows(), next=JSON.stringify(now);
    if(source.textContent!==note()) source.textContent=note();
    if(next===signature) return;
    signature=next;
    const top=list.scrollTop, focused=lines.indexOf(document.activeElement);
    list.replaceChildren();
    lines=[];
    if(!now.length) add(list,'p','No flights in the next hours');
    let today=true;
    now.forEach((r,i)=>{
      if(r.tomorrow && today) { today=false; add(list,'h3','Tomorrow','flight-day'); }
      // Only an aircraft that is in the scene can be opened.
      const row=add(list,r.present?'button':'div',null,'flight-row');
      lines.push(row);
      if(r.present) { row.type='button'; row.onclick=()=>choose(i); }
      add(row,'time',r.time);
      const where=add(row,'span',null,'flight-place');
      add(where,'em',r.arrival?'from ':'to ');
      add(where,'b',r.place);
      if(r.code) add(where,'small',' '+r.code);
      const who=add(row,'span',null,'flight-who');
      // A grey chip with nothing behind it says nothing.
      if(r.color || r.named!==false) chip(who,r.color);
      const carrier=[r.airline,r.number].filter(Boolean).join(' ');
      add(who,'span',carrier ? carrier+' · ' : '');
      add(who,'span',r.status,'flight-status').toggleAttribute('data-late',Boolean(r.late));
    });
    list.scrollTop=top;
    fit();
    if(focused>=0) lines[focused]?.focus({preventScroll:true});
  }
  function offer() {
    const t=travel(), label=t?.label ?? null;
    if(t) fly.onclick=()=>{ shut(); t.open(); };
    if(label===offered) return;
    offered=label;
    fly.hidden=!t;
    fly.textContent=label ?? '';
  }
  function open(from) {
    if(!panel.hidden) return;
    back=from ?? null;
    signature=undefined;
    panel.hidden=false;
    list.scrollTop=0;
    draw(); offer();
    if(from) close.focus({preventScroll:true});
    onToggle(true);
  }
  function shut() {
    if(panel.hidden) return;
    const inside=panel.contains(document.activeElement);
    panel.hidden=true;
    list.replaceChildren();
    if(inside && back?.isConnected) back.focus({preventScroll:true});
    onToggle(false);
  }
  close.onclick=shut;
  return {open,close:shut,remove() { panel.hidden=true; },
    // Once a second while open.
    refresh() { if(!panel.hidden) { draw(); offer(); } },
    get isOpen() { return !panel.hidden; },
    dispose() { panel.remove(); }};
}
