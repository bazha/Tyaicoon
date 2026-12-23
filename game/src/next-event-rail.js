// SPDX-License-Identifier: GPL-3.0-or-later
// The next train at a station with a published timetable, for the next-event line (next-event.js).
const DAY=86400, LINGER_S=20;

// calls: the station's published calls in time order; timeOf(call), arrives(call): the published time and direction.
export function nextTrain(calls,seconds,{timeOf,arrives,runs,repeatDaily=false}) {
  if(!runs) return null;
  let call=calls.find(c=>timeOf(c)>=seconds-LINGER_S), at=call && timeOf(call);
  const today=Boolean(call);
  if(!call && repeatDaily && calls.length) { call=calls[0]; at=timeOf(call)+DAY; }
  if(!call) return null;
  const from=arrives(call), place=from ? call.origin ?? call.destination : call.destination;
  const where=place ? (from?' from ':' to ')+place : ' '+call.number;
  const tracks=new Set(calls.map(c=>c.trackIndex ?? 0));
  return {id:call.number,at,call,lead:'Train'+where,later:'train'+where,
    tail:tracks.size>1 ? 'track '+((call.trackIndex ?? 0)+1) : null,
    // The station's own replay starts on the date shown, so tomorrow's first train is only announced.
    fixed:!today};
}
