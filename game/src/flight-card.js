// SPDX-License-Identifier: GPL-3.0-or-later
// The card of one aircraft: who it is, what it is doing, what happens next. What is observed and what is modelled stays one
// press away under Details.
import {add,chip,closeButton} from './flight-board-view.js';

function fill(el,parts) {
  el.replaceChildren(...parts.map(p=>{
    if(typeof p==='string') return document.createTextNode(p);
    const code=document.createElement('small');
    code.textContent=p.code;
    return code;
  }));
}
// lines(): {who, number, color, doing, next} or null once the aircraft has left; details(): the provenance lines;
// follow: {start(), stop(), active(), possible()} or null.
export function flightCard({lines,details,follow=null,onClose=()=>{},parent=document.body}) {
  const first=lines();
  const card=add(parent,'aside',null,'flight-card');
  card.setAttribute('aria-label','Aircraft');
  const close=closeButton(card,'Close aircraft details');
  const who=add(card,'h2');
  if(first.color) chip(who,first.color);
  add(who,'span',first.who);
  const number=add(who,'small');
  const doing=add(card,'p',null,'flight-doing'), next=add(card,'p',null,'flight-next');
  const follows=add(card,'button','Follow','flight-action');
  follows.type='button';
  const more=add(card,'details');
  add(more,'summary','Details');
  const facts=add(more,'div');
  let signature,closed=false;
  function shut() {
    if(closed) return;
    closed=true;
    card.remove();
    follow?.stop();
    onClose();
  }
  function paintFollow() {
    const active=Boolean(follow?.active()), hidden=!follow || !active && !follow.possible();
    if(follows.hidden!==hidden) follows.hidden=hidden;
    const label=active?'Stop following':'Follow';
    if(follows.textContent!==label) { follows.textContent=label; follows.setAttribute('aria-pressed',String(active)); }
  }
  function refresh() {
    if(closed) return;
    const l=lines();
    if(!l) { shut(); return; }
    const text=JSON.stringify(l);
    if(text!==signature) {
      signature=text;
      number.textContent=l.number ? ' '+l.number : '';
      fill(doing,l.doing);
      next.hidden=!l.next;
      if(l.next) fill(next,l.next);
    }
    paintFollow();
  }
  // The toggle event comes a moment later, when the card may be gone.
  more.ontoggle=()=>{ if(more.open && !closed) facts.replaceChildren(...details().map(line=>{ const p=document.createElement('p'); p.textContent=line; return p; })); };
  follows.onclick=()=>{ follow.active() ? follow.stop() : follow.start(); paintFollow(); };
  close.onclick=shut;
  refresh();
  return {close:shut,remove() { closed=true; card.remove(); },refresh,contains:el=>card.contains(el)};
}
