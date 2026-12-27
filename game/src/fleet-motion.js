// Low-speed bicycle model, in metres and seconds. x/z locate the powered body's rear axle.
export function runningGear(spec) {
  const L=spec.length, pivot=-L*.045, gap=.83;
  if(spec.joint){
    const lead=L/2-pivot-gap/2, tail=L-lead-gap;
    const rear=pivot+gap/2+Math.min(1.95,lead*.22);
    return {rear,base:L/2-Math.min(2.42,lead*.27)-rear,hitch:rear-pivot,
      drawbar:gap/2+tail-Math.min(1.95,tail*.22)};
  }
  const rear=spec.body==='transit'?-L/2+(spec.rearOverhang??Math.min(1.95,L*.22)):-L*.31;
  return {rear,base:(spec.body==='transit'?L/2-(spec.frontOverhang??Math.min(2.42,L*.27)):L*.31)-rear};
}

// The modules of a street tram (bodyStyle "tram") from the front, in metres, with the gap between two of them.
export function tramModules(spec) {
  const gap=.55, weights=spec.sections??[8,4.2,7.6,4.2,8], sum=weights.reduce((a,b)=>a+b,0);
  return {gap,lengths:weights.map(v=>v*(spec.length-gap*(weights.length-1))/sum)};
}

export const initialDrive=()=>({x:0,z:0,yaw:0,tailYaw:0,speed:0,distance:0,steer:0,braking:false});

// A closed stadium course with two 14 m straights and two 15 m radius bends.
export const lap=28+30*Math.PI;
export function advanceDrive(state, gear, dt, turn=1){
  const remaining=lap-state.distance;
  const target=Math.min(5,Math.sqrt(Math.max(0,2*1.6*remaining)));
  state.braking=target<state.speed-.015;
  state.speed+=Math.max(-2*dt,Math.min(1.35*dt,target-state.speed));
  const ds=Math.min(remaining,state.speed*dt);
  let todo=ds;
  // Split precisely at transitions so closure is independent of the frame interval.
  for(const [end,curvature] of [[14,0],[14+15*Math.PI,1/15],[28+15*Math.PI,0],[lap,1/15]]){
    const step=Math.min(todo,Math.max(0,end-state.distance));
    if(step<=0)continue;
    const k=turn*curvature;
    const a=state.yaw, b=a+k*step;
    state.x+=k?(Math.sin(b)-Math.sin(a))/k:Math.cos(a)*step;
    state.z+=k?(Math.cos(a)-Math.cos(b))/k:Math.sin(a)*step;
    if(gear.drawbar){
      const offset=a-state.tailYaw;
      state.tailYaw+=step*(Math.sin(offset)-gear.hitch*k*Math.cos(offset))/gear.drawbar;
    }else state.tailYaw=b;
    state.steer=Math.atan(gear.base*k);
    state.yaw=b;state.distance+=step;todo-=step;
  }
  if(lap-state.distance<1e-6){state.speed=0;state.braking=true;}
}
