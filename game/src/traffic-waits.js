// SPDX-License-Identifier: GPL-3.0-or-later
// Who is waiting for whom in the lane simulation (docs/JUNCTION_WAITS.md). A diagnostic: with a recorder set, every
// step of the drivers writes one row per standing car. Off in the game, where it costs one null check.
//
// row: {id, lane, m, next, wait, x, z, why, for: [ids]}
//   why  'body'       the next move would overlap a car on another lane (privateAdvance)
//        'transit'    the next move would touch a bus or tram (clearAdvance), or it gives way to one
//        'leader'     the car ahead on its lane, or the tail of the lane it is entering
//        'admission'  not let into the junction; `rule` says which check refused it
//        'light'      a red light, a pedestrian or a stop sign: not a wait for another vehicle
//        'room'       the exit has no room; `for` names the last vehicle on it
//   for  the vehicles it waits for, as far as the check knows them
export function waitRecorder(){
  let rows=new Map(), refused=new Map();
  return {
    begin(){rows=new Map();refused=new Map();},
    refuse(id,rule,ids=[],why='admission'){refused.set(id,{why,rule,for:[...ids]});},
    refused:id=>refused.get(id),
    stand(row){rows.set(row.id,row);},
    get rows(){return rows;},
  };
}

// The groups of vehicles that wait for one another in a ring: strongly connected components of the wait graph with
// more than one member. Every member waits, directly or through others, for every other, so none can move first.
// A car that merely queues behind such a ring is not in it. `rows`: id -> row.
export function waitRings(rows){
  const index=new Map(),low=new Map(),stack=[],on=new Set(),rings=[];
  // Tarjan's algorithm with an explicit stack: a queue can be longer than the call stack is deep.
  for(const root of rows.keys()){
    if(index.has(root))continue;
    const work=[[root,0]];
    while(work.length){
      const frame=work.at(-1),id=frame[0];
      if(frame[1]===0){index.set(id,index.size);low.set(id,index.get(id));stack.push(id);on.add(id);}
      const targets=rows.get(id).for;
      let deeper=false;
      while(frame[1]<targets.length){
        const to=targets[frame[1]++];
        if(!rows.has(to))continue;            // moving, or not a car: not standing in this graph
        if(!index.has(to)){work.push([to,0]);deeper=true;break;}
        if(on.has(to))low.set(id,Math.min(low.get(id),index.get(to)));
      }
      if(deeper)continue;
      if(frame[1]===0)frame[1]=1;
      work.pop();
      if(work.length){const up=work.at(-1)[0];low.set(up,Math.min(low.get(up),low.get(id)));}
      if(low.get(id)!==index.get(id))continue;
      const ring=[];
      let member;
      do{member=stack.pop();on.delete(member);ring.push(member);}while(member!==id);
      if(ring.length>1)rings.push(ring.sort());
    }
  }
  return rings.sort((a,b)=>a[0]<b[0]?-1:1);
}
