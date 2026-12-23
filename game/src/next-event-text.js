// SPDX-License-Identifier: GPL-3.0-or-later
// How a coming event is worded, at an airport, a station or anywhere else.
export const clockTime=seconds=>{
  const minute=Math.floor(((seconds%86400)+86400)%86400/60);
  return String(Math.floor(minute/60)).padStart(2,'0')+':'+String(minute%60).padStart(2,'0');
};
export function countdown(seconds) {
  if(seconds<60) return 'less than a minute';
  const minutes=Math.round(seconds/60);
  if(minutes<60) return minutes+' min';
  return Math.floor(minutes/60)+' h'+(minutes%60 ? ' '+minutes%60+' min' : '');
}

// Within an hour a countdown; later the hour it happens; nothing beyond the horizon. event: {at, lead, later, tail}.
export const SOON_S=3600, HORIZON_S=12*3600;
export function nextEventText(event,seconds) {
  if(!event) return null;
  const wait=event.at-seconds;
  if(wait>HORIZON_S) return null;
  if(wait>=SOON_S) return 'Next: '+clockTime(event.at)+' '+event.later;
  return event.lead+(wait<=0 ? ' now' : ' in '+countdown(wait))+(event.tail ? ' · '+event.tail : '');
}
